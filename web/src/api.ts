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

// ---- macro and markets (FRED, Damodaran's monthly ERP; `vce macro` fetches them)
export type MacroUnit = "pct" | "pt" | "index" | "usd";
export type MacroSeries = {
  id: string;
  source: "fred" | "damodaran";
  label: string;
  unit: MacroUnit;
  panel: string;
  freq: string;
  transform?: "yoy";
  tenor?: number;
  bucket?: string;
  attribution?: string;
  date: string;
  value: number;
  /** relative: fraction (0.1 = +10%); points: difference in the series' own unit */
  change: number | null;
  change_kind: "relative" | "points";
  low: number | null;
  high: number | null;
  points?: [string, number][];
  why?: string;
};
export type MacroPanel = "equity" | "rates" | "credit" | "economy";
export type YieldCurve = { tenors: number[]; labels: string[]; lines: { key: "today" | "month" | "year"; date: string; values: (number | null)[] }[] };
export type MacroOverview = {
  months: number;
  as_of: string | null;
  panels: Record<MacroPanel, MacroSeries[]>;
  curve: YieldCurve | null;
  fetched_at: string | null;
};
export type LiveUsed = { date: string; value: number; damodaran: number; rating?: string; bucket?: string; scale?: number };
export type MarketInputs = {
  mode: "live" | "damodaran";
  requested: "live" | "damodaran";
  live_available: boolean;
  used: Partial<Record<"risk_free" | "erp" | "default_spread", LiveUsed>>;
};

// ---- valuation (quickval's FCFF DCF and Monte Carlo, run by the backend through finkit)
export type InputUnit = "pct" | "x" | "usd_m" | "shares_m" | "year";
export type ValInput = {
  key: string;
  label: string;
  group: string;
  unit: InputUnit;
  source: string;
  default: number | null;
  value: number | null;
  linked: boolean;
  overridden: boolean;
};
export type McSpec = { kind: string; params: number[] };
export type MonteCarlo = {
  runs: number;
  valid_share: number;
  mean: number | null;
  sd: number | null;
  percentiles: Record<string, number | null>;
  p_above_price: number | null;
  histogram: { edges: number[]; counts: number[] };
  specs: Record<string, McSpec>;
  kinds: Record<string, string[]>;
  tornado: { input: string; low_input: number; high_input: number; low_value: number; high_value: number }[];
};
export type Valuation = {
  ticker: string;
  name: string;
  currency: string;
  base_year: string;
  industry: string;
  suggested_industry: string;
  industries: string[];
  damodaran: { as_of: string; dataset: string; downloaded: string | null };
  /** absent in snapshots made before live market inputs */
  market_inputs?: MarketInputs;
  price: number | null;
  include_operating_leases: boolean;
  inputs: ValInput[];
  cost_of_capital: {
    debt_to_equity: number;
    equity_weight: number;
    levered_beta: number;
    cost_of_equity: number;
    pre_tax_cost_of_debt: number;
    after_tax_cost_of_debt: number;
    wacc: number;
    equity_basis: "market" | "book";
  };
  result: {
    valid: boolean;
    value_per_share: number | null;
    equity_value: number | null;
    value_of_operations: number | null;
    pv_fcff: number | null;
    pv_terminal: number | null;
    terminal_value: number | null;
    cash: number;
    debt: number;
    minority_interests: number;
    non_operating_assets: number;
    options_value: number;
    shares: number;
    upside: number | null;
  };
  projection: Record<"years" | "growth" | "revenue" | "margin" | "ebit" | "tax_rate" | "nopat" | "reinvestment" | "fcff" | "wacc" | "pv_fcff", (number | null)[]>;
  history: { years: number[]; revenue: (number | null)[]; operating_margin: (number | null)[]; fcff: (number | null)[] };
  sensitivity: { wacc: number[]; growth: number[]; values: (number | null)[][] } | null;
  monte_carlo: MonteCarlo | null;
  notes: string[];
};
export type ValuationRequest = {
  price?: number | null;
  industry?: string | null;
  include_operating_leases?: boolean;
  overrides?: Record<string, number | null>;
  monte_carlo?: boolean;
  runs?: number;
  specs?: Record<string, McSpec>;
  market_inputs?: "live" | "damodaran";
};

/** An API error with the server's explanation (409: no filings or no Damodaran data yet). */
export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) {
    let detail = `Request failed (${r.status})`;
    try {
      const j = await r.json();
      if (typeof j.detail === "string") detail = j.detail;
    } catch {
      /* not JSON */
    }
    throw new ApiError(r.status, detail);
  }
  return r.json() as Promise<T>;
}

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
  valuation: (t: string, body: ValuationRequest) => post<Valuation>(`/api/companies/${enc(t)}/valuation`, body),
  macro: (months: number) => get<MacroOverview>(`/api/macro?months=${months}`),
  macroSector: (id: string) => get<MacroSeries[]>(`/api/macro/sectors/${enc(id)}`),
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
  // a snapshot holds each company's default valuation only
  valuation: (t) =>
    stat.snapshot().then((s) => {
      const v = s.valuations?.[t.toUpperCase()];
      if (!v) throw new ApiError(409, "This snapshot has no valuation for this company (no filed financials or no Damodaran data when it was made).");
      return v;
    }),
  macro: (months) =>
    stat.snapshot().then((s) => {
      const m = s.macro?.[String(months)];
      if (!m) throw new Error("This snapshot has no market data for that range");
      return m;
    }),
  macroSector: (id) => stat.snapshot().then((s) => s.macro_sectors?.[id] ?? []),
};

export const api = stat.STATIC ? fromSnapshot : live;
