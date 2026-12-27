// Static mode (VITE_STATIC=1): answers come from the snapshot written by `vce snapshot`, so the app runs without a
// server. Exposure settings are fixed at the snapshot's defaults. A split snapshot (`vce snapshot <folder>`) is a
// small data/core.json read at start plus shards of per-company and per-segment answers, each fetched the first time
// one of its entries is needed; a single data.json (older snapshots) still works.
import type { ChainSummary, CompanyView, LinkHistory, LinkView, MacroAligned, MacroOverview, MacroSeries, MetricDef, Model, SearchHit, Status, SubName } from "./api";
import type { ValuationBase } from "./engine";

export type Snapshot = {
  rules: { pure: number; sig: number };
  metrics: MetricDef[];
  chains: ChainSummary[];
  status: Status;
  /** by chain; in shards of its own in a split snapshot (allModels reads them all) */
  models?: Record<string, Model>;
  links?: Record<string, LinkView>;
  histories?: Record<string, LinkHistory>;
  companies?: Record<string, CompanyView>;
  company_index: Extract<SearchHit, { type: "company" }>[];
  /** per company, what the browser engine values it from (engine.ts); older snapshots have none */
  valuation_bases?: Record<string, ValuationBase>;
  /** the Macro page by window in months (6, 12, ...), the correlation data (monthly, weekly), and sector strips */
  macro?: Record<string, MacroOverview | MacroAligned>;
  macro_sectors?: Record<string, MacroSeries[]>;
  /** in a split snapshot: the keys left out of the core, and the shard group and count holding each */
  split?: Record<string, { group: string; shards: number }>;
};

export const STATIC = import.meta.env.VITE_STATIC === "1";
/** The app on Cloudflare (vite --mode cloud): static answers, with a small server for the login and the watchlists. */
export const CLOUD = import.meta.env.VITE_CLOUD === "1";
/** Whether this copy is the user's own app, with watchlists and refreshes, and not a snapshot to share. */
export const OWN = !STATIC || CLOUD;
const ROOT = CLOUD ? "/" : ""; // a shared snapshot may lie in any folder

const json = (path: string) =>
  fetch(path).then((r) => {
    if (CLOUD && r.redirected) window.location.reload(); // the login has run out, and asks for it
    if (!r.ok) throw new Error(`Snapshot file ${path} missing (${r.status})`);
    return r.json();
  });

let snap: Promise<Snapshot> | null = null;
/** The core of the snapshot (the whole of a single-file one). */
export function snapshot(): Promise<Snapshot> {
  snap ??= fetch(`${ROOT}data/core.json`).then((r) => (r.ok ? (r.json() as Promise<Snapshot>) : (json(`${ROOT}data.json`) as Promise<Snapshot>)));
  return snap;
}

/** 32-bit FNV-1a of the id's UTF-8 bytes, mod n: the same as the backend's snapshot.shard. */
export function shard(id: string, n: number): number {
  let h = 0x811c9dc5;
  for (const b of new TextEncoder().encode(id)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h % n;
}

const shards = new Map<string, Promise<Record<string, Record<string, unknown>>>>();
/** One entry of a keyed part of the snapshot, e.g. part("companies", "NVDA"), loading its shard if needed. */
export async function part<T>(key: string, id: string): Promise<T | undefined> {
  const s = await snapshot();
  const ix = s.split?.[key];
  if (!ix) return (s as unknown as Record<string, Record<string, T> | undefined>)[key]?.[id];
  const file = `${ROOT}data/${ix.group}${String(shard(id, ix.shards)).padStart(2, "0")}.json`;
  let p = shards.get(file);
  if (!p) {
    p = json(file);
    shards.set(file, p);
    p.catch(() => shards.delete(file)); // a failed fetch is tried again next time
  }
  return (await p)[key]?.[id] as T | undefined;
}

/** Every chain's model, for search: a page itself loads only its own chain's. */
export async function allModels(): Promise<Record<string, Model>> {
  const s = await snapshot();
  const got = await Promise.all(s.chains.map(async (c) => [c.id, await part<Model>("models", c.id)] as const));
  return Object.fromEntries(got.filter((x): x is [string, Model] => !!x[1]));
}

/** True when a word of `text` starts with `q`, like the server's search. */
export function words(text: string, q: string): boolean {
  const t = text.toLowerCase();
  const s = q.toLowerCase();
  if (t.startsWith(s)) return true;
  for (let i = 1; i < t.length; i++) if (" -(/&".includes(t[i - 1]) && t.startsWith(s, i)) return true;
  return false;
}

const flat = (subs: SubName[]): string[] => subs.flatMap((s) => [s.name, ...flat(s.children)]);

/** Companies by ticker or name, then segments by name, sub-segment or driver (same order as the API). */
export function search(s: Snapshot, query: string, limit = 10): SearchHit[] {
  const q = query.trim();
  if (!q) return [];
  const up = q.toUpperCase();
  const cos = s.company_index
    .filter((c) => c.ticker.startsWith(up) || words(c.name, q))
    .sort((a, b) => Number(b.ticker === up) - Number(a.ticker === up) || Number(b.ticker.startsWith(up)) - Number(a.ticker.startsWith(up)) || a.name.localeCompare(b.name))
    .slice(0, limit);
  if (q.length < 2) return cos;
  const segs: (SearchHit & { rank: number })[] = [];
  for (const [chainId, m] of Object.entries(s.models ?? {})) {
    for (const l of m.links) {
      const base = { type: "segment" as const, link_id: l.id, chain_id: chainId, name: l.name };
      if (words(l.name, q)) segs.push({ ...base, match: "name", rank: 0 });
      else if (l.drivers.some((d) => words(d, q))) segs.push({ ...base, match: "driver", detail: l.drivers.find((d) => words(d, q)), rank: 2 });
      else {
        const sub = flat(l.subsegment_names).find((n) => words(n, q));
        if (sub) segs.push({ ...base, match: "subsegment", detail: sub, rank: 1 });
      }
    }
  }
  segs.sort((a, b) => a.rank - b.rank);
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  return [...cos, ...segs.slice(0, Math.max(0, limit - cos.length) || 3).map(({ rank, ...h }) => h)];
}
