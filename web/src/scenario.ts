// Scenarios: every company of a segment valued under the same shift in rates, growth, margins and so on, added up and
// compared with what the market pays; and the growth or margin that today's prices already assume. The models are
// engine.ts's DCF and, for banks, insurers and property companies, equity.ts's, on the inputs in the table backend
// scenario.py makes, so a company here and on its Valuation tab gives the same value. No React in here.
import { resolveEquity, runEquity, toEquityInputs, type EquityInputs, type Method } from "./equity";
import { resolve, runDcf, toInputs, type DcfInputs, type Values } from "./engine";
import { MIN_PEERS, type Screen, type ScreenCompany } from "./screen";

export type SkipReason = "financial" | "price" | "inputs" | "fx" | "security" | "stale" | "issue" | "invalid" | "unexplained";
export type ScenarioTable = {
  as_of: string | null;
  dataset: string;
  market: Record<"risk_free" | "erp", { value: number | null; date: string | null }>;
  /** the order of every company's `v`: cap (US$m), fx (US$ per unit), book equity, then DCF inputs */
  fields: string[];
  common: Record<string, number>;
  companies: Record<string, { cur: string; base: string; v: number[] }>;
  /** companies valued on equity.ts's model; `fields`: cap, fx, revenue, tax rate, then its inputs. Absent in older snapshots */
  equity?: { fields: string[]; companies: Record<string, { cur: string; base: string; m: "equity" | "ffo"; v: number[] }> };
  skipped: Record<string, SkipReason>;
};

// ---- the scenario

export type ShiftKey = "rates" | "erp" | "spread" | "growth1" | "growth" | "margin" | "capital" | "tax";
/** Shifts as decimals (0.01 = one point); `capital` is relative. `follow`: long-run growth moves with rates. */
export type Scenario = Partial<Record<ShiftKey, number>> & { follow?: boolean };
export type ShiftDef = { key: ShiftKey; label: string; about: string; min: number; max: number; step: number; group: string; relative?: boolean };
export const SHIFTS: ShiftDef[] = [
  { key: "rates", group: "Markets", label: "Interest rates", about: "10-year Treasury yield: raises every cost of capital", min: -0.03, max: 0.05, step: 0.0025 },
  { key: "erp", group: "Markets", label: "Equity risk premium", about: "The extra return investors ask of shares", min: -0.02, max: 0.04, step: 0.0025 },
  { key: "spread", group: "Markets", label: "Credit spreads", about: "What each company pays over Treasuries to borrow; no effect on banks, insurers and REITs", min: -0.02, max: 0.06, step: 0.0025 },
  { key: "growth1", group: "Business", label: "Growth next year", about: "Each company's revenue growth in year 1; for banks, insurers and REITs, growth of their equity", min: -0.3, max: 0.3, step: 0.01 },
  { key: "growth", group: "Business", label: "Growth, years 2-5", about: "Fades to long-run growth by year 10", min: -0.1, max: 0.1, step: 0.005 },
  { key: "margin", group: "Business", label: "Long-run margin", about: "Operating margin reached in year 5; banks, insurers and REITs earn the same points of revenue more on their equity", min: -0.1, max: 0.1, step: 0.005 },
  { key: "capital", group: "Business", label: "Revenue per $ invested", about: "Lower means growth takes more capital; no effect on banks, insurers and REITs", min: -0.5, max: 0.5, step: 0.05, relative: true },
  { key: "tax", group: "Business", label: "Tax rate", about: "Effective and long-run rate; REITs pay none", min: -0.1, max: 0.15, step: 0.01 },
];
const DEF = new Map(SHIFTS.map((d) => [d.key, d]));

export type Preset = { id: string; label: string; about: string; s: Scenario };
export const PRESETS: Preset[] = [
  { id: "rates-up", label: "Rates up 1 point", about: "Higher real rates; growth and margins unchanged", s: { rates: 0.01 } },
  { id: "rates-down", label: "Rates down 1 point", about: "Lower rates; long-run growth falls with them, because it can't exceed the risk-free rate", s: { rates: -0.01 } },
  { id: "inflation", label: "Inflation returns", about: "Rates up 2 points with long-run growth following, margins down 2 points", s: { rates: 0.02, margin: -0.02, follow: true } },
  { id: "recession", label: "Recession", about: "Next year's growth 10 points lower, margins down 1, risk premium up 1, spreads up 2, rates down 1", s: { growth1: -0.1, margin: -0.01, erp: 0.01, spread: 0.02, rates: -0.01 } },
  { id: "risk-off", label: "Risk aversion", about: "Risk premium up 1.5 points and spreads up 2, businesses unchanged", s: { erp: 0.015, spread: 0.02 } },
  { id: "boom", label: "Growth boom", about: "Growth 5 points higher for five years, margins up 1", s: { growth1: 0.05, growth: 0.05, margin: 0.01 } },
  { id: "squeeze", label: "Margin squeeze", about: "Long-run operating margin 3 points lower", s: { margin: -0.03 } },
];

