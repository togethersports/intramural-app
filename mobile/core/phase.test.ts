import { describe, expect, it } from "vitest";
import { gamePhase, parsePhase, phaseLabel, phaseOf, splitByPhase } from "./phase";
import { playInSlotIds } from "./bracket";

describe("phaseOf", () => {
  it("puts play-in and playoff games in the postseason book", () => {
    expect(phaseOf({ is_playoff: true })).toBe("playoffs");
    expect(phaseOf({ is_playoff: false })).toBe("regular");
  });
});

describe("parsePhase", () => {
  it("reads the search param", () => {
    expect(parsePhase("playoffs")).toBe("playoffs");
    expect(parsePhase("regular")).toBe("regular");
  });

  it("defaults anything else to the regular season", () => {
    expect(parsePhase(undefined)).toBe("regular");
    expect(parsePhase(null)).toBe("regular");
    expect(parsePhase("")).toBe("regular");
    expect(parsePhase("PLAYOFFS")).toBe("regular");
    expect(parsePhase("garbage")).toBe("regular");
  });

  it("takes the first value of a repeated param", () => {
    expect(parsePhase(["playoffs", "regular"])).toBe("playoffs");
  });
});

describe("gamePhase", () => {
  const playIn = new Set(["pi"]);

  it("keeps the play-in out of both the regular season and the playoffs", () => {
    expect(gamePhase({ is_playoff: false, bracket_node_id: null }, playIn)).toBe("regular");
    expect(gamePhase({ is_playoff: true, bracket_node_id: "pi" }, playIn)).toBe("playin");
    expect(gamePhase({ is_playoff: true, bracket_node_id: "semi" }, playIn)).toBe("playoffs");
  });

  it("treats every bracket game as playoffs when there is no play-in", () => {
    expect(gamePhase({ is_playoff: true, bracket_node_id: "pi" }, new Set())).toBe("playoffs");
  });
});

describe("playInSlotIds", () => {
  it("is round 1 of a bracket with a play-in", () => {
    // Senior S1: one play-in, two semis, a final
    const nodes = [
      { id: "pi", round: 1 },
      { id: "s1", round: 2 },
      { id: "s2", round: 2 },
      { id: "f", round: 3 },
    ];
    expect([...playInSlotIds(nodes)]).toEqual(["pi"]);
  });

  it("is empty for a full bracket — its round 1 is real playoffs", () => {
    const nodes = [
      { id: "a", round: 1 },
      { id: "b", round: 1 },
      { id: "f", round: 2 },
    ];
    expect(playInSlotIds(nodes).size).toBe(0);
  });
});

describe("splitByPhase", () => {
  it("splits rows into three books and keeps their order", () => {
    const rows = [
      { id: 1, game: { is_playoff: false, bracket_node_id: null } },
      { id: 2, game: { is_playoff: true, bracket_node_id: "pi" } },
      { id: 3, game: { is_playoff: true, bracket_node_id: "semi" } },
      { id: 4, game: { is_playoff: false, bracket_node_id: null } },
    ];
    const { regular, playin, playoffs } = splitByPhase(rows, new Set(["pi"]));
    expect(regular.map((r) => r.id)).toEqual([1, 4]);
    expect(playin.map((r) => r.id)).toEqual([2]);
    expect(playoffs.map((r) => r.id)).toEqual([3]);
  });

  it("without play-in slots, every bracket game is playoffs", () => {
    const { playin, playoffs } = splitByPhase([{ game: { is_playoff: true, bracket_node_id: "x" } }]);
    expect(playin).toHaveLength(0);
    expect(playoffs).toHaveLength(1);
  });

  it("returns empty books for no rows", () => {
    expect(splitByPhase([])).toEqual({ regular: [], playin: [], playoffs: [] });
  });
});

describe("phaseLabel", () => {
  it("names each book", () => {
    expect(phaseLabel("regular")).toBe("Regular season");
    expect(phaseLabel("playoffs")).toBe("Playoffs");
  });
});
