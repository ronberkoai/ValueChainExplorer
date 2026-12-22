// Pure helpers for the Macro page and the macro strips: number formats, ranges and chart scales.
import type { MacroSeries } from "./api";

const MINUS = "−";
const sign = (x: number) => (x < 0 ? MINUS : "+");

const group = (a: number) => Math.round(a).toLocaleString("en-US");

/** A series value in its unit: 4.93%, 0.14 pt, 7,066, $84.21, $40.2T, 181K, 1.069. */
export function showMacro(s: Pick<MacroSeries, "unit">, v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return "–";
  const a = Math.abs(v);
  const txt = (() => {
    switch (s.unit) {
      case "pct":
        return `${a.toFixed(2)}%`;
      case "pt":
        return `${a.toFixed(2)} pt`;
      case "usd":
        return `$${a >= 1000 ? group(a) : a.toFixed(2)}`;
      case "usd_t": // stored in trillions
        return a >= 10 ? `$${a.toFixed(1)}T` : a >= 1 ? `$${a.toFixed(2)}T` : a >= 0.01 || !a ? `$${Math.round(a * 1000)}B` : `$${(a * 1000).toFixed(1)}B`;
      case "k": // stored in thousands
        return a >= 1000 ? `${(a / 1000).toFixed(2)}M` : `${Math.round(a)}K`;
      case "fx":
        return a >= 20 ? a.toFixed(1) : a.toFixed(3);
      default:
        return a >= 1000 ? group(a) : a >= 10 ? a.toFixed(1) : a.toFixed(2);
    }
  })();
  return (v < 0 && /[1-9]/.test(txt) ? MINUS : "") + txt;
}

/** A difference in a series' own unit: +0.80 pt for rates, +7.4 for an index such as the VIX, +$120B. */
export function showDiff(s: Pick<MacroSeries, "unit">, c: number): string {
  const a = Math.abs(c);
  const txt = s.unit === "pct" ? `${a.toFixed(2)} pt` : showMacro(s, a);
  return (/[1-9]/.test(txt) ? sign(c) : "±") + txt;
}

/** Change over the window: +2.4% for levels (index, prices), +0.80 pt for rates and other percentages. */
export function showChange(s: Pick<MacroSeries, "change" | "change_kind" | "unit">): string {
  const c = s.change;
  if (c == null || Number.isNaN(c)) return "";
  if (s.change_kind === "points") return showDiff(s, c);
  const txt = `${Math.abs(c * 100).toFixed(1)}%`;
  return (/[1-9]/.test(txt) ? sign(c) : "±") + txt;
}

/** The date of a reading: the day, or the month or quarter it covers. */
export function showPeriod(s: Pick<MacroSeries, "freq" | "date">): string {
  const [y, m] = s.date.split("-").map(Number);
  if (s.freq === "quarterly") return `Q${Math.ceil(m / 3)} ${y}`;
  if (s.freq === "monthly") return new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  return showDate(s.date);
}

/** The label with how the series is worked out: "CPI, y/y". */
export const fullLabel = (s: Pick<MacroSeries, "label" | "transform">) => (s.transform === "yoy" && !/growth/i.test(s.label) ? `${s.label}, y/y` : s.label);

/** Where today's value sits between the window's low and high, 0..100 (50 when flat). */
export function rangePos(s: Pick<MacroSeries, "value" | "low" | "high">): number {
  if (s.low == null || s.high == null || s.high <= s.low) return 50;
  return Math.max(0, Math.min(100, ((s.value - s.low) / (s.high - s.low)) * 100));
}

/** "6M", "1Y", "10Y" for a window in months. */
export const windowLabel = (months: number) => (months % 12 === 0 ? `${months / 12}Y` : `${months}M`);

export const WINDOWS = [6, 12, 24, 60, 120, 300];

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

// ---- "Where things stand": plain readings of the series that say most about the cycle

export type Reading = { id: string; title: string; state: string; value: string; detail: string; percentile: number | null };

/** Where a value sits in its own history. */
export const place = (p: number | null | undefined, words: [string, string, string] = ["Low", "Usual range", "High"]) =>
  p == null ? "" : p <= 20 ? words[0] : p >= 80 ? words[2] : words[1];

type Rule = { id: string; title: string; state: (s: MacroSeries) => string };
const RULES: Rule[] = [
  { id: "T10Y3M", title: "Yield curve, 10Y minus 3M", state: (s) => (s.value < 0 ? "Inverted" : s.value < 0.5 ? "Nearly flat" : "Upward sloping") },
  {
    id: "PCEPILFE",
    title: "Core PCE against the Fed's 2%",
    state: (s) => (Math.abs(s.value - 2) < 0.25 ? "Near target" : `${Math.abs(s.value - 2).toFixed(1)} pt ${s.value > 2 ? "above" : "below"} target`),
  },
  { id: "T5YIFR", title: "Long-run inflation expectations", state: (s) => place(s.percentile) },
  { id: "REALFF", title: "Real policy rate", state: (s) => (s.value > 0 ? "Fed funds above inflation" : "Fed funds below inflation") },
  { id: "SAHMREALTIME", title: "Sahm recession indicator", state: (s) => (s.value >= 0.5 ? "Recession signal" : "No recession signal") },
  { id: "NFCI", title: "Financial conditions", state: (s) => (s.value > 0 ? "Tighter than average" : "Looser than average") },
  { id: "BAA10Y", title: "Credit spread, Baa bonds", state: (s) => place(s.percentile, ["Tight", "Usual range", "Wide"]) },
  { id: "VIXCLS", title: "Equity volatility", state: (s) => place(s.percentile, ["Calm", "Usual range", "Stressed"]) },
  { id: "ERP", title: "Equity risk premium", state: (s) => place(s.percentile) },
  { id: "INTTAX", title: "Interest on the debt, share of taxes", state: (s) => place(s.percentile) },
];

export function readings(all: MacroSeries[]): Reading[] {
  return RULES.flatMap(({ id, title, state }) => {
    const s = all.find((x) => x.id === id);
    if (!s) return [];
    const since = s.from.slice(0, 4);
    return [
      {
        id,
        title,
        state: state(s),
        value: showMacro(s, s.value),
        percentile: s.percentile,
        detail: s.percentile == null ? `Since ${since}` : `At or above ${s.percentile}% of readings since ${since}`,
      },
    ];
  });
}
