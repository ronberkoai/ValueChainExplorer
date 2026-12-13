// Pure helpers for the Macro page and the macro strips: number formats, ranges and chart scales.
import type { MacroSeries } from "./api";

const MINUS = "−";
const sign = (x: number) => (x < 0 ? MINUS : "+");

/** A series value in its unit: 4.93%, 0.14 pt, 7,066, $84.21. */
export function showMacro(s: Pick<MacroSeries, "unit">, v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return "–";
  const neg = v < 0 ? MINUS : "";
  const a = Math.abs(v);
  if (s.unit === "pct") return `${neg}${a.toFixed(2)}%`;
  if (s.unit === "pt") return `${neg}${a.toFixed(2)} pt`;
  if (s.unit === "usd") return `${neg}$${a >= 1000 ? Math.round(a).toLocaleString("en-US") : a.toFixed(2)}`;
  return neg + (a >= 1000 ? Math.round(a).toLocaleString("en-US") : a.toFixed(1));
}

/** Change over the window: +2.4% for levels (index, prices), +0.80 pt for rates and other percentages. */
export function showChange(s: Pick<MacroSeries, "change" | "change_kind">): string {
  const c = s.change;
  if (c == null || Number.isNaN(c)) return "";
  const txt = s.change_kind === "relative" ? `${Math.abs(c * 100).toFixed(1)}%` : `${Math.abs(c).toFixed(2)} pt`;
  return Number(txt.replace(/[^0-9.]/g, "")) === 0 ? `±${txt}` : `${sign(c)}${txt}`;
}

/** Where today's value sits between the window's low and high, 0..100 (50 when flat). */
export function rangePos(s: Pick<MacroSeries, "value" | "low" | "high">): number {
  if (s.low == null || s.high == null || s.high <= s.low) return 50;
  return Math.max(0, Math.min(100, ((s.value - s.low) / (s.high - s.low)) * 100));
}

/** "6M", "1Y", "10Y" for a window in months. */
export const windowLabel = (months: number) => (months % 12 === 0 ? `${months / 12}Y` : `${months}M`);

export const WINDOWS = [6, 12, 24, 60, 120];

/** Nice round ticks inside [lo, hi]. */
export function ticks(lo: number, hi: number, n = 4): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw * (1 - 1e-9)) ?? raw;
  const out: number[] = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + step * 1e-9; t += step) out.push(Number(t.toPrecision(12)));
  return out;
}

export type Box = { l: number; r: number; t: number; b: number };

/** SVG polyline points for date-value pairs in a box, with shared x (time, ms) and y domains. */
export function polyline(points: [string, number][], x: [number, number], y: [number, number], box: Box): string {
  const [x0, x1] = x;
  const [y0, y1] = y;
  return points
    .map(([d, v]) => {
      const px = box.l + ((Date.parse(d) - x0) / (x1 - x0 || 1)) * (box.r - box.l);
      const py = box.b - ((v - y0) / (y1 - y0 || 1)) * (box.b - box.t);
      return `${px.toFixed(1)},${py.toFixed(1)}`;
    })
    .join(" ");
}

/** "Dec 10, 2026" from an ISO date (read as UTC, so it never shifts a day). */
export const showDate = (d: string | null | undefined) =>
  d ? new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" }) : "–";
