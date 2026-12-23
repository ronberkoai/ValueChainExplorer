import { describe, expect, it } from "vitest";
import type { CompanyGeography } from "./api";
import { geoHeadline } from "./Geography";
import { companyRows, exposure, geographyUrl, reach, regionRows, shareText, type GeoCompany, type Geography } from "./geography";
import { companyEffects, hitsOf, offered, readPicked, run, salesOf, SETTINGS, shockUrl, type EventHit, type ShockBase, type ShockEvent } from "./shock";

const co = (ticker: string, revenue: number, at: Record<string, number>, x: Partial<GeoCompany> = {}): GeoCompany => ({ ticker, name: ticker, revenue, at, ...x });
const geo = (...companies: GeoCompany[]): Geography => ({ id: "m", views: [{ id: "us", name: "United States" }, { id: "china", name: "China" }], read: companies.length, companies });
const CHINA = 1;

describe("a segment's share in a region", () => {
  it("weighs companies by their revenue there, and leaves out those that don't say", () => {
    const g = geo(co("A", 100, { chips: 1 }, { views: [0.5, 0.4] }), co("B", 400, { chips: 0.5, cars: 0.5 }, { views: [0.6, 0.1] }), co("C", 100, { chips: 1 }));
    const e = exposure(g, ["chips"], CHINA);
    expect(e.low).toBeCloseTo((100 * 0.4 + 200 * 0.1) / 300);
    expect(e.high).toBeCloseTo(e.low);
    expect(e).toMatchObject({ usd: 60, revenue: 400, covered: 0.75, known: 2, companies: 3 });
  });
  it("is a range when a report only gives something wider", () => {
    const e = exposure(geo(co("A", 100, { chips: 1 }, { views: [0.5, [0, 0.5]] }), co("B", 100, { chips: 1 }, { views: [0.5, 0.2] })), ["chips"], CHINA);
    expect([e.low, e.high]).toEqual([0.1, 0.35]);
  });
  it("uses a reported segment's own split where there is one", () => {
    const g = geo(co("A", 100, { chips: 0.5, cars: 0.5 }, { views: [0.5, 0.3], own: { chips: [0.4, 0.6] } }));
    expect(exposure(g, ["chips"], CHINA).low).toBeCloseTo(0.6);
    expect(exposure(g, ["chips", "cars"], CHINA).low).toBeCloseTo(0.45);
  });
  it("gives the change only when most of the segment breaks the region out in both years", () => {
    const a = co("A", 100, { chips: 1 }, { views: [0.5, 0.3], before: [0.5, 0.4] });
    expect(exposure(geo(a), ["chips"], CHINA).change).toBeCloseTo(-0.1);
    expect(exposure(geo(a, co("B", 200, { chips: 1 }, { views: [0.5, 0.3] })), ["chips"], CHINA).change).toBeNull();
  });
  it("ranks segments and companies", () => {
    const g = geo(co("A", 100, { chips: 1 }, { views: [0.5, 0.4] }), co("B", 1000, { cars: 1 }, { views: [0.6, 0.1] }), co("C", 10, { ships: 1 }), co("D", 10, { cars: 1 }, { views: [1, 0] }));
    const links = ["chips", "cars", "ships"].map((id) => ({ id, name: id, level: 1 }));
    expect(regionRows(g, links, 1, (id) => [id], CHINA).map((r) => r.id)).toEqual(["chips", "cars"]);
    expect(companyRows(g, ["chips", "cars"], CHINA, "share").map((r) => r.c.ticker)).toEqual(["A", "B"]);
    expect(companyRows(g, ["chips", "cars"], CHINA, "usd").map((r) => r.c.ticker)).toEqual(["B", "A"]);
  });
});

it("writes shares and ranges plainly", () => {
  expect([shareText(0.09), shareText(0.09, 0.143), shareText(0, 0.3), shareText(0.001), shareText(0.088, 0.092)]).toEqual(["9%", "9% to 14%", "up to 30%", "<1%", "9%"]);
});

it("keeps the page in its address", () => {
  expect(geographyUrl("ai")).toBe("/chain/ai/geography");
  expect(geographyUrl("ai", { region: "japan", link: "x", level: 2 })).toBe("/chain/ai/geography?region=japan&link=x");
});

it("sums a company up in a sentence", () => {
  const g = (x: Partial<CompanyGeography>): CompanyGeography => ({
    filing: { form: "10-K", period: "2025-12-31", filed: "2026-02-01", url: "" }, basis: "table", basis_text: "", quote: null, views: geo().views, years: [], parts: [], ...x,
  });
  const years = [{ period: "2025-12-31", views: [0.35, 0.17], items: [{ label: "Other countries", share: 0.48, area: "abroad" as const }, { label: "United States", share: 0.35, area: "us" as const }] }];
  expect(geoHeadline("Apple", g({ years }))).toBe("Largest market: United States, 35% of revenue. China: 17%.");
  expect(geoHeadline("Apple", g({ basis: null }))).toContain("no breakdown");
  expect(geoHeadline("Apple", g({ basis: "stated", years }))).toContain("all of its revenue");
});

