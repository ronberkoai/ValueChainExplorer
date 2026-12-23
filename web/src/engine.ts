// The valuation engine in the browser: the same Damodaran-style FCFF DCF, sensitivity grid, tornado and Monte Carlo
// that the backend runs through finkit (finkit.dcf, finkit.valuation, finkit.montecarlo), ported line for line. Banks,
// insurers and property companies run on equity.ts instead, with the same Monte Carlo.
// A static snapshot (no server) carries one compact `ValuationBase` per company (backend `valuation.base`), and
// `revalue` turns it into the same answer the server gives for any price, overrides and Monte Carlo settings.
// engine.test.ts checks it against backend answers in engine.cases.json (see backend/tests/engine_cases.py).
import type { DcfValuation, EquityValuation, InputUnit, MarketInputs, McSpec, MonteCarlo, ValInput, Valuation, ValuationRequest } from "./api";
import { EQUITY_LINKED, equitySensitivity, resolveEquity, runEquity, toEquityInputs, type EquityInputs } from "./equity";

export const YEARS = 10;
const HIGH = 5;
const T = Array.from({ length: YEARS }, (_, i) => i + 1);

/** Engine inputs in model units (rates as decimals, money in millions). */
export type DcfInputs = {
  revenue: number;
  operating_income: number;
  growth_y1: number;
  growth_y2_5: number;
  terminal_growth: number;
  target_margin: number;
  margin_convergence_year: number;
  sales_to_capital: number;
  sales_to_capital_6_10: number | null; // null: same as years 1-5
  effective_tax: number;
  marginal_tax: number;
  initial_wacc: number;
  terminal_wacc: number;
  terminal_roic: number | null; // null: equal to the terminal cost of capital
  cash: number;
  debt: number;
  shares: number;
  nol: number;
  failure_prob: number;
  distress_proceeds: number;
  minority_interests: number;
  non_operating_assets: number;
  options_value: number;
};

export type DcfResult = {
  valid: boolean;
  value_per_share: number;
  equity_value: number;
  value_of_operations: number;
  pv_fcff: number;
  pv_terminal: number;
  terminal_value: number;
  growth: number[];
  revenue: number[];
  margin: number[];
  ebit: number[];
  tax_rate: number[];
  nopat: number[];
  reinvestment: number[];
  fcff: number[];
  wacc: number[];
  discount_factor: number[];
};

/** Years 1-5 at `start`, years 6-10 moving linearly to `end` (reached in year 10). */
const slide = (start: number, end: number) => T.map((t) => start + (end - start) * (Math.max(t - HIGH, 0) / (YEARS - HIGH)));