const tidy = (x: number) => Number(x.toFixed(6));
export function isBase(s: Scenario): boolean {
  return SHIFTS.every((d) => !s[d.key]);
}
/** "rates:1,margin:-2,follow" with points and percent as people say them, both ways. */
export function encodeScenario(s: Scenario): string {
  const out = SHIFTS.filter((d) => s[d.key]).map((d) => `${d.key}:${tidy(s[d.key]! * 100)}`);
  if (s.follow && s.rates) out.push("follow");
  return out.join(",");
}
export function decodeScenario(text: string | null): Scenario {
  const out: Scenario = {};
  for (const part of (text ?? "").split(",")) {
    if (part === "follow") out.follow = true;
    const [k, v] = part.split(":");
    const d = DEF.get(k as ShiftKey);
    const x = Number(v) / 100;
    if (d && v && Number.isFinite(x) && x !== 0) out[d.key] = tidy(Math.min(d.max, Math.max(d.min, x)));
  }
  return out;
}

/** What turns a point of margin or tax into return on equity: revenue (millions) and the tax rate; REITs aren't `taxed`. */
type Size = { revenue: number; tax: number; taxed: boolean };
/** Net income on equity from a margin on revenue. */
const perMargin = (z: Size, book: number) => (Math.max(0, z.revenue) * (1 - z.tax)) / book;
const ROE_LIMITS = [-1, 2] as const;

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
/** The inputs a scenario changes for a company, as overrides of its defaults (they open its Valuation tab as well).
 *  Long-run growth stays where it is unless `follow`, but never above the risk-free rate (Damodaran's ceiling). */
export function overridesFor(v: Values, s: Scenario, size?: Size): Record<string, number> {
  const out: Record<string, number> = {};
  const n = (k: string) => v[k] as number;
  if (s.rates) {
    out.risk_free = Math.max(0, n("risk_free") + s.rates);
    out.terminal_growth = s.follow ? out.risk_free : Math.min(n("risk_free"), out.risk_free);
  }
  if (s.erp) out.erp = Math.max(0.005, n("erp") + s.erp);
  if (s.growth1) out.growth_y1 = Math.max(-0.9, n("growth_y1") + s.growth1);
  if (s.growth) out.growth_y2_5 = Math.max(-0.9, n("growth_y2_5") + s.growth);
  if (size) {
    if (s.margin) out.target_roe = clamp(n("target_roe") + s.margin * perMargin(size, n("book")), ...ROE_LIMITS);
    if (s.tax && size.taxed && size.tax < 1)
      for (const k of ["base_roe", "target_roe"]) {
        const r = out[k] ?? n(k);
        if (r > 0) out[k] = (r * (1 - clamp(size.tax + s.tax, 0, 0.6))) / (1 - size.tax);
      }
    return out;
  }
  if (s.spread) out.default_spread = Math.max(0, n("default_spread") + s.spread);
  if (s.margin) out.target_margin = clamp(n("target_margin") + s.margin, -1, 0.95);
  if (s.capital) for (const k of ["sales_to_capital", "sales_to_capital_6_10"]) out[k] = n(k) * (1 + s.capital);
  if (s.tax) for (const k of ["effective_tax", "marginal_tax"]) out[k] = clamp(n(k) + s.tax, 0, 0.6);
  return out;
}

// ---- companies

export type Company = {
  ticker: string;
  cur: string;
  base: string;
  /** market cap, US$m */
  cap: number;
  fx: number;
  book: number;
  method: Method;
  /** set for the companies on equity.ts's model */
  size?: Size;
  /** close in the reporting currency, per listed share: what the DCF's market weights use */
  price: number;
  v: Values;
};

