// Watchlists: the shared state behind the follow buttons, and the wording of what changed (backend watch.py).
import { useEffect, useSyncExternalStore } from "react";
import { get, send, type MetricDef } from "./api";
import { delta, fmt, pct, usd } from "./format";
import { CLOUD, OWN } from "./static";
import { localChanges, named, newestClose } from "./watchlocal";

export type Kind = "company" | "segment";
export type WatchItem = { kind: Kind; id: string; added: string; name: string | null; chain?: string | null; chain_id?: string | null };
export type WatchList = { id: number; name: string; items: WatchItem[] };
export type Watch = { lists: WatchList[]; seen: string | null; new: number; /** on Cloudflare: the last close known then */ close?: string | null };

export type Filing = { accession: string; form: string; filed: string; period: string | null; url: string; figures: string; items: string[] };
export type Results = {
  calendar: string;
  period_end: string;
  filed: string;
  form: string;
  unit: string;
  revenue: number | null;
  growth: number | null;
  growth_before: number | null;
  margin: number | null;
  margin_before: number | null;
};
export type FigureChange = { metric: string; before: number; after: number; period: string | null; from?: string };
type Mover = { ticker: string; name: string; change: number };
type Base = { id: string; added: string; name: string | null };
export type CompanyChanges = Base & {
  kind: "company";
  price: { day: string; close: number; change: number | null; big: { day: string; change: number } | null } | null;
  filings: Filing[];
  filing_count: number;
  results: Results | null;
  figures: FigureChange[];
};
export type SegmentChanges = Base & {
  kind: "segment";
  chain: string;
  chain_id: string;
  companies: number;
  price: { change: number; n: number } | null;
  up: Mover[];
  down: Mover[];
  reported: { ticker: string; name: string; calendar: string; filed: string; growth: number | null; growth_before: number | null }[];
  filing_count: number;
  figures: FigureChange[];
};
export type Item = CompanyChanges | SegmentChanges;
export type Changes = {
  list_id: number;
  window: string;
  since: string;
  marked: boolean;
  as_of: string | null;
  tracked_since: string | null;
  items: Item[];
};
export const WINDOWS = [
  { id: "seen", label: "Since last look" },
  { id: "7", label: "7 days" },
  { id: "30", label: "30 days" },
  { id: "90", label: "90 days" },
] as const;

export const changesOf = (list: number, since: string) =>
  CLOUD && state ? localChanges(state, list, since) : get<Changes>(`/api/watch/lists/${list}/changes?since=${since}`);

// ---- shared state: every page's follow buttons and the count in the header show the same lists

let state: Watch | null = null;
let asked = false;
const listeners = new Set<() => void>();
function set(w: Watch) {
  state = w;
  listeners.forEach((f) => f());
}
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

/** On Cloudflare the server keeps the lists only: the names and the count of new filings come from the app's data. */
const complete = async (w: Watch) => set(CLOUD ? await named(w) : w);
export async function reloadWatch() {
  await complete(await get<Watch>("/api/watch"));
}

/** The lists, loaded once for the session; null until then, and always in a shared snapshot. */
export function useWatch(): Watch | null {
  useEffect(() => {
    if (!OWN || asked) return;
    asked = true;
    reloadWatch().catch(() => (asked = false)); // the next page asks again
  }, []);
  return useSyncExternalStore(subscribe, () => state);
}

const enc = encodeURIComponent;
const itemPath = (list: number, kind: Kind, id: string) => `/api/watch/lists/${list}/${kind}/${enc(id)}`;
export const follow = async (list: number, kind: Kind, id: string) => complete(await send<Watch>("PUT", itemPath(list, kind, id)));
export const unfollow = async (list: number, kind: Kind, id: string) => complete(await send<Watch>("DELETE", itemPath(list, kind, id)));
export async function addList(name: string): Promise<number> {
  const { id, ...w } = await send<Watch & { id: number }>("POST", "/api/watch/lists", { name });
  await complete(w);
  return id;
}
export const renameList = async (id: number, name: string) => complete(await send<Watch>("PATCH", `/api/watch/lists/${id}`, { name }));
export const deleteList = async (id: number) => complete(await send<Watch>("DELETE", `/api/watch/lists/${id}`));
export const markSeen = async () => complete(await send<Watch>("POST", "/api/watch/seen", CLOUD ? { close: await newestClose() } : undefined));

/** The lists an item is on. */
export const listsWith = (w: Watch | null, kind: Kind, id: string): number[] =>
  (w?.lists ?? []).filter((l) => l.items.some((i) => i.kind === kind && i.id === id)).map((l) => l.id);

// ---- wording

