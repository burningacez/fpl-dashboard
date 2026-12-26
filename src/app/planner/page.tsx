'use client';

/* eslint-disable @typescript-eslint/no-explicit-any */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMyTeam, useSeason } from '@/components/providers';
import { ArchivedUnavailable } from '@/components/layout/ArchivedUnavailable';
import { Card, PageHeader, StatTile, Modal, Badge, LoadingBlock, ErrorBlock, GameUpdatingBlock } from '@/components/ui';
import { ShirtImage } from '@/components/pitch/PitchView';
import { PitchSurface } from '@/components/pitch/PitchSurface';
import {
  foldPlan,
  squadHash,
  formatPrice,
  defaultLineup,
  lineupErrors,
  startersOf,
  benchOf,
  swapLineupSlots,
  validateSquad,
  isVacantSlot,
  vacatedElement,
  POSITION_NAMES,
  POSITION_QUOTAS,
  SQUAD_SIZE,
  STARTING_XI,
  type PlannerPlan,
  type PlannerPlayer,
  type PlannerWeek,
  type SquadSlot,
  type GwState,
} from '@/lib/squad-rules';
import {
  clearDraft,
  draftSpend,
  draftToSlots,
  emptyDraft,
  isComplete,
  loadDraft,
  maxAffordable,
  saveDraft,
  type DraftSquad,
} from '@/lib/planner-draft';
import {
  availability,
  availabilityTag,
  banRisk,
  fixturesForTeam,
  num,
  priceChangeOutlook,
  priceMoveText,
  tonightPercent,
  wholePercent,
  upcomingFixtures,
  type PlannerData,
  type PlannerPlayerRow,
} from '@/lib/planner-data';
import { PlayerDetailModal, type PlayerAction } from '@/components/planner/PlayerDetailModal';
import { getSeasonConfig } from '@/lib/season-config';
import { teamFdrStats, classifyGameweek, compareByAttractiveness } from '@/lib/fdr';
import { TourButton, useTourHost } from '@/components/tour/TourProvider';
import { buildPlannerBuilderTour, buildPlannerTour } from './plannerTour';
// Type-only, so the demo payload stays behind the dynamic import in enterDemo.
import type { DemoPlanner } from './demoPlanner';

const HORIZON = 5; // plan this many GWs ahead

// Plannable chips. FPL issues one of each per half-season; the Assistant
// Manager chip is deliberately absent (its squad mechanics aren't modelled).
const CHIP_OPTIONS = [
  { id: 'wildcard', label: 'Wildcard', short: 'WC' },
  { id: 'freehit', label: 'Free Hit', short: 'FH' },
  { id: 'bboost', label: 'Bench Boost', short: 'BB' },
  { id: '3xc', label: 'Triple Captain', short: 'TC' },
] as const;

const CHIP_SHORT: Record<string, string> = Object.fromEntries(CHIP_OPTIONS.map((c) => [c.id, c.short]));

type PlannerView = 'pitch' | 'fixtures' | 'prices';
const VIEW_LABELS: Record<PlannerView, string> = { pitch: 'Pitch', fixtures: 'Fixtures', prices: 'Prices' };

/**
 * What the line under each shirt on the pitch shows. Everything here is
 * already in the planner feed, so switching is instant and needs no fetch.
 */
type PitchDetail = 'opponent' | 'fdr' | 'price' | 'points' | 'form';

const PITCH_DETAIL_OPTIONS: { id: PitchDetail; label: string; hint: string }[] = [
  { id: 'opponent', label: 'Opponent', hint: 'This gameweek’s fixture, coloured by difficulty' },
  { id: 'fdr', label: 'FDR', hint: 'Difficulty of the next three gameweeks' },
  { id: 'price', label: 'Price', hint: 'How close the price is to changing' },
  { id: 'points', label: 'xP', hint: 'Projected points for the next gameweek' },
  { id: 'form', label: 'Form', hint: 'Points per game over the last 30 days' },
];

/** How many gameweeks the FDR detail shows, this one included. */
const FDR_DETAIL_WEEKS = 3;

const PITCH_DETAIL_KEY = 'fpl-planner-pitch-detail';

/**
 * The chosen detail, remembered across visits. Read in an effect rather than
 * during render so the server and first client paint agree; both pitches use
 * the same key, so the planner and the builder stay in step.
 */
function usePitchDetail() {
  const [detail, setDetail] = useState<PitchDetail>('opponent');

  useEffect(() => {
    const saved = localStorage.getItem(PITCH_DETAIL_KEY);
    if (saved && PITCH_DETAIL_OPTIONS.some((o) => o.id === saved)) setDetail(saved as PitchDetail);
  }, []);

  const choose = useCallback((next: PitchDetail) => {
    setDetail(next);
    try {
      localStorage.setItem(PITCH_DETAIL_KEY, next);
    } catch {
      // Private browsing / storage full — the choice just won't be remembered.
    }
  }, []);

  return [detail, choose] as const;
}