/** finkit.dcf.run_dcf for one set of inputs (reinvestment leads growth by one year, as in Damodaran's sheet). */
export function runDcf(a: DcfInputs, lag = 1): DcfResult {
  const s2c610 = a.sales_to_capital_6_10 ?? a.sales_to_capital;
  const roic = a.terminal_roic ?? a.terminal_wacc;
  const g = a.terminal_growth;

  const growth = T.map((t) => (t === 1 ? a.growth_y1 : t <= HIGH ? a.growth_y2_5 : 0));
  const tail = slide(a.growth_y2_5, g);
  for (let j = HIGH; j < YEARS; j++) growth[j] = tail[j];
  const revenue: number[] = [];
  growth.reduce((r, gr) => {
    const next = r * (1 + gr);
    revenue.push(next);
    return next;
  }, a.revenue);

  const base = a.operating_income / a.revenue;
  const conv = a.margin_convergence_year;
  const tm = a.target_margin;
  const margin = T.map((t) => (t >= conv ? tm : tm - ((tm - base) * (conv - t)) / conv));
  const ebit = revenue.map((r, j) => r * margin[j]);

  const tax_rate = slide(a.effective_tax, a.marginal_tax);
  let nol = a.nol;
  const taxes = ebit.map((e, j) => {
    const profit = Math.max(e, 0);
    const loss = Math.max(-e, 0);
    const used = Math.min(nol, profit);
    nol = nol - used + loss;
    return (profit - used) * tax_rate[j];
  });
  const nopat = ebit.map((e, j) => e - taxes[j]);

  const path = [a.revenue, ...revenue];
  for (let k = 1; k <= lag; k++) path.push(revenue[YEARS - 1] * (1 + g) ** k);
  const reinvestment = T.map((t, j) => (path[1 + lag + j] - path[lag + j]) / (t <= HIGH ? a.sales_to_capital : s2c610));
  const fcff = nopat.map((n, j) => n - reinvestment[j]);

  const wacc = slide(a.initial_wacc, a.terminal_wacc);
  const discount_factor: number[] = [];
  wacc.reduce((d, w) => {
    const next = d / (1 + w);
    discount_factor.push(next);
    return next;
  }, 1);
  const pv_fcff = fcff.reduce((s, f, j) => s + f * discount_factor[j], 0);

  const ebit11 = revenue[YEARS - 1] * (1 + g) * margin[YEARS - 1];
  const nopat11 = ebit11 > 0 ? ebit11 * (1 - a.marginal_tax) : ebit11;
  const terminal_value = (nopat11 * (1 - g / roic)) / (a.terminal_wacc - g);
  const pv_terminal = terminal_value * discount_factor[YEARS - 1];

  const going = pv_fcff + pv_terminal;
  const p = a.failure_prob;
  const value_of_operations = going * (1 - p) + p * a.distress_proceeds * going;
  const equity_value =
    value_of_operations + a.cash + a.non_operating_assets - a.debt - a.minority_interests - a.options_value;
  const value_per_share = equity_value / a.shares;

  const valid =
    a.terminal_wacc > g &&
    a.sales_to_capital > 0 &&
    s2c610 > 0 &&
    roic > 0 &&
    a.shares > 0 &&
    a.revenue > 0 &&
    conv > 0 &&
    wacc.every((w) => w > -1) &&
    p >= 0 &&
    p <= 1 &&
    Number.isFinite(value_per_share);
  const v = (x: number) => (valid ? x : NaN);
  return {
    valid,
    value_per_share: v(value_per_share),
    equity_value: v(equity_value),
    value_of_operations: v(value_of_operations),
    pv_fcff: v(pv_fcff),
    pv_terminal: v(pv_terminal),
    terminal_value: v(terminal_value),
    growth,
    revenue,
    margin,
    ebit,
    tax_rate,
    nopat,
    reinvestment,
    fcff,
    wacc,
    discount_factor,
  };
}

// ---- linked inputs (finkit.valuation.cost_of_capital / resolve)

export type CostOfCapital = DcfValuation["cost_of_capital"];
export type Values = Record<string, number | null>;
const LINKED = ["initial_wacc", "terminal_growth", "terminal_wacc", "terminal_roic"];

export function costOfCapital(v: Values, price: number | null, bookEquity: number): CostOfCapital {
  const market = price != null && price > 0;
  const equity = market ? price * (v.shares as number) : bookEquity;
  const debt = v.debt as number;
  const t = v.marginal_tax as number;
  const rf = v.risk_free as number;
  const de = debt / equity;
  const beta = (v.unlevered_beta as number) * (1 + (1 - t) * de);
  const ke = rf + beta * (v.erp as number);
  const kd = rf + (v.default_spread as number);
  const total = equity + debt;
  return {
    debt_to_equity: de,
    equity_weight: equity / total,
    levered_beta: beta,
    cost_of_equity: ke,
    pre_tax_cost_of_debt: kd,
    after_tax_cost_of_debt: kd * (1 - t),
    wacc: (ke * equity) / total + (kd * (1 - t) * debt) / total,
    equity_basis: market ? "market" : "book",
  };
}

