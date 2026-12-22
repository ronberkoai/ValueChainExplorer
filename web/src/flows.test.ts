import { describe, expect, it } from "vitest";
import type { Flow, ModelLink } from "./api";
import { around, graph, honeycomb, networkLayout, reach, routes, stages } from "./flows";

const link = (id: string, level = 2, parent_id: string | null = null, pool_usd = 0) => ({ id, level, parent_id, name: id, pool_usd }) as ModelLink;
const flow = (from: string, to: string, x: Partial<Flow> = {}): Flow => ({ from, to, kind: "supply", what: `${from} goods`, via: [], note: null, ...x });

// farm > maker > shop, with a wholesaler some goods go through and a trucker that only supports
const m = {
  links: [link("up", 1), link("dn", 1), link("farm", 2, "up"), link("maker", 2, "up", 9), link("whole", 2, "dn"), link("shop", 2, "dn", 5), link("truck", 2, "dn", 99)],
  flows: [
    flow("farm", "maker"),
    flow("maker", "shop", { via: ["whole"], note: "Small shops use a wholesaler." }),
    flow("truck", "shop", { kind: "enable" }),
    flow("shop", "farm", { what: "Compost" }),
  ],
};
const g = graph(m, 2);
const ids = (es: { from: string; to: string }[], k: "from" | "to") => es.map((e) => e[k]);

describe("graph", () => {
  it("adds a dashed leg on each side of an optional mediator and keeps the direct route", () => {
    const e = (a: string, b: string) => g.edges.find((x) => x.from === a && x.to === b);
    expect(e("maker", "shop")).toMatchObject({ optional: false, via: ["whole"], notes: ["Small shops use a wholesaler."] });
    expect(e("maker", "whole")?.optional).toBe(true);
    expect(e("whole", "shop")?.optional).toBe(true);
  });

  it("stops a leg being optional once the same pair also trades for itself", () => {
    const g2 = graph({ ...m, flows: [...m.flows, flow("whole", "shop", { what: "Own brand" })] }, 2);
    expect(g2.edges.find((x) => x.from === "whole" && x.to === "shop")).toMatchObject({ optional: false, what: ["maker goods", "Own brand"] });
    expect(ids(around(g2, "shop").up.mediators, "from")).toEqual([]);
  });

  it("rolls up to a coarser level, dropping flows and mediators inside one segment", () => {
    const top = graph(m, 1);
    expect(top.edges.map((e) => [e.from, e.to, e.via])).toEqual([["up", "dn", []], ["dn", "up", []]]);
  });

  it("copes with a model from an older snapshot without flows", () => {
    expect(graph({ links: m.links, flows: undefined }, 2).edges).toEqual([]);
  });
});

describe("around", () => {
  it("separates partners from mediators, supplies first whatever the size", () => {
    const a = around(g, "shop");
    expect(ids(a.up.direct, "from")).toEqual(["maker", "truck"]);
    expect(ids(a.up.mediators, "from")).toEqual(["whole"]);
    expect(ids(a.down.direct, "to")).toEqual(["farm"]);
    expect(a.optional).toBe(false);
  });
  it("knows a step that every seller can skip, and lists its partners on both sides", () => {
    const a = around(g, "whole");
    expect(a.optional).toBe(true);
    expect([ids(a.up.direct, "from"), ids(a.down.direct, "to")]).toEqual([["maker"], ["shop"]]);
  });
});

describe("reach and routes", () => {
  it("follows supplies through a loop once", () => {
    expect([...reach(g, "farm", "down")]).toEqual([["maker", 1], ["shop", 2], ["whole", 2]]);
    expect(reach(g, "shop", "up").has("truck")).toBe(false);
  });
  it("gives the direct route, then the one through the mediator", () => {
    expect(routes(g, "farm", "shop")).toEqual([["farm", "maker", "shop"], ["farm", "maker", "whole", "shop"]]);
    expect(routes(g, "farm", "truck")).toEqual([]);
    expect(routes(g, "truck", "shop")).toEqual([["truck", "shop"]]); // only a supporting input connects them
  });
});

describe("layout", () => {
  it("orders stages upstream to downstream with the mediator in between", () => {
    const chain = graph({ ...m, flows: m.flows.slice(0, 3) }, 2);
    const s = stages(chain);
    expect(s.get("farm")!).toBeLessThan(s.get("maker")!);
    expect(s.get("maker")!).toBeLessThan(s.get("whole")!);
    expect(s.get("whole")!).toBeLessThan(s.get("shop")!);
  });
  it("never overlaps two hexagons", () => {
    const far = (ps: { x: number; y: number }[], s: number) =>
      ps.every((p, i) => ps.every((q, j) => i >= j || Math.abs(p.x - q.x) >= 1.5 * s - 0.01 || Math.abs(p.y - q.y) >= Math.sqrt(3) * s - 0.01));
    for (let n = 1; n < 12; n++) expect(far(honeycomb(n, 10, 2), 10)).toBe(true);
    const l = networkLayout(g, 10, 2);
    expect(l.at.size).toBe(5);
    expect(far([...l.at.values()], 10)).toBe(true);
    for (const p of l.at.values()) expect(p.x >= 9.99 && p.x <= l.width - 9.99 && p.y <= l.height).toBe(true);
  });
});
