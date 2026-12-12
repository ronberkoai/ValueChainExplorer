import type { MetricDef } from "./api";

const MINUS = "−";

export function pct(v: number | null | undefined, digits = 0): string {
  if (v == null || Number.isNaN(v)) return "–";
  const x = v * 100;
  const s = Math.abs(x).toFixed(digits);
  return (x < 0 && Number(s) !== 0 ? MINUS : "") + s + "%";
}

export function compact(v: number | null | undefined, unit?: string | null): string {
  if (v == null) return "–";
  const a = Math.abs(v);
  const [d, suf] = a >= 1e12 ? [1e12, "T"] : a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e3 ? [1e3, "K"] : [1, ""];
  const n = (v / d).toFixed(a / d >= 100 ? 0 : 1);
  const pre = unit === "USD" ? "$" : "";
  const post = unit && unit !== "USD" ? ` ${unit}` : "";
  return `${pre}${n.replace("-", MINUS)}${suf}${post}`;
}

export function fmt(def: MetricDef, v: number | null | undefined, unit?: string | null): string {
  return def.unit === "ratio" ? pct(v) : compact(v, unit);
}

/** Position of v on the metric's display axis, 0..100. */
export function axisPos(def: MetricDef, v: number): number {
  const lo = def.axis_min ?? 0;
  const hi = def.axis_max ?? 1;
  return Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
}

/** Bar length for a value, measured from zero, as % of the axis span. */
export function barWidth(def: MetricDef, v: number): number {
  const lo = Math.min(def.axis_min ?? 0, 0);
  const hi = def.axis_max ?? 1;
  return Math.max(2, Math.min(100, (Math.abs(v) / (hi - lo)) * 100));
}

export function fiscalYear(period: string): string {
  return "FY" + period.slice(0, 4);
}

/** Points-difference label, e.g. "+23 pts" for ratio metrics. */
export function deltaPts(a: number, b: number): string {
  const d = Math.round((a - b) * 100);
  return `${d >= 0 ? "+" : MINUS}${Math.abs(d)} pts`;
}