export function resolve(values: Values, price: number | null, bookEquity: number): [Values, CostOfCapital] {
  const out = { ...values };
  const coc = costOfCapital(out, price, bookEquity);
  if (out.initial_wacc == null) out.initial_wacc = coc.wacc;
  if (out.terminal_growth == null) out.terminal_growth = out.risk_free;
  if (out.terminal_wacc == null) out.terminal_wacc = (out.risk_free as number) + (out.erp as number);
  return [out, coc];
}

export const toInputs = (v: Values): DcfInputs => ({
  revenue: v.revenue as number,
  operating_income: v.operating_income as number,
  growth_y1: v.growth_y1 as number,
  growth_y2_5: v.growth_y2_5 as number,
  terminal_growth: v.terminal_growth as number,
  target_margin: v.target_margin as number,
  margin_convergence_year: v.margin_convergence_year as number,
  sales_to_capital: v.sales_to_capital as number,
  sales_to_capital_6_10: v.sales_to_capital_6_10 ?? null,
  effective_tax: v.effective_tax as number,
  marginal_tax: v.marginal_tax as number,
  initial_wacc: v.initial_wacc as number,
  terminal_wacc: v.terminal_wacc as number,
  terminal_roic: v.terminal_roic ?? null,
  cash: v.cash as number,
  debt: v.debt as number,
  shares: v.shares as number,
  nol: v.nol ?? 0,
  failure_prob: v.failure_prob ?? 0,
  distress_proceeds: v.distress_proceeds ?? 0.5,
  minority_interests: v.minority_interests ?? 0,
  non_operating_assets: v.non_operating_assets ?? 0,
  options_value: v.options_value ?? 0,
});

/** Value per share as cost of capital (both rates) and terminal growth shift (finkit sensitivity_grid). */
export function sensitivity(inp: DcfInputs, shifts = [-0.01, -0.005, 0, 0.005, 0.01]) {
  return {
    wacc: shifts.map((s) => inp.initial_wacc + s),
    growth: shifts.map((s) => inp.terminal_growth + s),
    values: shifts.map((dw) =>
      shifts.map((dg) =>
        num(
          runDcf({
            ...inp,
            initial_wacc: inp.initial_wacc + dw,
            terminal_wacc: inp.terminal_wacc + dw,
            terminal_growth: inp.terminal_growth + dg,
          }).value_per_share,
        ),
      ),
    ),
  };
}

// ---- Monte Carlo (finkit.montecarlo)

export const KINDS: Record<string, string[]> = {
  Fixed: ["value"],
  Normal: ["mean", "sd"],
  Triangular: ["low", "mode", "high"],
  Uniform: ["low", "high"],
  Lognormal: ["mean", "sd"],
};
/** Inputs that can be uncertain, in finkit's order, with the range draws are clipped to. */
const DCF_VARIABLES: [keyof DcfInputs, number, number][] = [
  ["growth_y1", -0.9, 3.0],
  ["growth_y2_5", -0.9, 3.0],
  ["terminal_growth", -0.05, 0.1],
  ["target_margin", -1.0, 0.95],
  ["margin_convergence_year", 1.0, 10.0],
  ["sales_to_capital", 0.05, 50.0],
  ["sales_to_capital_6_10", 0.05, 50.0],
  ["effective_tax", 0.0, 0.6],
  ["initial_wacc", 0.01, 0.4],
  ["terminal_wacc", 0.01, 0.4],
  ["failure_prob", 0.0, 1.0],
];
const DCF_SPREAD: Record<string, number> = {
  growth_y1: 0.03,
  growth_y2_5: 0.05,
  terminal_growth: 0.005,
  target_margin: 0.04,
  margin_convergence_year: 2.0,
  sales_to_capital: 0.25,
  sales_to_capital_6_10: 0.25,
  effective_tax: 0.03,
  initial_wacc: 0.0075,
  terminal_wacc: 0.0075,
  failure_prob: 0.05,
};
const RELATIVE = new Set(["sales_to_capital", "sales_to_capital_6_10"]);
const DCF_KINDS: Record<string, string> = {
  growth_y2_5: "Triangular",
  target_margin: "Normal",
  sales_to_capital: "Uniform",
  initial_wacc: "Normal",
};

