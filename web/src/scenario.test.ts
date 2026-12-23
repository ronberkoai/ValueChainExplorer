import { describe, expect, it } from "vitest";
import cases from "./engine.cases.json";
import { resolve, revalue, runDcf as dcf, toInputs, type DcfBase, type DcfInputs, type EquityBase } from "./engine";
import { runEquity, type EquityInputs } from "./equity";
import {
  Book, companyOverrides, decodeScenario, describe as words, encodeScenario, implied, impliedBy, impliedOne, inputsFor, isBase, membersOf, overridesFor, PRESETS,
  priced, rowsOf, scenarioCsv, showShift, SHIFTS, speaking, total, valueParts, type ModelInputs, type ScenarioTable,
} from "./scenario";
import { Screen, type ScreenTable } from "./screen";

const base = cases.base as unknown as DcfBase;
const runDcf = (i: ModelInputs) => dcf(i as DcfInputs);
const common = { margin_convergence_year: 5, marginal_tax: 0.25, risk_free: 0.04, erp: 0.05, failure_prob: 0, distress_proceeds: 0.5, nol: 0, non_operating_assets: 0, options_value: 0 };
const fields = ["cap", "fx", "book", "revenue", "operating_income", "growth_y1", "growth_y2_5", "target_margin", "sales_to_capital", "sales_to_capital_6_10", "effective_tax", "unlevered_beta", "default_spread", "cash", "debt", "minority_interests", "shares"];
const co = (cap: number, fx = 1, over: Record<string, number> = {}, cur = "USD") => {
  const v: Record<string, number> = {
    cap, fx, book: 900, revenue: 1000, operating_income: 200, growth_y1: 0.1, growth_y2_5: 0.1, target_margin: 0.2, sales_to_capital: 2,
    sales_to_capital_6_10: 2, effective_tax: 0.2, unlevered_beta: 1, default_spread: 0.01, cash: 100, debt: 300, minority_interests: 0, shares: 100, ...over,
  };
  return { cur, base: "2026-09-30", v: fields.map((k) => v[k]) };
};
const table: ScenarioTable = {
  as_of: "2026-12-11",
  dataset: "Jan 2026",
  market: { risk_free: { value: 0.04, date: "2026-12-10" }, erp: { value: 0.05, date: null } },
  fields,
  common,
  companies: {
    A: co(4000), B: co(1500), TWN: co(3000, 0.5, {}, "TWD"), BAD: co(4000),
    THIN: co(300, 1, { operating_income: 20, target_margin: 0.1, sales_to_capital: 8, sales_to_capital_6_10: 8 }),
    HOT: co(60000), CYC: co(3000, 1, { growth_y1: 3.3, growth_y2_5: 0.15 }),
  },
  skipped: { BANK: "financial" },
};
const row = (ticker: string, share = 1, more = {}) => ({ ticker, name: `${ticker} Inc`, at: [["seg", share]] as [string, number][], values: [1000, 2e9], ...more });
const screenTable: ScreenTable = {
  as_of: "2026-12-11",
  metrics: ["revenue", "market_cap"],
  links: [{ chain: "market", id: "top", name: "Top", level: 1, parent: null }, { chain: "market", id: "seg", name: "Seg", level: 2, parent: "top" }],
  companies: [row("A"), row("B", 0.25), row("TWN"), row("BAD", 1, { issue: "Wrong revenue." }), row("BANK")],
};
const book = new Book(table);
const screen = new Screen(screenTable);
const get = (t: string) => book.companies.get(t)!;
const value = (t: string, s = {}, from: "price" | "model" = "model") => runDcf(inputsFor(get(t), s, from)).equity_value * get(t).fx;

describe("scenario in the URL", () => {
  it("round-trips every preset and slider", () => {
    for (const p of PRESETS) expect(decodeScenario(encodeScenario(p.s))).toEqual(p.s);
    for (const d of SHIFTS) expect(decodeScenario(encodeScenario({ [d.key]: d.max }))).toEqual({ [d.key]: d.max });
    expect(encodeScenario({ rates: 0.01, margin: -0.02, follow: true })).toBe("rates:1,margin:-2,follow");
  });
  it("ignores junk and keeps to the sliders' limits", () => {
    expect(decodeScenario("rates:x,foo:3,,margin:")).toEqual({});
    expect(decodeScenario("rates:400")).toEqual({ rates: 0.05 });
    expect(isBase(decodeScenario("base"))).toBe(true);
  });
  it("says what it is", () => {
    expect(words({ rates: 0.01 })).toBe("Rates up 1 point");
    expect(words({ rates: 0.02, capital: -0.1 })).toBe("Interest rates +2 pts, Revenue per $ invested −10%");
    expect(showShift(SHIFTS[0], -0.0025)).toBe("−0.25 pts");
  });
});

