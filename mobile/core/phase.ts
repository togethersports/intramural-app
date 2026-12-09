// Regular season vs playoffs. Pure — unit tested in phase.test.ts.
//
// A season's numbers come in books that are never added together: the
// regular season (what standings, leaders and awards are about) and the
// playoffs. The play-in is its own third book and counts toward neither —
// it's a bracket game (`games.is_playoff` is true for it), so telling it
// apart takes the bracket: it's any game in a play-in slot.

export type StatPhase = "regular" | "playoffs";

/** Where a single game's stats belong. The play-in is not a stats phase —
    nobody's averages include it — but games are still labelled with it. */
export type GamePhase = StatPhase | "playin";

/** Which game belongs where: not a bracket game → regular season; in a
    play-in slot → play-in; any other bracket game → playoffs. */
export function gamePhase(
  game: { is_playoff: boolean; bracket_node_id?: string | null },
  playInSlots: ReadonlySet<string>,
): GamePhase {
  if (!game.is_playoff) return "regular";
  return game.bracket_node_id && playInSlots.has(game.bracket_node_id) ? "playin" : "playoffs";
}

export const PHASES: { value: StatPhase; label: string }[] = [
  { value: "regular", label: "Regular season" },
  { value: "playoffs", label: "Playoffs" },
];

export function phaseLabel(phase: StatPhase): string {
  return phase === "playoffs" ? "Playoffs" : "Regular season";
}

export function phaseOf(game: { is_playoff: boolean }): StatPhase {
  return game.is_playoff ? "playoffs" : "regular";
}

/** Reads a `?phase=` search param. Anything unrecognised is the regular
    season — the default every stat view opens on. */
export function parsePhase(value: string | string[] | undefined | null): StatPhase {
  const v = Array.isArray(value) ? value[0] : value;
  return v === "playoffs" ? "playoffs" : "regular";
}

/** Splits rows that carry their game into regular season, play-in and
    playoffs, keeping order. */
export function splitByPhase<
  T extends { game: { is_playoff: boolean; bracket_node_id?: string | null } },
>(rows: T[], playInSlots: ReadonlySet<string> = new Set()): Record<GamePhase, T[]> {
  const out: Record<GamePhase, T[]> = { regular: [], playin: [], playoffs: [] };
  for (const r of rows) out[gamePhase(r.game, playInSlots)].push(r);
  return out;
}