/** What the simulation needs to know of a model: how to run it, and which inputs can be uncertain and by how much. */
type Model<I> = {
  run: (i: I) => { valid: boolean; value_per_share: number };
  variables: [keyof I & string, number, number][];
  spread: Record<string, number>;
  kinds: Record<string, string>;
};
const DCF: Model<DcfInputs> = { run: runDcf, variables: DCF_VARIABLES, spread: DCF_SPREAD, kinds: DCF_KINDS };
const EQUITY: Model<EquityInputs> = {
  run: runEquity,
  variables: [
    ["growth_y1", -0.9, 3.0],
    ["growth_y2_5", -0.9, 3.0],
    ["terminal_growth", -0.05, 0.1],
    ["target_roe", -1.0, 2.0],
    ["roe_convergence_year", 1.0, 10.0],
    ["cost_of_equity", 0.01, 0.4],
    ["terminal_cost_of_equity", 0.01, 0.4],
  ],
  spread: {
    growth_y1: 0.03,
    growth_y2_5: 0.03,
    terminal_growth: 0.005,
    target_roe: 0.03,
    roe_convergence_year: 2.0,
    cost_of_equity: 0.0075,
    terminal_cost_of_equity: 0.0075,
  },
  kinds: { growth_y2_5: "Triangular", target_roe: "Normal", cost_of_equity: "Normal" },
};

function suggestParams<I>(m: Model<I>, kind: string, key: string, base: number): number[] {
  const d = m.spread[key] * (RELATIVE.has(key) ? Math.abs(base) : 1);
  if (kind === "Normal") return [base, d];
  if (kind === "Triangular") return [base - d, base, base + d];
  if (kind === "Uniform") return [base - d, base + d];
  if (kind === "Lognormal") return base > 0 ? [base, d] : [Math.max(d, 1e-6), d];
  return [base];
}

function defaultSpecs<I>(m: Model<I>, base: Partial<Record<string, number | null>>): Record<string, McSpec> {
  const out: Record<string, McSpec> = {};
  for (const [k] of m.variables) {
    const b = base[k];
    if (b == null) continue;
    const kind = m.kinds[k] ?? "Fixed";
    out[k] = { kind, params: suggestParams(m, kind, k, b) };
  }
  return out;
}

export function checkSpec(s: McSpec): void {
  const p = s.params;
  if (!(s.kind in KINDS)) throw new Error(`Unknown distribution '${s.kind}'.`);
  if (p.length !== KINDS[s.kind].length) throw new Error(`${s.kind} needs ${KINDS[s.kind].join(", ")}.`);
  if ((s.kind === "Normal" || s.kind === "Lognormal") && p[1] < 0) throw new Error("Standard deviation can't be negative.");
  if (s.kind === "Lognormal" && p[0] <= 0) throw new Error("Lognormal needs a positive mean.");
  if (s.kind === "Triangular" && !(p[0] <= p[1] && p[1] <= p[2])) throw new Error("Triangular needs low <= mode <= high.");
  if (s.kind === "Uniform" && p[0] > p[1]) throw new Error("Uniform needs low <= high.");
}

/** Seeded generator (mulberry32): the same seed always gives the same draws. */
export function rng(seed: number) {
  let a = seed >>> 0;
  const uniform = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  let spare: number | null = null;
  const normal = () => {
    if (spare != null) {
      const s = spare;
      spare = null;
      return s;
    }
    let u = 0;
    while (u === 0) u = uniform();
    const r = Math.sqrt(-2 * Math.log(u));
    const th = 2 * Math.PI * uniform();
    spare = r * Math.sin(th);
    return r * Math.cos(th);
  };
  return { uniform, normal };
}

