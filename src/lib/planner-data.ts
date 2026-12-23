/**
 * Shapes and pure derivations for the planner's data feed (/api/planner/data).
 *
 * Shared by the planner page and the player detail card, so neither owns the
 * other's types. NO 'server-only', NO DOM — imported by client components and
 * the vitest suite.
 */

import type { PlannerPlayer } from './squad-rules';

// =============================================================================
// Feed shapes
// =============================================================================

export interface PlannerTeamRow {
  id: number;
  name: string;
  short_name: string;
  code?: number;
}

export interface PlannerEventRow {
  id: number;
  deadline_time: string;
  finished: boolean;
  is_current: boolean;
  is_next: boolean;
}

export interface PlannerFixtureRow {
  id: number;
  event: number | null;
  team_h: number;
  team_a: number;
  team_h_difficulty: number;
  team_a_difficulty: number;
  kickoff_time: string | null;
}

/** A bootstrap element as the planner feed projects it. */
export type PlannerPlayerRow = PlannerPlayer & {
  first_name: string;
  second_name: string;
  cost_change_event: number;
  cost_change_start: number;
  transfers_in_event: number;
  transfers_out_event: number;
  /** Signed % progress to the next price change (100 = threshold). */
  price_change_percent: number;
  /** Where FPL predicts that % will stand at the next 00:00 UK update; null
   *  when FPL publishes no prediction for the player. */
  price_change_predicted: number | null;
  total_points: number;
  form: string;
  points_per_game: string;
  selected_by_percent: string;
  status: string;
  news: string;
  chance_of_playing_next_round: number | null;
  /** Projected points for `nextGw`; null when no projection is available. */
  xp: number | null;
  minutes: number;
  starts: number;
  goals_scored: number;
  assists: number;
  clean_sheets: number;
  goals_conceded: number;
  penalties_saved: number;
  penalties_missed: number;
  yellow_cards: number;
  red_cards: number;
  saves: number;
  bonus: number;
  bps: number;
  expected_goals: string;
  expected_assists: string;
  expected_goal_involvements: string;
  ict_index: string;
};

export interface PlannerData {
  currentGw: number;
  nextGw: number;
  events: PlannerEventRow[];
  teams: PlannerTeamRow[];
  players: PlannerPlayerRow[];
  fixtures: PlannerFixtureRow[];
}

/** One upcoming fixture from a given team's point of view. */
export interface TeamFixture {
  gw: number | null;
  short: string;
  home: boolean;
  fdr: number;
}

// =============================================================================
// Fixtures
// =============================================================================

export function fixturesForTeam(data: PlannerData, teamId: number, gw: number): TeamFixture[] {
  return data.fixtures
    .filter((f) => f.event === gw && (f.team_h === teamId || f.team_a === teamId))
    .map((f) => {
      const home = f.team_h === teamId;
      const oppId = home ? f.team_a : f.team_h;
      return {
        gw: f.event,
        short: data.teams.find((t) => t.id === oppId)?.short_name ?? '???',
        home,
        fdr: home ? f.team_h_difficulty : f.team_a_difficulty,
      };
    });
}

/**
 * The next `count` gameweeks for a team from `fromGw` inclusive, one entry per
 * gameweek. A blank gameweek yields an entry with no fixture so the strip keeps
 * its columns aligned; a double yields both.
 */
export function upcomingFixtures(
  data: PlannerData,
  teamId: number,
  fromGw: number,
  count: number,
): { gw: number; fixtures: TeamFixture[] }[] {
  return data.events
    .filter((e) => e.id >= fromGw)
    .slice(0, count)
    .map((e) => ({ gw: e.id, fixtures: fixturesForTeam(data, teamId, e.id) }));
}

// =============================================================================
// Price-change outlook
// =============================================================================

export type PriceDirection = 'rise' | 'fall' | 'none';

export interface PriceOutlook {
  direction: PriceDirection;
  /** Absolute progress toward the threshold, as a percentage (100 = at it). */
  progress: number;
  /** Signed % expected at tonight's update (today's figure if unpredicted). */
  tonight: number;
  /** Plain-language likelihood, e.g. 'Very likely'. */
  label: string;
  /** Net transfers this gameweek (in minus out) — what drives the change. */
  netTransfers: number;
  /** True when a change is expected at tonight's update. */
  imminent: boolean;
}