describe("what a scenario changes", () => {
  const v = get("A").v;
  it("keeps long-run growth when rates rise, and lowers it with them when they fall", () => {
    expect(overridesFor(v, { rates: 0.01 })).toEqual({ risk_free: 0.05, terminal_growth: 0.04 });
    expect(overridesFor(v, { rates: -0.01 }).terminal_growth).toBeCloseTo(0.03, 12);
    expect(overridesFor(v, { rates: 0.01, follow: true }).terminal_growth).toBe(0.05);
  });
  it("moves value the way it should", () => {
    const now = value("A");
    for (const s of [{ rates: 0.01 }, { erp: 0.01 }, { spread: 0.02 }, { growth: -0.02 }, { growth1: -0.1 }, { margin: -0.02 }, { capital: -0.2 }, { tax: 0.05 }]) expect(value("A", s)).toBeLessThan(now);
    expect(value("A", { rates: -0.01 })).toBeGreaterThan(now);
    // inflation-led: growth follows, so the same rise costs less
    expect(value("A", { rates: 0.01, follow: true })).toBeGreaterThan(value("A", { rates: 0.01 }));
  });
  it("gives the same value as the company's Valuation tab with the overrides it links to", () => {
    // the parity fixture's own inputs, put through the table's shape
    const def = Object.fromEntries(base.inputs.map((i) => [i.key, i.default as number]));
    Object.assign(def, Object.fromEntries(Object.entries(base.live!.inputs).map(([k, x]) => [k, x.default as number])));
    const keys = base.inputs.filter((i) => !i.linked).map((i) => i.key);
    const price = 120;
    const t: ScenarioTable = { ...table, common: {}, fields: ["cap", "fx", "book", ...keys], companies: { N: { cur: "USD", base: "", v: [price * def.shares, 1, base.book_equity_m, ...keys.map((k) => def[k])] } } };
    const c = new Book(t).companies.get("N")!;
    for (const from of ["price", "model"] as const)
      for (const p of PRESETS) {
        const tab = revalue(base, { price, overrides: companyOverrides(c, p.s, from) });
        expect(runDcf(inputsFor(c, p.s, from)).value_per_share).toBeCloseTo(tab.result.value_per_share!, 8);
      }
    expect(revalue(base, { price, overrides: companyOverrides(c, {}, "price") }).result.value_per_share).toBeCloseTo(price, 5);
  });
});

describe("what prices imply", () => {
  it("finds the growth and the margin that give the price", () => {
    for (const [t, dir] of [["A", 1], ["B", -1]] as const) {
      const c = get(t);
      const i = inputsFor(c, {}, "model");
      const g = impliedOne("growth", i, c.cap)!;
      const m = impliedOne("margin", i, c.cap)!;
      expect([g.kind, m.kind]).toEqual(["found", "found"]);
      expect(Math.sign(g.level - 0.1)).toBe(dir);
      expect(Math.sign(m.level - 0.2)).toBe(dir);
      expect(runDcf({ ...i, growth_y1: g.level, growth_y2_5: g.level }).equity_value).toBeCloseTo(c.cap, 2);
      expect(runDcf({ ...i, target_margin: m.level }).equity_value).toBeCloseTo(c.cap, 2);
    }
  });
  it("says so when no growth in range explains the price", () => {
    const i = inputsFor(get("A"), {}, "model");
    expect(impliedOne("growth", i, 1e7)).toMatchObject({ kind: "above", level: 0.6 });
    expect(impliedOne("growth", i, 1)).toMatchObject({ kind: "below", level: -0.1 });
    // growth that costs more than it earns never lifts the value to the price
    const poor = { ...i, sales_to_capital: 0.1, sales_to_capital_6_10: 0.1 };
    expect(impliedOne("growth", poor, 5000)!.kind).toBe("above");
    expect(implied("growth", [], 5)).toBeNull();
    expect(implied("margin", [{ inputs: i, weight: 1 }], 0)).toBeNull();
  });
  it("starts every company at its price: by growth, else margin, else both", () => {
    for (const t of ["A", "B", "TWN", "THIN", "HOT", "CYC"]) expect(value(t, {}, "price") / get(t).cap).toBeCloseTo(1, 6);
    expect(Object.keys(priced(get("A"))!)).toEqual(["growth_y1", "growth_y2_5"]);
    expect(Object.keys(priced(get("HOT"))!)).toContain("target_margin");
    // no margin and no growth makes a business that needs this much capital worth its price
    const heavy = new Book({ ...table, companies: { H: co(60000, 1, { sales_to_capital: 0.1, sales_to_capital_6_10: 0.1 }) } });
    expect(priced(heavy.companies.get("H")!)).toBeNull();
    // one freak year of growth is spread over five
    expect(priced(get("CYC"))!.growth_y1).toBe(priced(get("CYC"))!.growth_y2_5);
  });
});