const lognormalMuSigma = (mean: number, sd: number) => {
  const s2 = Math.log(1 + (sd / mean) ** 2);
  return [Math.log(mean) - s2 / 2, Math.sqrt(s2)];
};

function triangular(a: number, c: number, b: number, q: number) {
  if (a === b) return a;
  const cut = (c - a) / (b - a);
  return q < cut ? a + Math.sqrt(q * (b - a) * (c - a)) : b - Math.sqrt((1 - q) * (b - a) * (b - c));
}

export function sample(s: McSpec, n: number, r: ReturnType<typeof rng>): Float64Array {
  const p = s.params;
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (s.kind === "Fixed") out[i] = p[0];
    else if (s.kind === "Normal") out[i] = p[0] + p[1] * r.normal();
    else if (s.kind === "Triangular") out[i] = triangular(p[0], p[1], p[2], r.uniform());
    else if (s.kind === "Uniform") out[i] = p[0] + (p[1] - p[0]) * r.uniform();
    else {
      const [mu, sigma] = lognormalMuSigma(p[0], p[1]);
      out[i] = Math.exp(mu + sigma * r.normal());
    }
  }
  return out;
}

/** Inverse of the standard normal CDF (Acklam, relative error below 1.2e-9). */
export function normInv(q: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  let x: number;
  if (q < lo) {
    const s = Math.sqrt(-2 * Math.log(q));
    x = (((((c[0] * s + c[1]) * s + c[2]) * s + c[3]) * s + c[4]) * s + c[5]) / ((((d[0] * s + d[1]) * s + d[2]) * s + d[3]) * s + 1);
  } else if (q <= 1 - lo) {
    const s = q - 0.5;
    const r = s * s;
    x = ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * s) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
  } else {
    const s = Math.sqrt(-2 * Math.log(1 - q));
    x = -(((((c[0] * s + c[1]) * s + c[2]) * s + c[3]) * s + c[4]) * s + c[5]) / ((((d[0] * s + d[1]) * s + d[2]) * s + d[3]) * s + 1);
  }
  return x;
}

export function quantile(s: McSpec, q: number): number {
  const p = s.params;
  if (s.kind === "Fixed") return p[0];
  if (s.kind === "Normal") return p[1] === 0 ? p[0] : p[0] + p[1] * normInv(q);
  if (s.kind === "Uniform") return p[0] + q * (p[1] - p[0]);
  if (s.kind === "Triangular") return triangular(p[0], p[1], p[2], q);
  const [mu, sigma] = lognormalMuSigma(p[0], p[1]);
  return sigma > 0 ? Math.exp(mu + sigma * normInv(q)) : p[0];
}

/** numpy.percentile with linear interpolation, on sorted values. */
export function percentile(sorted: ArrayLike<number>, pct: number): number {
  const n = sorted.length;
  const h = ((n - 1) * pct) / 100;
  const i = Math.floor(h);
  return i + 1 < n ? sorted[i] + (h - i) * (sorted[i + 1] - sorted[i]) : sorted[n - 1];
}

function histogram(sorted: Float64Array, bins = 30) {
  if (!sorted.length) return { edges: [], counts: [] };
  const lo = percentile(sorted, 0.5);
  let hi = percentile(sorted, 99.5);
  if (hi <= lo) hi = lo + 1;
  const w = (hi - lo) / bins;
  const edges = Array.from({ length: bins + 1 }, (_, i) => lo + i * w);
  const counts = new Array(bins).fill(0);
  for (const v of sorted) {
    const x = Math.min(Math.max(v, lo), hi);
    counts[Math.min(Math.floor((x - lo) / w), bins - 1)]++;
  }
  return { edges, counts };
}

export const PERCENTILES = [5, 10, 25, 50, 75, 90, 95];

