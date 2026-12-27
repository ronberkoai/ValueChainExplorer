import type { Aggregate, MarginDetail, MetricDef } from "./api";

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
  const n = (a / d).toFixed(a / d >= 100 ? 0 : 1);
  const sign = v < 0 && Number(n) !== 0 ? MINUS : "";
  const pre = unit === "USD" ? "$" : "";
  const post = unit && unit !== "USD" ? ` ${unit}` : "";
  return `${sign}${pre}${n}${suf}${post}`;
}

export const usd = (v: number | null | undefined) => compact(v, "USD");

/** A metric value in its unit: 42% for ratios, +1.5 pts for changes in a ratio, 73d for days, 1.5x for multiples. */
const FINE = new Set(["nim", "combined_ratio", "loss_ratio"]); // where a tenth of a point matters
const places = (def: MetricDef) => (FINE.has(def.key) ? 1 : 0);
export function fmt(def: MetricDef, v: number | null | undefined, unit?: string | null): string {
  if (v == null || Number.isNaN(v)) return "–";
  if (def.unit === "ratio") return pct(v, places(def));
  if (def.unit === "points") return `${v < 0 ? MINUS : "+"}${Math.abs(v * 100).toFixed(1)} pts`;
  if (def.unit === "days") return `${Math.round(v)}d`;
  if (def.unit === "multiple") return `${v < 0 ? MINUS : ""}${Math.abs(v).toFixed(1)}x`;
  return compact(v, unit);
}

/** Difference between two values of a metric: "+23 pts" for ratios, "+12d", "+0.4x". */
export function delta(def: MetricDef, a: number, b: number): string {
  const d = a - b;
  const sign = d >= 0 ? "+" : MINUS;
  if (def.unit === "ratio" || def.unit === "points") return `${sign}${Math.abs(d * 100).toFixed(places(def))} pts`;
  if (def.unit === "days") return `${sign}${Math.abs(Math.round(d))}d`;
  return `${sign}${Math.abs(d).toFixed(1)}x`;
}

/** Position of v on the metric's display axis, 0..100. */
export function axisPos(def: MetricDef, v: number): number {
  const lo = def.axis_min ?? 0;
  const hi = def.axis_max ?? 1;
  return Math.max(0, Math.min(100, ((v - lo) / (hi - lo)) * 100));
}

/** How far a multiple is above or below a reference: "+35%". Falls back to the plain difference when either is not above
 *  zero (enterprise value is negative where cash exceeds market cap), as a percentage would mean nothing. */
export function premium(def: MetricDef, v: number, ref: number): string {
  if (v <= 0 || ref <= 0) return delta(def, v, ref);
  const p = Math.round((v / ref - 1) * 100);
  return `${p < 0 ? MINUS : "+"}${Math.abs(p)}%`;
}

/** The metric with an axis that fits this segment's multiples: zero to 2.5 times the top of the middle half. One axis can't
 *  serve both EV / revenue at 2x and P/E at 30x, and one set by the segment stays put when the focus company changes. */
export function multipleAxis(def: MetricDef, a: Aggregate | undefined): MetricDef {
  return a?.mode === "median" && a.p75 > 0 ? { ...def, axis_min: 0, axis_max: a.p75 * 2.5 } : def;
}

/** Bar length for a value, measured from zero, as % of the axis span. */
export function barWidth(def: MetricDef, v: number): number {
  const lo = Math.min(def.axis_min ?? 0, 0);
  const hi = def.axis_max ?? 1;
  return Math.max(2, Math.min(100, (Math.abs(v) / (hi - lo)) * 100));
}

/** Far outside the metric's usual range (more than one axis span beyond it), e.g. capex at 3x revenue. */
export function isOutlier(def: MetricDef, v: number | null | undefined): boolean {
  if (v == null || def.axis_min == null || def.axis_max == null) return false;
  const span = def.axis_max - def.axis_min;
  return v > def.axis_max + span || v < def.axis_min - span;
}