export class Book {
  readonly companies = new Map<string, Company>();
  constructor(readonly table: ScenarioTable) {
    for (const [ticker, c] of Object.entries(table.companies)) {
      const v: Values = { ...table.common, initial_wacc: null, terminal_growth: null, terminal_wacc: null, terminal_roic: null };
      table.fields.forEach((k, i) => (v[k] = c.v[i]));
      const { cap, fx, book } = v as Record<string, number>;
      for (const k of ["cap", "fx", "book"]) delete v[k];
      this.companies.set(ticker, { ticker, cur: c.cur, base: c.base, method: "fcff", cap, fx, book, price: cap / fx / (v.shares as number), v });
    }
    for (const [ticker, c] of Object.entries(table.equity?.companies ?? {})) {
      const v: Values = { terminal_growth: null, terminal_roe: null, cost_of_equity: null, terminal_cost_of_equity: null };
      table.equity!.fields.forEach((k, i) => (v[k] = c.v[i]));
      const { cap, fx, revenue, tax, book } = v as Record<string, number>;
      for (const k of ["cap", "fx", "revenue", "tax"]) delete v[k];
      const size = { revenue, tax, taxed: c.m === "equity" };
      this.companies.set(ticker, { ticker, cur: c.cur, base: c.base, method: c.m, size, cap, fx, book, price: cap / fx / (v.shares as number), v });
    }
  }
}

/** What a company's value is measured from. `price`: its growth (or else its margin, or both) is first set so that it is worth
 *  exactly today's market cap, so a scenario shows what it does to today's price. `model`: the default inputs. */
export type Start = "price" | "model";

const FAST = 0.15; // the most growth the models assume by themselves (finkit GROWTH_CAP)
const solved = new WeakMap<Company, Record<string, number> | null>();
/** The inputs that make the model agree with the company's price; null when neither growth nor margin can. */
export function priced(c: Company): Record<string, number> | null {
  const known = solved.get(c);
  if (known !== undefined) return known;
  const one = [{ inputs: inputsFor(c, {}, "model"), weight: c.fx }];
  let out: Record<string, number> | null = null;
  if (c.size) {
    // a bank's price speaks of the return on its equity; only where no return explains it, of growth
    const r = implied("margin", one, c.cap);
    const g = r?.kind === "found" ? null : implied("growth", one, c.cap);
    if (r?.kind === "found") out = { target_roe: r.level };
    else if (g?.kind === "found") out = { growth_y1: g.level, growth_y2_5: g.level };
    else {
      // a very high price (Welltower): fast growth, and the return that does the rest
      const grown = { growth_y1: FAST, growth_y2_5: FAST };
      const both = implied("margin", [{ ...one[0], inputs: { ...one[0].inputs, ...grown } }], c.cap);
      if (both?.kind === "found") out = { ...grown, target_roe: both.level };
    }
    solved.set(c, out);
    return out;
  }
  const g = implied("growth", one, c.cap);
  const m = g?.kind === "found" ? null : implied("margin", one, c.cap);
  if (g?.kind === "found") out = { growth_y1: g.level, growth_y2_5: g.level };
  else if (m?.kind === "found") out = { target_margin: m.level };
  else if (g) {
    // a price that neither explains alone (Tesla): growth at its limit, and the margin that does the rest. Not where
    // growing that fast costs more than it earns (most property companies): the result would hang on a thread
    const growth_y1 = g.level;
    const inputs = { ...(one[0].inputs as DcfInputs), growth_y1, growth_y2_5: growth_y1 };
    const both = (equity(inputs) ?? 0) > Math.max(0, equity(one[0].inputs) ?? 0) ? implied("margin", [{ ...one[0], inputs }], c.cap) : null;
    if (both?.kind === "found") out = { growth_y1, growth_y2_5: growth_y1, target_margin: both.level };
  }
  solved.set(c, out);
  return out;
}

/** The overrides of a company's default inputs under a scenario: what its Valuation tab needs to show the same value. */
export function companyOverrides(c: Company, s: Scenario, from: Start): Record<string, number> {
  const start = from === "price" ? (priced(c) ?? {}) : {};
  return { ...start, ...overridesFor({ ...c.v, ...start }, s, c.size) };
}
/** Inputs of either model. `size` says what a point of margin is worth to a bank, where it stands next to other companies. */
export type ModelInputs = DcfInputs | (EquityInputs & { size?: Size });
const onEquity = (i: ModelInputs): i is EquityInputs & { size?: Size } => "book" in i;
/** Engine inputs of a company under a scenario. */
export function inputsFor(c: Company, s: Scenario, from: Start): ModelInputs {
  if (c.size) return { ...toEquityInputs(resolveEquity({ ...c.v, ...companyOverrides(c, s, from) })), size: c.size };
  return toInputs(resolve({ ...c.v, ...companyOverrides(c, s, from) }, c.price, c.book)[0]);
}

