// Correlations between macro series, computed in the browser from the aligned grids of /api/macro/aligned, so any
// pair, window or lag works without a round trip (and in a static snapshot). Everything runs on changes, never on
// levels: two series that both trend upwards correlate near 1 in levels whether or not they have anything to do
// with each other.
import type { AlignedSeries, MacroFreq } from "./api";

export type Num = number | null;

/** Period-to-period changes: log changes for prices, differences for rates. Null at a gap and in the first period. */
export function changes(s: Pick<AlignedSeries, "kind" | "values">): Num[] {
  return s.values.map((v, i) => {
    const p = i ? s.values[i - 1] : null;
    if (v == null || p == null) return null;
    if (s.kind === "rate") return v - p;
    return v > 0 && p > 0 ? Math.log(v / p) : null;
  });
}

export type Corr = { r: number | null; n: number };
export const MIN_N = 12;

/** Pearson correlation over the periods where both have a value; null under MIN_N of them or without variation. */
export function pearson(xs: Num[], ys: Num[], from = 0, to = xs.length): Corr {
  const f = fit(xs, ys, from, to);
  return { r: f?.r ?? null, n: f?.n ?? count(xs, ys, from, to) };
}
const count = (xs: Num[], ys: Num[], from: number, to: number) => {
  let n = 0;
  for (let i = from; i < to; i++) if (xs[i] != null && ys[i] != null) n++;
  return n;
};

export type Fit = { r: number; n: number; slope: number; intercept: number; sdx: number; sdy: number };
/** Least-squares line of y on x, with the correlation and both standard deviations. */
export function fit(xs: Num[], ys: Num[], from = 0, to = xs.length): Fit | null {
  let n = 0,
    mx = 0,
    my = 0,
    sxx = 0,
    syy = 0,
    sxy = 0;
  for (let i = from; i < to; i++) {
    const x = xs[i];
    const y = ys[i];
    if (x == null || y == null) continue;
    n++;
    const dx = x - mx;
    const dy = y - my;
    mx += dx / n;
    my += dy / n;
    sxx += dx * (x - mx);
    syy += dy * (y - my);
    sxy += dx * (y - my);
  }
  if (n < MIN_N || sxx <= 1e-18 || syy <= 1e-18) return null;
  const slope = sxy / sxx;
  return {
    r: Math.max(-1, Math.min(1, sxy / Math.sqrt(sxx * syy))),
    n,
    slope,
    intercept: my - slope * mx,
    sdx: Math.sqrt(sxx / (n - 1)),
    sdy: Math.sqrt(syy / (n - 1)),
  };
}

/** The size a correlation of unrelated series stays under 95% of the time, for n independent periods (Fisher). */
export const noise = (n: number) => (n > 3 ? Math.tanh(1.96 / Math.sqrt(n - 3)) : 1);
export const isClear = (c: Corr) => c.r != null && Math.abs(c.r) >= noise(c.n);

/** Correlation over the `size` periods ending at each period; null until three quarters of them have both values. */
export function rolling(xs: Num[], ys: Num[], size: number): Num[] {
  return xs.map((_, i) => {
    if (i + 1 < size) return null;
    const c = pearson(xs, ys, i + 1 - size, i + 1);
    return c.n >= size * 0.75 ? c.r : null;
  });
}

/** Correlation of x with y `lag` periods later, for lags -max..max: at positive lags x moves first. */
export function leadLag(xs: Num[], ys: Num[], max: number, from = 0): (Corr & { lag: number })[] {
  return Array.from({ length: 2 * max + 1 }, (_, k) => {
    const lag = k - max;
    const shifted = xs.map((_, i) => ys[i + lag] ?? null);
    return { lag, ...pearson(xs, shifted, from) };
  });
}

/** Sector change less the market's: what is left once the whole market's move is taken out. */
export const relative = (ys: Num[], market: Num[]): Num[] => ys.map((y, i) => (y == null || market[i] == null ? null : y - (market[i] as number)));

export type Shift = { a: string; b: string; now: Corr; before: Corr; z: number };
/** Pairs whose correlation in the last `size` periods differs from the one before them by more than chance (|z| >= 1.96). */
export function shifts(ch: Record<string, Num[]>, ids: string[], size: number): Shift[] {
  const out: Shift[] = [];
  ids.forEach((a, i) =>
    ids.slice(i + 1).forEach((b) => {
      const end = ch[a].length;
      const now = pearson(ch[a], ch[b], Math.max(0, end - size));
      const before = pearson(ch[a], ch[b], 0, Math.max(0, end - size));
      if (now.r == null || before.r == null || now.n < size / 2 || before.n < size) return;
      const at = (r: number) => Math.atanh(Math.max(-0.999, Math.min(0.999, r)));
      const z = (at(now.r) - at(before.r)) / Math.sqrt(1 / (now.n - 3) + 1 / (before.n - 3));
      if (Math.abs(z) >= 1.96) out.push({ a, b, now, before, z });
    }),
  );
  return out.sort((p, q) => Math.abs(q.z) - Math.abs(p.z));
}

export const PER_YEAR: Record<MacroFreq, number> = { weekly: 52, monthly: 12, quarterly: 4 };
/** Periods in a rolling correlation: one year of weeks, three of months, five of quarters. */
export const ROLL: Record<MacroFreq, number> = { weekly: 52, monthly: 36, quarterly: 20 };
/** Window choices in years (0: everything stored) and the default one. */
export const YEARS: Record<MacroFreq, number[]> = { weekly: [1, 3, 5, 10, 0], monthly: [3, 5, 10, 0], quarterly: [5, 10, 0] };
export const DEFAULT_YEARS: Record<MacroFreq, number> = { weekly: 3, monthly: 5, quarterly: 10 };
export const MAX_LAG: Record<MacroFreq, number> = { weekly: 12, monthly: 12, quarterly: 6 };

/** First index of a window of `years` ending at the last period. */
export const windowStart = (periods: number, freq: MacroFreq, years: number) => (years ? Math.max(0, periods - years * PER_YEAR[freq]) : 0);

/** "strong", "moderate", "weak" with the sign, or "no clear link". */
export function describe(c: Corr): string {
  if (c.r == null) return "too little data";
  if (!isClear(c)) return "no clear link";
  const a = Math.abs(c.r);
  return `${a >= 0.6 ? "strong" : a >= 0.3 ? "moderate" : "weak"} ${c.r > 0 ? "positive" : "negative"} link`;
}
