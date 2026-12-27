// What changed in the followed companies and segments, worked out in the browser for the app on Cloudflare, from the
// watchlist data of a live snapshot. The same as the backend's watch.py, which watch.cases.json checks it against:
// change both together.
import { part, snapshot } from "./static";
import type { Changes, CompanyChanges, Filing, FigureChange, Item, Results, SegmentChanges, Watch, WatchList } from "./watch";

type History = [at: string, value: number | null, period: string | null][];
export type CompanyData = {
  name: string;
  days: string[];
  closes: number[];
  filings: (Filing & { found: string })[];
  /** the newest quarter, and when its report was found */
  results: (Results & { found: string | null }) | null;
  figures: Record<string, History>;
};
export type LinkData = { name: string; chain: string; chain_id: string; core: Record<string, boolean>; figures: Record<string, History> };
export type Info = {
  names: Record<string, [name: string, chain: string]>;
  as_of: string | null;
  tracked_since: string | null;
  recent: Record<string, [accession: string, filed: string, found: string][]>;
};
type Since = { at: string; day: string; close: string | null; seen: boolean };

const FIRST_DAYS = 7;
const BIG_MOVE = 0.05;
const MAX_FILINGS = 25;
const MOVERS = 3;
const MIN_MEDIAN = 5;
const GAP_DAYS = 10;
const PERIODIC = new Set(["10-K", "10-K/A", "10-KT", "20-F", "20-F/A", "40-F", "40-F/A", "10-Q", "10-Q/A"]);

const DAY = 864e5;
const dayOf = (d: string) => Date.parse(d + "T00:00:00Z") / DAY;
const today = () => new Date().toISOString().slice(0, 10);

/** Where the comparison starts: the last time everything was marked as seen, or a number of days ago. */
export function start(seen: { at: string; close: string | null } | null, window: string, now: string): Since {
  if (window === "seen" && seen) return { at: seen.at, day: seen.at.slice(0, 10), close: seen.close, seen: true };
  const day = new Date((dayOf(now) - (window === "seen" ? FIRST_DAYS : Number(window))) * DAY).toISOString().slice(0, 10);
  return { at: day + "T00:00:00+00:00", day, close: null, seen: false };
}

const after = (f: { filed: string; found: string }, s: Since) => (s.seen ? f.found > s.at : f.filed >= s.day);

/** The close at the start of a window: the last one up to it, or the first just after it. */
function base(days: string[], closes: number[], from: string): number | null {
  let i = days.length - 1;
  while (i >= 0 && days[i] > from) i--;
  const near = (d: string | undefined) => d != null && Math.abs(dayOf(d) - dayOf(from)) <= GAP_DAYS;
  return near(days[i]) ? closes[i] : near(days[i + 1]) ? closes[i + 1] : null;
}

function price({ days, closes }: CompanyData, s: Since): CompanyChanges["price"] {
  if (!days.length) return null;
  const n = days.length - 1;
  const out: NonNullable<CompanyChanges["price"]> = { day: days[n], close: closes[n], change: null, big: null };
  const from = s.close || s.day;
  const b = base(days, closes, from);
  if (b && days[n] > from) {
    out.change = closes[n] / b - 1;
    let moves = 0;
    let big: { day: string; change: number } | null = null;
    for (let i = 1; i <= n; i++) {
      if (days[i] <= from || !closes[i - 1]) continue;
      moves++;
      const change = closes[i] / closes[i - 1] - 1;
      if (!big || Math.abs(change) > Math.abs(big.change)) big = { day: days[i], change };
    }
    if (big && moves > 1 && Math.abs(big.change) >= BIG_MOVE) out.big = big;
  }
  return out;
}

function results(c: CompanyData, s: Since): Results | null {
  if (!c.results) return null;
  const { found, ...r } = c.results;
  return (s.seen && found ? found > s.at : r.filed >= s.day) ? r : null;
}

const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6 * Math.max(Math.abs(a), Math.abs(b)), 1e-9);

/** Each figure that is not what it was at the start, or when it was first noted, if later. */
function figures(all: Record<string, History>, since: string): FigureChange[] {
  const out: FigureChange[] = [];
  for (const [metric, rows] of Object.entries(all)) {
    const a = rows.filter((r) => r[0] <= since).pop() ?? rows[0];
    const b = rows[rows.length - 1];
    if (a[1] == null || b[1] == null || same(a[1], b[1])) continue;
    out.push({ metric, before: a[1], after: b[1], period: b[2], ...(a[0] > since ? { from: a[0] } : {}) });
  }
  return out;
}

const median = (sorted: number[]) => (sorted[(sorted.length - 1) >> 1] + sorted[sorted.length >> 1]) / 2;

function company(c: CompanyData, s: Since): Omit<CompanyChanges, "kind" | "id" | "added"> {
  const filed = c.filings.filter((f) => after(f, s));
  return {
    name: c.name,
    price: price(c, s),
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    filings: filed.slice(0, MAX_FILINGS).map(({ found, ...f }) => f),
    filing_count: filed.length,
    results: results(c, s),
    figures: figures(c.figures, s.at),
  };
}