const within = (x: number, lo: number, hi: number) => Math.min(Math.max(x, lo), hi);

function simulate<I>(
  model: Model<I>,
  base: I,
  specs: Record<string, McSpec>,
  n: number,
  price: number | null,
  seed = 42,
): Omit<MonteCarlo, "kinds"> {
  const r = rng(seed);
  const draws: Record<string, Float64Array> = {};
  for (const [k, lo, hi] of model.variables) if (specs[k]) draws[k] = sample(specs[k], n, r).map((x) => within(x, lo, hi));
  const vals: number[] = [];
  for (let i = 0; i < n; i++) {
    const inp = { ...base };
    for (const k in draws) (inp as Record<string, number | null>)[k] = draws[k][i];
    const res = model.run(inp);
    if (res.valid) vals.push(res.value_per_share);
  }
  const sorted = Float64Array.from(vals).sort();
  const m = sorted.length;
  const mean = m ? sorted.reduce((s, v) => s + v, 0) / m : null;
  const sd = m && mean != null ? Math.sqrt(sorted.reduce((s, v) => s + (v - mean) ** 2, 0) / m) : null;
  return {
    runs: n,
    valid_share: m / n,
    mean,
    sd,
    percentiles: Object.fromEntries(PERCENTILES.map((p) => [String(p), m ? percentile(sorted, p) : null])),
    p_above_price: price ? (m ? vals.filter((v) => v > price).length / m : null) : null,
    histogram: histogram(sorted),
    specs,
    tornado: tornado(model, base, specs),
  };
}

/** One-at-a-time sensitivity at each uncertain input's 10th and 90th percentile, largest swing first. */
function tornado<I>(model: Model<I>, base: I, specs: Record<string, McSpec>, lowQ = 0.1, highQ = 0.9) {
  const free = model.variables.filter(([k]) => specs[k] && specs[k].kind !== "Fixed");
  const start = { ...base };
  for (const [k] of model.variables) if (specs[k]?.kind === "Fixed") (start as Record<string, number | null>)[k] = specs[k].params[0];
  const rows = free.map(([k, min, max]) => {
    const lo = within(quantile(specs[k], lowQ), min, max);
    const hi = within(quantile(specs[k], highQ), min, max);
    return {
      input: k as string,
      low_input: lo,
      high_input: hi,
      low_value: model.run({ ...start, [k]: lo }).value_per_share,
      high_value: model.run({ ...start, [k]: hi }).value_per_share,
    };
  });
  return rows
    .map((x) => ({ ...x, swing: Math.abs(x.high_value - x.low_value) }))
    .sort((a, b) => b.swing - a.swing)
    .map(({ swing: _s, ...x }) => ({ ...x, low_value: num(x.low_value) as number, high_value: num(x.high_value) as number }));
}

// ---- the whole answer from a snapshot's compact base

/** What a static snapshot keeps per company (backend `valuation.base`). */
type BaseShared = Pick<Valuation, "ticker" | "name" | "currency" | "base_year" | "industry" | "suggested_industry" | "suggested_from" | "damodaran"> & {
  inputs: { key: string; label: string; group: string; unit: InputUnit; source: string; default: number | null; linked: boolean }[];
  notes: string[];
  /** the inputs today's markets replace, and where they came from (snapshots made with macro series only) */
  live?: { inputs: Record<string, { default: number | null; source: string }>; used: MarketInputs["used"] };
};
export type DcfBase = BaseShared & {
  method?: "fcff";
  history: DcfValuation["history"];
  lease_debt: { default: number | null; source: string };
  book_equity_m: number;
};
export type EquityBase = BaseShared & { method: "equity" | "ffo"; history: EquityValuation["equity"]["history"] };
export type ValuationBase = DcfBase | EquityBase;
const isEquityBase = (b: ValuationBase): b is EquityBase => b.method === "equity" || b.method === "ffo";