const FORMS: Record<string, string> = {
  "10-K": "Annual report",
  "10-KT": "Annual report for a changed fiscal year",
  "20-F": "Annual report",
  "40-F": "Annual report",
  "10-Q": "Quarterly report",
  "6-K": "Report to foreign investors",
  "8-K": "Company news",
  "NT 10-K": "Annual report will be late",
  "NT 20-F": "Annual report will be late",
  "NT 10-Q": "Quarterly report will be late",
  "DEF 14A": "Proxy statement",
  DEFM14A: "Proxy statement on a merger",
  PREM14A: "Draft proxy statement on a merger",
  "S-1": "Registration of new securities",
  "S-3": "Registration of new securities",
  "S-3ASR": "Registration of new securities",
  "F-1": "Registration of new securities",
  "F-3": "Registration of new securities",
  "F-3ASR": "Registration of new securities",
  "S-4": "Registration of shares for a merger or exchange",
  "F-4": "Registration of shares for a merger or exchange",
  "10-12B": "Registration of a spin-off's shares",
  "SC TO-T": "Tender offer by a buyer",
  "SC TO-I": "Offer to buy back shares",
  "SC 14D9": "Reply to a tender offer",
  "25": "Security leaves the exchange",
  "25-NSE": "Security leaves the exchange",
  "15-12B": "End of SEC reporting",
  "15-12G": "End of SEC reporting",
};
/** What an 8-K is about, by item number; exhibits (9.01) say nothing on their own. */
const ITEMS: Record<string, string> = {
  "1.01": "New major agreement",
  "1.02": "Major agreement ended",
  "1.03": "Bankruptcy",
  "1.05": "Cybersecurity incident",
  "2.01": "Acquisition or sale completed",
  "2.02": "Results",
  "2.03": "New debt",
  "2.04": "Debt due early",
  "2.05": "Restructuring costs",
  "2.06": "Write-down",
  "3.01": "Listing notice",
  "3.02": "Shares sold privately",
  "3.03": "Change to shareholders' rights",
  "4.01": "Change of auditor",
  "4.02": "Past accounts not to be relied on",
  "5.01": "Change of control",
  "5.02": "Change of directors or officers",
  "5.03": "Change to the bylaws or fiscal year",
  "5.07": "Shareholder vote",
  "7.01": "Information for investors",
  "8.01": "Other events",
};

export function filingTitle(f: Pick<Filing, "form" | "items">): string {
  const base = f.form.replace(/\/A$/, "");
  const about = base === "8-K" ? f.items.map((i) => ITEMS[i]).filter(Boolean) : [];
  const title = about.length ? about.join(", ") : (FORMS[base] ?? f.form);
  return f.form.endsWith("/A") ? `${title} (amended)` : title;
}

/** "+3.2%": a change always has its sign. */
export function signed(v: number, digits = 1): string {
  const s = pct(v, digits);
  return v > 0 && Number(s.replace("%", "")) !== 0 ? "+" + s : s;
}

const quarterName = (calendar: string) => `Q${calendar[5]} ${calendar.slice(0, 4)}`;

/** "Q3 2026: revenue $115.8B, +103% on a year earlier (+106% the quarter before). Operating margin 67%, from 63%." */
export function resultText(r: Results, money: (v: number, unit: string) => string = (v, u) => (u === "USD" ? usd(v) : `${(v / 1e9).toFixed(1)}B ${u}`)): string {
  let s = `${quarterName(r.calendar)}: revenue ${r.revenue == null ? "not given" : money(r.revenue, r.unit)}`;
  if (r.growth != null) s += `, ${signed(r.growth, 0)} on a year earlier`;
  if (r.growth != null && r.growth_before != null) s += ` (${signed(r.growth_before, 0)} the quarter before)`;
  s += ".";
  if (r.margin != null) s += ` Operating margin ${pct(r.margin)}${r.margin_before != null ? `, from ${pct(r.margin_before)}` : ""}.`;
  return s;
}

export type FigureLine = { key: string; label: string; before: string; after: string; change: string; good: boolean | null; size: number };

/** Changed figures as text, largest first (against the metric's usual range); those too small to see are left out. */
export function figureLines(rows: FigureChange[], defs: MetricDef[]): FigureLine[] {
  const by = new Map(defs.map((d) => [d.key, d]));
  const out: FigureLine[] = [];
  for (const r of rows) {
    if (r.metric === "pool_usd") {
      const c = r.after / r.before - 1;
      if (usd(r.before) !== usd(r.after)) out.push({ key: r.metric, label: "Revenue pool", before: usd(r.before), after: usd(r.after), change: signed(c), good: null, size: Math.abs(c) * 2 });
      continue;
    }
    const d = by.get(r.metric);
    if (!d) continue;
    const before = fmt(d, r.before);
    const after = fmt(d, r.after);
    if (before === after) continue;
    const span = (d.axis_max ?? 1) - (d.axis_min ?? 0) || 1;
    const up = r.after > r.before;
    out.push({ key: r.metric, label: d.label, before, after, change: delta(d, r.after, r.before), good: d.higher_is_better == null ? null : up === d.higher_is_better, size: Math.abs(r.after - r.before) / span });
  }
  return out.sort((a, b) => b.size - a.size);
}

/** Whether anything happened worth reading: a filing, results, or a price move over 5%. */
export function hasNews(i: Item): boolean {
  if (i.name == null) return false;
  if (i.kind === "company") return i.filing_count > 0 || i.results != null || Math.abs(i.price?.change ?? 0) >= 0.05;
  return i.reported.length > 0 || Math.abs(i.price?.change ?? 0) >= 0.05;
}

/** Items with news first, results before the rest, then by the size of the price move. */
export function ordered<T extends Item>(items: T[]): T[] {
  const rank = (i: Item) => (i.name == null ? 3 : (i.kind === "company" ? i.results : i.reported.length) ? 0 : hasNews(i) ? 1 : 2);
  const move = (i: Item) => (i.name == null ? 0 : Math.abs(i.price?.change ?? 0));
  return [...items].sort((a, b) => rank(a) - rank(b) || move(b) - move(a));
}

const DAY = 864e5;
/** "today at 07:02", "yesterday at 18:00", "tomorrow at 07:00" or "20 Dec at 07:00", in the reader's time zone. */
export function when(iso: string, now = new Date()): string {
  const d = new Date(iso);
  const midnight = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((midnight(d) - midnight(now)) / DAY);
  const name = days === 0 ? "today" : days === -1 ? "yesterday" : days === 1 ? "tomorrow" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return `${name} at ${d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}`;
}

/** "18 Dec" for a date without a time. */
export const dayText = (iso: string) => new Date(iso.slice(0, 10) + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
