// Static mode (VITE_STATIC=1): answers come from one snapshot file written by `vce snapshot`, so the app runs
// without a server. Exposure settings are fixed at the snapshot's defaults.
import type { ChainSummary, CompanyView, LinkView, MacroOverview, MacroSeries, MetricDef, Model, SearchHit, Status, SubName, Valuation } from "./api";

export type Snapshot = {
  rules: { pure: number; sig: number };
  metrics: MetricDef[];
  chains: ChainSummary[];
  status: Status;
  models: Record<string, Model>;
  links: Record<string, LinkView>;
  companies: Record<string, CompanyView>;
  company_index: Extract<SearchHit, { type: "company" }>[];
  /** default valuations (snapshots made before valuations existed have none) */
  valuations?: Record<string, Valuation>;
  /** the Markets page by window in months ("6", "12", ...), and each sector's macro strip */
  macro?: Record<string, MacroOverview>;
  macro_sectors?: Record<string, MacroSeries[]>;
};

export const STATIC = import.meta.env.VITE_STATIC === "1";

let snap: Promise<Snapshot> | null = null;
export function snapshot(): Promise<Snapshot> {
  snap ??= fetch("data.json").then((r) => {
    if (!r.ok) throw new Error(`Snapshot missing (${r.status})`);
    return r.json() as Promise<Snapshot>;
  });
  return snap;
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
  for (const [chainId, m] of Object.entries(s.models)) {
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