/** Equity value in the inputs' own currency (millions), or null when the model has no answer. */
const equity = (i: ModelInputs): number | null => {
  const r = onEquity(i) ? runEquity(i) : runDcf(i);
  return r.valid ? r.equity_value : null;
};

// ---- a segment: companies by the part of them that is in it

/** How a company's value is split over its segments: by the profit it reports for them, else by revenue; or all by revenue. */
export type Split = "profit" | "revenue";
/** `share`: of the company's revenue in the segment; `weight`: of its value */
export type Part = { c: Company; share: number; weight: number; inputs: ModelInputs; value: number };
type Member = { c: Company; share: number; weight: number };
export type Left = { ticker: string; name: string; reason: SkipReason; cap: number | null; weight: number };
export type Members = { parts: Member[]; left: Left[] };
export type Rules = { pure: number; sig: number };

/** A segment's companies that can be valued, and the others with the reason. `rules` keeps core companies only:
 *  at least `pure` of their revenue here, or at least `sig` of the segment's revenue (as everywhere in the app). */
export function membersOf(book: Book, screen: Screen, id: string, from: Start, rules: Rules | null = null, split: Split = "profit"): Members {
  const list = screen.membersOf(id);
  const rev = (m: { c: ScreenCompany; share: number }) => (screen.value(m.c, "revenue") ?? 0) * m.share;
  const pool = list.reduce((t, m) => t + rev(m), 0);
  const out: Members = { parts: [], left: [] };
  for (const m of list) {
    const weight = split === "profit" ? m.worth : m.share;
    if (rules && m.share < rules.pure && !(pool > 0 && rev(m) / pool >= rules.sig)) continue;
    const c = book.companies.get(m.c.ticker);
    const reason: SkipReason | null = m.c.issue
      ? "issue"
      : !c
        ? (book.table.skipped[m.c.ticker] ?? "inputs")
        : equity(inputsFor(c, {}, "model")) == null
          ? "invalid"
          : from === "price" && !priced(c)
            ? "unexplained"
            : null;
    if (reason) out.left.push({ ticker: m.c.ticker, name: m.c.name, reason, cap: screen.value(m.c, "market_cap"), weight });
    else out.parts.push({ c: c!, share: m.share, weight });
  }
  return out;
}

/** Each company valued under a scenario, in US$m for the whole company. Equity is never worth less than nothing. */
export function valueParts(parts: Member[], s: Scenario, from: Start): Part[] {
  return parts.map((p) => {
    const inputs = inputsFor(p.c, s, from);
    return { ...p, inputs, value: Math.max(0, equity(inputs) ?? 0) * p.c.fx };
  });
}

export type Total = { cap: number; value: number; gap: number | null; median: number | null };
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** The segment's part of its companies' market caps and values, and the gap between them. */
export function total(parts: Part[]): Total {
  const cap = parts.reduce((t, p) => t + p.weight * p.c.cap, 0);
  const value = parts.reduce((t, p) => t + p.weight * p.value, 0);
  return { cap, value, gap: cap > 0 ? value / cap - 1 : null, median: parts.length >= MIN_PEERS ? median(parts.map((p) => p.value / p.c.cap - 1)) : null };
}

// ---- what prices imply

/** `found`: the points added to every company that make value equal price. Otherwise nothing within the limits does: the
 *  price asks for more than the highest (`above`) or less than the lowest (`below`). `level` is the group's resulting
 *  growth or margin (the limit when not found), `model` the one at the inputs given. `of`: where every company is on
 *  equity.ts's model, growth is that of its equity, and its return on equity takes the place of the margin. */
export type Implied = { kind: "found" | "above" | "below"; shift: number; level: number; model: number; of: "growth" | "margin" | "roe" };
type Weighted = { inputs: ModelInputs; weight: number }; // weight: part of the company x fx, so that values add up in US$

const STEP = 0.02;
/** The group's growth a year: outside this, margins are the likelier reason. And points of margin added. */
export const GROWTH_RANGE = [-0.1, 0.6] as const;
const MARGIN_SHIFT = 0.6;