function segment(l: LinkData, all: Map<string, CompanyData>, s: Since): Omit<SegmentChanges, "kind" | "id" | "added"> {
  const tickers = Object.keys(l.core).filter((t) => all.has(t));
  const get = (t: string) => all.get(t)!;
  const moves = tickers.flatMap((t) => {
    const change = price(get(t), s)?.change;
    return change == null ? [] : [{ ticker: t, name: get(t).name, change }];
  });
  const core = moves.filter((m) => l.core[m.ticker]);
  const use = (core.length >= MIN_MEDIAN ? core : moves).map((m) => m.change).sort((a, b) => a - b);
  const ranked = [...moves].sort((a, b) => a.change - b.change);
  const reported = tickers.flatMap((t) => {
    const r = results(get(t), s);
    return r ? [{ ticker: t, name: get(t).name, calendar: r.calendar, filed: r.filed, growth: r.growth, growth_before: r.growth_before }] : [];
  });
  const order = (r: { filed: string; ticker: string }) => r.filed + r.ticker;
  return {
    name: l.name,
    chain: l.chain,
    chain_id: l.chain_id,
    companies: Object.keys(l.core).length,
    price: use.length >= MIN_MEDIAN ? { change: median(use), n: use.length } : null,
    up: [...ranked].reverse().slice(0, MOVERS).filter((m) => m.change > 0),
    down: ranked.slice(0, MOVERS).filter((m) => m.change < 0),
    reported: reported.sort((a, b) => (order(a) < order(b) ? 1 : -1)),
    filing_count: new Set(tickers.flatMap((t) => get(t).filings.filter((f) => PERIODIC.has(f.form) && after(f, s)).map((f) => f.accession))).size,
    figures: figures(l.figures, s.at),
  };
}

/** Every item of a list with what changed since the start of the window. */
export function changes(
  list: WatchList,
  seen: { at: string; close: string | null } | null,
  window: string,
  now: string,
  info: Info,
  links: Map<string, LinkData>,
  companies: Map<string, CompanyData>,
): Changes {
  const s = start(seen, window, now);
  const items = list.items.map((i): Item => {
    const it = { id: i.id, added: i.added };
    const c = i.kind === "company" ? companies.get(i.id) : undefined;
    const l = i.kind === "segment" ? links.get(i.id) : undefined;
    if (c) return { kind: "company", ...it, ...company(c, s) };
    if (l) return { kind: "segment", ...it, ...segment(l, companies, s) };
    return { kind: i.kind, ...it, name: null } as Item; // no longer in the app
  });
  return { list_id: list.id, window, since: s.at, marked: s.seen, as_of: info.as_of, tracked_since: info.tracked_since, items };
}

/** How many filings of the followed companies are new since the last look. */
export function newFilings(tickers: Iterable<string>, seen: { at: string; close: string | null } | null, now: string, info: Info): number {
  const s = start(seen, "seen", now);
  const out = new Set<string>();
  for (const t of tickers) for (const [accession, filed, found] of info.recent[t] ?? []) if (after({ filed, found }, s)) out.add(accession);
  return out.size;
}

// ---- with the data of this copy of the app

async function info(): Promise<Info> {
  const i = await part<Info>("watch_info", "all");
  if (!i) throw new Error("The app's data has no watchlist part yet: it comes with the next refresh.");
  return i;
}
export const newestClose = async () => (await info()).as_of;

const lookOf = (w: Watch) => (w.seen ? { at: w.seen, close: w.close ?? null } : null);

/** The lists as the server keeps them, with names and the count of new filings. */
export async function named(w: Watch): Promise<Watch> {
  const [i, s] = await Promise.all([info(), snapshot()]);
  const names = new Map(s.company_index.map((c) => [c.ticker, c.name]));
  const chains = new Map(s.chains.map((c) => [c.id, c.name]));
  const lists = w.lists.map((l) => ({
    ...l,
    items: l.items.map((x) => {
      if (x.kind === "company") return { ...x, name: names.get(x.id) ?? null };
      const [name, chain] = i.names[x.id] ?? [null, null];
      return { ...x, name, chain_id: chain, chain: chain && (chains.get(chain) ?? null) };
    }),
  }));
  const followed = w.lists.flatMap((l) => l.items.filter((x) => x.kind === "company").map((x) => x.id));
  return { ...w, lists, new: newFilings(followed, lookOf(w), today(), i) };
}

const load = async <T,>(key: string, ids: Iterable<string>): Promise<Map<string, T>> => {
  const got = await Promise.all([...new Set(ids)].map(async (id) => [id, await part<T>(key, id)] as const));
  return new Map(got.filter((x): x is [string, Awaited<T>] => x[1] !== undefined));
};

export async function localChanges(w: Watch, listId: number, window: string): Promise<Changes> {
  const list = w.lists.find((l) => l.id === listId);
  if (!list) throw new Error("Not found");
  const ids = (kind: string) => list.items.filter((i) => i.kind === kind).map((i) => i.id);
  const [i, links] = await Promise.all([info(), load<LinkData>("watch_links", ids("segment"))]);
  const companies = await load<CompanyData>("watch", [...ids("company"), ...[...links.values()].flatMap((l) => Object.keys(l.core))]);
  return changes(list, lookOf(w), window, today(), i, links, companies);
}
