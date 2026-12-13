import { describe, expect, it } from "vitest";
import {
  canChangeSeriesLength,
  highSeedHosts,
  isSeriesLength,
  seriesLengthFor,
  seriesState,
  seriesSummary,
  winsNeeded,
  withSeriesLength,
  type SeriesGame,
} from "./series";

const H = "high";
const L = "low";

/** A finished game won by `winner`, hosted by `host`. */
const won = (winner: string, host = H): SeriesGame => {
  const away = host === H ? L : H;
  return {
    home_team_id: host,
    away_team_id: away,
    home_score: winner === host ? 30 : 20,
    away_score: winner === host ? 20 : 30,
    status: "final",
  };
};
const pending = (status = "scheduled"): SeriesGame => ({
  home_team_id: H,
  away_team_id: L,
  home_score: 0,
  away_score: 0,
  status,
});

describe("series lengths", () => {
  it("knows the wins each length takes", () => {
    expect([1, 3, 5, 7].map(winsNeeded)).toEqual([1, 2, 3, 4]);
  });

  it("only accepts odd lengths up to 7", () => {
    expect([1, 3, 5, 7].every(isSeriesLength)).toBe(true);
    expect([0, 2, 4, 9].some(isSeriesLength)).toBe(false);
  });
});

describe("seriesLengthFor / withSeriesLength", () => {
  it("defaults every round to best of 1 — how brackets worked before", () => {
    expect(seriesLengthFor(2, { type: "single_elim", seeds: ["a"] })).toBe(1);
    expect(seriesLengthFor(2, null)).toBe(1);
  });

  it("reads a round's length and ignores junk", () => {
    const fmt = { series: { "2": 5, "3": 7, "1": 4 } };
    expect(seriesLengthFor(2, fmt)).toBe(5);
    expect(seriesLengthFor(3, fmt)).toBe(7);
    expect(seriesLengthFor(1, fmt)).toBe(1); // 4 isn't a series length
  });

  it("sets a round without touching seeds or other rounds", () => {
    const fmt = { type: "single_elim", seeds: ["a", "b"], series: { "3": 7 } };
    expect(withSeriesLength(fmt, 2, 5)).toEqual({
      type: "single_elim",
      seeds: ["a", "b"],
      series: { "2": 5, "3": 7 },
    });
  });

  it("stores best of 1 by removing the key, and drops an empty map", () => {
    expect(withSeriesLength({ series: { "2": 5, "3": 7 } }, 2, 1)).toEqual({ series: { "3": 7 } });
    expect(withSeriesLength({ type: "x", series: { "2": 5 } }, 2, 1)).toEqual({ type: "x" });
  });

  it("does not mutate the format it was given", () => {
    const fmt = { series: { "2": 5 } };
    withSeriesLength(fmt, 3, 7);
    expect(fmt).toEqual({ series: { "2": 5 } });
  });
});

describe("home court", () => {
  it("goes 2-2-1-1-1 in a best of 7", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map((n) => highSeedHosts(7, n))).toEqual([
      true, true, false, false, true, false, true,
    ]);
  });

  it("goes 2-2-1 in a best of 5 and 1-1-1 in a best of 3", () => {
    expect([1, 2, 3, 4, 5].map((n) => highSeedHosts(5, n))).toEqual([true, true, false, false, true]);
    expect([1, 2, 3].map((n) => highSeedHosts(3, n))).toEqual([true, false, true]);
  });
});

