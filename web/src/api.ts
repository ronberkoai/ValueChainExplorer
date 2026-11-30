// Types and fetchers for the backend JSON API (/api).

export type MetricDef = {
  key: string;
  label: string;
  short: string;
  unit: string; // 'ratio' shows as %, 'amount' as a compact number
  description: string;
  higher_is_better: boolean | null;
  aggregation: string;
  visible: boolean;
  axis_min: number | null;
  axis_max: number | null;
  source: string;
};

export type Value = { value: number | null; period: string; unit?: string | null; source: string; detail?: string | null };
export type Aggregate = { value: number; p25?: number; p75?: number; n?: number; source: string; direct?: boolean; period?: string };
export type LinkRef = { id: string; name: string; level: number };

export type ChainLink = {
  id: string;
  name: string;
  description: string;
  level: number;
  ord: number;
  parent_id: string | null;
  company_count: number;
  metrics: Record<string, Aggregate>;
};
export type ChainView = { id: string; name: string; description: string; levels: number[]; level: number; links: ChainLink[] };
export type ChainSummary = { id: string; name: string; description: string; levels: number[]; company_count: number };

export type LinkCompany = { ticker: string; name: string; leaf_id: string; metrics: Record<string, Value> };
export type LinkView = ChainLink & {
  chain: { id: string; name: string };
  path: LinkRef[];
  children: { id: string; name: string }[];
  companies: LinkCompany[];
};

export type CompanyView = {
  ticker: string;
  name: string;
  cik: number | null;
  sic_description: string | null;
  country: string | null;
  placements: { chain_id: string; chain_name: string; path: LinkRef[] }[];
  metrics: Record<string, Value>;
  history: Record<string, Value[]>;
};

export type SearchHit = { ticker: string; name: string; link_id: string; link_name: string; chain_id: string };

async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  if (!r.ok) throw new Error(r.status === 404 ? "Not found" : `Request failed (${r.status})`);
  return r.json() as Promise<T>;
}

export const api = {
  metrics: () => get<MetricDef[]>("/api/metrics"),
  chains: () => get<ChainSummary[]>("/api/chains"),
  chain: (id: string, level?: number) =>
    get<ChainView>(`/api/chains/${encodeURIComponent(id)}${level ? `?level=${level}` : ""}`),
  link: (id: string) => get<LinkView>(`/api/links/${encodeURIComponent(id)}`),
  company: (t: string) => get<CompanyView>(`/api/companies/${encodeURIComponent(t)}`),
  search: (q: string) => get<SearchHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
};