export function fiscalYear(period: string | null | undefined): string {
  return period ? "FY" + period.slice(0, 4) : "";
}

export const LTM_SOURCE = "sec-ltm";
export const QUARTER_SOURCE = "sec-quarter"; // the latest fiscal quarter (backend quarters.py)

/** "FY2025", or "LTM Q3'26" for the last twelve months to a 10-Q period end: the calendar quarter most of its last
 *  three months fall in (a 52/53-week period can end a few weeks into the next quarter). */
export function periodLabel(period: string | null | undefined, ltm?: boolean | string | null): string {
  if (!period) return "";
  const isLtm = ltm === true || ltm === LTM_SOURCE;
  const isQuarter = ltm === QUARTER_SOURCE;
  if (ltm === "massive") return `to ${period}`; // from share prices
  if (!isLtm && !isQuarter) return fiscalYear(period);
  const d = new Date(Date.parse(period.slice(0, 10) + "T00:00:00Z") - 45 * 864e5);
  return `${isLtm ? "LTM " : ""}Q${Math.floor(d.getUTCMonth() / 3) + 1}'${String(d.getUTCFullYear() % 100).padStart(2, "0")}`;
}

/** How a segment's figure is summarised across its companies. */
export type Avg = "median" | "mean" | "revenue" | "ev";
export const AVGS: { id: Avg; label: string; long: string }[] = [
  { id: "median", label: "Median", long: "Median" },
  { id: "mean", label: "Average", long: "Simple average" },
  { id: "revenue", label: "Revenue-weighted", long: "Revenue-weighted average" },
  { id: "ev", label: "EV-weighted", long: "EV-weighted average" },
];
/** Field holding the chosen average, in an aggregate and in a history series. */
export const AVG_FIELD = { median: "median", mean: "mean", revenue: "rev_wmean", ev: "ev_wmean" } as const;

/** The number to show for an aggregate under the chosen average, or null when it has none (too few companies,
 *  or too few with a weight). A value reported for the segment itself is shown whatever the choice. */
export function aggValue(a: Aggregate | undefined, avg: Avg = "median"): number | null {
  if (!a) return null;
  if (a.mode === "direct") return a.value;
  if (a.mode !== "median") return null;
  if (avg === "median") return a.value;
  return a[AVG_FIELD[avg]] ?? null;
}

/** What a segment earns, in one figure: its operating margin, or its return on equity where most companies report no
 *  operating income (banks and insurers; the few that do, such as insurance brokers, would speak for all). */
export function earns(metrics: Record<string, Aggregate> | undefined, avg: Avg = "median"): { roe: boolean; value: number | null } {
  const [om, roe] = [metrics?.operating_margin, metrics?.roe];
  const n = (a: Aggregate | undefined) => (a?.mode === "median" ? a.n : 0);
  const own = aggValue(roe, avg) != null && (aggValue(om, avg) == null || n(roe) > 2 * n(om));
  return { roe: own, value: aggValue(own ? roe : om, avg) };
}

/** Fill colour for an operating-margin style value: red for losses, then a teal ramp from pale (0) through the brand
 *  teal to deep teal at `top`; grey when there is no value. */
export function heat(v: number | null | undefined, top = 0.45): string {
  if (v == null) return "var(--na)";
  if (v < 0) return "var(--neg)";
  const t = Math.min(1, v / top);
  return t < 0.5
    ? `color-mix(in srgb, #00918e ${Math.round(18 + t * 164)}%, #d7efee)`
    : `color-mix(in srgb, #00918e ${Math.round(100 - (t - 0.5) * 110)}%, #003d3b)`;
}

/** Text colour that reads on heat(v). */
export const heatInk = (v: number | null | undefined, top = 0.45) =>
  v == null || (v >= 0 && v / top < 0.3) ? "#0d1111" : "#fff";