/** Tonight's figure out of FPL's per-update projections (offset 0 = tonight). */
export function predictedPercent(
  projections: { offset: number; projected_percent: string }[] | null | undefined,
): number | null {
  const pct = parseFloat(projections?.find((p) => p.offset === 0)?.projected_percent ?? '');
  return Number.isFinite(pct) ? pct : null;
}

/** Signed % expected at tonight's update, or today's where FPL predicts none. */
export function tonightPercent(player: PlannerPlayerRow): number {
  return player.price_change_predicted ?? player.price_change_percent ?? 0;
}

/**
 * Whole percent, truncated rather than rounded: 99.7% has not reached the
 * threshold, so it must not read as 100%.
 */
export const wholePercent = (pct: number) => Math.trunc(Math.abs(pct));

const signedArrow = (pct: number) => (pct > 0 ? '▲' : pct < 0 ? '▼' : '');

/**
 * Progress now and where FPL predicts it ends the day, e.g. "▲ 85→102%". The
 * second arrow only appears when the prediction is for the other direction.
 */
export function priceMoveText(player: PlannerPlayerRow): string {
  const now = player.price_change_percent || 0;
  const predicted = player.price_change_predicted;
  if (!now && !predicted) return '—';
  const arrow = signedArrow(now || (predicted ?? 0));
  const nowText = `${arrow} ${wholePercent(now)}`;
  if (predicted == null) return `${nowText}%`;
  const turn = now * predicted < 0 ? signedArrow(predicted) : '';
  return `${nowText}→${turn}${wholePercent(predicted)}%`;
}

/**
 * How likely a player's price is to move, from FPL's own price-change fields.
 * `price_change_percent` is progress so far: magnitude is how close a change is
 * (100 = at the threshold), sign is the direction. Changes are only applied at
 * midnight, so the verdict reads FPL's prediction for then, not today's figure.
 *
 * Pre-season, and before any transfers happen, that field is 0 for everyone —
 * hence the 'none' direction rather than a fabricated prediction. Net transfers
 * are reported alongside so the number behind the verdict is visible.
 */
export function priceChangeOutlook(player: PlannerPlayerRow): PriceOutlook {
  const pct = player.price_change_percent || 0;
  const netTransfers = (player.transfers_in_event || 0) - (player.transfers_out_event || 0);
  const progress = Math.abs(pct);
  const tonight = tonightPercent(player);
  const expected = Math.abs(tonight);
  // Direction follows the prediction, so a verdict and its colour agree.
  const lean = tonight || pct;
  const direction: PriceDirection = lean > 0 ? 'rise' : lean < 0 ? 'fall' : 'none';

  let label: string;
  if (direction === 'none') label = 'No movement yet';
  else if (expected >= 100) label = 'Expected tonight';
  else if (expected >= 75) label = 'Very likely';
  else if (expected >= 50) label = 'Possible';
  else if (expected >= 25) label = 'Building';
  else label = 'Unlikely';

  return { direction, progress, tonight, label, netTransfers, imminent: expected >= 100 };
}

/** FPL's decimal-string stats (form, xGI, ICT…) as numbers. */
export function num(value: string | null | undefined): number {
  return parseFloat(value ?? '') || 0;
}

// =============================================================================
// Availability
// =============================================================================

export interface Availability {
  /** null when the player is fully available. */
  tone: 'negative' | 'warning' | null;
  text: string | null;
}

/**
 * Injury/suspension state, from FPL's status code and chance-of-playing. Codes:
 * a available, d doubtful, i injured, s suspended, u unavailable, n on loan.
 */
export function availability(player: PlannerPlayerRow): Availability {
  const chance = player.chance_of_playing_next_round;
  const news = player.news?.trim() || null;

  if (player.status === 'a' && (chance == null || chance === 100)) {
    return { tone: null, text: null };
  }
  const tone: 'negative' | 'warning' =
    player.status === 'a' || (chance != null && chance >= 50) ? 'warning' : 'negative';
  const chanceText = chance != null ? `${chance}% chance of playing` : null;
  return { tone, text: news ?? chanceText ?? 'Availability doubtful' };
}
