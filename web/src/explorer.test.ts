import { describe, expect, it } from "vitest";
import { modelFor, modelIndex } from "./Explorer";
import type { Model } from "./api";

const link = (id: string, level: number, parent_id: string | null) => ({ id, level, parent_id, name: id }) as never;
const model = (id: string, links: ReturnType<typeof link>[]) => ({ id, name: id, links }) as unknown as Model;

describe("switching chains", () => {
  const market = model("market", [link("mk-energy", 1, null), link("mi-oil", 2, "mk-energy")]);
  const ai = model("ai", [link("p-compute", 1, null), link("s-chips", 2, "p-compute")]);

  it("draws the previous model while loading only when it is the same chain", () => {
    expect(modelFor("ai", undefined, market)).toBeUndefined(); // the blank-screen bug: market's segments under /chain/ai
    expect(modelFor("market", undefined, market)).toBe(market);
    expect(modelFor("ai", ai, market)).toBe(ai);
  });

  it("finds no pillar, rather than crashing, for a segment from another chain", () => {
    const ix = modelIndex(ai);
    expect(ix.pillarOf("s-chips")?.id).toBe("p-compute");
    expect(ix.pillarOf("mi-oil")).toBeUndefined();
    expect(ix.color("mi-oil")).toBe(ix.color("p-compute"));
  });
});
