import { describe, expect, it } from "vitest";
import type { MacroAligned, ModelLink } from "./api";
import { companyEffects, effects, evidence, handovers, hitsOf, profitAfter, readPicked, run, salesOf, SETTINGS, shockUrl, type Hit, type Kind, type ShockBase, type ShockNode, type Trade } from "./shock";

const node = (x: Partial<ShockNode> = {}): ShockNode => ({ pool: 100, size: 100, margin: 0.2, cost: 0.5, capex: 0, pass: null, many: false, ...x });
const sale = (from: string, to: string, usd: number, x: Partial<Trade> = {}): Trade => ({ from, to, what: `${from} goods`, kind: "supply", usd, basis: "size", ...x });
// ore -> parts -> cars, with tools as a second supplier of parts
const base = (x: Partial<ShockBase> = {}): ShockBase => ({
  id: "m", nodes: { ore: node(), tools: node(), parts: node(), cars: node() }, trade: [sale("ore", "parts", 30), sale("tools", "parts", 10), sale("parts", "cars", 50)], companies: [], events: [], sample: false, ...x,
});
const hit = (at: string, kind: Kind, size: number, x: Partial<Hit> = {}): Hit => ({ at, kind, size, product: size, what: null, why: "", from: "", ...x });

describe("a shock", () => {
  it("in demand travels to suppliers by the share of their sales, and not to buyers", () => {
    const r = run(base(), [hit("parts", "demand", -0.2)]);
    expect(r.at.ore).toMatchObject({ step: 1 });
    expect(r.at.ore.volume).toBeCloseTo(-0.06); // 30% of its sales x -20%
    expect(r.at.tools.volume).toBeCloseTo(-0.02);
    expect(r.at.cars).toMatchObject({ volume: 0, cost: 0, step: null });
    expect(run(base(), [hit("cars", "demand", -0.2)]).at.ore).toMatchObject({ step: 2 });
  });
  it("in spending reaches suppliers but leaves the spender's own sales alone", () => {
    const r = run(base(), [hit("parts", "spending", -0.5)]);
    expect(r.at.parts.volume).toBe(0);
    expect(r.at.ore.volume).toBeCloseTo(-0.15);
  });
  it("in price travels to buyers, partly passed on at each step", () => {
    const r = run(base(), [hit("ore", "price", 0.1)], { ...SETTINGS, pass: 0.5 });
    expect(r.at.parts.cost).toBeCloseTo(0.03);
    expect(r.at.parts.price).toBeCloseTo(0.015);
    expect(r.at.cars.cost).toBeCloseTo(0.0075); // half of its revenue x 1.5%
    expect(r.at.tools.step).toBeNull();
  });
  it("in one product's price spares the buyers of the others", () => {
    const b = base({ trade: [sale("ore", "parts", 30, { what: "Crude oil" }), sale("ore", "cars", 30, { what: "Natural gas" })] });
    const r = run(b, [hit("ore", "price", 0.05, { product: 0.1, what: ["Natural gas"] })]);
    expect(r.at.parts.cost).toBe(0);
    expect(r.at.cars.cost).toBeCloseTo(0.03); // at the product's own change, not the seller's average
    expect(r.at.ore.price).toBeCloseTo(0.05);
  });
  it("passes a resold product on at that product's price", () => {
    const b = base({ nodes: { ...base().nodes, tools: node({ pass: { part: 1, why: "" }, cost: 0.9 }) }, trade: [sale("ore", "tools", 60, { what: "Oil" }), sale("tools", "cars", 20, { what: "Oil" }), sale("tools", "parts", 20, { what: "Storage" })] });
    const r = run(b, [hit("ore", "price", 0.5)]);
    expect(r.at.cars.cost).toBeCloseTo(0.2 * 0.9 * 0.5);
    expect(r.at.parts.cost).toBeCloseTo(0.2 * 0.6 * 0.5);
  });
  it("in supply holds buyers back as far as stocks don't cover it, and their other suppliers with them", () => {
    const r = run(base(), [hit("ore", "supply", -0.4)]);
    expect(r.at.ore.volume).toBeCloseTo(-0.4);
    expect(r.at.parts.volume).toBeCloseTo(-0.2);
    expect(r.at.cars.volume).toBeCloseTo(-0.1);
    expect(r.at.tools.volume).toBeCloseTo(-0.02);
  });
  it("in supply costs a segment with many products only that input's share", () => {
    const b = base({ nodes: { ...base().nodes, parts: node({ many: true }) } });
    expect(run(b, [hit("ore", "supply", -0.4)]).at.parts.volume).toBeCloseTo(-((0.3 * 0.4) / 0.5) * 0.5);
  });
  it("stops after the steps asked for, and settles in a loop", () => {
    expect(run(base(), [hit("cars", "demand", -0.2)], SETTINGS, 0).at.parts.volume).toBe(0);
    expect(run(base(), [hit("cars", "demand", -0.2)], SETTINGS, 1).at.ore.volume).toBe(0);
    const loop = run(base({ trade: [sale("ore", "parts", 90), sale("parts", "ore", 90)] }), [hit("ore", "demand", -0.01)]);
    expect(loop.steps).toBeLessThan(61);
    expect(loop.at.ore.volume).toBeGreaterThan(-0.06);
  });
  it("adds up, whatever the order", () => {
    const [p, q] = [hit("cars", "demand", -0.1), hit("parts", "demand", 0.05)];
    const both = run(base(), [p, q]).at.ore.volume;
    expect(both).toBeCloseTo(run(base(), [p]).at.ore.volume + run(base(), [q]).at.ore.volume);
    expect(run(base(), [q, p]).at.ore.volume).toBeCloseTo(both);
  });
});

