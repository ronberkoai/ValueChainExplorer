// Types and fetchers for the backend JSON API (/api), or the snapshot file in static mode.
import * as stat from "./static";

export type MetricDef = {
  key: string;
  label: string;
  short: string;
  unit: string; // 'ratio' shows as %, 'days', 'multiple' (x), 'amount' as a compact number
  description: string;
  higher_is_better: boolean | null;
  aggregation: string;
  visible: boolean;
  axis_min: number | null;
  axis_max: number | null;
  source: string;
};

/** Exposure rules: a company is core in a segment when the segment is >= pure of its revenue,
 *  or it holds >= sig of the segment's revenue pool. */
export type Rules = { pure: number; sig: number };

export type Value = { value: number | null; period: string; unit?: string | null; source: string; detail?: string | null };
export type Aggregate =
  | { mode: "median"; basis: "core" | "all"; value: number; p25: number; p75: number; n: number; sample: boolean }
  | { mode: "figures"; basis: "all"; n: number }
  | { mode: "none"; n: 0 }
  | { mode: "direct"; value: number; period: string; source: string; n?: number; p25?: number; p75?: number };
export type LinkRef = { id: string; name: string; level: number };

export type SubName = { name: string; children: SubName[] };
export type ModelLink = {
  id: string;
  name: string;
  description: string;
  level: number;
  ord: number;
  parent_id: string | null;
  drivers: string[];
  others: string[];
  added: boolean;
  subsegment_count: number;
  subsegment_names: SubName[];
  child_count: number;
  pool_usd: number;
  pool_estimated_usd?: number;
  company_count: number;
  core_count: number;
  pure_count: number;
  metrics: Record<string, Aggregate>;
  companies: string[];
};
export type Model = {
  id: string;
  name: string;
  description: string;
  levels: number[];
  rules: Rules & { min_median: number };
  metric_sets: Record<string, string[]>;
  company_count: number;
  companies_with_figures: number;
  links: ModelLink[];
};
export type ChainSummary = { id: string; name: string; description: string; levels: number[]; company_count: number };

export type ShareSource = "reported" | "whole" | "estimate" | "mixed";
export type Exposure = {
  share: number;
  share_source?: ShareSource;
  segment_revenue_usd: number | null;
  significance: number | null;
  pure: boolean;
  core: boolean;
};
export type LinkCompany = Exposure & {
  ticker: string;
  name: string;
  revenue_usd: number | null;
  fx_note: string | null;
  period: string | null;
  stale: boolean;
  metrics: Record<string, Value>;
  leaf_ids: string[];
};
export type SubSegment = { name: string; description: string; drivers: string[]; children?: SubSegment[] };
export type LinkView = Omit<ModelLink, "companies"> & {
  chain: { id: string; name: string };
  path: LinkRef[];
  pillar_id: string;
  metric_set: string[];
  children: { id: string; name: string }[];
  peers: { id: string; name: string }[];
  subsegments: SubSegment[];
  companies: LinkCompany[];
};

export type Placement = Exposure & {
  chain_id: string;
  chain_name: string;
  link_id: string;
  pillar_id: string;
  path: LinkRef[];
  share_detail?: { source: ShareSource; segments?: string[]; form?: string; period?: string; url?: string };
};
export type ReportedItem = { axis: string; member: string; label: string; value: number };
export type ReportedRevenue = {
  form: string;
  period: string;
  concept: string;
  total: number;
  unit: string;
  url: string;
  items: ReportedItem[];
};
export type CompanyView = {
  ticker: string;
  name: string;
  cik: number | null;
  sic_description: string | null;
  country: string | null;
  placements: Placement[];
  metrics: Record<string, Value>;
  history: Record<string, Value[]>;
  revenue_usd: number | null;
  fx_note: string | null;
  period: string | null;
  stale: boolean;
  reported_revenue?: ReportedRevenue | null;
};

export type SearchHit =
  | { type: "company"; ticker: string; name: string; link_id: string; chain_id: string }
  | { type: "segment"; link_id: string; chain_id: string; name: string; match: "name" | "driver" | "subsegment"; detail?: string };

export type Status = { companies_by_source: Record<string, number>; last_sec_ingest: string | null; fx_source: string | null };

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(r.status === 404 ? "Not found" : `Request failed (${r.status})`);
  return r.json() as Promise<T>;
}

export const rulesQuery = (r: Rules) => `pure=${r.pure}&sig=${r.sig}`;
const enc = encodeURIComponent;

const live = {
  metrics: () => get<MetricDef[]>("/api/metrics"),
  chains: () => get<ChainSummary[]>("/api/chains"),
  model: (id: string, r: Rules) => get<Model>(`/api/chains/${enc(id)}?${rulesQuery(r)}`),
  link: (id: string, r: Rules) => get<LinkView>(`/api/links/${enc(id)}?${rulesQuery(r)}`),
  company: (t: string, r: Rules) => get<CompanyView>(`/api/companies/${enc(t)}?${rulesQuery(r)}`),
  search: (q: string) => get<SearchHit[]>(`/api/search?q=${enc(q)}&limit=10`),
  status: () => get<Status>("/api/status"),
};

const found = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("Not found");
  return v;
};
const fromSnapshot: typeof live = {
  metrics: () => stat.snapshot().then((s) => s.metrics),
  chains: () => stat.snapshot().then((s) => s.chains),
  model: (id) => stat.snapshot().then((s) => found(s.models[id])),
  link: (id) => stat.snapshot().then((s) => found(s.links[id])),
  company: (t) => stat.snapshot().then((s) => found(s.companies[t.toUpperCase()])),
  search: (q) => stat.snapshot().then((s) => stat.search(s, q)),
  status: () => stat.snapshot().then((s) => s.status),
};

export const api = stat.STATIC ? fromSnapshot : live;
