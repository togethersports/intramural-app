// Playoff series: best of 1, 3, 5 or 7, set per round. Pure — unit tested in
// series.test.ts.
//
// A bracket slot (bracket_nodes row) can hold several games: every game whose
// bracket_node_id points at it is one game of that slot's series. The slot is
// decided the moment one side reaches the wins it needs; until then, each
// final schedules the next game.
//
// The series length per round lives on the season, in
// playoff_format.series = { "<round>": bestOf }. A round that isn't listed is
// best of 1 — exactly how every bracket behaved before series existed.

export const SERIES_LENGTHS = [1, 3, 5, 7] as const;
export type SeriesLength = (typeof SERIES_LENGTHS)[number];

export function isSeriesLength(n: number): n is SeriesLength {
  return (SERIES_LENGTHS as readonly number[]).includes(n);
}

/** Wins that take a best-of-n: 1, 2, 3, 4. */
export function winsNeeded(bestOf: number): number {
  return Math.floor(bestOf / 2) + 1;
}

/** The series length a round plays, read from the season's playoff_format. */
export function seriesLengthFor(round: number, playoffFormat: unknown): SeriesLength {
  const series = (playoffFormat as { series?: Record<string, unknown> } | null)?.series;
  const n = Number(series?.[String(round)]);
  return isSeriesLength(n) ? n : 1;
}

/** playoff_format with one round's series length changed. Best of 1 is
    stored by removing the key, so the shape stays what it was before. */
export function withSeriesLength(
  playoffFormat: unknown,
  round: number,
  bestOf: SeriesLength,
): Record<string, unknown> {
  const base = { ...((playoffFormat as Record<string, unknown> | null) ?? {}) };
  const series = { ...((base.series as Record<string, number> | undefined) ?? {}) };
  if (bestOf === 1) delete series[String(round)];
  else series[String(round)] = bestOf;
  if (Object.keys(series).length === 0) delete base.series;
  else base.series = series;
  return base;
}

/**
 * Who hosts game `n` (1-based) of a best-of series: the higher seed hosts the
 * extra game. Best of 3 goes 1-1-1, best of 5 goes 2-2-1, best of 7 goes
 * 2-2-1-1-1 — the higher seed has home court in game 1 and in any deciding
 * game.
 */
const HIGH_SEED_HOSTS: Record<SeriesLength, number[]> = {
  1: [1],
  3: [1, 3],
  5: [1, 2, 5],
  7: [1, 2, 5, 7],
};

export function highSeedHosts(bestOf: SeriesLength, gameNumber: number): boolean {
  return HIGH_SEED_HOSTS[bestOf].includes(gameNumber);
}

export interface SeriesGame {
  home_team_id: string;
  away_team_id: string;
  home_score: number;
  away_score: number;
  status: string;
}

export interface SeriesState {
  bestOf: SeriesLength;
  needed: number;
  highWins: number;
  lowWins: number;
  /** Games that went final or forfeit. Abandoned games don't count. */
  played: number;
  winner: string | null;
  /** A game in the slot that hasn't finished — scheduled or live. */
  hasOpenGame: boolean;
  /** The game to schedule next, when the series is undecided and nothing is
      open. Null once decided or while a game is still pending. */
  next: { number: number; homeTeamId: string; awayTeamId: string } | null;
}

const FINISHED = new Set(["final", "forfeit"]);
const OPEN = new Set(["scheduled", "live"]);

function winnerOf(g: SeriesGame): string | null {
  if (g.home_score === g.away_score) return null; // finals can't tie; ignore if one does
  return g.home_score > g.away_score ? g.home_team_id : g.away_team_id;
}

export function seriesState(
  bestOf: SeriesLength,
  highSeed: string,
  lowSeed: string,
  games: SeriesGame[],
): SeriesState {
  const needed = winsNeeded(bestOf);
  let highWins = 0;
  let lowWins = 0;
  let played = 0;
  for (const g of games) {
    if (!FINISHED.has(g.status)) continue;
    played++;
    const w = winnerOf(g);
    if (w === highSeed) highWins++;
    else if (w === lowSeed) lowWins++;
  }
  const winner = highWins >= needed ? highSeed : lowWins >= needed ? lowSeed : null;
  const hasOpenGame = games.some((g) => OPEN.has(g.status));

  let next: SeriesState["next"] = null;
  if (!winner && !hasOpenGame) {
    const number = played + 1;
    const high = highSeedHosts(bestOf, number);
    next = {
      number,
      homeTeamId: high ? highSeed : lowSeed,
      awayTeamId: high ? lowSeed : highSeed,
    };
  }
  return { bestOf, needed, highWins, lowWins, played, winner, hasOpenGame, next };
}

/** "WAR wins 4–2", "HWK leads 2–1", "Series tied 1–1", "Best of 7".
    Names are whatever the caller passes — abbreviations fit a bracket card. */
export function seriesSummary(state: SeriesState, highName: string, lowName: string): string {
  const { highWins: h, lowWins: l } = state;
  // The winner of a decided series always has more wins than the loser.
  if (state.winner) return h > l ? `${highName} wins ${h}–${l}` : `${lowName} wins ${l}–${h}`;
  if (h === 0 && l === 0) return `Best of ${state.bestOf}`;
  if (h === l) return `Series tied ${h}–${l}`;
  return h > l ? `${highName} leads ${h}–${l}` : `${lowName} leads ${l}–${h}`;
}

/** One bracket slot of the round being changed, as it stands right now. */
export interface SlotForChange {
  highWins: number;
  lowWins: number;
  /** The slot already has a winner recorded under the current length. */
  decided: boolean;
  /** The next-round game this slot's winner feeds has tipped off (live or
      finished). Reopening the slot would pull a team out of a game already
      underway. */
  downstreamStarted: boolean;
}

/**
 * Whether a round's length can change to `bestOf`.
 *
 * Lengthening is allowed even after a round's games are played: the games
 * stand as played and count toward the longer series, so a single-game
 * semifinal already won 1–0 becomes a best of 3 led 1–0. What can't happen:
 * - shortening to a length someone has already won (a 2–0 best of 7 to a
 *   best of 3 would crown them retroactively),
 * - reopening a series whose winner has already started the next round,
 * - reopening the championship once it's decided.
 * Returns the reason when it can't, phrased to name the fix.
 */
export function canChangeSeriesLength(
  bestOf: SeriesLength,
  slots: SlotForChange[],
  { finalRound = false }: { finalRound?: boolean } = {},
): { ok: true } | { ok: false; reason: string } {
  const needed = winsNeeded(bestOf);
  const most = Math.max(0, ...slots.map((s) => Math.max(s.highWins, s.lowWins)));
  if (most >= needed) {
    return {
      ok: false,
      reason: `A team in this round already has ${most} win${most === 1 ? "" : "s"}, so best of ${bestOf} would end its series on the spot. Pick a longer series.`,
    };
  }
  // From here every slot is undecided under the new length; a slot decided
  // under the old one would reopen.
  const reopening = slots.filter((s) => s.decided);
  if (finalRound && reopening.length > 0) {
    return {
      ok: false,
      reason: "The championship is already decided, so its length is locked.",
    };
  }
  if (reopening.some((s) => s.downstreamStarted)) {
    return {
      ok: false,
      reason:
        "The next round has already started, so this round's series can't be reopened. Change it before the next round tips off.",
    };
  }
  return { ok: true };
}