describe("a segment", () => {
  const m = membersOf(book, screen, "seg", "price");
  it("leaves out what can't be valued, with the reason", () => {
    expect(m.parts.map((p) => [p.c.ticker, p.share])).toEqual([["A", 1], ["B", 0.25], ["TWN", 1]]);
    expect(m.left.map((l) => [l.ticker, l.reason])).toEqual([["BAD", "issue"], ["BANK", "financial"]]);
  });
  it("keeps core companies by the app's rules", () => {
    expect(membersOf(book, screen, "seg", "price", { pure: 0.5, sig: 0.15 }).parts.map((p) => p.c.ticker)).toEqual(["A", "TWN"]);
    expect(membersOf(book, screen, "top", "price", { pure: 0.5, sig: 0.05 }).parts).toHaveLength(3);
  });
  it("adds up each company's share, in dollars", () => {
    const t = total(valueParts(m.parts, {}, "price"));
    expect(t.cap).toBeCloseTo(4000 + 375 + 3000, 8);
    expect(t.value / t.cap).toBeCloseTo(1, 6);
    const model = total(valueParts(m.parts, {}, "model"));
    expect(model.value).toBeCloseTo(value("A") + 0.25 * value("B") + value("TWN"), 6);
    expect(t.median).toBeNull(); // fewer than five companies
  });
  it("splits a company by the profit it reports for its segments, or by revenue", () => {
    const split = new Screen({
      ...screenTable,
      links: [...screenTable.links, { chain: "market", id: "other", name: "Other", level: 2, parent: "top" }],
      companies: [{ ...row("A"), at: [["seg", 0.2], ["other", 0.5]], worth: { seg: 0.6 } }],
    });
    const at = (id: string, by?: "revenue") => membersOf(book, split, id, "price", null, by).parts.map((p) => [p.share, p.weight]);
    expect(at("seg")).toEqual([[0.2, 0.6]]);
    expect(at("seg", "revenue")).toEqual([[0.2, 0.2]]);
    expect(at("top")).toEqual([[0.7, 1]]); // the part without a reported profit keeps its revenue share, within the whole
    expect(total(valueParts(membersOf(book, split, "seg", "price").parts, {}, "price")).cap).toBeCloseTo(0.6 * 4000, 6);
    // who counts as core stays a matter of revenue
    expect(membersOf(book, split, "seg", "price", { pure: 0.5, sig: 2 }).parts).toHaveLength(0);
  });
  it("counts equity below zero as nothing", () => {
    const deep = new Book({ ...table, companies: { A: co(4000, 1, { debt: 90000 }) } }).companies.get("A")!;
    expect(valueParts([{ c: deep, share: 1, weight: 1 }], {}, "model")[0].value).toBe(0);
  });
  it("finds one growth shift for the group", () => {
    const parts = valueParts(m.parts, {}, "model");
    const g = impliedBy("growth", parts)!;
    expect(g.kind).toBe("found");
    const moved = parts.map((p) => ({ ...p.inputs, growth_y1: 0.1 + g.shift, growth_y2_5: 0.1 + g.shift }));
    expect(parts.reduce((t, p, i) => t + p.share * p.c.fx * runDcf(moved[i]).equity_value, 0)).toBeCloseTo(total(parts).cap, 2);
  });
  it("lists the companies and writes them as CSV", () => {
    const s = { rates: 0.01 };
    const rows = rowsOf(screen, valueParts(m.parts, {}, "price"), valueParts(m.parts, s, "price"));
    expect(rows[0].change).toBeLessThan(0);
    const csv = scenarioCsv(rows, s, "price").split("\n");
    expect(csv[0].split(",")).toHaveLength(15);
    expect(csv[1]).toMatch(/^A,A Inc,1,1,4000,4000,.*,rates:1,price$/);
  });
});

it("resolves the linked inputs like the engine", () => {
  const c = get("A");
  expect(inputsFor(c, {}, "model")).toEqual(toInputs(resolve(c.v, 40, 900)[0]));
});