describe("profit", () => {
  it("falls faster than sales when part of the costs stays", () => {
    expect(profitAfter(0.2, { volume: -0.1, price: 0, cost: 0 }, 0.3)).toBeCloseTo(0.9 - 0.8 * (0.3 + 0.7 * 0.9));
    expect(profitAfter(0.2, { volume: 0, price: 0.03, cost: 0.05 }, 0.3)).toBeCloseTo(0.18);
    expect(salesOf({ volume: -0.1, price: 0.1 })).toBeCloseTo(-0.01);
  });
  it("never rises for a loss-maker that sells less", () => {
    expect(profitAfter(-2, { volume: -0.1, price: 0, cost: 0 }, 0.3)).toBeLessThan(-2);
  });
});

const links = [["top", null, 1], ["ore", "top", 2], ["tools", "top", 2], ["end", null, 1], ["parts", "end", 2], ["cars", "end", 2]].map(([id, parent_id, level]) => ({ id, name: id, parent_id, level }) as ModelLink);

it("rolls segments up, and explains them with the same figures", () => {
  const b = base();
  const r = run(b, [hit("parts", "demand", -0.2)]);
  const e = effects(b, r, links, 1, SETTINGS)[0];
  expect(e.sales).toBeCloseTo(-0.04);
  expect(e.before).toBeCloseTo(40);
  expect(e.step).toBe(1);
  const why = handovers(b, r, links, 1).get("top")!;
  expect(why).toHaveLength(1);
  expect(why[0]).toMatchObject({ channel: "buyers", other: "end" });
  expect(why[0].value).toBeCloseTo(-0.04);
  const short = handovers(b, run(b, [hit("ore", "supply", -0.4)]), links, 2).get("parts")!.find((x) => x.channel === "shortage")!;
  expect(short).toMatchObject({ other: "ore" });
  expect(short.value).toBeCloseTo(-0.2);
});

it("uses a company's named customer in place of the segment's average one", () => {
  const b = base({ companies: [{ ticker: "A", name: "A", revenue: 50, margin: 0.2, parts: { ore: 1 } }, { ticker: "B", name: "B", revenue: 50, margin: null, parts: { ore: 1 } }] });
  const r = run(b, [hit("cars", "demand", -0.2)]);
  const filed = [{ seller: "A", seller_name: "A", buyer: "C", buyer_name: "C", from: "ore", to: "cars", share: 0.9, scope: "", period: "" }];
  const [a, plain] = companyEffects(b, r, SETTINGS, filed);
  expect(a.sales).toBeCloseTo(0.9 * -0.2 + 0.1 * r.at.ore.volume);
  expect(a.named).toEqual([{ buyer: "C", share: 0.9, change: -0.2 }]);
  expect(plain.sales).toBeCloseTo(r.at.ore.volume);
  expect(plain.after).toBeNull();
  expect(companyEffects(b, r, SETTINGS, [{ ...filed[0], scope: "Cloud" }])[0].sales).toBeCloseTo(r.at.ore.volume); // a share of one division
});

