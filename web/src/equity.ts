// The equity model in the browser: a port of backend equity.py. Banks, insurers and lenders are valued from their return
// on common equity, property companies from funds from operations on equity before property depreciation:
//   value = equity today + present value of (return - cost of equity) x opening equity, year by year.
// engine.ts wraps it into the Valuation tab's answer; engine.test.ts checks it against the backend.

const YEARS = 10;
const HIGH = 5;
const T = Array.from({ length: YEARS }, (_, i) => i + 1);

/** `equity`: common equity and net income; `ffo`: a property company's FFO; `fcff`: the cash-flow DCF of engine.ts. */
export type Method = "fcff" | "equity" | "ffo";

/** Rates as decimals, money in millions. */
export type EquityInputs = {
  book: number;
  base_roe: number;
  growth_y1: number;
  growth_y2_5: number;
  terminal_growth: number;
  target_roe: number;
  roe_convergence_year: number;
  cost_of_equity: number;
  terminal_cost_of_equity: number;
  shares: number;
  terminal_roe: number | null; // null: equal to the terminal cost of equity
};
export type EquityResult = {
  valid: boolean;
  value_per_share: number;
  equity_value: number;
  pv_excess: number;
  pv_terminal: number;
  growth: number[];
  opening: number[];
  roe: number[];
  income: number[];
  paid_out: number[];
  cost: number[];
  excess: number[];
  discount_factor: number[];
};

const late = (t: number) => Math.max(t - HIGH, 0) / (YEARS - HIGH);
const slide = (start: number, end: number) => T.map((t) => start + (end - start) * late(t));

export function runEquity(a: EquityInputs): EquityResult {
  const last = a.terminal_roe ?? a.terminal_cost_of_equity;
  const g = a.terminal_growth;
  const growth = slide(a.growth_y2_5, g);
  growth[0] = a.growth_y1;
  const opening: number[] = [];
  const closing: number[] = [];
  growth.reduce((b, x) => {
    opening.push(b);
    closing.push(b * (1 + x));
    return b * (1 + x);
  }, a.book);
  const conv = a.roe_convergence_year;
  const roe = T.map((t) => {
    const r = a.target_roe - (a.target_roe - a.base_roe) * Math.max((conv - t) / conv, 0);
    return r + (last - r) * late(t);
  });
  const cost = slide(a.cost_of_equity, a.terminal_cost_of_equity);
  const discount_factor: number[] = [];
  cost.reduce((d, c) => {
    discount_factor.push(d / (1 + c));
    return d / (1 + c);
  }, 1);
  const income = roe.map((r, j) => r * opening[j]);
  const excess = roe.map((r, j) => (r - cost[j]) * opening[j]);
  const pv_excess = excess.reduce((s, x, j) => s + x * discount_factor[j], 0);
  const pv_terminal = (((last - a.terminal_cost_of_equity) * closing[YEARS - 1]) / (a.terminal_cost_of_equity - g)) * discount_factor[YEARS - 1];
  const equity_value = a.book + pv_excess + pv_terminal;
  const value_per_share = equity_value / a.shares;
  const valid =
    a.terminal_cost_of_equity > g && a.book > 0 && a.shares > 0 && conv > 0 && cost.every((c) => c > -1) && Number.isFinite(value_per_share);
  const v = (x: number) => (valid ? x : NaN);
  return {
    valid,
    value_per_share: v(value_per_share),
    equity_value: v(equity_value),
    pv_excess: v(pv_excess),
    pv_terminal: v(pv_terminal),
    growth,
    opening,
    roe,
    income,
    paid_out: income.map((x, j) => x - (closing[j] - opening[j])),
    cost,
    excess,
    discount_factor,
  };
}

type Values = Record<string, number | null>;
export const EQUITY_LINKED = ["terminal_growth", "terminal_roe", "cost_of_equity", "terminal_cost_of_equity"];

/** Fills the linked inputs that are left empty (equity.resolve). `terminal_roe` stays empty: the engine reads it as equal to the cost. */
export function resolveEquity(values: Values): Values {
  const v = { ...values };
  const rf = v.risk_free as number;
  const erp = v.erp as number;
  v.terminal_growth ??= rf;
  v.cost_of_equity ??= rf + (v.beta as number) * erp;
  v.terminal_cost_of_equity ??= rf + erp;
  return v;
}

export const toEquityInputs = (v: Values): EquityInputs => ({
  book: v.book as number,
  base_roe: v.base_roe as number,
  growth_y1: v.growth_y1 as number,
  growth_y2_5: v.growth_y2_5 as number,
  terminal_growth: v.terminal_growth as number,
  target_roe: v.target_roe as number,
  roe_convergence_year: v.roe_convergence_year as number,
  cost_of_equity: v.cost_of_equity as number,
  terminal_cost_of_equity: v.terminal_cost_of_equity as number,
  shares: v.shares as number,
  terminal_roe: v.terminal_roe ?? null,
});

const COST_SHIFTS = [-0.01, -0.005, 0, 0.005, 0.01];
const ROE_SHIFTS = [-0.04, -0.02, 0, 0.02, 0.04];
const num = (x: number) => (Number.isFinite(x) ? x : null);

/** Value per share as the cost of equity (both rates) and the long-run return shift. */
export const equitySensitivity = (inp: EquityInputs) => ({
  cost: COST_SHIFTS.map((s) => inp.cost_of_equity + s),
  roe: ROE_SHIFTS.map((s) => inp.target_roe + s),
  values: COST_SHIFTS.map((c) =>
    ROE_SHIFTS.map((r) =>
      num(
        runEquity({
          ...inp,
          cost_of_equity: inp.cost_of_equity + c,
          terminal_cost_of_equity: inp.terminal_cost_of_equity + c,
          target_roe: inp.target_roe + r,
        }).value_per_share,
      ),
    ),
  ),
});