const fiveYears = (i: ModelInputs) => (1 + i.growth_y1) * (1 + i.growth_y2_5) ** 4;
/** Growth is an even rate over the first five years, so that one freak year (a memory maker's 300%) doesn't carry it. */
const shifted = {
  growth: (i: ModelInputs, d: number): ModelInputs => {
    const g = Math.max(-0.9, fiveYears(i) ** 0.2 - 1 + d);
    return { ...i, growth_y1: g, growth_y2_5: g };
  },
  margin: (i: ModelInputs, d: number): ModelInputs =>
    onEquity(i)
      ? { ...i, target_roe: clamp(i.target_roe + d * (i.size ? perMargin(i.size, i.book) : 0), ...ROE_LIMITS) }
      : { ...i, target_margin: clamp(i.target_margin + d, -1, 0.95) },
  roe: (i: ModelInputs, d: number): ModelInputs => (onEquity(i) ? { ...i, target_roe: clamp(i.target_roe + d, ...ROE_LIMITS) } : i),
};
const sales = (i: ModelInputs) => (onEquity(i) ? Math.max(0, i.size?.revenue ?? 0) : i.revenue);
/** Long-run operating margin; for a bank, the one that earns its return on equity. */
const margin = (i: ModelInputs) => {
  if (!onEquity(i)) return i.target_margin;
  const per = i.size ? perMargin(i.size, i.book) : 0;
  return per > 0 ? i.target_roe / per : 0;
};
/** The group's revenue growth a year over the first five years, its margin on year-5 revenue, or its return on equity. */
const level = {
  growth: (ps: Weighted[]) => {
    const size = (i: ModelInputs) => (alone(ps) && onEquity(i) ? i.book : sales(i));
    const now = ps.reduce((t, p) => t + p.weight * size(p.inputs), 0);
    const then = ps.reduce((t, p) => t + p.weight * size(p.inputs) * fiveYears(p.inputs), 0);
    return now > 0 ? (then / now) ** 0.2 - 1 : 0;
  },
  margin: (ps: Weighted[]) => {
    const rev = ps.reduce((t, p) => t + p.weight * sales(p.inputs) * fiveYears(p.inputs), 0);
    return rev > 0 ? ps.reduce((t, p) => t + p.weight * sales(p.inputs) * fiveYears(p.inputs) * margin(p.inputs), 0) / rev : 0;
  },
  roe: (ps: Weighted[]) => {
    const own = ps.flatMap((p) => (onEquity(p.inputs) ? [{ book: p.weight * p.inputs.book * fiveYears(p.inputs), roe: p.inputs.target_roe }] : []));
    const book = own.reduce((t, p) => t + p.book, 0);
    return book > 0 ? own.reduce((t, p) => t + p.book * p.roe, 0) / book : 0;
  },
};
const alone = (ps: Weighted[]) => ps.every((p) => onEquity(p.inputs));

/** The same number of points added to every company's growth (years 1-5) or long-run margin so that the group is worth
 *  `target` (US$m). It looks up from the model's own figure when the price is above the value, down when below, and
 *  takes the nearest answer: past some point, growth that needs much capital adds no more value. */
export function implied(ask: "growth" | "margin", ps: Weighted[], target: number): Implied | null {
  if (!ps.length || !(target > 0)) return null;
  const what = ask === "margin" && alone(ps) ? "roe" : ask;
  const at = (d: number) => ps.map((p) => ({ ...p, inputs: shifted[what](p.inputs, d) }));
  const gap = (d: number) => at(d).reduce((t, p) => t + p.weight * Math.max(0, equity(p.inputs) ?? 0), 0) - target;
  const model = level[what](ps);
  const start = gap(0);
  const up = start < 0;
  const end = what !== "growth" ? (up ? MARGIN_SHIFT : -MARGIN_SHIFT) : GROWTH_RANGE[up ? 1 : 0] - model;
  const none = (): Implied => ({ kind: up ? "above" : "below", shift: end, level: what === "growth" ? GROWTH_RANGE[up ? 1 : 0] : level[what](at(end)), model, of: what });
  if (up ? end <= 0 : end >= 0) return none();
  const n = Math.ceil(Math.abs(end) / STEP);
  let near = 0;
  for (let k = 1; k <= n; k++) {
    const far = (end * k) / n;
    if (gap(far) >= 0 === up) {
      let [lo, hi] = [near, far];
      for (let i = 0; i < 30; i++) {
        const mid = (lo + hi) / 2;
        if (gap(mid) >= 0 === up) hi = mid;
        else lo = mid;
      }
      return { kind: "found", shift: hi, level: level[what](at(hi)), model, of: what };
    }
    near = far;
  }
  return none();
}
/** What one company's price implies, from the inputs of its Valuation tab; `cap` in millions of the inputs' currency. */
export const impliedOne = (what: "growth" | "margin", inputs: ModelInputs, cap: number) => implied(what, [{ inputs, weight: 1 }], cap);
export const impliedBy = (what: "growth" | "margin", parts: Part[]): Implied | null =>
  implied(what, parts.map((p) => ({ inputs: p.inputs, weight: p.weight * p.c.fx })), total(parts).cap);