/** Category hues for pillars and sectors: labels only, never data. Red and teal are left out (they mean loss and
 *  the brand). */
export const PILLAR_COLORS = [
  "#d9822b", "#4f9a3e", "#3f6fd1", "#2a9fc4", "#7b5cc4", "#c2549a",
  "#a8962a", "#8a6e5a", "#5c7f9e", "#9c6fb3", "#647070",
];

export const LEVEL_NAMES: Record<number, string> = { 1: "Coarse", 2: "Standard", 3: "Fine" };

/** Exposure label for a company in a segment. */
export function exposure(e: { pure: boolean; core: boolean; share: number }): { tag: string; title: string } {
  const s = pct(e.share);
  if (e.pure) return { tag: "pure play", title: `About ${s} of its revenue is in this segment` };
  if (e.core) return { tag: "major", title: `About ${s} of its revenue, but a large part of this segment's revenue` };
  return { tag: "partial", title: `About ${s} of its revenue is in this segment; company-wide figures` };
}

/** Where a revenue share comes from, as a short mark (empty when reported) and a hover text. */
export function shareSource(e: {
  share_source?: string;
  share_detail?: { segments?: string[]; form?: string; period?: string };
}): { mark: string; title: string } {
  const d = e.share_detail;
  if (e.share_source === "reported") {
    const from = d?.segments?.length ? `: ${d.segments.join(" + ")}` : "";
    const filing = d?.form ? ` (${d.form}, fiscal year to ${d.period})` : "";
    return { mark: "", title: `From reported segment revenue${from}${filing}` };
  }
  if (e.share_source === "whole") return { mark: "", title: "The whole company is placed in this segment" };
  if (e.share_source === "mixed") return { mark: "part est.", title: "Partly from reported segment revenue, partly estimated" };
  return { mark: "est.", title: "Estimated from the company's segment disclosures; not a reported figure" };
}

/** Where a margin in a segment comes from, as a short mark (empty when reported, or when the whole company is there) and a hover text. */
export function marginSource(d: MarginDetail | undefined | null, own?: number | null): { mark: string; title: string } {
  if (!d) return { mark: "", title: "" };
  if (d.source === "whole") return { mark: "", title: "The whole company is placed in this segment" };
  if (d.source === "company") return { mark: "company-wide", title: "The company reports no profit for this part of its business; this is its margin as a whole" };
  const when = d.kind === "ltm" ? `twelve months to ${d.period}` : `fiscal year to ${d.period}`;
  const filed = `${(d.segments ?? []).join(" + ")} reported ${pct(d.filed_margin, 1)} (${d.measure}, ${when})`;
  const ours = own == null || d.filed_margin == null || Math.abs(own - d.filed_margin) < 0.0005 ? "" : `. ${pct(own, 1)} after its part of the costs the company doesn't give by segment`;
  return d.source === "reported" ? { mark: "", title: filed + ours } : { mark: "wider segment", title: `Part of a larger segment: ${filed}${ours}` };
}

/** The axis to show for a company's reported revenue split: business segments first, else products and services. */
export function reportedSplit<T extends { axis: string; value: number }>(items: T[]): { axis: "segment" | "product"; items: T[] } | null {
  const seg = items.filter((i) => /SegmentsAxis$/.test(i.axis));
  if (seg.length > 1) return { axis: "segment", items: seg };
  const prod = items.filter((i) => /(ProductOrServiceAxis|ProductsAndServicesAxis)$/.test(i.axis));
  return prod.length > 1 ? { axis: "product", items: prod } : null;
}

/** A chain's name inside a sentence: "Whole market" -> "whole market", "EV & batteries" -> "EV & batteries chain". */
export function chainNoun(name: string): string {
  const n = /^[A-Z][a-z]/.test(name) ? name[0].toLowerCase() + name.slice(1) : name;
  return /chain|market/i.test(n) ? n : `${n} chain`;
}