export const BOOK_NOTE = "No price typed: debt-to-equity uses book equity. Type a price for market weights.";
export const INVALID_NOTE = "No valid value: check that terminal cost of capital stays above terminal growth.";
export const INVALID_EQUITY_NOTE = "No valid value: check that the terminal cost of equity stays above terminal growth.";
export const MAX_RUNS = 50_000;
export const STATIC_INDUSTRY =
  "Changing the industry needs the app's server: this snapshot was valued at its suggested industry.";

const num = (x: number | null | undefined) => (x == null || !Number.isFinite(x) ? null : x);

/** The request laid over a base: which inputs hold, and the parts of the answer both models share. */
function begin(b: ValuationBase, req: ValuationRequest, leases: { default: number | null; source: string } | null) {
  if (req.industry && req.industry !== b.industry) throw new Error(STATIC_INDUSTRY);
  const requested = req.market_inputs ?? "live";
  const live = requested === "live" ? b.live : undefined;
  const inputs = b.inputs.map((i) => (i.key === "debt" && leases ? { ...i, ...leases } : { ...i, ...live?.inputs[i.key] }));
  const overrides = Object.fromEntries(Object.entries(req.overrides ?? {}).filter(([, v]) => v != null)) as Record<string, number>;
  const unknown = Object.keys(overrides).filter((k) => !inputs.some((i) => i.key === k));
  if (unknown.length) throw new Error(`Unknown inputs: ${unknown.sort().join(", ")}`);
  const values: Values = Object.fromEntries(inputs.map((i) => [i.key, i.linked ? null : i.default]));
  Object.assign(values, overrides);
  const price = req.price && req.price > 0 ? req.price : null;
  return {
    values,
    price,
    /** the inputs with what the model fills in (`auto`) and what it used (`value`) */
    show: (auto: Values, value: (key: string) => number | null | undefined) =>
      inputs.map((i): ValInput => ({ ...i, default: i.linked ? num(auto[i.key]) : num(i.default), value: num(value(i.key)), overridden: i.key in overrides })),
    shared: {
      ticker: b.ticker,
      name: b.name,
      currency: b.currency,
      base_year: b.base_year,
      industry: b.industry,
      suggested_industry: b.suggested_industry,
      suggested_from: b.suggested_from,
      industries: [b.industry],
      damodaran: b.damodaran,
      market_inputs: { mode: live ? "live" : "damodaran", requested, live_available: !!b.live, used: live?.used ?? {} } as MarketInputs,
      price,
      include_operating_leases: !!leases,
      monte_carlo: null,
    },
  };
}

function monteCarlo<I>(model: Model<I>, inp: I, resolved: Values, req: ValuationRequest, price: number | null, seed: number): MonteCarlo {
  const specs = defaultSpecs(model, Object.fromEntries(model.variables.map(([k]) => [k, resolved[k] ?? null])));
  for (const [k, s] of Object.entries(req.specs ?? {})) {
    if (!model.variables.some((v) => v[0] === k)) throw new Error(`'${k}' can't be uncertain`);
    checkSpec(s);
    specs[k] = { kind: s.kind, params: s.params.map(Number) };
  }
  const n = Math.max(100, Math.min(Math.round(req.runs ?? 10_000), MAX_RUNS));
  return { ...simulate(model, inp, specs, n, price, seed), kinds: KINDS };
}

/** Everything the server's valuation endpoint returns, computed here from a snapshot's base. */
export const revalue = (b: ValuationBase, req: ValuationRequest, seed = 42): Valuation =>
  isEquityBase(b) ? revalueEquity(b, req, seed) : revalueDcf(b, req, seed);

