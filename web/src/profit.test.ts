import { describe, expect, it } from "vitest";
import type { Flow, ModelLink } from "./api";
import { graph } from "./flows";
import { bars, judge, lasting, profitUrl, RULE, rows, ruleOf, unlisted, type Pools, type Stage } from "./profit";

const stage = (profit: (number | null)[], margin: (number | null)[], suppliers: number, x: Partial<Stage> = {}): Stage => ({
  revenue: profit.map(() => 100), profit, margin, coverage: profit.map(() => 1), hhi: profit.map(() => 1 / suppliers), top_share: profit.map(() => 0.5),
  companies: 5, with_revenue: 5, with_profit: 5, pretax_usd: 0, split_usd: 0, top: [], ...x,
});
const pools = (stages: Record<string, Stage>): Pools => ({ id: "m", periods: ["2023", "2024", "LTM Q3'25"], sample: false, stages });
const links = (...ids: string[]) => ids.map((id) => ({ id, name: id.toUpperCase(), level: 1, parent_id: null, pool_usd: 1 }) as ModelLink);

describe("profit shares", () => {
  it("are taken of the profits, with losses left out", () => {
    const r = rows(pools({ a: stage([50, 60, 75], [0.5, 0.6, 0.7], 2), b: stage([50, 40, 25], [0.5, 0.4, 0.2], 9), c: stage([-10, -10, -40], [-0.1, -0.1, -0.4], 3) }), links("a", "b", "c"));
    expect(r.map((x) => x.share)).toEqual([0.75, 0.25, null]);
    expect(r.map((x) => x.change)).toEqual([0.25, -0.25, 0]);
  });
  it("change from the first period that covers most of today's segment", () => {
    const r = rows(pools({ a: stage([1, 50, 50], [0.1, 0.5, 0.5], 2, { coverage: [0.3, 1, 1] }), b: stage([50, 150, 50], [0.5, 0.5, 0.5], 2) }), links("a", "b"));
    expect(r[0].from).toBe(1);
    expect(r[0].change).toBeCloseTo(0.25);
    const only = rows(pools({ a: stage([1, 1, 50], [0.1, 0.1, 0.5], 2, { coverage: [0, 0.2, 1] }) }), links("a"));
    expect(only[0].change).toBeNull();
  });
});

describe("bottlenecks", () => {
  const p = pools({
    a: stage([10, 40, 50], [0.1, 0.4, 0.5], 1.5), // few suppliers, high margin, not always
    b: stage([10, 10, 10], [0.4, 0.4, 0.4], 8), // high margin, many suppliers
    c: stage([2, 2, 2], [0.1, 0.1, 0.1], 2), // few suppliers, thin margin
    d: stage([5, 5, 5], [0.6, 0.6, 0.6], 1.2, { with_revenue: 2 }), // only two listed
    e: stage([5, 5, 5], [0.1, 0.1, 0.1], 9),
  });
  const flow = (from: string, to: string): Flow => ({ from, to, kind: "supply", what: "x", via: [], note: null });
  const ls = links("a", "b", "c", "d", "e");
  const g = graph({ links: ls, flows: [flow("a", "b"), flow("b", "c"), { ...flow("a", "e"), kind: "enable" }] }, 1);
  it("need both few suppliers and a margin above the chain's typical one", () => {
    const j = judge(p, ls, g);
    expect(j.map((x) => [x.id, x.verdict])).toEqual([["a", "bottleneck"], ["d", "few"], ["b", "no"], ["e", "no"], ["c", "no"]]);
    expect(j[0]).toMatchObject({ held: 1, of: 3, buyers: 1, downstream: 2, optional: false });
    expect(lasting(j[0])).toBe("recent");
  });
  it("follow the rule, with a floor under what counts as high", () => {
    expect(judge(p, ls, g, { suppliers: 9, gap: 0 }).filter((x) => x.verdict === "bottleneck").map((x) => x.id)).toEqual(["a", "b"]);
    expect(bars([stage([1], [0.02], 2)], 1, RULE)).toEqual([0.15]);
  });
  it("are not called lasting on one or two periods", () => {
    expect(lasting({ held: 2, of: 2 })).toBe("unknown");
    expect(lasting({ held: 4, of: 5 })).toBe("lasting");
  });
});

it("collects unlisted leaders from the parts of a segment", () => {
  const l = (id: string, parent_id: string | null, others: string[]) => ({ id, parent_id, others });
  const all = [l("a", null, []), l("b", "a", ["SK hynix"]), l("c", "b", ["Samsung", "SK hynix"]), l("d", null, ["Bosch"])];
  expect(unlisted(all, "a")).toEqual(["SK hynix", "Samsung"]);
});

it("keeps default settings out of the URL", () => {
  expect(profitUrl("ai", { level: 2 })).toBe("/chain/ai/profit?level=2");
  expect(profitUrl("ai", { view: "bottlenecks", link: "x", rule: { suppliers: 3, gap: 0.1 } })).toBe("/chain/ai/profit?v=bottlenecks&link=x&n=3&gap=10");
  expect(ruleOf(new URLSearchParams("n=3&gap=0"))).toEqual({ suppliers: 3, gap: 0 });
  expect(ruleOf(new URLSearchParams())).toEqual(RULE);
});