const MOSTLY = 0.75;
/** The companies a segment's implied figures are read from: where at least three quarters of its market value is in banks,
 *  insurers or property companies, those alone, so that the answer is the return on equity their prices need. */
export function speaking(parts: Part[]): Part[] {
  const own = parts.filter((p) => p.c.size);
  return own.length && total(own).cap >= MOSTLY * total(parts).cap ? own : parts;
}

// ---- the page's words and tables

export const REASONS: Record<SkipReason, string> = {
  financial: "banks and insurers whose equity is negative or not reported",
  inputs: "no operating income, debt, cash or equity figure in the latest report",
  price: "no recent share price",
  fx: "no exchange rate",
  security: "only preferred shares or notes are listed",
  stale: "latest figures more than 18 months old",
  issue: "figures the data check doubts",
  invalid: "the model gives no value",
  unexplained: "no growth or margin explains the price",
};

/** A shift in words: "+1 pt", "−10%". */
export function showShift(d: ShiftDef, v: number): string {
  const n = Math.abs(tidy(v * 100));
  return `${v > 0 ? "+" : v < 0 ? "−" : ""}${n}${d.relative ? "%" : n === 1 ? " pt" : " pts"}`;
}
export const describe = (s: Scenario): string =>
  PRESETS.find((p) => encodeScenario(p.s) === encodeScenario(s))?.label ??
  (SHIFTS.filter((d) => s[d.key]).map((d) => `${d.label} ${showShift(d, s[d.key]!)}`).join(", ") || "No change");

export type Row = { ticker: string; name: string; share: number; weight: number; cap: number; base: number; value: number; change: number | null; gap: number; implied: Implied | null };
/** One row per company: market cap and value of the whole company in US$m. */
export function rowsOf(screen: Screen, base: Part[], now: Part[]): Row[] {
  return now.map((p, i) => ({
    ticker: p.c.ticker,
    name: screen.byTicker.get(p.c.ticker)?.name ?? p.c.ticker,
    share: p.share,
    weight: p.weight,
    cap: p.c.cap,
    base: base[i].value,
    value: p.value,
    change: base[i].value > 0 ? p.value / base[i].value - 1 : null,
    gap: p.value / p.c.cap - 1,
    implied: impliedOf(p.c),
  }));
}
const growth = new WeakMap<Company, Implied | null>();
/** The growth a company's price implies, or the return on equity for a bank, insurer or REIT, everything else at the
 *  model's defaults. */
export function impliedOf(c: Company): Implied | null {
  let g = growth.get(c);
  if (g === undefined) growth.set(c, (g = implied(c.size ? "margin" : "growth", [{ inputs: inputsFor(c, {}, "model"), weight: c.fx }], c.cap)));
  return g;
}

export function scenarioCsv(rows: Row[], s: Scenario, from: Start): string {
  const q = (v: unknown) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const n = (v: number | null | undefined, d = 4) => (v == null ? null : Number(v.toFixed(d)));
  const head = ["ticker", "name", "share_in_segment", "share_of_value", "market_cap_usd_m", "value_before_usd_m", "value_in_scenario_usd_m", "change", "value_vs_price", "implied_growth_5y", "model_growth_5y", "implied_roe", "model_roe", "scenario", "start"];
  const body = rows.map((r) => [
    r.ticker, r.name, n(r.share), n(r.weight), n(r.cap, 1), n(r.base, 1), n(r.value, 1), n(r.change), n(r.gap),
    ...(["growth", "roe"] as const).flatMap((of) => (r.implied?.of === of ? [r.implied.kind === "found" ? n(r.implied.level) : null, n(r.implied.model)] : [null, null])),
    encodeScenario(s) || "base", from,
  ]);
  return [head, ...body].map((r) => r.map(q).join(",")).join("\n") + "\n";
}