describe("banks, insurers and property companies", () => {
  const ownFields = ["cap", "fx", "revenue", "tax", "book", "base_roe", "shares", "growth_y1", "growth_y2_5", "target_roe", "roe_convergence_year", "risk_free", "erp", "beta"];
  const own = (m: "equity" | "ffo", over: Record<string, number> = {}) => {
    const v: Record<string, number> = {
      cap: 1500, fx: 1, revenue: 400, tax: 0.2, book: 1000, base_roe: 0.12, shares: 100, growth_y1: 0.05, growth_y2_5: 0.05, target_roe: 0.12, roe_convergence_year: 5,
      risk_free: 0.04, erp: 0.05, beta: 0.8, ...over,
    };
    return { cur: "USD", base: "2026-09-30", m, v: ownFields.map((k) => v[k]) };
  };
  const b = new Book({ ...table, equity: { fields: ownFields, companies: { BNK: own("equity"), REIT: own("ffo", { tax: 0 }), SMALL: own("equity", { cap: 900 }) } } });
  const bank = b.companies.get("BNK")!;
  const reit = b.companies.get("REIT")!;
  const worth = (c: typeof bank, s = {}, from: "price" | "model" = "model") => runEquity(inputsFor(c, s, from) as EquityInputs).equity_value;

  it("agrees with the Valuation tab's engine", () => {
    for (const k of ["equity", "ffo"] as const) {
      const eb = cases[k].base as unknown as EquityBase;
      const at = Object.fromEntries(eb.inputs.map((i) => [i.key, i.default]));
      const co = own(k, Object.fromEntries(ownFields.filter((f) => at[f] != null).map((f) => [f, at[f]!])));
      const c = new Book({ ...table, equity: { fields: ownFields, companies: { X: co } } }).companies.get("X")!;
      for (const s of [{}, ...PRESETS.map((p) => p.s), { tax: 0.05 }])
        expect(worth(c, s)).toBeCloseTo(revalue(eb, { market_inputs: "damodaran", overrides: companyOverrides(c, s, "model") }).result.equity_value!, 6);
    }
  });
  it("starts at the price through the return on equity, not growth", () => {
    expect(Object.keys(priced(bank)!)).toEqual(["target_roe"]);
    expect(worth(bank, {}, "price")).toBeCloseTo(1500, 3);
  });
  it("takes fast growth as well where no return explains the price", () => {
    const c = new Book({ ...table, equity: { fields: ownFields, companies: { X: own("ffo", { cap: 3800, growth_y1: 0, growth_y2_5: 0, base_roe: 0.04, target_roe: 0.04 }) } } }).companies.get("X")!;
    expect(priced(c)).toMatchObject({ growth_y1: 0.15 });
    expect(worth(c, {}, "price")).toBeCloseTo(3800, 2);
  });
  it("turns margins and taxes into return on equity", () => {
    // a point of margin on 400 of revenue, after 20% tax, on 1,000 of equity
    expect(companyOverrides(bank, { margin: 0.01 }, "model").target_roe).toBeCloseTo(0.12 + 0.0032);
    expect(companyOverrides(bank, { tax: 0.08 }, "model").target_roe).toBeCloseTo(0.12 * (0.72 / 0.8));
    expect(companyOverrides(reit, { tax: 0.08 }, "model")).toEqual({}); // REITs pay none
    expect(companyOverrides(bank, { spread: 0.02, capital: 0.2 }, "model")).toEqual({});
    expect(worth(bank, { rates: 0.01 })).toBeLessThan(worth(bank));
  });
  it("reads a return on equity from the prices of banks, and a margin where they are mixed with others", () => {
    const parts = valueParts([bank, b.companies.get("SMALL")!].map((c) => ({ c, share: 1, weight: 1 })), {}, "model");
    const roe = impliedBy("margin", parts)!;
    expect([roe.of, roe.kind, roe.model]).toEqual(["roe", "found", expect.closeTo(0.12)]);
    const shiftedTo = parts.reduce((t, p) => t + runEquity({ ...(p.inputs as EquityInputs), target_roe: 0.12 + roe.shift }).equity_value, 0);
    expect(shiftedTo).toBeCloseTo(2400, 2);
    const mixed = [...parts, ...valueParts([{ c: b.companies.get("A")!, share: 1, weight: 1 }], {}, "model")];
    const m = impliedBy("margin", mixed)!;
    expect(m.of).toBe("margin");
    // the bank's 12% on 1,000 of equity is 37.5% of 400 before a 20% tax
    expect(m.model).toBeGreaterThan(0.2);
    expect(m.model).toBeLessThan(0.375);
    expect(speaking(mixed)).toHaveLength(3); // A is most of the value
    expect(speaking([...parts, { ...mixed[2], weight: 0.05 }])).toHaveLength(2);
  });
});