describe("a shock in one region", () => {
  const node = { pool: 100, size: 100, margin: 0.2, cost: 0.5, capex: 0, pass: null, many: false };
  const event = (id: string, x: Partial<ShockEvent>): ShockEvent => ({ id, name: id, group: "Policy", unit: "pct", default: -0.5, min: -1, max: 1, step: 0.1, text: "", series: null, hits: [], ...x });
  const h = (x: Partial<EventHit>): EventHit => ({ at: "chips", kind: "demand", per: 1, product: 1, what: null, why: "w", ...x });
  const b: ShockBase = {
    id: "m", nodes: { chips: node, cars: node }, trade: [], sample: false,
    companies: [["A", 1], ["B", 1], ["C", 1]].map(([t]) => ({ ticker: t as string, name: "", revenue: 100, margin: 0.2, parts: { chips: 1 } })),
    events: [event("oil", { hits: [h({ kind: "cost" })] }), event("region", { pick: "china" }), event("ban", { hits: [h({ region: "china", per: 0.5 })] }), event("tariff", { hits: [h({ kind: "cost", per: 0.2, by: "us" })] })],
  };
  const where = reach(geo(co("A", 100, { chips: 1 }, { views: [0.2, 0.6] }), co("B", 100, { chips: 1 }, { views: [0.8, 0.2] }), co("C", 100, { chips: 1 })));
  const hits = (id: string, size: number, region?: string) => hitsOf(b, { events: [{ id, size, region }], own: [] }, (x) => [x], where);

  it("hits each segment by its share of sales there, and leaves out those that don't say", () => {
    expect(hits("region", -0.5)).toHaveLength(1);
    expect(hits("region", -0.5)[0]).toMatchObject({ at: "chips", kind: "demand", size: -0.2 });
    expect(hits("region", -0.5, "us")[0].size).toBeCloseTo(-0.25);
    expect(hits("ban", -1)[0].size).toBeCloseTo(-0.2); // half of the 40% sold there
  });
  it("hits each company by its own share, or the segment's when it doesn't report one", () => {
    const hs = hits("region", -0.5);
    const cs = companyEffects(b, run(b, hs), SETTINGS, [], hs, where);
    expect(cs.map((c) => Number(c.sales.toFixed(6)))).toEqual([-0.3, -0.1, -0.2]);
    expect(cs[0].regions).toEqual([{ region: "china", share: 0.6 }]);
  });
  it("in costs falls on companies that sell more in the region, with the segment's average unchanged", () => {
    const hs = hits("tariff", 0.5);
    expect(hs[0].size).toBeCloseTo(0.1);
    const [a, bb, c] = companyEffects(b, run(b, hs), SETTINGS, [], hs, where).map((x) => x.weight!);
    expect(bb).toBeLessThan(c);
    expect(a).toBeGreaterThan(c);
    expect((a + bb) / 2).toBeCloseTo(c);
  });
  it("in costs leaves a company with only a range at the segment's average, and one without sales there untouched", () => {
    const w = reach(geo(co("A", 100, { chips: 1 }, { views: [0.6, 0] }), co("B", 100, { chips: 1 }, { views: [0, 1] }), co("C", 100, { chips: 1 }, { views: [[0, 0.7], 0] })));
    expect(w.segment("chips", "us", true)).toBeCloseTo(0.3);
    expect(w.segment("chips", "us")).toBeCloseTo(0.2);
    const hs = hitsOf(b, { events: [{ id: "tariff", size: 0.5 }], own: [] }, (x) => [x], w);
    const r = run(b, hs);
    const cs = companyEffects(b, r, SETTINGS, [], hs, w);
    expect(cs[1]).toMatchObject({ sales: 0 });
    expect(cs[1].weight).toBeCloseTo(0);
    expect(cs[2].sales).toBeCloseTo(salesOf(r.at.chips));
  });
  it("is offered only when it is known who sells there", () => {
    expect(offered(b, null).events.map((e) => e.id)).toEqual(["oil", "tariff"]);
    expect(offered(b, where)).toBe(b);
  });
  it("keeps the region in the address", () => {
    const read = (q: string) => readPicked(new URLSearchParams(q), b, () => true, ["us", "china"]).events;
    expect(read("e=region:-0.3:us")).toEqual([{ id: "region", size: -0.3, region: "us" }]);
    expect(read("e=region:-0.3:mars,oil:0.1:us")).toEqual([{ id: "region", size: -0.3 }, { id: "oil", size: 0.1 }]);
    expect(shockUrl("m", { picked: { events: [{ id: "region", size: -0.3, region: "us" }], own: [] } })).toBe("/chain/m/shock?e=region:-0.3:us");
  });
});