describe("seriesState", () => {
  it("a best of 1 is decided by its one game, exactly as before", () => {
    const s = seriesState(1, H, L, [won(L)]);
    expect(s.winner).toBe(L);
    expect(s.next).toBeNull();
  });

  it("schedules the next game with the right host when nothing is pending", () => {
    // best of 7, high seed won games 1 and 2 at home → game 3 is at the low seed
    const s = seriesState(7, H, L, [won(H), won(H)]);
    expect(s).toMatchObject({ highWins: 2, lowWins: 0, played: 2, winner: null });
    expect(s.next).toEqual({ number: 3, homeTeamId: L, awayTeamId: H });
  });

  it("does not schedule another game while one is scheduled or live", () => {
    expect(seriesState(7, H, L, [won(H), pending()]).next).toBeNull();
    expect(seriesState(7, H, L, [won(H), pending("live")]).next).toBeNull();
  });

  it("crowns the side that reaches the wins needed, even with leftovers", () => {
    const s = seriesState(5, H, L, [won(L), won(H), won(L, L), won(L, L)]);
    expect(s.winner).toBe(L);
    expect(s.lowWins).toBe(3);
    expect(s.next).toBeNull();
  });

  it("goes the distance: game 7 is at the high seed", () => {
    const g = [won(H), won(H), won(L, L), won(L, L), won(L), won(H, L)];
    const s = seriesState(7, H, L, g);
    expect(s.highWins).toBe(3);
    expect(s.lowWins).toBe(3);
    expect(s.next).toEqual({ number: 7, homeTeamId: H, awayTeamId: L });
  });

  it("ignores abandoned games: they neither count nor block the next game", () => {
    const s = seriesState(3, H, L, [won(H), { ...pending(), status: "abandoned" }]);
    expect(s.played).toBe(1);
    expect(s.hasOpenGame).toBe(false);
    expect(s.next?.number).toBe(2);
  });

  it("counts a forfeit as a win", () => {
    const s = seriesState(3, H, L, [won(H), { ...won(H, L), status: "forfeit" }]);
    expect(s.winner).toBe(H);
  });
});

describe("seriesSummary", () => {
  it("says what the bracket card should say", () => {
    expect(seriesSummary(seriesState(7, H, L, []), "WAR", "HWK")).toBe("Best of 7");
    expect(seriesSummary(seriesState(7, H, L, [won(H), won(L)]), "WAR", "HWK")).toBe("Series tied 1–1");
    expect(seriesSummary(seriesState(7, H, L, [won(L), won(L), won(H, L)]), "WAR", "HWK")).toBe(
      "HWK leads 2–1",
    );
    expect(
      seriesSummary(seriesState(3, H, L, [won(H), won(L, L), won(H)]), "WAR", "HWK"),
    ).toBe("WAR wins 2–1");
    expect(seriesSummary(seriesState(3, H, L, [won(L), won(L, L)]), "WAR", "HWK")).toBe(
      "HWK wins 2–0",
    );
  });
});

describe("canChangeSeriesLength", () => {
  const open = (highWins: number, lowWins: number) => ({
    highWins,
    lowWins,
    decided: false,
    downstreamStarted: false,
  });
  const done = (highWins: number, lowWins: number, downstreamStarted = false) => ({
    highWins,
    lowWins,
    decided: true,
    downstreamStarted,
  });

  it("allows any length before a round starts", () => {
    expect(canChangeSeriesLength(7, [open(0, 0), open(0, 0)])).toEqual({ ok: true });
    expect(canChangeSeriesLength(1, [open(0, 0)])).toEqual({ ok: true });
  });

  it("allows lengthening a series in progress", () => {
    expect(canChangeSeriesLength(7, [open(2, 0)])).toEqual({ ok: true });
  });

  it("refuses a length a team has already won", () => {
    const r = canChangeSeriesLength(3, [open(2, 1)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/already has 2 wins/);
  });

  // Senior S1: both semis played as single games, the final made but not
  // started. Making the semis a best of 3 keeps both games as game 1.
  it("reopens single-game semis as best of 3 led 1-0 while the final hasn't started", () => {
    expect(canChangeSeriesLength(3, [done(1, 0), done(0, 1)])).toEqual({ ok: true });
  });

  it("refuses to reopen once the next round has tipped off", () => {
    const r = canChangeSeriesLength(3, [done(1, 0, true), done(1, 0)]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/next round has already started/);
  });

  it("never reopens a decided championship", () => {
    const r = canChangeSeriesLength(3, [done(1, 0)], { finalRound: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/championship/);
  });

  it("allows lengthening the final before it's decided", () => {
    expect(canChangeSeriesLength(7, [open(1, 1)], { finalRound: true })).toEqual({ ok: true });
  });

  it("can't shorten a decided series to nothing — that's the win rule", () => {
    const r = canChangeSeriesLength(1, [done(2, 0)]);
    expect(r.ok).toBe(false);
  });
});
