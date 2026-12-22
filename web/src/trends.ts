// Quarterly trends and price history: the logic without React.
import type { CloseWindow, CompanyCloses, CompanyQuarters } from "./api";

export type Point = [string, number];

/** "2026Q3" -> "Q3'26" */
export const quarterLabel = (q: string) => `Q${q[5]}'${q.slice(2, 4)}`;

const LAST_DAY = ["03-31", "06-30", "09-30", "12-31"];
/** A calendar quarter's last day, where it is drawn: companies with other fiscal quarters line up with each other. */
export const quarterEnd = (q: string) => `${q.slice(0, 4)}-${LAST_DAY[Number(q[5]) - 1]}`;
/** The quarter a date is in: "2026-09-30" -> "Q3'26" */
export const quarterOf = (d: string) => quarterLabel(`${d.slice(0, 4)}Q${Math.floor((Number(d.slice(5, 7)) - 1) / 3) + 1}`);

/** Points from calendar quarter `from` on, leaving out those without a value. */
export function quarterPoints(quarters: string[], values: (number | null)[] | undefined, from: string): Point[] {
  if (!values) return [];
  return quarters.flatMap((q, i): Point[] => (q >= from && values[i] != null ? [[quarterEnd(q), values[i]!]] : []));
}

/** The calendar quarter `n` quarters before `q`. */
export function quarterBack(q: string, n: number): string {
  const i = Number(q.slice(0, 4)) * 4 + Number(q[5]) - 1 - n;
  return `${Math.floor(i / 4)}Q${(i % 4) + 1}`;
}

/** A company's closes as returns on the first day of a segment's window, on that window's days. Null values are days
 *  before it traded; empty when it was not trading at the start (within ten days). */
export function rebased(c: Pick<CompanyCloses, "days" | "closes">, days: string[]): Point[] {
  if (!days.length || !c.days.length) return [];
  const at = (d: string) => {
    let lo = 0;
    let hi = c.days.length; // the first day after d
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (c.days[m] <= d) lo = m + 1;
      else hi = m;
    }
    return lo - 1;
  };
  let i = at(days[0]);
  if (i < 0) i = 0;
  if (Math.abs(Date.parse(c.days[i]) - Date.parse(days[0])) > 10 * 864e5) return [];
  const base = c.closes[i];
  const last = c.days[c.days.length - 1];
  return days.flatMap((d): Point[] => {
    const k = at(d);
    return k < 0 || (d > last && Date.parse(d) - Date.parse(last) > 10 * 864e5) ? [] : [[d, c.closes[k] / base - 1]];
  });
}

export const windowPoints = (w: CloseWindow, key: "median" | "market"): Point[] =>
  w.days.flatMap((d, i): Point[] => (w[key]?.[i] != null ? [[d, w[key]![i]!]] : []));

/** What the newest quarter says about growth, in a sentence; null without a growth figure. */
export function growthReading(q: Pick<CompanyQuarters, "quarters" | "metrics">, show: (v: number) => string): string | null {
  const g = q.metrics.revenue_growth;
  const n = q.quarters.length - 1;
  if (!g || g[n] == null) return null;
  const now = g[n]!;
  const head = `Revenue ${now >= 0 ? "grew" : "fell"} ${show(Math.abs(now))} on a year earlier in ${quarterLabel(q.quarters[n].calendar)}`;
  const was = n > 0 && q.quarters[n - 1].calendar === quarterBack(q.quarters[n].calendar, 1) ? g[n - 1] : null;
  if (was == null) return `${head}.`;
  const d = now - was;
  if (Math.abs(d) < 0.005) return `${head}, about the same pace as the quarter before.`;
  if ((now < 0) !== (was < 0)) return `${head}, after ${was >= 0 ? "growing" : "falling"} ${show(Math.abs(was))} the quarter before.`;
  const word = now >= 0 ? (d > 0 ? "up from" : "down from") : d > 0 ? "a smaller fall than" : "a larger fall than";
  return `${head}, ${word} ${show(Math.abs(was))} the quarter before.`;
}