it("takes a company's reported margin in a segment", () => {
  const co = (margins?: Record<string, number>) => ({ ticker: "A", name: "A", revenue: 50, margin: 0.1, parts: { ore: 0.5 }, ...(margins && { margins }) });
  const b = base({ companies: [co(), co({ ore: 0.4 })] });
  const [plain, own] = companyEffects(b, run(b, [hit("cars", "demand", -0.2)]), SETTINGS);
  expect(plain.before).toBeCloseTo(50 * 0.5 * 0.1);
  expect(own.before).toBeCloseTo(50 * 0.5 * 0.4);
  expect(own.weight!).toBeCloseTo((own.after! - own.before!) / own.revenue);
});

describe("the page's URL", () => {
  const b = base({ events: [{ id: "oil", name: "Oil", group: "g", unit: "pct", default: 0.3, min: -0.5, max: 1, step: 0.05, text: "", series: null, hits: [{ at: "ore", kind: "price", per: 0.5, product: 1, what: null, why: "w" }] }] });
  const read = (s: string) => readPicked(new URLSearchParams(s), b, (id) => links.some((l) => l.id === id));
  it("opens on the first event, and round-trips", () => {
    expect(read("")).toEqual({ events: [{ id: "oil", size: 0.3 }], own: [] });
    expect(read("e=")).toEqual({ events: [], own: [] });
    const picked = { events: [{ id: "oil", size: -0.25 }], own: [{ at: "end", kind: "demand" as Kind, size: 0.1 }] };
    expect(read(shockUrl("m", { picked }).split("?")[1])).toEqual(picked);
  });
  it("ignores what it doesn't know and limits sizes", () => {
    expect(read("e=oil:9,war:1,oil:0.1&x=nowhere:demand:1,ore:magic:1,ore:supply:0.5")).toEqual({ events: [{ id: "oil", size: 1 }], own: [{ at: "ore", kind: "supply", size: 0 }] });
  });
  it("sizes hits, and spreads a change to a group over its segments", () => {
    const h = hitsOf(b, read("e=oil:0.2&x=end:demand:-0.1"), (id) => (id === "end" ? ["parts", "cars"] : [id]));
    expect(h.map((x) => [x.at, x.kind, x.size, x.product])).toEqual([["ore", "price", 0.1, 0.2], ["parts", "demand", -0.1, -0.1], ["cars", "demand", -0.1, -0.1]]);
  });
});

it("reads history: how often a move this large happened, and what sectors did", () => {
  const n = 120;
  const oil = Array.from({ length: n }, (_, i) => 50 * Math.exp(0.1 * Math.sin(i * 1.7) + 0.2 * Math.sin(i / 9)));
  const market = Array.from({ length: n }, (_, i) => 100 * Math.exp(0.01 * i));
  const s = (id: string, values: number[], x = {}) => ({ id, label: id, unit: "usd", kind: "price", panel: "x", freq: "daily", values, ...x });
  const m = {
    freq: "monthly", as_of: null, recessions: [], periods: Array.from({ length: n }, (_, i) => `${2015 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}-28`),
    series: [s("OIL", oil), s("NASDAQNQUSL", market), s("E", market.map((v, i) => v * Math.sqrt(oil[i])), { panel: "sectors", sector: "mk-energy" })],
  } as unknown as MacroAligned;
  const ev = evidence(m, { series: "OIL", unit: "pct" }, 0.2)!;
  expect(ev.then).toBeCloseTo(ev.now * 1.2);
  expect(ev.sectors[0].move).toBeCloseTo(Math.sqrt(1.2) - 1);
  expect(ev.often).toBeGreaterThan(0);
  expect(ev.often).toBeLessThan(0.5);
  expect(evidence(m, { series: "NONE", unit: "pct" }, 0.2)).toBeNull();
});