function PitchDetailBar({
  detail,
  onChange,
}: {
  detail: PitchDetail;
  onChange: (d: PitchDetail) => void;
}) {
  return (
    <div
      data-tour="pitch-detail-bar"
      className="flex items-center gap-1 overflow-x-auto border-b border-edge bg-surface px-2 py-1.5"
    >
      {PITCH_DETAIL_OPTIONS.map((o) => (
        <button
          key={o.id}
          type="button"
          data-tour={`detail-${o.id}`}
          onClick={() => onChange(o.id)}
          title={o.hint}
          aria-pressed={detail === o.id}
          className={`shrink-0 rounded-md px-2 py-0.5 text-[0.7rem] font-bold ${
            detail === o.id ? 'bg-accent text-accent-fg' : 'text-muted hover:text-body'
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

// ---- types for the API payloads -----------------------------------------
// PlannerData and its row shapes live in lib/planner-data.ts so the player
// detail card can share them without importing from this page.
interface SquadData {
  entryId: number;
  /** 0 for a pre-season draft: the squad as it stands before GW1 is played. */
  gw: number;
  bank: number;
  value: number;
  activeChip: string | null;
  chipsUsed: { name: string; event: number }[];
  picks: (SquadSlot & { position: number; isCaptain: boolean; isViceCaptain: boolean })[];
  approximatePrices: boolean;
  freeTransfers: number;
}

/** Pre-season reply from /api/planner/squad: there is no squad to fetch yet. */
interface PreSeasonInfo {
  preSeason: true;
  entryId: number;
  builderEnabled: boolean;
  firstGw: number;
  firstDeadline: string | null;
  budget: number;
}

type SquadResponse = ({ preSeason: false } & SquadData) | PreSeasonInfo;

/** Why the "your plan no longer matches its base" banner is showing. */
type RebaseReason = 'squad-changed' | 'draft-changed' | 'season-started';

const REBASE_COPY: Record<RebaseReason, { message: string; action: string }> = {
  'squad-changed': {
    message: 'Your real team changed since this plan was saved.',
    action: 'Rebase to current squad',
  },
  'draft-changed': {
    message: 'Your draft squad changed since this plan was saved.',
    action: 'Rebase to draft squad',
  },
  'season-started': {
    message:
      'The season has started. Your real GW1 squad has replaced the pre-season draft, so this plan is still based on the draft.',
    action: 'Rebase to real squad',
  },
};

// Planner plans (and their localStorage keys) are scoped to the active season.
// Earlier builds hardcoded '2026-27' here, so restore migrates that key.
const LEGACY_PLAN_SEASON = '2026-27';

// ---- fixture-difficulty helpers ------------------------------------------
/**
 * One fixture, coloured by difficulty. Venue is carried by the casing — CAPS at
 * home, lower away — as it is in the fixture matrix, which costs no width and
 * so lets a double gameweek fit both fixtures under one shirt. `dense` tightens
 * it further for exactly that case.
 */
function FdrPill({
  short,
  home,
  fdr,
  dense,
}: {
  short: string;
  home: boolean;
  fdr: number;
  dense?: boolean;
}) {
  return (
    <span
      title={`${short} ${home ? '(H)' : '(A)'} · FDR ${fdr}`}
      className={`fdr-${fdr} min-w-0 truncate rounded font-bold ${
        dense ? 'px-[3px] py-0.5 text-[0.6rem] leading-tight' : 'inline-block px-1 py-0.5 text-[0.65rem]'
      }`}
    >
      {home ? short.toUpperCase() : short.toLowerCase()}
    </span>
  );
}

export default function PlannerPage() {
  const { me } = useMyTeam();
  const { season, currentSeason } = useSeason();

  if (season !== null) return <ArchivedUnavailable title="Team Planner" />;

  if (!me) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <PageHeader title="Team Planner" />
        <Card>
          <p className="text-body">
            Plan your transfers, prices and fixtures weeks ahead. First, tap the{' '}
            <span className="font-bold text-me">👤 Who are you?</span> button in the top bar and pick your team.
          </p>
        </Card>
      </main>
    );
  }

  // Wait for /api/seasons so the plan's storage key is season-correct from the start.
  if (!currentSeason) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <PageHeader title="Team Planner" />
        <LoadingBlock label="Loading…" />
      </main>
    );
  }

  return <PlannerInner entryId={me.entryId} teamName={me.team} season={currentSeason} />;
}

function PlannerInner({ entryId, teamName, season }: { entryId: number; teamName: string; season: string }) {
  const [data, setData] = useState<PlannerData | null>(null);
  const [squadRes, setSquadRes] = useState<SquadResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  // FPL's deadline-maintenance window blocking the fixture feed.
  const [updating, setUpdating] = useState(false);
  // Squad failures are non-fatal: we fall back to a fixtures-only view rather
  // than erroring. Note this is a genuine failure — the expected pre-season
  // "no squad yet" case is a successful reply with preSeason: true.
  const [squadError, setSquadError] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftSquad | null>(null);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [plan, setPlan] = useState<PlannerPlan | null>(null);
  const [activeGw, setActiveGw] = useState<number | null>(null);
  const [rebaseReason, setRebaseReason] = useState<RebaseReason | null>(null);
  const [view, setView] = useState<PlannerView>('pitch');
  /**
   * The player-list modal. `fill` distinguishes the two buying flows: false is
   * a whole transfer (outElement still in the squad, his sale funds the buy),
   * true is completing an earlier sale (outElement already sold, slot open,
   * money already in the bank for that week).
   */
  const [browser, setBrowser] = useState<{ gw: number; outElement: number | null; fill?: boolean } | null>(null);
  /** Element awaiting a substitution partner on the pitch. */
  const [subbing, setSubbing] = useState<number | null>(null);
  const [saved, setSaved] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  /*
   * ---- walkthrough demo mode (see demoPlanner.ts) ----
   *
   * Every other toured page renders a demo payload instead of its real one and
   * that is the whole of it. This page WRITES: the plan autosaves to
   * localStorage and the draft saves on every change. So demo mode here is a
   * sandbox, not an overlay — the demo squad, plan and draft live in their own
   * state, the real ones are neither read from nor written to while a tour
   * runs, and nothing the tour does is persisted. A step that transfers a
   * player out must not be able to reach someone's actual plan.
   */
  const [demo, setDemo] = useState<DemoPlanner | null>(null);
  const [demoPlan, setDemoPlan] = useState<PlannerPlan | null>(null);
  const [demoDraftOrder, setDemoDraftOrder] = useState<number[]>([]);
  /** The demo's own stale-plan banner, in-season only: it needs explaining. */
  const [demoRebase, setDemoRebase] = useState(false);

  const storageKey = `fpl-planner-${entryId}-${season}`;

  // ---- load data + squad (independently) ----
  useEffect(() => {
    let cancelled = false;
    let dataRetry: ReturnType<typeof setTimeout> | undefined;
    let squadRetry: ReturnType<typeof setTimeout> | undefined;
    setError(null);
    setSquadError(null);
    setUpdating(false);
    // The fixture feed is essential — a failure here is fatal to the page.
    const loadData = () => {
      fetch('/api/planner/data')
        .then((r) => r.json())
        .then((d) => {
          if (cancelled) return;
          // FPL's "game is being updated" window: hold the friendly state and
          // re-check until the feed comes back.
          if (d.updating) {
            setUpdating(true);
            dataRetry = setTimeout(loadData, 60_000);
            return;
          }
          if (d.error) throw new Error(d.error);
          setUpdating(false);
          setData(d);
        })
        .catch((e) => !cancelled && setError(e.message));
    };
    loadData();
    // The squad is optional: before the GW1 deadline FPL publishes no picks, and
    // mid-season the endpoint can fail transiently.
    const loadSquad = () => {
      fetch(`/api/planner/squad/${entryId}`)
        .then((r) => r.json())
        .then((s) => {
          if (cancelled) return;
          if (s.error) {
            setSquadError(s.error);
            // Same maintenance window: the fixtures/prices fallback shows
            // meanwhile; keep re-checking so the squad recovers on its own.
            if (s.updating) squadRetry = setTimeout(loadSquad, 60_000);
            return;
          }
          setSquadError(null);
          setSquadRes(s);
        })
        .catch((e) => !cancelled && setSquadError(e.message));
    };
    loadSquad();
    return () => {
      cancelled = true;
      if (dataRetry) clearTimeout(dataRetry);
      if (squadRetry) clearTimeout(squadRetry);
    };
  }, [entryId]);

  const preSeason = squadRes?.preSeason === true;
  // Whether the builder is offered is decided server-side (preview-access.ts).
  // It is released, so this is true for every logged-in entry pre-season; if it
  // were ever gated again, everyone outside the allowlist would fall back to
  // the pre-season fixtures/prices view.
  const draftMode = squadRes?.preSeason === true && squadRes.builderEnabled;

  // ---- pre-season draft: load once, and bin it the moment a real squad lands ----
  useEffect(() => {
    if (!squadRes) return;
    if (squadRes.preSeason === false) {
      // The season has begun: the real squad is the only truth from here.
      clearDraft(entryId, season);
      setDraft(null);
      return;
    }
    if (!squadRes.builderEnabled) return;
    const existing = loadDraft(entryId, season);
    setDraft(existing ?? emptyDraft(entryId, season));
    // Straight into the builder when there's nothing usable saved yet.
    if (!existing || !isComplete(existing)) setBuilderOpen(true);
  }, [squadRes, entryId, season]);

  const playersById = useMemo(() => {
    const m = new Map<number, PlannerData['players'][number]>();
    data?.players.forEach((p) => m.set(p.id, p));
    return m;
  }, [data]);

  /**
   * The planner's base squad, from FPL in-season or from the local draft
   * pre-season. A completed draft is presented at gw 0 — "the squad as it
   * stands before GW1" — so the fold's first week is GW1 itself, which is what
   * you're actually picking. Free transfers start at 0 because GW1 is an
   * unlimited week; accrual then yields the correct 1 FT entering GW2.
   */
  const realSquad: SquadData | null = useMemo(() => {
    if (!squadRes) return null;
    if (squadRes.preSeason === false) return squadRes;
    if (!squadRes.builderEnabled || !data || !draft || !isComplete(draft)) return null;
    const slots = draftToSlots(draft.order, playersById as Map<number, PlannerPlayer>);
    const spend = draftSpend(draft.order, playersById as Map<number, PlannerPlayer>);
    return {
      entryId,
      gw: 0,
      bank: squadRes.budget - spend,
      value: spend,
      activeChip: null,
      chipsUsed: [],
      picks: slots.map((s, i) => ({ ...s, position: i + 1, isCaptain: false, isViceCaptain: false })),
      approximatePrices: false,
      freeTransfers: 0,
    };
  }, [squadRes, data, draft, playersById, entryId]);

  /**
   * The squad, plan and draft the page actually renders. While a tour runs
   * these are the demo's; the real ones sit untouched underneath, which is what
   * lets the run end by simply dropping the demo.
   */
  const squad: SquadData | null = demo ? demo.squad : realSquad;
  const activePlan = demo ? demoPlan : plan;
  const setActivePlan = demo ? setDemoPlan : setPlan;
  const draftOrder = demo ? demoDraftOrder : (draft?.order ?? []);

  // ---- seed / restore the plan once squad+data are in ----
  useEffect(() => {
    // Demo mode brings its own plan, and this effect would both overwrite it
    // and read the real one back out of localStorage.
    if (demo) return;
    if (!data || !realSquad) return;
    const squad = realSquad;
    const baseSquad: SquadSlot[] = squad.picks.map((p) => ({
      element: p.element,
      purchasePrice: p.purchasePrice,
      sellingPrice: p.sellingPrice,
    }));
    const freshHash = squadHash(baseSquad, squad.bank);

    let restored: PlannerPlan | null = null;
    try {
      // One-time migration of plans saved under the old hardcoded season key.
      if (season !== LEGACY_PLAN_SEASON && !localStorage.getItem(storageKey)) {
        const legacyKey = `fpl-planner-${entryId}-${LEGACY_PLAN_SEASON}`;
        const legacy = localStorage.getItem(legacyKey);
        if (legacy) {
          const parsed = JSON.parse(legacy);
          parsed.season = season;
          localStorage.setItem(storageKey, JSON.stringify(parsed));
          localStorage.removeItem(legacyKey);
        }
      }
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        // Only trust a plan that matches this entry/season/shape — a stale or
        // foreign blob under our key must not silently become the plan.
        if (parsed?.version === 1 && parsed.entryId === entryId && parsed.season === season) {
          restored = parsed;
        }
      }
    } catch {
      /* ignore */
    }

    if (restored && restored.baseSquadHash === freshHash && restored.baseGw === squad.gw) {
      setPlan(restored);
      setRebaseReason(null);
    } else if (restored) {
      // A plan exists but its base moved — keep it and flag a rebase. Which
      // base moved decides the wording: a plan built pre-season against the
      // draft (baseGw 0) meeting a real squad is season start, not a transfer.
      setPlan(restored);
      setRebaseReason(
        restored.baseGw === 0 && squad.gw > 0
          ? 'season-started'
          : squad.gw === 0
            ? 'draft-changed'
            : 'squad-changed',
      );
    } else {
      setPlan(freshPlan(entryId, season, squad.gw, freshHash));
      setRebaseReason(null);
    }
    setActiveGw((g) => g ?? squad.gw + 1);
  }, [data, realSquad, demo, entryId, season, storageKey]);

  // ---- autosave (debounced) ----
  useEffect(() => {
    // Nothing a walkthrough does is written down. The Saved ✓ flash still
    // happens, because the step that points at it is describing the real page.
    if (demo) {
      if (!demoPlan) return;
      setSaved(true);
      const t = setTimeout(() => setSaved(false), 1500);
      return () => clearTimeout(t);
    }
    if (!plan) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      localStorage.setItem(storageKey, JSON.stringify({ ...plan, updatedAt: Date.now() }));
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    }, 500);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [plan, demo, demoPlan, storageKey]);

  const baseSquad: SquadSlot[] = useMemo(
    () =>
      squad
        ? squad.picks.map((p) => ({ element: p.element, purchasePrice: p.purchasePrice, sellingPrice: p.sellingPrice }))
        : [],
    [squad],
  );

  /**
   * What was really paid for each player owned today, for the player card. From
   * the real squad, not the plan: a planned buy isn't owned yet. Empty for a
   * pre-season draft, and when FPL gave us nothing exact to work from.
   */
  const purchasePrices = useMemo(
    () =>
      new Map(
        squad && squad.gw > 0 && !squad.approximatePrices
          ? squad.picks.map((p) => [p.element, p.purchasePrice] as const)
          : [],
      ),
    [squad],
  );

  const chipSecondHalfStartGw = getSeasonConfig(season)?.chipSecondHalfStartGw ?? 20;

  const states: GwState[] = useMemo(() => {
    if (!activePlan || !squad || !data) return [];
    return foldPlan(
      {
        squad: baseSquad,
        bank: squad.bank,
        // FPL's count for the coming deadline; the fold infers the weeks after.
        freeTransfers: squad.freeTransfers,
        baseGw: squad.gw,
        // Pre-season the base is the draft at gw 0, so GW1's changes are squad
        // edits before the deadline: free, and not counted as transfers.
        unlimitedGw: squad.gw === 0 ? 1 : undefined,
      },
      activePlan,
      playersById as Map<number, PlannerPlayer>,
      squad.gw + HORIZON,
    );
  }, [activePlan, squad, data, baseSquad, playersById]);

  const activeState = states.find((s) => s.gw === activeGw) ?? null;

  /**
   * Where bank, squad value and free transfers stood entering the week before
   * the one on screen, so each tile can show what the selected week did to it.
   * The week before the first planned one is the squad as it stands today.
   */
  const previousSnapshot: PlanSnapshot | null = useMemo(() => {
    if (!squad) return null;
    const i = states.findIndex((s) => s.gw === activeGw);
    if (i < 0) return null;
    if (i > 0) return snapshotOf(states[i - 1]);
    return {
      bank: squad.bank,
      value: squad.picks.reduce((sum, p) => sum + p.sellingPrice, 0) + squad.bank,
      freeTransfers: squad.freeTransfers,
    };
  }, [states, activeGw, squad]);

  // ---- mutations ----
  const mutateWeek = useCallback(
    (gw: number, fn: (w: PlannerPlan['weeks'][string]) => PlannerPlan['weeks'][string]) => {
      // setActivePlan, so a walkthrough's transfers land in the demo plan and
      // the real one is never touched.
      setActivePlan((prev) => {
        if (!prev) return prev;
        const week = prev.weeks[String(gw)] ?? { transfers: [] };
        return { ...prev, weeks: { ...prev.weeks, [String(gw)]: fn(week) } };
      });
    },
    [setActivePlan],
  );

  const doTransfer = useCallback(
    (gw: number, outEl: number, inEl: number) => {
      mutateWeek(gw, (w) => ({ ...w, transfers: [...w.transfers, { out: outEl, in: inEl }] }));
      setBrowser(null);
    },
    [mutateWeek],
  );

  /**
   * Sell a player without choosing the replacement yet: the money lands in the
   * bank and the slot stays open, so several sales can be stacked up before
   * deciding who the freed budget buys. The plan stays flagged incomplete
   * until every open slot is filled.
   */
  const doRemoval = useCallback(
    (gw: number, outEl: number) => {
      mutateWeek(gw, (w) => ({ ...w, transfers: [...w.transfers, { out: outEl, in: null }] }));
    },
    [mutateWeek],
  );

  /** The gameweek holding the still-open sale of `outEl`, if any. */
  const pendingWeekOf = useCallback(
    (outEl: number): number | null => {
      for (const [g, w] of Object.entries(activePlan?.weeks ?? {})) {
        if (w.transfers.some((t) => t.out === outEl && t.in == null)) return Number(g);
      }
      return null;
    },
    [activePlan],
  );

  /**
   * Complete an open sale: the replacement joins the same week the sale was
   * made in (an FPL week can't end a player short, so the pair must land
   * together). Picking the sold player back cancels the sale instead.
   */
  const fillRemoval = useCallback(
    (outEl: number, inEl: number) => {
      setActivePlan((prev) => {
        if (!prev) return prev;
        for (const [g, w] of Object.entries(prev.weeks)) {
          const i = w.transfers.findIndex((t) => t.out === outEl && t.in == null);
          if (i === -1) continue;
          const transfers =
            inEl === outEl
              ? w.transfers.filter((_, j) => j !== i)
              : w.transfers.map((t, j) => (j === i ? { ...t, in: inEl } : t));
          return { ...prev, weeks: { ...prev.weeks, [g]: { ...w, transfers } } };
        }
        return prev;
      });
      setBrowser(null);
    },
    [setActivePlan],
  );

  const setCaptain = useCallback((gw: number, el: number, role: 'captain' | 'vice') => {
    mutateWeek(gw, (w) => {
      // Captain and vice must be different players: assigning one role clears
      // the same player from the other.
      const other = role === 'captain' ? 'vice' : 'captain';
      const next = { ...w, [role]: el };
      if (next[other] === el) next[other] = undefined;
      return next;
    });
  }, [mutateWeek]);

  const setChip = useCallback((gw: number, chip: string | null) => {
    mutateWeek(gw, (w) => ({ ...w, chip }));
  }, [mutateWeek]);

  const undoTransfer = useCallback(
    (gw: number, index: number) =>
      mutateWeek(gw, (w) => ({ ...w, transfers: w.transfers.filter((_, i) => i !== index) })),
    [mutateWeek],
  );

  const resetGw = useCallback(
    (gw: number) => mutateWeek(gw, () => ({ transfers: [] })),
    [mutateWeek],
  );

  /**
   * Record a substitution as the pair of slot indices being swapped. Indices
   * come from the folded state for this week, which is exactly what the fold
   * replays them against.
   */
  const doSub = useCallback(
    (gw: number, elA: number, elB: number) => {
      const st = states.find((s) => s.gw === gw);
      if (!st) return;
      const order = st.squad.map((s) => s.element);
      const i = order.indexOf(elA);
      const j = order.indexOf(elB);
      if (i === -1 || j === -1) return;
      mutateWeek(gw, (w) => ({ ...w, swaps: [...(w.swaps ?? []), [i, j] as [number, number]] }));
      setSubbing(null);
    },
    [states, mutateWeek],
  );

  const undoSubs = useCallback(
    (gw: number) => mutateWeek(gw, (w) => ({ ...w, swaps: [] })),
    [mutateWeek],
  );

  const rebase = useCallback(() => {
    if (!squad) return;
    setPlan(freshPlan(entryId, season, squad.gw, squadHash(baseSquad, squad.bank)));
    setActiveGw(squad.gw + 1);
    setRebaseReason(null);
  }, [squad, entryId, season, baseSquad]);

  const saveDraftOrder = useCallback(
    (order: number[]) => {
      // A walkthrough's picks belong to the demo draft, and are not saved.
      if (demo) {
        setDemoDraftOrder(order);
        return;
      }
      setDraft((prev) => {
        if (!prev) return prev;
        const next = { ...prev, order, updatedAt: Date.now() };
        saveDraft(next);
        return next;
      });
    },
    [demo],
  );

  // ---- the two walkthroughs (see plannerTour.ts) ---------------------------
  /**
   * Which one is offered depends on what is on screen: the builder pre-season
   * until there are fifteen players, the planner after that. Each carries its
   * own id and version, so finishing one does not silence the other.
   */
  const showingBuilder = Boolean(draftMode && builderOpen && draft);

  const enterDemo = useCallback(async () => {
    if (!data) throw new Error('no planner feed');
    const mod = await import('./demoPlanner');
    const built = mod.buildDemoPlanner(data, entryId, season, preSeason);
    if (!built) throw new Error('could not build a demo squad from this feed');
    // Seeded here rather than in the builder so the demo plan can never trip
    // the rebase banner against its own base squad.
    const base: SquadSlot[] = built.squad.picks.map((p) => ({
      element: p.element,
      purchasePrice: p.purchasePrice,
      sellingPrice: p.sellingPrice,
    }));
    setDemo(built);
    setDemoPlan({ ...built.plan, baseSquadHash: squadHash(base, built.squad.bank) });
    setDemoDraftOrder(built.draftOrder);
    setDemoRebase(!preSeason);
    setActiveGw(built.squad.gw + 1);
    setSubbing(null);
    setView('pitch');
    setBrowser(null);
  }, [data, entryId, season, preSeason]);

  const exitDemo = useCallback(() => {
    setDemo(null);
    setDemoPlan(null);
    setDemoDraftOrder([]);
    setDemoRebase(false);
    setBrowser(null);
    setSubbing(null);
    setView('pitch');
    // Back to the week the real plan opens on, whatever the tour wandered to.
    setActiveGw(realSquad ? realSquad.gw + 1 : null);
  }, [realSquad]);

  const subjects = demo?.subjects;

  /*
   * Whether the Prices view has either of its halves. Both are properties of
   * the feed, not of the season: the Predicted tab is only offered once FPL
   * publishes non-zero price_change_percent values (see PricesView), so a step
   * that taps it has to be gated on it actually being there — a tap step with
   * no anchor is a dead end rather than a skipped step.
   */
  const hasPredictedPrices = useMemo(
    () => Boolean(data?.players.some((p) => p.price_change_percent !== 0)),
    [data],
  );
  const hasPriceChanges = useMemo(
    () => Boolean(data?.players.some((p) => p.cost_change_event !== 0 || p.cost_change_start !== 0)),
    [data],
  );

  // Base-squad element ids, so the Prices view can tint your own players in
  // the my-team teal like every other list on the site. In demo mode this is
  // the demo squad, matching everything else the tour shows.
  const myElements = useMemo(() => new Set((squad?.picks ?? []).map((p) => p.element)), [squad]);

  useTourHost(
    showingBuilder
      ? buildPlannerBuilderTour({
          ready: Boolean(data && draft),
          // Before the first run there is no demo yet, so the script is built
          // against a placeholder and rebuilt the moment enterDemo lands.
          subjects: subjects ?? null,
          completeDraft: () => setDemoDraftOrder(demo?.order ?? []),
          closeCard: () => {
            document
              .querySelector<HTMLButtonElement>('[data-tour="modal-player"] button[aria-label="Close"]')
              ?.click();
          },
          onStart: enterDemo,
          onEnd: exitDemo,
        })
      : buildPlannerTour({
          ready: Boolean(data && (realSquad || demo)),
          preSeason,
          firstGw: (demo?.squad.gw ?? realSquad?.gw ?? 0) + 1,
          subjects: subjects ?? null,
          hasRebase: demoRebase,
          hasPredictedPrices,
          hasPriceChanges,
          onStart: enterDemo,
          onEnd: exitDemo,
        }),
  );

  if (updating && !data) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <PageHeader title="Team Planner" />
        <GameUpdatingBlock />
      </main>
    );
  }
  if (error) {
    return (
      <main className="mx-auto max-w-3xl px-4 py-10">
        <PageHeader title="Team Planner" />
        <ErrorBlock message={error} />
      </main>
    );
  }
  // Fixtures need only the feed; wait solely on that so a slow/missing squad
  // never blocks them.
  if (!data) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-10">
        <PageHeader title="Team Planner" />
        <LoadingBlock label="Loading fixtures…" />
      </main>
    );
  }
  // Pre-season squad builder: pick a GW1 team locally so the planner can be
  // used (and exercised) before FPL publishes anything.
  if (draftMode && builderOpen && draft && squadRes?.preSeason) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-8 pb-16">
        <div className="flex items-start justify-between gap-3">
          <PageHeader title="Squad Builder" subtitle={teamName} />
          <TourButton label="See demo" title="See a guided demo of this page" className="mt-1" />
        </div>
        <SandboxNotice firstGw={squadRes.firstGw} firstDeadline={squadRes.firstDeadline} />
      {demo && (
        <p className="mb-4 rounded-lg border border-accent/40 bg-accent-soft px-3 py-2 text-xs font-semibold text-accent">
          Example data. A made-up squad and a made-up plan, so every part of the planner has
          something to show. Nothing here is saved, and your own comes back when the tour ends.
        </p>
      )}
        <SquadBuilder
          data={data}
          playersById={playersById}
          order={draftOrder}
          budget={squadRes.budget}
          onChange={saveDraftOrder}
          onDone={() => setBuilderOpen(false)}
        />
      </main>
    );
  }

  // Squad couldn't be loaded — a genuine failure (FPL outage, unknown entry).
  // The pitch/transfer view needs a squad; fixtures & prices still work.
  // Pre-season without the builder is the same shape, with different wording.
  if (squadError || (preSeason && !draftMode)) {
    const firstGw = data.events.find((e) => !e.finished) ?? data.events[0];
    const preView: PlannerView = view === 'prices' ? 'prices' : 'fixtures';
    return (
      <main className="mx-auto max-w-4xl px-4 py-8 pb-16">
        <PageHeader title="Team Planner" subtitle={teamName} />
        <Card className="mb-4 border-warning">
          <p className="text-sm text-body">
            {squadError ? (
              <>
                Your squad couldn’t be loaded, so transfer planning is unavailable right now. Here are
                the upcoming fixtures, difficulty ratings and price changes in the meantime.
              </>
            ) : (
              <>
                Transfer planning unlocks once your squad is published. FPL releases it when{' '}
                <span className="font-bold text-me">GW{firstGw?.id}</span> locks
                {firstGw?.deadline_time ? ` (${formatDeadline(firstGw.deadline_time)})` : ''}. Until then,
                here are the upcoming fixtures, difficulty ratings and price changes.
              </>
            )}
          </p>
        </Card>
        <div className="mb-4">
          <ViewToggle view={preView} setView={setView} views={['fixtures', 'prices']} />
        </div>
        {preView === 'fixtures' ? (
          <FixturesView data={data} baseGw={(data.currentGw ?? 1) - 1} />
        ) : (
          <PricesView data={data} />
        )}
      </main>
    );
  }
  if (!squad || !activePlan || !activeState || activeGw == null) {
    return (
      <main className="mx-auto max-w-4xl px-4 py-10">
        <PageHeader title="Team Planner" />
        <LoadingBlock label="Loading your squad…" />
      </main>
    );
  }

  const upcomingGws = data.events.filter((e) => e.id > squad.gw).slice(0, HORIZON);
  // Budget against the week the buy lands in (an open sale can be filled from
  // a later week's pitch, so this isn't always the active gameweek). For a
  // fill, the sale's proceeds are already in that week's bank and the open
  // slot has no selling price, so the sum comes out as just the bank.
  const browserState = browser ? states.find((s) => s.gw === browser.gw) ?? activeState : activeState;
  const outgoingPrice = browser?.outElement != null
    ? browserState.squad.find((s) => s.element === browser.outElement)?.sellingPrice ?? 0
    : 0;
  const maxBrowsePrice = browser?.outElement != null ? browserState.bank + outgoingPrice : Infinity;
  const browsePosition =
    browser?.outElement != null ? playersById.get(browser.outElement)?.element_type : undefined;

  return (
    <main className="mx-auto max-w-4xl px-4 py-8 pb-16">
      <div className="flex items-start justify-between gap-3">
        <PageHeader title="Team Planner" subtitle={teamName} />
        <TourButton label="See demo" title="See a guided demo of this page" className="mt-1" />
      </div>

      {demo && (
        <p className="mb-4 rounded-lg border border-accent/40 bg-accent-soft px-3 py-2 text-xs font-semibold text-accent">
          Example data. A made-up squad and a made-up plan, so every part of the planner has
          something to show. Nothing here is saved, and your own comes back when the tour ends.
        </p>
      )}

      {draftMode && squadRes?.preSeason && (
        <>
          <SandboxNotice firstGw={squadRes.firstGw} firstDeadline={squadRes.firstDeadline} />
          <div className="mb-4">
            <button
              onClick={() => setBuilderOpen(true)}
              className="rounded-md border border-edge px-3 py-1.5 text-sm font-semibold hover:border-accent"
            >
              Edit draft squad
            </button>
          </div>
        </>
      )}

      {squad.approximatePrices && (
        <div className="mb-3">
          <Badge tone="negative">Approximate prices: FPL didn’t return exact buy/sell values</Badge>
        </div>
      )}

      {(demo ? demoRebase : Boolean(rebaseReason)) && (
        <div data-tour="rebase">
          <Card className="mb-4 border-warning">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-warning">
                {REBASE_COPY[demo ? 'squad-changed' : rebaseReason!].message}
              </span>
              <button
                onClick={demo ? () => setDemoRebase(false) : rebase}
                className="rounded-md bg-accent px-3 py-1.5 font-bold text-accent-fg"
              >
                {REBASE_COPY[demo ? 'squad-changed' : rebaseReason!].action}
              </button>
            </div>
          </Card>
        </div>
      )}

      {/* view toggle: Pitch / Fixtures / Prices */}
      <div className="mb-4 flex gap-2">
        <ViewToggle view={view} setView={setView} views={['pitch', 'fixtures', 'prices']} />
        {view === 'pitch' && (
          <button
            onClick={() => setBrowser({ gw: activeGw, outElement: null })}
            data-tour="browse-btn"
            className="ml-auto rounded-md border border-edge px-3 py-1.5 text-sm font-semibold hover:border-accent"
          >
            Browse players
          </button>
        )}
      </div>

      {view === 'pitch' ? (
        <>
          {/*
            Gameweek first, then everything it decides. Bank, squad value and
            free transfers all belong to the selected week, so they read as its
            consequences rather than as fixed facts about the squad.
          */}
          <div className="mb-4">
            <GwBar
              gws={upcomingGws}
              active={activeGw}
              states={states}
              plan={activePlan}
              onChange={(gw) => {
                // A pending sub belongs to the week it was started in.
                setSubbing(null);
                setActiveGw(gw);
              }}
            />
            <p data-tour="deadline" className="mt-1 text-xs text-muted">
              Deadline: {formatDeadline(upcomingGws.find((e) => e.id === activeGw)?.deadline_time)}
            </p>
          </div>

          {/* what the squad looks like entering the selected gameweek */}
          <PlanStats
            state={activeState}
            previous={previousSnapshot}
            previousGw={activeGw - 1 > squad.gw ? activeGw - 1 : null}
          />

          {/* chip selector for the active GW */}
          <ChipBar
            gw={activeGw}
            plan={activePlan}
            chipsUsed={squad.chipsUsed}
            secondHalfStartGw={chipSecondHalfStartGw}
            onSet={(chip) => setChip(activeGw, chip)}
          />

          {/* validation errors */}
          {activeState.errors.length > 0 && (
            <div className="mb-4 rounded-lg border border-negative/40 bg-negative-soft p-3 text-sm text-negative">
              {activeState.errors.map((e, i) => (
                <div key={i}>• {e}</div>
              ))}
            </div>
          )}

          <PitchView
            state={activeState}
            data={data}
            playersById={playersById}
            purchasePrices={purchasePrices}
            subbing={subbing}
            onTransferOut={(el) => setBrowser({ gw: activeGw, outElement: el })}
            onRemove={(el) => doRemoval(activeGw, el)}
            onFillSlot={(outEl) =>
              setBrowser({ gw: pendingWeekOf(outEl) ?? activeGw, outElement: outEl, fill: true })
            }
            onCaptain={(el, role) => setCaptain(activeGw, el, role)}
            onStartSub={setSubbing}
            onCompleteSub={(el) => subbing != null && doSub(activeGw, subbing, el)}
            onCancelSub={() => setSubbing(null)}
          />

          {/* footer: transfer list */}
          <TransferFooter
            state={activeState}
            week={activePlan.weeks[String(activeGw)]}
            playersById={playersById}
            onUndo={(i) => undoTransfer(activeGw, i)}
            onChoose={(outEl) =>
              setBrowser({ gw: pendingWeekOf(outEl) ?? activeGw, outElement: outEl, fill: true })
            }
            onReset={() => resetGw(activeGw)}
            onUndoSubs={() => undoSubs(activeGw)}
            saved={saved}
          />
        </>
      ) : view === 'fixtures' ? (
        <FixturesView data={data} baseGw={squad.gw} />
      ) : (
        <PricesView data={data} myElements={myElements} />
      )}

      {browser && (
        <PlayerBrowser
          data={data}
          owned={browserState.squad.map((s) => s.element)}
          position={browsePosition}
          outElement={browser.outElement}
          maxPrice={maxBrowsePrice}
          onPick={(inEl) => {
            if (browser.outElement == null) return setBrowser(null);
            if (browser.fill) return fillRemoval(browser.outElement, inEl);
            doTransfer(browser.gw, browser.outElement, inEl);
          }}
          onClose={() => setBrowser(null)}
          browseOnly={browser.outElement == null}
          fromGw={activeGw}
          preSeason={preSeason}
        />
      )}
    </main>
  );
}

// =============================================================================
// subcomponents
// =============================================================================

function freshPlan(entryId: number, season: string, baseGw: number, baseSquadHash: string): PlannerPlan {
  return { version: 1, entryId, season, baseGw, baseSquadHash, updatedAt: Date.now(), weeks: {} };
}

function formatDeadline(iso: string | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return d.toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// =============================================================================
// Gameweek bar
// =============================================================================

/**
 * The gameweek selector. Unlike the shared Tabs it is sized by its container
 * rather than by its content: the weeks share the available width equally, and
 * each week's markers (a chip code, the transfer count, a validation warning)
 * sit on a second line inside the button. Planning a Triple Captain therefore
 * makes a button taller, never wider, so the bar keeps fitting the screen
 * however much is planned into it.
 */
function GwBar({
  gws,
  active,
  states,
  plan,
  onChange,
}: {
  gws: PlannerData['events'];
  active: number;
  states: GwState[];
  plan: PlannerPlan;
  onChange: (gw: number) => void;
}) {
  return (
    <div
      data-tour="gw-bar"
      className="grid gap-1 rounded-lg border border-edge bg-surface p-1"
      // Inline rather than a grid-cols-N class: the count shrinks as the season
      // runs out of gameweeks, and Tailwind can't generate a class per count.
      style={{ gridTemplateColumns: `repeat(${Math.max(gws.length, 1)}, minmax(0, 1fr))` }}
    >
      {gws.map((e) => {
        const st = states.find((s) => s.gw === e.id);
        const week = plan.weeks[String(e.id)];
        const count = week?.transfers.length ?? 0;
        const chip = week?.chip ? (CHIP_SHORT[week.chip] ?? week.chip) : null;
        const chipLabel = CHIP_OPTIONS.find((c) => c.id === week?.chip)?.label;
        const errors = st?.errors.length ?? 0;
        const isActive = e.id === active;
        const notes = [
          chipLabel,
          count > 0 ? `${count} transfer${count === 1 ? '' : 's'}` : null,
          errors > 0 ? `${errors} problem${errors === 1 ? '' : 's'}` : null,
        ].filter(Boolean);
        return (
          <button
            key={e.id}
            type="button"
            data-tour={`gw-${e.id}`}
            aria-pressed={isActive}
            onClick={() => onChange(e.id)}
            title={notes.length ? `GW${e.id}: ${notes.join(', ')}` : `GW${e.id}`}
            className={`min-w-0 rounded-md px-1 py-1 text-center transition-colors ${
              isActive ? 'bg-accent text-accent-fg' : 'text-muted hover:bg-raised hover:text-body'
            }`}
          >
            {/*
              A size down on phones: five weeks share a 320px screen, and the
              gameweek number is the one thing here that must never truncate.
            */}
            <span className="block truncate text-xs font-bold leading-tight sm:text-sm">GW{e.id}</span>
            {/*
              Always present, so a week gaining its first marker doesn't nudge
              the whole bar down a few pixels.
            */}
            <span className="mt-0.5 flex h-3.5 items-center justify-center gap-0.5 overflow-hidden">
              {chip && (
                <span className="min-w-0 truncate rounded bg-black/25 px-0.5 text-[0.55rem] font-bold leading-none sm:px-1">
                  {chip}
                </span>
              )}
              {count > 0 && (
                <span className="shrink-0 rounded-full bg-black/25 px-0.5 text-[0.55rem] font-bold leading-none sm:px-1">
                  {count}
                </span>
              )}
              {errors > 0 && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-negative" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

// =============================================================================
// Per-gameweek stat tiles
// =============================================================================

/** The three running totals a gameweek can move, as they stand entering it. */
interface PlanSnapshot {
  bank: number;
  /** Selling value of the fifteen plus whatever is in the bank. */
  value: number;
  freeTransfers: number;
}

function snapshotOf(state: GwState): PlanSnapshot {
  const squadValue = state.squad.reduce((sum, s) => sum + s.sellingPrice, 0);
  return { bank: state.bank, value: squadValue + state.bank, freeTransfers: state.freeTransfers };
}

/**
 * Bank, squad value, free transfers and this week's hit for the selected
 * gameweek. Every figure is folded forward from the real squad through the
 * planned transfers, so stepping through the weeks shows money arriving and
 * being spent rather than one static picture of today.
 *
 * Each tile carries the change from the week before, because the movement is
 * the thing you're planning around and comparing two numbers by flicking
 * between tabs is exactly what a delta saves you from.
 */
function PlanStats({
  state,
  previous,
  previousGw,
}: {
  state: GwState;
  previous: PlanSnapshot | null;
  /** Gameweek the delta compares against; null when it's the current squad. */
  previousGw: number | null;
}) {
  const now = snapshotOf(state);
  const since = previousGw != null ? `since GW${previousGw}` : 'since your current squad';

  return (
    <div data-tour="plan-stats" className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
      <StatTile
        label="Bank"
        value={formatPrice(now.bank)}
        tone={now.bank < 0 ? 'negative' : 'accent'}
        sub={<Delta tenths={previous ? now.bank - previous.bank : 0} since={since} money />}
      />
      <StatTile
        label="Squad value"
        value={formatPrice(now.value)}
        sub={<Delta tenths={previous ? now.value - previous.value : 0} since={since} money />}
      />
      <div data-tour="tile-ft" className="rounded-xl border border-edge bg-surface px-4 py-3">
        <div className="text-xs font-bold uppercase tracking-wide text-muted">Free transfers</div>
        <div className="mt-0.5 flex items-center gap-2">
          {state.unlimited ? (
            // Before the GW1 deadline you're still building a squad, not
            // transferring: changes are free and nothing is banked.
            <span className="text-xl font-extrabold text-accent" title="Squad changes are free until the GW1 deadline">
              Unlimited
            </span>
          ) : (
            <span className="text-xl font-extrabold text-accent">{state.freeTransfers}</span>
          )}
        </div>
        {state.unlimited ? (
          <Delta tenths={0} since={since} />
        ) : (
          <Delta tenths={previous ? state.freeTransfers - previous.freeTransfers : 0} since={since} />
        )}
      </div>
      {/* Wrapped only to carry the anchor: StatTile takes no data attributes. */}
      <div data-tour="tile-hit">
        <StatTile
          label="Points hit"
          value={state.hits ? `-${state.hits}` : '0'}
          tone={state.hits ? 'negative' : 'accent'}
          sub={
            <div className="mt-0.5 h-4 text-[0.65rem] font-semibold text-faint">
              {state.used ? `${state.used} transfer${state.used === 1 ? '' : 's'}` : 'no transfers'}
            </div>
          }
        />
      </div>
    </div>
  );
}

/**
 * The change in a tile's figure from the previous gameweek. Zero renders as an
 * empty line of the same height rather than "+0", so the tiles stay level with
 * each other and the eye only catches the ones that actually moved.
 */
function Delta({ tenths, since, money }: { tenths: number; since: string; money?: boolean }) {
  if (!tenths) return <div className="mt-0.5 h-4" aria-hidden />;
  const up = tenths > 0;
  const magnitude = money ? formatPrice(Math.abs(tenths)) : String(Math.abs(tenths));
  return (
    <div
      className={`mt-0.5 h-4 text-[0.65rem] font-bold ${up ? 'text-positive' : 'text-negative'}`}
      title={`${up ? 'Up' : 'Down'} ${magnitude} ${since}`}
    >
      {up ? '▲' : '▼'} {magnitude}
    </div>
  );
}

/**
 * Chip selector for one planned gameweek. FPL 2025+ chip rules: one of each
 * chip per half-season (halves split at chipSecondHalfStartGw), one chip per
 * gameweek. A chip already played (chipsUsed) or planned in another GW of the
 * same half is disabled with the reason shown.
 */
function ChipBar({
  gw,
  plan,
  chipsUsed,
  secondHalfStartGw,
  onSet,
}: {
  gw: number;
  plan: PlannerPlan;
  chipsUsed: { name: string; event: number }[];
  secondHalfStartGw: number;
  onSet: (chip: string | null) => void;
}) {
  const half = (g: number) => (g < secondHalfStartGw ? 1 : 2);
  const selected = plan.weeks[String(gw)]?.chip ?? null;

  // One row, four equal columns — the buttons carry their own meaning, so the
  // "Chip" label that used to sit alongside them is spent on width instead.
  // Names shorten to their two-letter codes where the row would otherwise wrap.
  return (
    <div data-tour="chip-bar" className="mb-4 flex items-stretch gap-1">
      {CHIP_OPTIONS.map((c) => {
        const usedRow = chipsUsed.find((u) => u.name === c.id && half(u.event) === half(gw));
        const plannedGw = Object.entries(plan.weeks).find(
          ([g, w]) => w.chip === c.id && Number(g) !== gw && half(Number(g)) === half(gw),
        );
        const isSelected = selected === c.id;
        const blocked = !isSelected && (usedRow != null || plannedGw != null);
        const reason = usedRow
          ? `Played GW${usedRow.event}`
          : plannedGw
            ? `Planned GW${plannedGw[0]}`
            : undefined;
        return (
          <button
            key={c.id}
            type="button"
            data-tour={`chip-${c.id}`}
            disabled={blocked}
            onClick={() => onSet(isSelected ? null : c.id)}
            title={
              reason
                ? `${c.label} (${reason})`
                : isSelected
                  ? `Remove ${c.label}`
                  : `Play ${c.label} in GW${gw}`
            }
            className={`min-w-0 flex-1 rounded-md border px-1 py-1 text-xs font-bold ${
              isSelected
                ? 'border-accent bg-accent text-accent-fg'
                : blocked
                  ? 'cursor-not-allowed border-edge text-faint'
                  : 'border-edge text-muted hover:border-accent hover:text-body'
            }`}
          >
            <span className={`block truncate ${blocked ? 'line-through' : ''}`}>
              <span className="sm:hidden">{c.short}</span>
              <span className="hidden sm:inline">{c.label}</span>
            </span>
            {blocked && reason && (
              <span className="block truncate text-[0.55rem] font-semibold">{reason}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function ViewToggle({
  view,
  setView,
  views,
}: {
  view: PlannerView;
  setView: (v: PlannerView) => void;
  views: readonly PlannerView[];
}) {
  return (
    <div data-tour="view-toggle" className="flex rounded-lg border border-edge bg-surface p-1">
      {views.map((v) => (
        <button
          key={v}
          data-tour={`view-${v}`}
          onClick={() => setView(v)}
          className={`rounded-md px-3 py-1 text-sm font-bold ${view === v ? 'bg-accent text-accent-fg' : 'text-muted'}`}
        >
          {VIEW_LABELS[v]}
        </button>
      ))}
    </div>
  );
}

/** A value on the pitch that isn't a fixture — reads against the turf. */
function PitchStat({ value, title }: { value: string; title: string }) {
  return (
    <span
      title={title}
      className="mt-0.5 rounded bg-black/35 px-1 text-[0.6rem] font-bold leading-tight text-white"
    >
      {value}
    </span>
  );
}

// Predicted price-change likelihood for a squad player on the pitch. Pre-season
// and before any transfers land the field is 0 for everyone, so say so rather
// than leaving the line blank and looking like a rendering fault.
function PitchPriceIndicator({ player }: { player: PlannerPlayerRow }) {
  const { direction, label, netTransfers, imminent } = priceChangeOutlook(player);
  const transfers = `${netTransfers > 0 ? '+' : ''}${netTransfers.toLocaleString('en-GB')} net transfers`;

  if (direction === 'none') return <PitchStat value="—" title={`${label} · ${transfers}`} />;

  return (
    <span
      className={`mt-0.5 whitespace-nowrap rounded px-0.5 text-[0.55rem] font-bold leading-tight ${direction === 'rise' ? 'bg-positive-soft text-positive' : 'bg-negative-soft text-negative'} ${imminent ? 'ring-1 ring-current' : ''}`}
      title={`${label} · ${priceMoveTitle(player)} · ${transfers}`}
    >
      {priceMoveText(player)}
    </span>
  );
}

/** The two halves of priceMoveText spelled out, for tooltips. */
function priceMoveTitle(player: PlannerPlayerRow): string {
  const now = `${wholePercent(player.price_change_percent)}% now`;
  return player.price_change_predicted == null
    ? now
    : `${now}, ${wholePercent(player.price_change_predicted)}% predicted by midnight UK`;
}

/**
 * Difficulty of the next few gameweeks as a row of coloured cells, one per
 * gameweek: the FDR digit on its colour, so a run reads at a glance without
 * needing the opponent names that won't fit at this width. A blank gameweek is
 * an explicit dashed cell; a double shows both of its fixtures side by side.
 */
function PitchFdrStrip({ data, team, gw }: { data: PlannerData; team: number; gw: number }) {
  const weeks = upcomingFixtures(data, team, gw, FDR_DETAIL_WEEKS);
  return (
    // Fixed-size cells sized to the widest case (a double, so four cells) and
    // centred rather than stretched, which leaves clear air between one
    // player's run and the next even on a five-man row. Without it a row of
    // full-width strips reads as one continuous ribbon of colour.
    <div className="mt-0.5 flex items-center justify-center gap-[3px] rounded bg-black/35 px-[3px] py-px">
      {weeks.map(({ gw: g, fixtures }) => (
        // One gameweek. A double sits side by side and tighter than the gap
        // between gameweeks, inside the fixture matrix's amber double frame so
        // the grouping still says which week is which.
        <span
          key={g}
          className={`flex gap-px ${
            fixtures.length > 1 ? 'fdr-cell-dgw fdr-cell-dgw--sm px-[3px] py-[1px]' : ''
          }`}
        >
          {fixtures.length === 0 ? (
            <span
              title={`GW${g}: blank`}
              className="grid h-3 w-2.5 place-items-center rounded-[3px] border border-dashed border-white/45 text-[0.5rem] font-bold leading-none text-white/70"
            >
              –
            </span>
          ) : (
            fixtures.map((f, i) => (
              <span
                key={i}
                title={`GW${g}: ${f.short} ${f.home ? '(H)' : '(A)'} · FDR ${f.fdr}`}
                className={`fdr-${f.fdr} grid h-3 w-2.5 place-items-center rounded-[3px] text-[0.5rem] font-bold leading-none`}
              >
                {f.fdr}
              </span>
            ))
          )}
        </span>
      ))}
    </div>
  );
}

/**
 * Key for whichever detail is on show. Sits under the pitch and changes with
 * the selector, so it only ever explains what is actually on screen — the
 * casing and the amber double frame in particular are conventions worth
 * spelling out, and they're the same ones the fixture matrix uses.
 */
function PitchLegend({ detail, gw, nextGw }: { detail: PitchDetail; gw: number; nextGw: number }) {
  const row =
    'flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-edge bg-surface px-3 py-1.5 text-[0.6rem] text-muted';

  if (detail === 'price') {
    return (
      <div className={row}>
        <span className="flex items-center gap-1">
          <span className="rounded bg-positive-soft px-1 font-bold text-positive">▲</span>rising
        </span>
        <span className="flex items-center gap-1">
          <span className="rounded bg-negative-soft px-1 font-bold text-negative">▼</span>falling
        </span>
        <span>% to the next change: now → predicted by midnight UK</span>
        <span className="flex items-center gap-1">
          <span className="rounded px-1 font-bold text-positive ring-1 ring-current">▲</span>change
          expected tonight
        </span>
        <span className="flex items-center gap-1">
          <span className="rounded px-1 font-bold text-faint">—</span>no movement yet
        </span>
      </div>
    );
  }
  if (detail === 'points') {
    return (
      <div className={row}>
        <span>
          {gw === nextGw
            ? `xP is projected points for GW${nextGw}.`
            : `xP is only available for GW${nextGw}, the next gameweek.`}
        </span>
        <ProjectionsCredit />
      </div>
    );
  }
  if (detail === 'form') {
    return <div className={row}>Form is points per game over the last 30 days.</div>;
  }

  return (
    <div className={row}>
      <span className="flex items-center gap-1.5">
        <span className="flex overflow-hidden rounded">
          {[1, 2, 3, 4, 5].map((n) => (
            <span
              key={n}
              className={`fdr-${n} grid h-3.5 w-4 place-items-center text-[0.55rem] font-bold leading-none`}
            >
              {n}
            </span>
          ))}
        </span>
        easy → hard
      </span>
      {detail === 'opponent' ? (
        <span>
          <span className="font-bold text-body">CAPS</span> home ·{' '}
          <span className="font-bold text-body">lower</span> away
        </span>
      ) : (
        <span>next {FDR_DETAIL_WEEKS} gameweeks</span>
      )}
      <span className="flex items-center gap-1.5">
        <span className="fdr-cell-dgw fdr-cell-dgw--sm inline-block h-3.5 w-5" />
        double gameweek
      </span>
      <span className="flex items-center gap-1.5">
        {detail === 'fdr' ? (
          <span className="grid h-3.5 w-3 place-items-center rounded-[3px] border border-dashed border-muted text-[0.5rem] font-bold leading-none">
            –
          </span>
        ) : (
          <span className="font-semibold">blank</span>
        )}
        no fixture
      </span>
    </div>
  );
}

/** Required by FPL Cat wherever its numbers are shown; keep the link followable. */
function ProjectionsCredit() {
  return (
    <span>
      Projections:{' '}
      <a href="https://fplcat.com" target="_blank" rel="noopener" className="underline">
        FPL Cat model
      </a>
    </span>
  );
}

/** The chosen detail for one player, under the name and price. */
function PitchDetailLine({
  player,
  data,
  gw,
  detail,
}: {
  player: PlannerPlayerRow;
  data: PlannerData;
  gw: number;
  detail: PitchDetail;
}) {
  if (detail === 'fdr') return <PitchFdrStrip data={data} team={player.team} gw={gw} />;
  if (detail === 'price') return <PitchPriceIndicator player={player} />;
  if (detail === 'points') {
    // Projections only cover the next gameweek: a later week says so rather
    // than repeating a number that belongs to a different fixture.
    if (gw !== data.nextGw || player.xp == null) {
      return <PitchStat value="—" title={`No projection for GW${gw}`} />;
    }
    return (
      <PitchStat
        value={`${player.xp.toFixed(1)} xP`}
        title={`Projected ${player.xp.toFixed(1)} points in GW${gw}`}
      />
    );
  }
  if (detail === 'form') {
    return (
      <PitchStat
        value={num(player.form).toFixed(1)}
        title={`Form: ${num(player.form).toFixed(1)} points per game over the last 30 days`}
      />
    );
  }

  // A double gameweek keeps both fixtures on one line, in the compact form and
  // inside the same amber frame the fixture matrix puts around a double.
  const fixtures = fixturesForTeam(data, player.team, gw);
  const dgw = fixtures.length > 1;
  return (
    <div className={`mt-0.5 flex justify-center gap-px ${dgw ? 'fdr-cell-dgw px-0.5 py-0.5' : ''}`}>
      {fixtures.length ? (
        fixtures.map((f, i) => <FdrPill key={i} {...f} dense={dgw} />)
      ) : (
        <span className="text-[0.6rem] font-semibold text-white/70 [text-shadow:0_1px_2px_rgba(0,0,0,0.8)]">
          blank
        </span>
      )}
    </div>
  );
}

/**
 * One shirt on the pitch (or on the bench). Shared by the planner pitch and the
 * squad builder so a player looks identical in both — and bench players are
 * drawn exactly like starters, because the detail you're reading (fixtures,
 * price pressure, expected points) is what decides whether they should be one.
 *
 * Fills its parent (w-full) rather than sizing itself: callers wrap it in a
 * SLOT_CLASS container. Sizing here instead would collapse the chip wherever a
 * wrapper is needed — for the bench number badge, or the builder's selection
 * ring — because the percentage would resolve against the wrapper, not the row.
 */
// A fixed share of the row rather than w-1/5, and shrink-0: five slots plus
// their gaps would otherwise overflow and flex would shrink them, making a
// crowded row's slots narrower than a sparse one's. Every slot on every row is
// the same size, filled or empty.
const SLOT_CLASS = 'w-[19%] min-w-0 max-w-24 shrink-0';

/** Suspended, injured or doubtful. `solid` keeps it readable over a shirt. */
function AvailabilityBadge({ player, solid }: { player: PlannerPlayerRow; solid?: boolean }) {
  const tag = availabilityTag(player);
  if (!tag) return null;
  const out = tag.tone === 'negative';
  const colours = solid
    ? out ? 'bg-red-600 text-white' : 'bg-orange-400 text-black'
    : out ? 'bg-negative-soft text-negative' : 'bg-warning/10 text-warning';
  return (
    <span
      title={availability(player).text ?? undefined}
      className={`whitespace-nowrap rounded-sm px-1 py-0.5 text-[0.55rem] font-bold leading-none ${colours}`}
    >
      {tag.label}
    </span>
  );
}

/** Shown on anyone whose next booking brings a ban. */
function BanBadge({ player, data }: { player: PlannerPlayerRow; data: PlannerData }) {
  const risk = banRisk(player, data);
  if (!risk) return null;
  return (
    <span
      title={risk.text}
      className="whitespace-nowrap rounded-sm bg-yellow-400 px-1 py-0.5 text-[0.55rem] font-bold leading-none text-black"
    >
      1 from ban
    </span>
  );
}

function PlayerChip({
  element,
  data,
  playersById,
  gw,
  detail,
  isCaptain,
  isVice,
  onClick,
}: {
  element: number;
  data: PlannerData;
  playersById: Map<number, any>;
  gw: number;
  detail: PitchDetail;
  isCaptain?: boolean;
  isVice?: boolean;
  onClick?: () => void;
}) {
  const p = playersById.get(element) as PlannerPlayerRow | undefined;
  if (!p) return null;
  const teamCode = data.teams.find((t) => t.id === p.team)?.code;
  return (
    <button
      type="button"
      data-tour={`plr-${element}`}
      onClick={onClick}
      className="flex w-full min-w-0 cursor-pointer flex-col items-center rounded-md text-center"
    >
      <div className="relative">
        <ShirtImage
          teamCode={teamCode}
          positionId={p.element_type}
          className="h-12 w-12 object-contain drop-shadow-[0_2px_4px_rgba(0,0,0,0.4)] sm:h-14 sm:w-14"
        />
        {/* Clear of the bench number above, or of the armband below, which only starters wear. */}
        <span
          className={`absolute left-1/2 flex -translate-x-1/2 flex-col items-center gap-px ${isCaptain || isVice ? 'top-0.5' : 'top-3.5'}`}
        >
          <AvailabilityBadge player={p} solid />
          <BanBadge player={p} data={data} />
        </span>
        {isCaptain && (
          <span className="absolute -right-1 bottom-0 flex h-4 w-4 items-center justify-center rounded-full border border-white bg-black text-[0.55rem] font-bold text-white">
            C
          </span>
        )}
        {isVice && (
          <span className="absolute -right-1 bottom-0 flex h-4 w-4 items-center justify-center rounded-full border border-white bg-neutral-500 text-[0.55rem] font-bold text-white">
            V
          </span>
        )}
      </div>
      <span className="w-full truncate rounded px-0.5 text-[0.68rem] font-bold text-white [text-shadow:0_1px_3px_rgba(0,0,0,0.8)]">
        {p.web_name}
      </span>
      <span className="text-[0.6rem] font-semibold text-white/90 [text-shadow:0_1px_2px_rgba(0,0,0,0.8)]">
        {formatPrice(p.now_cost)}
      </span>
      <PitchDetailLine player={p} data={data} gw={gw} detail={detail} />
    </button>
  );
}

/**
 * A slot left open by a sale whose replacement hasn't been picked yet. Same
 * skeleton as EmptySlot so rows stay aligned, but it names the player who left
 * the hole — you're choosing his replacement, and the strikethrough says the
 * money is already banked. Tapping it opens the player list for that position.
 */
function OpenSlot({ type, soldName, onClick }: { type: number; soldName?: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={`Choose the ${POSITION_NAMES[type] ?? 'player'} replacing ${soldName ?? 'the sold player'}`}
      className="flex w-full min-w-0 cursor-pointer flex-col items-center rounded-md text-center"
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-md border-2 border-dashed border-white/45 bg-black/10 sm:h-14 sm:w-14">
        <span className="text-lg font-bold leading-none text-white/70">+</span>
      </div>
      <span className="w-full truncate rounded px-0.5 text-[0.68rem] font-bold text-white/85 [text-shadow:0_1px_3px_rgba(0,0,0,0.8)]">
        {POSITION_NAMES[type] ?? '—'}
      </span>
      <span className="w-full truncate text-[0.6rem] font-semibold text-white/70 line-through [text-shadow:0_1px_2px_rgba(0,0,0,0.8)]">
        {soldName ?? 'sold'}
      </span>
      <div aria-hidden className="mt-0.5 flex justify-center gap-0.5">
        <span className="invisible rounded px-1 py-0.5 text-[0.65rem] font-bold">XXX (H)</span>
      </div>
    </button>
  );
}

/**
 * A position still to fill. Deliberately mirrors PlayerChip's structure line
 * for line — dashed square where the shirt goes, then the name, price and
 * fixture lines reserved but invisible — so an empty slot is exactly the same
 * size and shape as a filled one and rows stay aligned as the squad fills up.
 */
function EmptySlot({ type, onClick }: { type: number; onClick: () => void }) {
  return (
    <button
      type="button"
      data-tour={`builder-empty-${type}`}
      onClick={onClick}
      title={`Add a ${POSITION_NAMES[type]}`}
      className="flex w-full min-w-0 cursor-pointer flex-col items-center rounded-md text-center"
    >
      <div className="flex h-12 w-12 items-center justify-center rounded-md border-2 border-dashed border-white/45 bg-black/10 sm:h-14 sm:w-14">
        <span className="text-lg font-bold leading-none text-white/70">+</span>
      </div>
      <span className="w-full truncate rounded px-0.5 text-[0.68rem] font-bold text-white/85 [text-shadow:0_1px_3px_rgba(0,0,0,0.8)]">
        {POSITION_NAMES[type]}
      </span>
      <span aria-hidden className="invisible text-[0.6rem] font-semibold">
        £0.0m
      </span>
      <div aria-hidden className="mt-0.5 flex justify-center gap-0.5">
        <span className="invisible rounded px-1 py-0.5 text-[0.65rem] font-bold">XXX (H)</span>
      </div>
    </button>
  );
}

function PitchView({
  state,
  data,
  playersById,
  purchasePrices,
  subbing,
  onTransferOut,
  onRemove,
  onFillSlot,
  onCaptain,
  onStartSub,
  onCompleteSub,
  onCancelSub,
}: {
  state: GwState;
  data: PlannerData;
  playersById: Map<number, any>;
  /** Purchase price by element, for players owned today. */
  purchasePrices: Map<number, number>;
  /** Element awaiting a substitution partner, null when not substituting. */
  subbing: number | null;
  onTransferOut: (el: number) => void;
  /** Sell without choosing the replacement yet (leaves an open slot). */
  onRemove: (el: number) => void;
  /** Pick the replacement for an open slot; called with the sold element id. */
  onFillSlot: (outEl: number) => void;
  onCaptain: (el: number, role: 'captain' | 'vice') => void;
  onStartSub: (el: number) => void;
  onCompleteSub: (el: number) => void;
  onCancelSub: () => void;
}) {
  const [sheet, setSheet] = useState<number | null>(null);
  const [detail, setDetail] = usePitchDetail();

  // The squad array is held in FPL lineup order (0-10 start, 11-14 bench), so
  // the split is positional. applyTransfers swaps in place, which keeps that
  // ordering intact across planned weeks. A negative id is an open slot (sold,
  // replacement pending) holding the sold player's position and lineup place.
  const typed = playersById as Map<number, PlannerPlayer>;
  const order = state.squad.map((s) => s.element);
  const starters = startersOf(order);
  const bench = benchOf(order);
  const lineupProblems = lineupErrors(order, typed);
  const typeOf = (el: number) =>
    playersById.get(isVacantSlot(el) ? vacatedElement(el) : el)?.element_type;
  const byType = (t: number) => starters.filter((el) => typeOf(el) === t);

  /** Would swapping these two leave a legal XI? Drives the sub highlighting. */
  const canSwapWith = (el: number, other: number) =>
    swapLineupSlots(order, order.indexOf(el), order.indexOf(other), typed) !== null;
  const legalPartners = (el: number) => order.filter((o) => o !== el && canSwapWith(el, o));

  // While a substitution is pending, a tap picks the partner rather than
  // opening the card — otherwise completing a sub would take three taps.
  // Tapping an open slot goes straight to the player list to fill it.
  const tap = (el: number) => {
    if (subbing == null) {
      if (isVacantSlot(el)) onFillSlot(vacatedElement(el));
      else setSheet(el);
    } else if (el === subbing) {
      onCancelSub();
    } else if (canSwapWith(subbing, el)) {
      onCompleteSub(el);
    }
  };

  const dimmed = (el: number) =>
    subbing != null && el !== subbing && !canSwapWith(subbing, el) ? 'opacity-35' : '';
  const ringed = (el: number) =>
    subbing == null
      ? ''
      : el === subbing
        ? 'rounded-lg ring-2 ring-accent'
        : canSwapWith(subbing, el)
          ? 'rounded-lg ring-2 ring-positive/70'
          : '';

  return (
    <div data-tour="pitch" className="overflow-hidden rounded-xl border-2 border-accent/40">
      <PitchDetailBar detail={detail} onChange={setDetail} />

      {subbing != null && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-edge bg-accent-soft px-3 py-2 text-sm">
          <span className="font-semibold text-accent">
            Pick who swaps with {playersById.get(subbing)?.web_name ?? 'this player'}.
          </span>
          <button onClick={onCancelSub} className="text-xs font-bold text-muted underline">
            Cancel
          </button>
        </div>
      )}
      <PitchSurface>
        {[1, 2, 3, 4].map((type) => {
          const row = byType(type);
          if (row.length === 0) return null;
          return (
            <div key={type} className="relative flex justify-center gap-0.5 py-2">
              {row.map((el) => (
                <div key={el} className={`${SLOT_CLASS} ${ringed(el)} ${dimmed(el)}`}>
                  {isVacantSlot(el) ? (
                    <OpenSlot
                      type={type}
                      soldName={playersById.get(vacatedElement(el))?.web_name}
                      onClick={() => tap(el)}
                    />
                  ) : (
                    <PlayerChip
                      element={el}
                      data={data}
                      playersById={playersById}
                      gw={state.gw}
                      detail={detail}
                      isCaptain={state.captain === el}
                      isVice={state.vice === el}
                      onClick={() => tap(el)}
                    />
                  )}
                </div>
              ))}
            </div>
          );
        })}
      </PitchSurface>

      {/* Bench. The rule strip and the order badges (GK, 1, 2, 3) say what this
          row is, so it carries no caption of its own. */}
      {bench.length > 0 && (
        <div data-tour="pitch-bench" className="border-t-2 border-accent/40 bg-canvas/70 px-2 py-2">
          <div className="flex justify-center gap-0.5">
            {bench.map((el, i) => (
              <div key={el} className={`relative ${SLOT_CLASS} ${ringed(el)} ${dimmed(el)}`}>
                <span className="absolute -top-0.5 left-1 z-10 text-[0.55rem] font-bold text-muted">
                  {i === 0 ? 'GK' : i}
                </span>
                {isVacantSlot(el) ? (
                  <OpenSlot
                    type={typeOf(el) ?? 0}
                    soldName={playersById.get(vacatedElement(el))?.web_name}
                    onClick={() => tap(el)}
                  />
                ) : (
                  <PlayerChip
                    element={el}
                    data={data}
                    playersById={playersById}
                    gw={state.gw}
                    detail={detail}
                    isCaptain={state.captain === el}
                    isVice={state.vice === el}
                    onClick={() => tap(el)}
                  />
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      <PitchLegend detail={detail} gw={state.gw} nextGw={data.nextGw} />

      {lineupProblems.length > 0 && (
        <div className="border-t border-edge bg-warning/10 px-3 py-2 text-xs text-warning">
          {lineupProblems.map((e, i) => (
            <div key={i}>• {e}</div>
          ))}
          <div className="mt-1 text-muted">
            A transfer changed the shape of your XI. Fix the lineup on FPL, or in the squad builder
            pre-season.
          </div>
        </div>
      )}

      {sheet != null && playersById.get(sheet) && (
        <PlayerDetailModal
          player={playersById.get(sheet) as PlannerPlayerRow}
          data={data}
          fromGw={state.gw}
          purchasePrice={purchasePrices.get(sheet)}
          onClose={() => setSheet(null)}
          actions={buildPitchActions({
            element: sheet,
            state,
            playersById,
            hasSubPartner: legalPartners(sheet).length > 0,
            close: () => setSheet(null),
            onTransferOut,
            onRemove,
            onCaptain,
            onStartSub,
          })}
        />
      )}
    </div>
  );
}

/**
 * Actions offered on the planner's player card. Captaincy is a starters-only
 * choice in FPL, and a substitution needs a partner the formation allows, so
 * both carry their reason when unavailable rather than silently missing.
 */
function buildPitchActions({
  element,
  state,
  playersById,
  hasSubPartner,
  close,
  onTransferOut,
  onRemove,
  onCaptain,
  onStartSub,
}: {
  element: number;
  state: GwState;
  playersById: Map<number, any>;
  hasSubPartner: boolean;
  close: () => void;
  onTransferOut: (el: number) => void;
  onRemove: (el: number) => void;
  onCaptain: (el: number, role: 'captain' | 'vice') => void;
  onStartSub: (el: number) => void;
}): PlayerAction[] {
  const order = state.squad.map((s) => s.element);
  const onBench = benchOf(order).includes(element);
  const benchReason = onBench ? 'on the bench' : undefined;
  const run = (fn: () => void) => () => {
    fn();
    close();
  };

  // Ordered as a row now, so the two captaincy buttons sit together and the
  // destructive one is last rather than second.
  return [
    {
      label: onBench ? 'Bring into the XI' : 'Move to the bench',
      short: onBench ? 'Start' : 'Bench',
      icon: onBench ? 'start' : 'bench',
      onClick: run(() => onStartSub(element)),
      disabled: hasSubPartner ? undefined : 'no legal swap',
      tone: 'primary',
    },
    {
      label: state.captain === element ? 'Already captain' : 'Make captain',
      short: 'Captain',
      icon: 'captain',
      onClick: run(() => onCaptain(element, 'captain')),
      disabled: benchReason,
      active: state.captain === element,
    },
    {
      label: state.vice === element ? 'Already vice-captain' : 'Make vice-captain',
      short: 'Vice',
      icon: 'vice',
      onClick: run(() => onCaptain(element, 'vice')),
      disabled: benchReason,
      active: state.vice === element,
    },
    {
      label: 'Transfer out (choose the replacement now)',
      short: 'Transfer',
      icon: 'transfer',
      onClick: run(() => onTransferOut(element)),
      tone: 'danger',
    },
    {
      label: 'Sell now, choose the replacement later',
      short: 'Sell',
      icon: 'remove',
      onClick: run(() => onRemove(element)),
      tone: 'danger',
    },
  ];
}

// =============================================================================
// Pre-season squad builder
// =============================================================================

/**
 * Unmissable, permanent reminder that the draft is a sandbox. Someone who
 * builds a nice-looking squad here could easily believe they've entered a team
 * for the season — they haven't, and the only place that happens is FPL.
 */
function SandboxNotice({ firstGw, firstDeadline }: { firstGw: number; firstDeadline: string | null }) {
  return (
    <div data-tour="sandbox">
    <Card className="mb-4 border-warning">
      <p className="text-sm text-body">
        <span className="font-bold text-warning">Practice squad.</span> This is a sandbox for trying out
        the planner before the season starts. It does <span className="font-bold">not</span> enter a team
        into FPL. Do that at{' '}
        <a
          href="https://fantasy.premierleague.com/my-team"
          target="_blank"
          rel="noreferrer"
          className="font-semibold text-accent underline"
        >
          fantasy.premierleague.com
        </a>
        . Your real squad replaces this draft once GW{firstGw} locks
        {firstDeadline ? ` (${formatDeadline(firstDeadline)})` : ''}.
      </p>
    </Card>
    </div>
  );
}

/**
 * Pick a 15-man squad from £100.0m, then set the starting XI and bench order.
 *
 * Reuses the rules engine rather than reimplementing the rules: validateSquad
 * covers size/quotas/clubs, lineupErrors covers the formation, and maxAffordable
 * stops you spending so much on one pick that the squad can't be completed.
 */
function SquadBuilder({
  data,
  playersById,
  order,
  budget,
  onChange,
  onDone,
}: {
  data: PlannerData;
  playersById: Map<number, any>;
  order: number[];
  budget: number;
  onChange: (order: number[]) => void;
  onDone: () => void;
}) {
  // Which position the "add player" browser is filtering to, null when closed.
  const [adding, setAdding] = useState<number | null>(null);
  /** Player awaiting a swap partner. */
  const [selected, setSelected] = useState<number | null>(null);
  /** Player whose detail card is open. */
  const [detail, setDetail] = useState<number | null>(null);

  const typed = playersById as Map<number, PlannerPlayer>;
  const spend = draftSpend(order, typed);
  const remaining = budget - spend;
  const full = order.length === SQUAD_SIZE;

  const squadProblems = useMemo(
    () => (full ? validateSquad(draftToSlots(order, typed), typed) : []),
    [full, order, typed],
  );
  const lineupProblems = useMemo(() => (full ? lineupErrors(order, typed) : []), [full, order, typed]);
  const ready = full && remaining >= 0 && squadProblems.length === 0 && lineupProblems.length === 0;

  const addPlayer = useCallback(
    (el: number) => {
      const next = [...order, el];
      // Once the fifteenth arrives, arrange a legal XI so the user starts from
      // something valid rather than an arbitrary split they have to repair.
      onChange(next.length === SQUAD_SIZE ? defaultLineup(next, typed) : next);
      setAdding(null);
    },
    [order, onChange, typed],
  );

  const removePlayer = useCallback(
    (el: number) => {
      onChange(order.filter((e) => e !== el));
      setSelected(null);
    },
    [order, onChange],
  );

  // Tap one player then another to swap their slots — the same gesture works
  // for starter/bench swaps and for reordering the bench.
  const tapSlot = useCallback(
    (el: number) => {
      // With a swap pending, a tap picks the partner; otherwise it opens the
      // player's card, which is where remove and swap are offered.
      if (selected == null) {
        setDetail(el);
        return;
      }
      if (selected === el) {
        setSelected(null);
        return;
      }
      const swapped = swapLineupSlots(order, order.indexOf(selected), order.indexOf(el), typed);
      if (swapped) onChange(swapped);
      setSelected(null);
    },
    [selected, order, onChange, typed],
  );

  const hasSwapPartner = useCallback(
    (el: number) =>
      full &&
      order.some(
        (o) => o !== el && swapLineupSlots(order, order.indexOf(el), order.indexOf(o), typed) !== null,
      ),
    [full, order, typed],
  );

  const maxForNext = adding != null ? maxAffordable(order, adding, typed, budget, data.players) : Infinity;

  return (
    <>
      <div data-tour="builder-tiles" className="mb-3 grid grid-cols-2 gap-3">
        <StatTile label="Budget left" value={formatPrice(remaining)} tone={remaining < 0 ? 'negative' : 'accent'} />
        <StatTile label="Players" value={`${order.length}/${SQUAD_SIZE}`} />
      </div>

      <p data-tour="builder-hint" className="mb-3 text-sm text-muted">
        {full
          ? 'Tap two players to swap their places. The top eleven start; the four below are your bench, in substitution order.'
          : 'Tap an empty shirt to pick that position. Max 3 players from any one club.'}
      </p>

      <BuilderPitch
        data={data}
        playersById={playersById}
        order={order}
        full={full}
        selected={selected}
        onTapSlot={tapSlot}
        onTapEmpty={setAdding}
      />

      {selected != null && (
        <p className="mt-3 text-center text-sm text-accent">
          Tap another player to swap places with {playersById.get(selected)?.web_name}, or{' '}
          <button onClick={() => setSelected(null)} className="font-semibold underline">
            cancel
          </button>
          .
        </p>
      )}

      {(squadProblems.length > 0 || lineupProblems.length > 0 || remaining < 0) && (
        <div className="mt-4 rounded-lg border border-negative/40 bg-negative-soft p-3 text-sm text-negative">
          {remaining < 0 && <div>• Over budget by {formatPrice(-remaining)}</div>}
          {[...squadProblems, ...lineupProblems].map((e, i) => (
            <div key={i}>• {e}</div>
          ))}
        </div>
      )}

      <div data-tour="builder-actions" className="mt-4 flex flex-wrap items-center gap-3">
        <button
          onClick={onDone}
          data-tour="builder-done"
          disabled={!ready}
          className={`rounded-md px-4 py-2 font-bold ${
            ready ? 'bg-accent text-accent-fg' : 'cursor-not-allowed border border-edge text-faint'
          }`}
        >
          {ready ? 'Plan with this squad' : `Pick ${SQUAD_SIZE - order.length || 0} more`}
        </button>
        {order.length > 0 && (
          <button onClick={() => onChange([])} className="text-sm text-muted hover:text-negative">
            Clear squad
          </button>
        )}
        {full && (
          <button
            onClick={() => onChange(defaultLineup(order, typed))}
            className="text-sm text-muted hover:text-accent"
          >
            Auto-pick lineup
          </button>
        )}
      </div>

      {detail != null && playersById.get(detail) && (
        <PlayerDetailModal
          player={playersById.get(detail) as PlannerPlayerRow}
          data={data}
          fromGw={1}
          onClose={() => setDetail(null)}
          actions={[
            {
              label: 'Swap places with…',
              short: 'Swap',
              icon: 'swap',
              onClick: () => {
                setSelected(detail);
                setDetail(null);
              },
              disabled: hasSwapPartner(detail)
                ? undefined
                : full
                  ? 'no legal swap'
                  : 'complete the squad first',
              tone: 'primary',
            },
            {
              label: 'Remove from squad',
              short: 'Remove',
              icon: 'remove',
              onClick: () => {
                removePlayer(detail);
                setDetail(null);
              },
              tone: 'danger',
            },
          ]}
        />
      )}

      {adding != null && (
        <PlayerBrowser
          data={data}
          owned={order}
          position={adding}
          outElement={null}
          maxPrice={maxForNext}
          onPick={addPlayer}
          onClose={() => setAdding(null)}
          browseOnly={false}
          title={`Add ${POSITION_NAMES[adding]}`}
          fromGw={1}
          preSeason
        />
      )}
    </>
  );
}

/**
 * Builder pitch: the drafted XI in formation with the bench below, plus dashed
 * placeholders for slots still to fill. Before the squad is complete there's no
 * meaningful starter/bench split, so everyone is shown in position rows.
 */
function BuilderPitch({
  data,
  playersById,
  order,
  full,
  selected,
  onTapSlot,
  onTapEmpty,
}: {
  data: PlannerData;
  playersById: Map<number, any>;
  order: number[];
  full: boolean;
  selected: number | null;
  onTapSlot: (el: number) => void;
  /** Tapping a vacant slot opens the player list filtered to that position. */
  onTapEmpty: (type: number) => void;
}) {
  const [detail, setDetail] = usePitchDetail();
  const typed = playersById as Map<number, PlannerPlayer>;
  const starters = full ? startersOf(order) : order;
  const bench = full ? benchOf(order) : [];
  const byType = (t: number) => starters.filter((el) => playersById.get(el)?.element_type === t);

  // With a swap pending, show which slots it can legally move to.
  const canSwap = (el: number) =>
    selected != null &&
    el !== selected &&
    swapLineupSlots(order, order.indexOf(selected), order.indexOf(el), typed) !== null;
  const ring = (el: number) =>
    selected === el
      ? 'rounded-lg ring-2 ring-accent'
      : canSwap(el)
        ? 'rounded-lg ring-2 ring-positive/70'
        : selected != null
          ? 'opacity-35'
          : '';

  return (
    <div data-tour="builder-pitch" className="overflow-hidden rounded-xl border-2 border-accent/40">
      <PitchDetailBar detail={detail} onChange={setDetail} />
      <PitchSurface>
        {[1, 2, 3, 4].map((type) => {
          const row = byType(type);
          const missing = full ? 0 : POSITION_QUOTAS[type] - row.length;
          if (row.length === 0 && missing === 0) return null;
          return (
            <div key={type} className="relative flex justify-center gap-0.5 py-2">
              {row.map((el) => (
                <div key={el} className={`${SLOT_CLASS} ${ring(el)}`}>
                  <PlayerChip
                    element={el}
                    data={data}
                    playersById={playersById}
                    gw={1}
                    detail={detail}
                    onClick={() => onTapSlot(el)}
                  />
                </div>
              ))}
              {Array.from({ length: Math.max(0, missing) }).map((_, i) => (
                <div key={`empty-${i}`} className={SLOT_CLASS}>
                  <EmptySlot type={type} onClick={() => onTapEmpty(type)} />
                </div>
              ))}
            </div>
          );
        })}
      </PitchSurface>

      {bench.length > 0 && (
        <div data-tour="builder-bench" className="border-t-2 border-accent/40 bg-canvas/70 px-2 py-2">
          <div className="flex justify-center gap-0.5">
            {bench.map((el, i) => (
              <div key={el} className={`relative ${SLOT_CLASS} ${ring(el)}`}>
                <span className="absolute -top-0.5 left-1 z-10 text-[0.55rem] font-bold text-muted">
                  {i === 0 ? 'GK' : i}
                </span>
                <PlayerChip
                  element={el}
                  data={data}
                  playersById={playersById}
                  gw={1}
                  detail={detail}
                  onClick={() => onTapSlot(el)}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      <PitchLegend detail={detail} gw={1} nextGw={data.nextGw} />
    </div>
  );
}

// =============================================================================
// Fixtures — the difficulty matrix (FDR) for all remaining gameweeks.
// Team-centric, so it doesn't depend on the planned squad.
// =============================================================================

const FDR_RANGE_OPTIONS = [
  { key: 'all', label: 'All season' },
  { key: '3', label: 'Next 3' },
  { key: '5', label: 'Next 5' },
] as const;

function FixturesView({ data, baseGw }: { data: PlannerData; baseGw: number }) {
  const [range, setRange] = useState<'all' | '3' | '5'>('all');
  const allGws = useMemo(() => data.events.filter((e) => e.id > baseGw), [data.events, baseGw]);
  const gws = useMemo(
    () => (range === 'all' ? allGws : allGws.slice(0, Number(range))),
    [allGws, range],
  );

  if (allGws.length === 0) {
    return (
      <Card>
        <p className="text-sm text-muted">No upcoming gameweeks to show.</p>
      </Card>
    );
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[0.7rem] text-muted">
          Fixture difficulty. Scroll across. Upper case = home, lower case = away.
        </p>
        <label className="flex items-center gap-1.5 text-sm text-muted">
          Show
          <select
            value={range}
            onChange={(e) => setRange(e.target.value as 'all' | '3' | '5')}
            className="rounded-md border border-edge bg-raised px-2 py-1 text-sm text-body"
          >
            {FDR_RANGE_OPTIONS.map((o) => (
              <option key={o.key} value={o.key}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <FdrMatrix data={data} gws={gws} />
      <FdrLegend />
    </div>
  );
}

function FdrMatrix({ data, gws }: { data: PlannerData; gws: PlannerData['events'] }) {
  const { rows, gwKinds } = useMemo(() => {
    // One pass builds every team's per-gameweek fixtures; column classification
    // and per-team stats are both derived from it.
    const built = data.teams.map((team) => ({
      team,
      cells: gws.map((e) => fixturesForTeam(data, team.id, e.id)),
    }));
    const gwKinds = gws.map((_, i) => classifyGameweek(built.map((b) => b.cells[i].length)));
    const gwActive = gwKinds.map((k) => k.active);
    const rows = built
      .map((b) => ({ ...b, stats: teamFdrStats(b.cells, gwActive) }))
      .sort((a, b) => compareByAttractiveness(a.stats, b.stats));
    return { rows, gwKinds };
  }, [data, gws]);

  return (
    <div data-tour="fdr-matrix" className="overflow-x-auto rounded-xl border border-edge">
      <table className="w-full border-collapse text-[0.65rem]">
        <thead>
          <tr className="bg-surface">
            <th className="sticky left-0 z-10 bg-surface px-2 py-1 text-left font-bold">Team</th>
            {gws.map((e, i) => (
              <th key={e.id} className="px-1 py-1 text-center font-semibold text-muted">
                <span className="flex flex-col items-center gap-0.5 leading-none">
                  <span>{e.id}</span>
                  {gwKinds[i].dgw && <span className="fdr-gwtag fdr-gwtag--dgw">DGW</span>}
                  {gwKinds[i].bgw && <span className="fdr-gwtag fdr-gwtag--bgw">BGW</span>}
                </span>
              </th>
            ))}
            <th
              data-tour="fdr-attr"
              className="px-2 py-1 text-center font-bold"
              title="Attractiveness: average difficulty, improved for double gameweeks and worsened for blanks. Lower is better."
            >
              Attr.
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map(({ team, cells, stats }) => (
            <tr key={team.id} className="border-t border-edge">
              <td className="sticky left-0 z-10 whitespace-nowrap bg-raised px-2 py-0.5 font-bold">
                {team.short_name}
              </td>
              {cells.map((fx, i) => (
                <td key={i} className="px-0.5 py-0.5 text-center">
                  {fx.length ? (
                    <div
                      className={`flex flex-col items-center gap-0.5 ${fx.length >= 2 ? 'fdr-cell-dgw px-0.5 py-0.5' : ''}`}
                    >
                      {fx.map((f, j) => (
                        <span
                          key={j}
                          className={`fdr-${f.fdr} block rounded px-1 py-0.5 font-bold leading-none`}
                        >
                          {f.home ? f.short.toUpperCase() : f.short.toLowerCase()}
                        </span>
                      ))}
                    </div>
                  ) : gwKinds[i].bgw ? (
                    <span className="fdr-bgw-chip">BGW</span>
                  ) : (
                    <span className="text-faint">—</span>
                  )}
                </td>
              ))}
              <td className="px-2 py-0.5 text-center font-bold">
                {stats.score != null ? (
                  <span className="flex flex-col items-center leading-tight">
                    <span>{stats.score.toFixed(1)}</span>
                    <span className="text-[0.55rem] font-semibold text-muted">
                      {stats.games} game{stats.games === 1 ? '' : 's'}
                    </span>
                  </span>
                ) : (
                  '—'
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Compact key for the matrix: the FDR colour scale plus the double/blank
// markers, so the new cell types are legible without a paragraph of prose.
function FdrLegend() {
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[0.65rem] text-muted">
      <span className="flex items-center gap-1.5">
        <span className="font-semibold">FDR</span>
        <span className="flex overflow-hidden rounded">
          {[1, 2, 3, 4, 5].map((n) => (
            <span key={n} className={`fdr-${n} grid h-4 w-6 place-items-center font-bold leading-none`}>
              {n}
            </span>
          ))}
        </span>
        <span>easy → hard</span>
      </span>
      <span className="flex items-center gap-1.5">
        <span className="fdr-cell-dgw inline-block h-4 w-4" />
        <span>Double gameweek</span>
      </span>
      <span className="flex items-center gap-1.5">
        <span className="fdr-bgw-chip">BGW</span>
        <span>Blank gameweek</span>
      </span>
    </div>
  );
}

// =============================================================================
// Prices — two modes:
//  • Predicted: players FPL expects to be nearest the threshold at tonight's
//    update, with progress so far alongside (100 = threshold, sign =
//    direction). OFFERED ONLY once real (non-zero) values exist.
//  • Recent: realized changes already applied (cost_change_event/start).
// Squad-independent.
// =============================================================================

type PriceScope = 'cost_change_event' | 'cost_change_start';
type PlayerRow = PlannerData['players'][number];
const PREDICT_COUNT_OPTIONS = [20, 50] as const;

function PricesView({ data, myElements }: { data: PlannerData; myElements?: Set<number> }) {
  // The Predicted tab only exists when the feed carries real values.
  const hasPredictions = useMemo(
    () => data.players.some((p) => p.price_change_percent !== 0),
    [data.players],
  );
  const [mode, setMode] = useState<'predicted' | 'recent'>(hasPredictions ? 'predicted' : 'recent');

  const teamsById = useMemo(() => {
    const m = new Map<number, PlannerData['teams'][number]>();
    data.teams.forEach((t) => m.set(t.id, t));
    return m;
  }, [data.teams]);

  const effectiveMode = hasPredictions ? mode : 'recent';

  return (
    <div>
      {hasPredictions && (
        <div data-tour="prices-toggle" className="mb-3 flex rounded-lg border border-edge bg-surface p-1">
          {(['predicted', 'recent'] as const).map((m) => (
            <button
              key={m}
              data-tour={`prices-${m}`}
              onClick={() => setMode(m)}
              className={`rounded-md px-3 py-1 text-sm font-bold ${effectiveMode === m ? 'bg-accent text-accent-fg' : 'text-muted'}`}
            >
              {m === 'predicted' ? 'Predicted' : 'Recent'}
            </button>
          ))}
        </div>
      )}
      {effectiveMode === 'predicted' ? (
        <PredictedMovers data={data} teamsById={teamsById} myElements={myElements} />
      ) : (
        <RecentChanges data={data} teamsById={teamsById} myElements={myElements} />
      )}
    </div>
  );
}

function PredictedMovers({
  data,
  teamsById,
  myElements,
}: {
  data: PlannerData;
  teamsById: Map<number, PlannerData['teams'][number]>;
  myElements?: Set<number>;
}) {
  const [count, setCount] = useState<number>(20);

  // Ranked on where FPL expects each player to end the day, since that is what
  // decides tonight's changes.
  const { rises, drops } = useMemo(() => {
    const rises = data.players
      .filter((p) => tonightPercent(p) > 0)
      .sort((a, b) => tonightPercent(b) - tonightPercent(a))
      .slice(0, count);
    const drops = data.players
      .filter((p) => tonightPercent(p) < 0)
      .sort((a, b) => tonightPercent(a) - tonightPercent(b))
      .slice(0, count);
    return { rises, drops };
  }, [data.players, count]);

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-[0.7rem] text-muted">
          Progress to the next price change now, and where FPL predicts it will be at 00:00 UK, when changes
          are applied · 100% = threshold.
        </p>
        <label className="flex items-center gap-1.5 text-sm text-muted">
          Show top
          <select
            value={count}
            onChange={(e) => setCount(Number(e.target.value))}
            className="rounded-md border border-edge bg-raised px-2 py-1 text-sm text-body"
          >
            {PREDICT_COUNT_OPTIONS.map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div data-tour="prices-list" className="grid gap-4 sm:grid-cols-2">
        <PredictedList title="Predicted rises ▲" up players={rises} teamsById={teamsById} myElements={myElements} />
        <PredictedList title="Predicted drops ▼" up={false} players={drops} teamsById={teamsById} myElements={myElements} />
      </div>
    </div>
  );
}

function PredictedList({
  title,
  up,
  players,
  teamsById,
  myElements,
}: {
  title: string;
  up: boolean;
  players: PlayerRow[];
  teamsById: Map<number, PlannerData['teams'][number]>;
  myElements?: Set<number>;
}) {
  return (
    <Card>
      <h3 className={`mb-2 font-bold ${up ? 'text-positive' : 'text-negative'}`}>{title}</h3>
      {players.length === 0 ? (
        <p className="text-sm text-faint">None.</p>
      ) : (
        <div className="flex flex-col divide-y divide-edge">
          <div className="flex justify-end gap-2 pb-1 text-[0.6rem] font-bold uppercase tracking-wide text-muted">
            <span className="w-14 text-right">Now</span>
            <span className="w-14 text-right">Midnight</span>
          </div>
          {players.map((p) => (
            <div key={p.id} className="flex items-center gap-2 py-1.5 text-sm">
              <span className="w-9 shrink-0 text-xs font-semibold text-muted">
                {teamsById.get(p.team)?.short_name ?? '???'}
              </span>
              <span
                className={`flex-1 truncate ${myElements?.has(p.id) ? 'font-bold text-me' : 'font-semibold'}`}
              >
                {p.web_name}
              </span>
              <span className="shrink-0 tabular-nums text-muted">{formatPrice(p.now_cost)}</span>
              <PricePctBadge pct={p.price_change_percent} />
              <PricePctBadge pct={p.price_change_predicted} predicted />
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// A signed price-change-progress %, either as it stands or as FPL predicts it
// for midnight. A prediction at/over 100 is a change expected tonight, so that
// is the one we emphasise.
function PricePctBadge({ pct, predicted }: { pct: number | null; predicted?: boolean }) {
  if (!pct) {
    return (
      <span className="w-14 shrink-0 text-right font-bold tabular-nums text-faint">
        {pct == null ? '—' : '0%'}
      </span>
    );
  }
  const crossing = predicted && Math.abs(pct) >= 100;
  return (
    <span
      className={`w-14 shrink-0 whitespace-nowrap text-right text-xs font-bold leading-5 tabular-nums ${pct > 0 ? 'text-positive' : 'text-negative'} ${crossing ? 'underline decoration-dotted' : ''}`}
      title={crossing ? 'Expected to change at 00:00 UK' : undefined}
    >
      {pct > 0 ? '▲' : '▼'} {wholePercent(pct)}%
    </span>
  );
}

function RecentChanges({
  data,
  teamsById,
  myElements,
}: {
  data: PlannerData;
  teamsById: Map<number, PlannerData['teams'][number]>;
  myElements?: Set<number>;
}) {
  const [scope, setScope] = useState<PriceScope>('cost_change_event');

  const { risers, fallers } = useMemo(() => {
    const net = (p: PlayerRow) => p.transfers_in_event - p.transfers_out_event;
    const risers = data.players
      .filter((p) => p[scope] > 0)
      .sort((a, b) => b[scope] - a[scope] || net(b) - net(a));
    const fallers = data.players
      .filter((p) => p[scope] < 0)
      .sort((a, b) => a[scope] - b[scope] || net(a) - net(b));
    return { risers, fallers };
  }, [data.players, scope]);

  const anyChanges = risers.length > 0 || fallers.length > 0;

  return (
    <div>
      <div className="mb-3 flex rounded-lg border border-edge bg-surface p-1">
        {(['cost_change_event', 'cost_change_start'] as const).map((s) => (
          <button
            key={s}
            onClick={() => setScope(s)}
            className={`rounded-md px-3 py-1 text-sm font-bold ${scope === s ? 'bg-accent text-accent-fg' : 'text-muted'}`}
          >
            {s === 'cost_change_event' ? 'This GW' : 'Season'}
          </button>
        ))}
      </div>
      {!anyChanges ? (
        <div data-tour="prices-empty">
          <Card>
            <p className="text-sm text-muted">
              No price changes {scope === 'cost_change_event' ? 'this gameweek' : 'yet this season'}. Prices
              move once managers start transferring players in and out. This fills in during the season.
            </p>
          </Card>
        </div>
      ) : (
        <div data-tour="prices-list" className="grid gap-4 sm:grid-cols-2">
          <RecentList title="Risers ▲" up players={risers} scope={scope} teamsById={teamsById} myElements={myElements} />
          <RecentList title="Fallers ▼" up={false} players={fallers} scope={scope} teamsById={teamsById} myElements={myElements} />
        </div>
      )}
    </div>
  );
}

function RecentList({
  title,
  up,
  players,
  scope,
  teamsById,
  myElements,
}: {
  title: string;
  up: boolean;
  players: PlayerRow[];
  scope: PriceScope;
  teamsById: Map<number, PlannerData['teams'][number]>;
  myElements?: Set<number>;
}) {
  return (
    <Card>
      <h3 className={`mb-2 font-bold ${up ? 'text-positive' : 'text-negative'}`}>{title}</h3>
      {players.length === 0 ? (
        <p className="text-sm text-faint">None.</p>
      ) : (
        <div className="flex flex-col divide-y divide-edge">
          {players.slice(0, 30).map((p) => {
            const change = p[scope];
            return (
              <div key={p.id} className="flex items-center gap-2 py-1.5 text-sm">
                <span className="w-9 shrink-0 text-xs font-semibold text-muted">
                  {teamsById.get(p.team)?.short_name ?? '???'}
                </span>
                <span
                  className={`flex-1 truncate ${myElements?.has(p.id) ? 'font-bold text-me' : 'font-semibold'}`}
                >
                  {p.web_name}
                </span>
                <span className="shrink-0 tabular-nums text-muted">{formatPrice(p.now_cost)}</span>
                <span
                  className={`w-11 shrink-0 text-right font-bold tabular-nums ${change > 0 ? 'text-positive' : 'text-negative'}`}
                >
                  {change > 0 ? '+' : '−'}
                  {(Math.abs(change) / 10).toFixed(1)}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}

function TransferFooter({
  state,
  week,
  playersById,
  onUndo,
  onChoose,
  onReset,
  onUndoSubs,
  saved,
}: {
  state: GwState;
  week: PlannerWeek | undefined;
  playersById: Map<number, any>;
  onUndo: (index: number) => void;
  /** Open the player list to fill the open slot left by selling this element. */
  onChoose: (outEl: number) => void;
  onReset: () => void;
  onUndoSubs: () => void;
  saved: boolean;
}) {
  const transfers = week?.transfers ?? [];
  const subCount = week?.swaps?.length ?? 0;
  const name = (el: number) => playersById.get(el)?.web_name ?? `#${el}`;
  return (
    // The wrapper carries the anchor so the spotlight frames the whole card.
    <div data-tour="transfer-footer" className="mt-4">
      <Card>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="font-bold">GW{state.gw} changes</h3>
        <span className="flex items-center gap-3 text-sm">
          {saved && <span className="text-positive">Saved ✓</span>}
          {subCount > 0 && (
            <button onClick={onUndoSubs} className="text-muted hover:text-negative">
              Undo subs
            </button>
          )}
          {(transfers.length > 0 || subCount > 0) && (
            <button onClick={onReset} className="text-muted hover:text-negative">
              Reset GW
            </button>
          )}
        </span>
      </div>
      {subCount > 0 && (
        <p className="mb-2 text-sm text-muted">
          {subCount} substitution{subCount === 1 ? '' : 's'}. The lineup carries into later weeks until you
          change it again.
        </p>
      )}
      {transfers.length > 0 && (
        <div className="mb-2 flex flex-col divide-y divide-edge">
          {transfers.map((t, i) => (
            <div key={`${t.out}-${t.in}-${i}`} className="flex items-center gap-2 py-1.5 text-sm">
              <span className="font-semibold text-negative">{name(t.out)}</span>
              <span className="text-faint" aria-hidden>
                →
              </span>
              {t.in != null ? (
                <span className="flex-1 font-semibold text-positive">{name(t.in)}</span>
              ) : (
                <button
                  onClick={() => onChoose(t.out)}
                  title={`Choose the replacement for ${name(t.out)}`}
                  className="flex-1 text-left font-semibold text-accent underline decoration-dotted underline-offset-2"
                >
                  choose replacement…
                </button>
              )}
              <button
                onClick={() => onUndo(i)}
                title={t.in != null ? 'Undo this transfer' : 'Undo this sale'}
                className="rounded border border-edge px-1.5 text-xs text-muted hover:border-negative hover:text-negative"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
      {state.hits > 0 && <Badge tone="negative">Cost: -{state.hits} pts</Badge>}
      <p className="mt-2 text-sm text-muted">
        {state.unlimited ? (
          <>
            {state.used} change{state.used === 1 ? '' : 's'} made. Squad changes before the GW1 deadline are
            free and don’t count towards your season’s transfers. Tap a player on the pitch to swap them out.
          </>
        ) : (
          <>
            Used {state.used} transfer{state.used === 1 ? '' : 's'} · {state.freeTransfers} free entering this GW.
            Tap a player on the pitch to transfer them out.
          </>
        )}
      </p>
      </Card>
    </div>
  );
}

/**
 * Sorts offered in the player list. Every one is highest-first, and each names
 * the column shown beside it so the table always displays what it's sorted on.
 */
const SORTS = {
  points: { label: 'Total points', column: 'Pts', value: (p: PlannerPlayerRow) => p.total_points },
  price: { label: 'Price', column: '£', value: (p: PlannerPlayerRow) => p.now_cost },
  // Price movement is signed, so each figure takes two entries rather than one: sorting
  // it a single way would bury every faller below several hundred risers,
  // which is no use to anyone deciding who to sell before tonight's changes.
  // All four sit under the price in the £ column, so none needs its own.
  priceRise: {
    label: 'Price movement (rising)',
    column: '£',
    value: (p: PlannerPlayerRow) => p.price_change_percent,
  },
  priceFall: {
    label: 'Price movement (falling)',
    column: '£',
    value: (p: PlannerPlayerRow) => -p.price_change_percent,
  },
  tonightRise: { label: 'Predicted tonight (rising)', column: '£', value: tonightPercent },
  tonightFall: {
    label: 'Predicted tonight (falling)',
    column: '£',
    value: (p: PlannerPlayerRow) => -tonightPercent(p),
  },
  form: { label: 'Form', column: 'Form', value: (p: PlannerPlayerRow) => num(p.form) },
  ppg: { label: 'Points per match', column: 'PPM', value: (p: PlannerPlayerRow) => num(p.points_per_game) },
  ownership: {
    label: 'Selected %',
    column: 'Own%',
    value: (p: PlannerPlayerRow) => num(p.selected_by_percent),
  },
  goals: { label: 'Goals', column: 'G', value: (p: PlannerPlayerRow) => p.goals_scored },
  assists: { label: 'Assists', column: 'A', value: (p: PlannerPlayerRow) => p.assists },
  cleanSheets: { label: 'Clean sheets', column: 'CS', value: (p: PlannerPlayerRow) => p.clean_sheets },
  bonus: { label: 'Bonus points', column: 'Bns', value: (p: PlannerPlayerRow) => p.bonus },
  minutes: { label: 'Minutes', column: 'Mins', value: (p: PlannerPlayerRow) => p.minutes },
  xgi: {
    label: 'Expected goal involvements',
    column: 'xGI',
    value: (p: PlannerPlayerRow) => num(p.expected_goal_involvements),
  },
  ict: { label: 'ICT index', column: 'ICT', value: (p: PlannerPlayerRow) => num(p.ict_index) },
  // Unprojected players sort last, below a genuine zero.
  xp: { label: 'Projected points (next GW)', column: 'xP', value: (p: PlannerPlayerRow) => p.xp ?? -1 },
  value: {
    label: 'Value (points per £m)',
    column: 'Pts/£m',
    value: (p: PlannerPlayerRow) => (p.now_cost ? (p.total_points / p.now_cost) * 10 : 0),
  },
} as const;

type SortKey = keyof typeof SORTS;

/** How a sort's own column renders — most are plain integers. */
function sortCell(key: SortKey, p: PlannerPlayerRow): string {
  switch (key) {
    case 'price':
      return formatPrice(p.now_cost);
    case 'ownership':
      return `${p.selected_by_percent}%`;
    case 'xp':
      return p.xp == null ? '—' : p.xp.toFixed(1);
    case 'form':
    case 'ppg':
    case 'xgi':
    case 'ict':
    case 'value':
      return SORTS[key].value(p).toFixed(1);
    default:
      return String(SORTS[key].value(p));
  }
}

/**
 * Max-price options at 0.5m steps, spanning the prices actually present in the
 * feed. Built from the data rather than hardcoded so it still fits when FPL
 * shifts its price range between seasons.
 */
function priceLadder(players: PlannerPlayerRow[]): number[] {
  if (players.length === 0) return [];
  let min = Infinity;
  let max = -Infinity;
  for (const p of players) {
    if (p.now_cost < min) min = p.now_cost;
    if (p.now_cost > max) max = p.now_cost;
  }
  const first = Math.floor(min / 5) * 5;
  const last = Math.ceil(max / 5) * 5;
  const out: number[] = [];
  for (let v = first; v <= last; v += 5) out.push(v);
  return out;
}

/** Price progress now → predicted for midnight, under a price in the list. */
function PriceMove({ player }: { player: PlannerPlayerRow }) {
  const { direction, label } = priceChangeOutlook(player);
  if (direction === 'none') return null;
  return (
    <span
      className={`block whitespace-nowrap text-[0.6rem] font-bold leading-tight tabular-nums ${direction === 'rise' ? 'text-positive' : 'text-negative'}`}
      title={`${label} · ${priceMoveTitle(player)}`}
    >
      {priceMoveText(player)}
    </span>
  );
}

function PlayerBrowser({
  data,
  owned,
  position,
  outElement,
  maxPrice,
  onPick,
  onClose,
  browseOnly,
  title,
  fromGw,
  preSeason,
}: {
  data: PlannerData;
  /** Element ids already in the squad — excluded from the list. */
  owned: number[];
  position: number | undefined;
  /** Player being transferred out (frees up his club slot), null when browsing. */
  outElement: number | null;
  maxPrice: number;
  onPick: (inEl: number) => void;
  onClose: () => void;
  browseOnly: boolean;
  title?: string;
  /** Gameweek the detail card's fixture strip starts from. */
  fromGw: number;
  /** Pre-season every points/form column is 0, so price is the useful sort. */
  preSeason?: boolean;
}) {
  const [q, setQ] = useState('');
  const [pos, setPos] = useState<number | 'all'>(position ?? 'all');
  const [team, setTeam] = useState<number | 'all'>('all');
  const [sort, setSort] = useState<SortKey>(preSeason ? 'price' : 'points');
  // 'affordable' caps at what this pick can actually cost; a number is an
  // explicit ceiling in tenths. Default to affordable when there's a budget to
  // respect, so the first thing shown is the set you can act on.
  const [maxFilter, setMaxFilter] = useState<'affordable' | 'all' | number>(
    browseOnly ? 'all' : 'affordable',
  );
  const [limit, setLimit] = useState(50);
  /** Player whose detail card is open, from tapping a name in the list. */
  const [detail, setDetail] = useState<number | null>(null);

  const affordable = Number.isFinite(maxPrice) ? maxPrice : Infinity;
  const priceOptions = useMemo(() => priceLadder(data.players), [data.players]);
  const cap = maxFilter === 'affordable' ? affordable : maxFilter === 'all' ? Infinity : maxFilter;
  // Price, points and ownership always have a column; anything else you sort on
  // gets one added so the ordering is never on an invisible number.
  const extraColumn = SORTS[sort].column !== '£' && sort !== 'points' && sort !== 'ownership';

  const rows = useMemo(() => {
    const ownedSet = new Set(owned);
    let list = data.players.filter((p) => !ownedSet.has(p.id));
    if (pos !== 'all') list = list.filter((p) => p.element_type === pos);
    if (team !== 'all') list = list.filter((p) => p.team === team);
    if (!browseOnly && position != null) {
      list = list.filter((p) => p.element_type === position);
      // 3-per-club rule: hide players whose club is already full once the
      // outgoing player leaves, instead of surfacing a post-hoc error.
      const clubCounts = new Map<number, number>();
      for (const el of owned) {
        if (el === outElement) continue;
        const t = data.players.find((pl) => pl.id === el)?.team;
        if (t != null) clubCounts.set(t, (clubCounts.get(t) ?? 0) + 1);
      }
      list = list.filter((p) => (clubCounts.get(p.team) ?? 0) < 3);
    }
    // The outgoing player himself is never hidden or priced out: he only
    // appears in the list when filling his own open slot (otherwise he's still
    // owned and excluded), and re-picking him just cancels the sale — a pure
    // undo that always balances, whatever the bank says.
    if (Number.isFinite(cap)) list = list.filter((p) => p.now_cost <= cap || p.id === outElement);
    if (q) list = list.filter((p) => p.web_name.toLowerCase().includes(q.toLowerCase()));
    const value = SORTS[sort].value;
    // Points break ties on every sort, so equal-value rows arrive in a useful
    // order rather than by element id.
    list = [...list].sort((a, b) => value(b) - value(a) || b.total_points - a.total_points);
    return list;
  }, [data.players, owned, pos, team, q, sort, position, cap, browseOnly, outElement]);

  return (
    <Modal
      title={
        title ??
        (browseOnly ? 'Browse players' : `Transfer in ${position != null ? POSITION_NAMES[position] : ''}`)
      }
      onClose={onClose}
      wide
    >
      {!browseOnly && (
        <p data-tour="browser-budget" className="mb-2 text-sm text-muted">
          Budget: {formatPrice(maxPrice)}
        </p>
      )}
      {preSeason && (
        <p className="mb-2 text-xs text-faint">
          Points, form and ownership are all zero until the season starts.
        </p>
      )}
      <div className="mb-3 flex flex-wrap gap-2">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search…"
          className="flex-1 rounded-md border border-edge bg-raised px-2 py-1.5 text-sm"
        />
        {browseOnly && (
          <select value={pos} onChange={(e) => setPos(e.target.value === 'all' ? 'all' : Number(e.target.value))} className="rounded-md border border-edge bg-raised px-2 py-1.5 text-sm">
            <option value="all">All pos</option>
            {[1, 2, 3, 4].map((t) => (
              <option key={t} value={t}>
                {POSITION_NAMES[t]}
              </option>
            ))}
          </select>
        )}
        <select value={team} onChange={(e) => setTeam(e.target.value === 'all' ? 'all' : Number(e.target.value))} className="rounded-md border border-edge bg-raised px-2 py-1.5 text-sm">
          <option value="all">All teams</option>
          {data.teams.map((t) => (
            <option key={t.id} value={t.id}>
              {t.short_name}
            </option>
          ))}
        </select>
        <label className="flex items-center gap-1.5 rounded-md border border-edge bg-raised px-2 py-1.5 text-sm text-muted">
          <span className="shrink-0 text-xs font-semibold uppercase tracking-wide">Max</span>
          <select
            value={String(maxFilter)}
            onChange={(e) => {
              const v = e.target.value;
              setMaxFilter(v === 'affordable' || v === 'all' ? v : Number(v));
              setLimit(50);
            }}
            className="bg-transparent text-sm text-body focus:outline-none"
          >
            {Number.isFinite(affordable) && (
              <option value="affordable">Affordable ({formatPrice(affordable)})</option>
            )}
            <option value="all">Any price</option>
            {priceOptions.map((v) => (
              <option key={v} value={v}>
                {formatPrice(v)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-center gap-1.5 rounded-md border border-edge bg-raised px-2 py-1.5 text-sm text-muted">
          <span className="shrink-0 text-xs font-semibold uppercase tracking-wide">Sort</span>
          <select
            value={sort}
            onChange={(e) => {
              setSort(e.target.value as SortKey);
              setLimit(50);
            }}
            className="bg-transparent text-sm text-body focus:outline-none"
          >
            {(Object.keys(SORTS) as SortKey[]).map((k) => (
              <option key={k} value={k}>
                {SORTS[k].label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {sort === 'xp' && (
        <p className="mb-2 text-xs text-muted">
          <ProjectionsCredit />
        </p>
      )}
      <div className="overflow-x-auto">
        <table data-tour="browser-rows" className="data-table">
          <thead>
            <tr>
              <th className="text-left">Player</th>
              <th className="text-center">£</th>
              <th className="text-center">Pts</th>
              <th className="text-center">Own%</th>
              {/* The column you sorted on, when it isn't already above. */}
              {extraColumn && <th className="text-center">{SORTS[sort].column}</th>}
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, limit).map((p) => {
              // Browsing by price above your budget is allowed; buying isn't.
              // Exception: re-picking the player whose sale opened this slot —
              // that cancels the sale, so it can't be over budget.
              const tooDear = !browseOnly && p.now_cost > affordable && p.id !== outElement;
              return (
                <tr key={p.id} data-tour={`browser-row-${p.id}`}>
                  <td className="whitespace-nowrap font-semibold">
                    <button
                      type="button"
                      onClick={() => setDetail(p.id)}
                      className="text-left underline decoration-dotted underline-offset-2 hover:text-accent"
                    >
                      {p.web_name}
                    </button>{' '}
                    <span className="text-xs text-muted">
                      {data.teams.find((t) => t.id === p.team)?.short_name}
                    </span>
                    {/* Under the name: beside it would push the columns off a phone. */}
                    <span className="mt-0.5 flex gap-1 empty:hidden">
                      <AvailabilityBadge player={p} />
                      <BanBadge player={p} data={data} />
                    </span>
                  </td>
                  <td className={`text-center ${tooDear ? 'text-negative' : ''}`}>
                    {formatPrice(p.now_cost)}
                    <PriceMove player={p} />
                  </td>
                  <td className="text-center">{p.total_points}</td>
                  <td className="text-center">{p.selected_by_percent}</td>
                  {extraColumn && (
                    <td className="text-center font-semibold">{sortCell(sort, p)}</td>
                  )}
                  <td className="text-right">
                    {!browseOnly && (
                      <button
                        onClick={() => onPick(p.id)}
                        data-tour={`browser-in-${p.id}`}
                        disabled={tooDear}
                        title={tooDear ? `Over budget (${formatPrice(affordable)})` : undefined}
                        className={`rounded px-2 py-1 text-xs font-bold ${
                          tooDear
                            ? 'cursor-not-allowed border border-edge text-faint'
                            : 'bg-accent text-accent-fg'
                        }`}
                      >
                        In
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {rows.length === 0 && (
        <p className="py-6 text-center text-sm text-muted">
          No players match these filters. Try raising the max price or clearing the team filter.
        </p>
      )}

      {detail != null && data.players.find((p) => p.id === detail) && (
        <PlayerDetailModal
          player={data.players.find((p) => p.id === detail)!}
          data={data}
          fromGw={fromGw}
          onClose={() => setDetail(null)}
          actions={
            browseOnly
              ? []
              : [
                  {
                    label: 'Transfer in',
                    short: 'Transfer in',
                    icon: 'transfer',
                    onClick: () => onPick(detail),
                    // Re-picking the player whose sale opened this slot cancels
                    // the sale, so the budget can't stand in its way.
                    disabled:
                      detail !== outElement &&
                      (data.players.find((p) => p.id === detail)?.now_cost ?? 0) > affordable
                        ? `over budget (${formatPrice(affordable)})`
                        : undefined,
                    tone: 'primary',
                  },
                ]
          }
        />
      )}
      {rows.length > limit && (
        <button onClick={() => setLimit((l) => l + 50)} className="mt-3 w-full rounded-md border border-edge py-2 text-sm text-muted">
          Show more ({rows.length - limit} more)
        </button>
      )}
    </Modal>
  );
}
