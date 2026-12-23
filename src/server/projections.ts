import 'server-only';

/**
 * Projected points for the next gameweek, from FPL Cat's free public feed.
 *
 * FPL's own `ep_next` is not a projection: it repeats the player's 30-day form
 * with no regard to the opponent. FPL Cat's is keyed by FPL element id, so it
 * joins straight on.
 *
 * Terms of use (https://fplcat.com/developers/api.md): poll no more than every
 * 5 to 15 minutes and serve users from our copy, and credit "Projections: FPL
 * Cat model" with a visible link wherever the numbers appear. The free feed is
 * the next gameweek only.
 */

const PROJECTIONS_URL = 'https://fplcat.com/api/v1/projections';
/** Also the wait after a failure, so an outage isn't hammered. */
const POLL_MS = 15 * 60 * 1000;
/** Past this, last-known numbers are dropped rather than passed off as current. */
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** The planner is useful without xP, so a cold start won't wait long for it. */
const TIMEOUT_MS = 4000;

export interface Projections {
  gameweek: number;
  xpById: Map<number, number>;
}

interface ProjectionState {
  data: Projections | null;
  fetchedAt: number;
  attemptedAt: number;
  inFlight: Promise<void> | null;
}

declare global {
  var __fplProjections: ProjectionState | undefined;
}

const state: ProjectionState = (globalThis.__fplProjections ??= {
  data: null,
  fetchedAt: 0,
  attemptedAt: 0,
  inFlight: null,
});

/** Null unless the payload is the shape we expect: this is a third party's feed. */
export function parseProjections(payload: any): Projections | null {
  if (!Number.isInteger(payload?.gameweek) || !Array.isArray(payload.players)) return null;
  const xpById = new Map<number, number>();
  for (const p of payload.players) {
    if (Number.isInteger(p?.id) && Number.isFinite(p.xp)) xpById.set(p.id, p.xp);
  }
  return xpById.size > 0 ? { gameweek: payload.gameweek, xpById } : null;
}

async function refresh(): Promise<void> {
  state.attemptedAt = Date.now();
  try {
    const res = await fetch(PROJECTIONS_URL, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const parsed = parseProjections(await res.json());
    if (!parsed) throw new Error('unexpected payload');
    state.data = parsed;
    state.fetchedAt = Date.now();
  } catch (error: any) {
    console.warn('[Projections] FPL Cat refresh failed:', error.message);
  }
}

/**
 * Projections for `gameweek`, or null when there are none: feed down, or still
 * on another gameweek. Never throws. Only a caller with nothing cached waits.
 */
export async function getProjections(gameweek: number): Promise<Projections | null> {
  if (!state.inFlight && Date.now() - state.attemptedAt >= POLL_MS) {
    state.inFlight = refresh().finally(() => {
      state.inFlight = null;
    });
  }
  if (!state.data && state.inFlight) await state.inFlight;

  const { data } = state;
  if (!data || data.gameweek !== gameweek || Date.now() - state.fetchedAt > MAX_AGE_MS) return null;
  return data;
}