function revalueEquity(b: EquityBase, req: ValuationRequest, seed: number): EquityValuation {
  const { values, price, show, shared } = begin(b, req, null);
  const auto = resolveEquity({ ...values, ...Object.fromEntries(EQUITY_LINKED.map((k) => [k, null])) });
  auto.terminal_roe = auto.terminal_cost_of_equity;
  const resolved = resolveEquity(values);
  const inp = toEquityInputs(resolved);
  const res = runEquity(inp);
  const vps = res.valid ? num(res.value_per_share) : null;
  return {
    ...shared,
    method: b.method,
    inputs: show(auto, (k) => (k === "terminal_roe" ? (inp.terminal_roe ?? inp.terminal_cost_of_equity) : resolved[k])),
    result: {
      valid: res.valid,
      value_per_share: vps,
      equity_value: num(res.equity_value),
      shares: inp.shares,
      upside: vps != null && price ? vps / price - 1 : null,
    },
    equity: {
      book: inp.book,
      pv_excess: num(res.pv_excess),
      pv_terminal: num(res.pv_terminal),
      projection: {
        years: T,
        growth: res.growth.map(num),
        opening: res.opening.map(num),
        roe: res.roe.map(num),
        income: res.income.map(num),
        paid_out: res.paid_out.map(num),
        cost: res.cost.map(num),
        excess: res.excess.map(num),
        pv_excess: res.excess.map((x, j) => num(x * res.discount_factor[j])),
      },
      history: b.history,
      sensitivity: res.valid ? equitySensitivity(inp) : null,
    },
    monte_carlo: req.monte_carlo && res.valid ? monteCarlo(EQUITY, inp, resolved, req, price, seed) : null,
    notes: res.valid ? b.notes : [...b.notes, INVALID_EQUITY_NOTE],
  };
}

function revalueDcf(b: DcfBase, req: ValuationRequest, seed: number): DcfValuation {
  const { values, price, show, shared } = begin(b, req, req.include_operating_leases ? b.lease_debt : null);
  const [auto] = resolve({ ...values, ...Object.fromEntries(LINKED.map((k) => [k, null])) }, price, b.book_equity_m);
  auto.terminal_roic = auto.terminal_wacc;
  const [resolved, coc] = resolve(values, price, b.book_equity_m);
  const inp = toInputs(resolved);
  const res = runDcf(inp);
  const valid = res.valid;
  const vps = valid ? num(res.value_per_share) : null;

  const notes = [...b.notes];
  if (coc.equity_basis === "book") notes.push(BOOK_NOTE);
  if (!valid) notes.push(INVALID_NOTE);

  return {
    ...shared,
    method: "fcff",
    inputs: show(auto, (k) => (k === "terminal_roic" ? (inp.terminal_roic ?? inp.terminal_wacc) : resolved[k])),
    cost_of_capital: coc,
    result: {
      valid,
      value_per_share: vps,
      equity_value: num(res.equity_value),
      value_of_operations: num(res.value_of_operations),
      pv_fcff: num(res.pv_fcff),
      pv_terminal: num(res.pv_terminal),
      terminal_value: num(res.terminal_value),
      cash: inp.cash,
      debt: inp.debt,
      minority_interests: inp.minority_interests,
      non_operating_assets: inp.non_operating_assets,
      options_value: inp.options_value,
      shares: inp.shares,
      upside: vps != null && price ? vps / price - 1 : null,
    },
    projection: {
      years: T,
      growth: res.growth.map(num),
      revenue: res.revenue.map(num),
      margin: res.margin.map(num),
      ebit: res.ebit.map(num),
      tax_rate: res.tax_rate.map(num),
      nopat: res.nopat.map(num),
      reinvestment: res.reinvestment.map(num),
      fcff: res.fcff.map(num),
      wacc: res.wacc.map(num),
      pv_fcff: res.fcff.map((f, j) => num(f * res.discount_factor[j])),
    },
    history: b.history,
    sensitivity: valid ? sensitivity(inp) : null,
    monte_carlo: req.monte_carlo && valid ? monteCarlo(DCF, inp, resolved, req, price, seed) : null,
    notes,
  };
}
