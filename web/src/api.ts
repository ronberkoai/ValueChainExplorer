// Types and fetchers for the backend JSON API (/api), or the snapshot file in static mode.
import { revalue, type ValuationBase } from "./engine";
import type { HealthReport } from "./health";
import type { ScenarioTable } from "./scenario";
import type { Geography, GeoView, Share } from "./geography";
import type { Pools } from "./profit";
import type { Signals } from "./signals";
import type { ScreenTable } from "./screen";
import type { ShockBase } from "./shock";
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
  | {
      mode: "median";
      basis: "core" | "all";
      value: number;
      p25: number;
      p75: number;
      n: number;
      sample: boolean;
      /** simple average, and averages weighted by segment revenue and by EV (null with too few weights) */
      mean?: number | null;
      rev_wmean?: number | null;
      rev_n?: number;
      ev_wmean?: number | null;
      ev_n?: number;
    }
  | { mode: "figures"; basis: "all"; n: number }
  | { mode: "none"; n: 0 }
  | { mode: "direct"; value: number; period: string; source: string; n?: number; p25?: number; p75?: number };
export type LinkRef = { id: string; name: string; level: number };

export type SubName = { name: string; children: SubName[] };
/** Something one leaf segment sells to another (backend flows.py): hand-drawn industry knowledge, not from filings. */
export type Flow = {
  from: string;
  to: string;
  kind: "supply" | "enable"; // enable: a supporting input such as tools, freight or credit
  what: string;
  via: string[]; // optional mediators: part of the flow goes through them, the rest direct
  note: string | null; // when a mediator is used
};
/** named: a company; government: an agency or public programme; unnamed: "Customer One"; group: "Ten Largest Customers" */
export type CustomerKind = "named" | "government" | "unnamed" | "group";
/** One place in an annual report's breakdown of revenue (backend exposure.py). area: which part of the world it counts in */
export type GeoItem = { label: string; share: number; area: "us" | "north_america" | "americas" | "emea" | "china" | "asia" | "abroad" | "open" };
export type CompanyGeography = {
  filing: { form: string; period: string; filed: string; url: string };
  /** null when the report has no breakdown that adds up */
  basis: "table" | "crossed" | "segments" | "percent" | "stated" | null;
  basis_text: string | null;
  /** the sentence a "stated" breakdown rests on */
  quote: string | null;
  views: GeoView[];
  /** newest first; `views` has a share per region in the order above */
  years: { period: string; items: GeoItem[]; views: Share[] }[];
  /** reported segments or products with a breakdown of their own */
  parts: { label: string; items: GeoItem[]; views: Share[] }[];
};
/** One company's customer as its annual report says (backend customers.py), between the two companies' main segments here. */
export type FiledLink = {
  seller: string;
  seller_name: string;
  buyer: string;
  buyer_name: string;
  from: string;
  to: string;
  /** of the seller's revenue, or of the part of it named by `scope` */
  share: number;
  scope: string;
  period: string;
};
export type FiledCustomer = {
  member: string;
  scope: string;
  kind: CustomerKind;
  name: string;
  buyer: string | null;
  share: number | null; // null: the report gives only its share of receivables
  prior1: number | null; // a year and two years earlier
  prior2: number | null;
  receivables: number | null;
  in_text: number; // 1 when the tag says "Customer A" and the report's text gives the name
};
export type FiledSupplier = {
  seller: string;
  name: string;
  scope: string;
  share: number | null; // of the supplier's revenue
  prior1: number | null;
  receivables: number | null;
  period: string;
  sales_usd: number | null;
};
export type CompanyCustomers = {
  filing: { form: string; period: string; filed: string; url: string } | null;
  customers: FiledCustomer[];
  top: number | null; // the largest single customer's share of revenue
  suppliers: FiledSupplier[];
};
export type ModelLink = {
  id: string;
  name: string;
  description: string;
  level: number;
  ord: number;
  parent_id: string | null;
  drivers: string[];
  others: string[];
  end_markets?: string[]; // customers outside the chain, e.g. households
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
  flows?: Flow[]; // missing in older snapshots
  /** links between companies from filings, and the largest customer of those whose report names none of the companies here */
  customers?: { links: FiledLink[]; others: (Omit<FiledLink, "to" | "buyer_name" | "buyer"> & { name: string; kind: CustomerKind; buyer: string | null })[] };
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
  ltm?: boolean; // the period is the last twelve months (10-K + 10-Qs), not a fiscal year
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

/** What a placement's margin rests on (backend segprofit.py): the reported segments themselves, a larger reported segment it is
 *  part of, the company's own margin, or a company wholly in the segment. */
export type MarginSource = "reported" | "wider" | "company" | "whole";
export type MarginDetail = {
  source: MarginSource;
  /** the rest only for reported and wider: the segments, their profit measure and margin as filed */
  segments?: string[];
  measure?: string;
  filed_margin?: number;
  kind?: "fy" | "ltm";
  form?: string;
  period?: string;
  url?: string;
};
/** Profit by reported business segment, newest first; `ltm` is the last twelve months */
export type SegmentProfit = {
  periods: {
    period: string; kind: "fy" | "ltm"; form: string; url: string; measure: string; total: number;
    items: { key: string; label: string; revenue: number; profit: number }[];
  }[];
}["periods"];

export type Placement = Exposure & {
  chain_id: string;
  chain_name: string;
  link_id: string;
  pillar_id: string;
  path: LinkRef[];
  share_detail?: { source: ShareSource; segments?: string[]; form?: string; period?: string; url?: string };
  /** operating margin in this segment, and what it rests on; missing in older snapshots */
  margin?: number | null;
  margin_detail?: MarginDetail;
};
/** A segment, industry or sector by fiscal year (today's companies and shares applied to every year). */
export type LinkHistory = {
  link_id: string;
  years: number[];
  labels?: string[]; // fiscal years, then "LTM" for the latest column
  pool_usd: number[];
  coverage: number[];
  complete: boolean[];
  growth_like_for_like: (number | null)[];
  companies: number;
  metrics: Record<
    string,
    {
      median: (number | null)[];
      p25: (number | null)[];
      p75: (number | null)[];
      n: number[];
      mean?: (number | null)[];
      rev_wmean?: (number | null)[];
      ev_wmean?: (number | null)[];
    }
  >;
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
  ltm?: boolean; // the period is the last twelve months (10-K + 10-Qs), not a fiscal year
  stale: boolean;
  reported_revenue?: ReportedRevenue | null;
  segment_profit?: SegmentProfit | null;
  customers?: CompanyCustomers | null; // missing in older snapshots
  geography?: CompanyGeography | null;
};

/** One company's fiscal quarters as columns (backend quarters.py). `prior` is the same quarter a year earlier as given in
 *  the same reports, so that growth compares like with like. */
export type CompanyQuarters = {
  ticker: string;
  unit: string | null;
  quarters: { calendar: string; period_start: string; period_end: string; filed: string; form: string }[];
  items: Record<string, { label: string; values: (number | null)[]; prior?: (number | null)[]; source?: string }>;
  metrics: Record<string, (number | null)[]>;
};
/** A segment by calendar quarter, over today's companies that report quarterly. */
export type LinkQuarters = {
  link_id: string;
  quarters: string[];
  companies: number;
  yearly_only: number;
  coverage: number[];
  complete: boolean[];
  pool_usd: number[];
  growth_like_for_like: (number | null)[];
  speeding_up: (number | null)[];
  metrics: Record<string, Record<"median" | "p25" | "p75" | "mean" | "rev_wmean", (number | null)[]> & { n: number[] }>;
};
/** Daily closes, adjusted for splits and spin-offs (backend closes.py); returns are by window in months. */
export type CompanyCloses = {
  ticker: string;
  days: string[];
  closes: number[];
  stopped?: boolean;
  returns?: Record<string, number>;
  high?: number;
  low?: number;
  volatility?: number | null;
  adjusted?: [string, number][];
  /** days of spin-offs taken out of the earlier prices */
  spin_offs?: string[];
};
export type CloseWindow = { n: number; days: string[]; median: (number | null)[]; p25: (number | null)[]; p75: (number | null)[]; market?: (number | null)[] };
export type LinkCloses = { link_id: string; as_of: string | null; windows: Record<string, CloseWindow> };

export type SearchHit =
  | { type: "company"; ticker: string; name: string; link_id: string; chain_id: string }
  | { type: "segment"; link_id: string; chain_id: string; name: string; match: "name" | "driver" | "subsegment"; detail?: string };

export type Status = { companies_by_source: Record<string, number>; last_sec_ingest: string | null; fx_source: string | null };

// ---- macro and markets (FRED, Damodaran's monthly ERP; `vce macro` fetches them)
export type MacroUnit = "pct" | "pt" | "index" | "usd" | "usd_t" | "k" | "fx";
/** price: a level that compounds (changes in %); rate: moves in a range (changes in its own unit) */
export type MacroKind = "price" | "rate";
export type MacroFreq = "weekly" | "monthly" | "quarterly";
export type MacroSeries = {
  id: string;
  source: "fred" | "damodaran" | "derived";
  label: string;
  unit: MacroUnit;
  panel: string;
  freq: string;
  kind: MacroKind;
  transform?: "yoy" | "diff" | "sum12";
  /** the stored series this one reads, and the inputs of a derived one */
  base?: string;
  of?: string[];
  sector?: string;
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
  /** first stored date, and today's place in the whole history since then (rates only) */
  from: string;
  percentile: number | null;
  points?: [string, number][];
  why?: string;
};
export type MacroPanel = "equity" | "sectors" | "rates" | "inflation" | "growth" | "consumer" | "money" | "debt" | "credit" | "commodities";
export type YieldCurve = { tenors: number[]; labels: string[]; lines: { key: "today" | "month" | "year"; date: string; values: (number | null)[] }[] };
export type MacroOverview = {
  months: number;
  as_of: string | null;
  panels: Record<MacroPanel, MacroSeries[]>;
  curve: YieldCurve | null;
  /** [first, last] month of each NBER recession */
  recessions: [string, string][];
  fetched_at: string | null;
};
export type AlignedSeries = Pick<MacroSeries, "id" | "label" | "unit" | "kind" | "panel" | "freq" | "transform" | "sector"> & { values: (number | null)[] };
/** Every series on one weekly, monthly or quarterly grid (finished periods only), for the correlations. */
export type MacroAligned = { freq: MacroFreq; as_of: string | null; periods: string[]; recessions: [string, string][]; series: AlignedSeries[] };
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
type ValuationShared = {
  ticker: string;
  name: string;
  currency: string;
  base_year: string;
  industry: string;
  suggested_industry: string;
  suggested_from?: string;
  industries: string[];
  damodaran: { as_of: string; dataset: string; downloaded: string | null };
  /** absent in snapshots made before live market inputs */
  market_inputs?: MarketInputs;
  price: number | null;
  include_operating_leases: boolean;
  inputs: ValInput[];
  monte_carlo: MonteCarlo | null;
  notes: string[];
};
/** A company valued on its cash flows to the firm. */
export type DcfValuation = ValuationShared & {
  /** absent in snapshots made before other methods */
  method?: "fcff";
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
  history: { years: number[]; labels?: string[]; revenue: (number | null)[]; operating_margin: (number | null)[]; fcff: (number | null)[] };
  sensitivity: { wacc: number[]; growth: number[]; values: (number | null)[][] } | null;
};
type Path = (number | null)[];
/** A bank, insurer or lender valued on its return on equity, or a property company on its FFO (`equity.ts`). */
export type EquityValuation = ValuationShared & {
  method: "equity" | "ffo";
  result: { valid: boolean; value_per_share: number | null; equity_value: number | null; shares: number; upside: number | null };
  equity: {
    book: number;
    pv_excess: number | null;
    pv_terminal: number | null;
    projection: { years: number[] } & Record<"growth" | "opening" | "roe" | "income" | "paid_out" | "cost" | "excess" | "pv_excess", Path>;
    history: { labels: string[]; equity: Path; income: Path; roe: Path };
    sensitivity: { cost: number[]; roe: number[]; values: Path[] } | null;
  };
};
export type Valuation = DcfValuation | EquityValuation;
export const onEquity = (v: Valuation): v is EquityValuation => v.method === "equity" || v.method === "ffo";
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

/** The login has run out: go to it, and come back to this page afterwards. */
function loggedOut(r: Response) {
  if (r.status === 401) window.location.assign(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`);
}

const post = <T,>(path: string, body: unknown) => send<T>("POST", path, body);

export async function send<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, { method, ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
  loggedOut(r);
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

export async function get<T>(path: string): Promise<T> {
  const r = await fetch(path);
  loggedOut(r);
  if (r.status === 409) throw new ApiError(409, (await r.json().catch(() => null))?.detail ?? "Not available yet");
  if (!r.ok) throw new Error(r.status === 404 ? "Not found" : `Request failed (${r.status})`);
  return r.json() as Promise<T>;
}

export const rulesQuery = (r: Rules) => `pure=${r.pure}&sig=${r.sig}`;
const enc = encodeURIComponent;

const live = {
  metrics: () => get<MetricDef[]>("/api/metrics"),
  chains: () => get<ChainSummary[]>("/api/chains"),
  model: (id: string, r: Rules) => get<Model>(`/api/chains/${enc(id)}?${rulesQuery(r)}`),
  profit: (id: string) => get<Pools>(`/api/chains/${enc(id)}/profit`),
  shock: (id: string) => get<ShockBase>(`/api/chains/${enc(id)}/shock`),
  geography: (id: string) => get<Geography>(`/api/chains/${enc(id)}/geography`),
  signals: (scope: string) => get<Signals>(`/api/signals/${enc(scope)}`),
  link: (id: string, r: Rules) => get<LinkView>(`/api/links/${enc(id)}?${rulesQuery(r)}`),
  linkHistory: (id: string, r: Rules) => get<LinkHistory>(`/api/links/${enc(id)}/history?${rulesQuery(r)}`),
  linkQuarters: (id: string, r: Rules) => get<LinkQuarters>(`/api/links/${enc(id)}/quarters?${rulesQuery(r)}`),
  linkCloses: (id: string, r: Rules) => get<LinkCloses>(`/api/links/${enc(id)}/closes?${rulesQuery(r)}`),
  companyQuarters: (t: string) => get<CompanyQuarters>(`/api/companies/${enc(t)}/quarters`),
  companyCloses: (t: string) => get<CompanyCloses>(`/api/companies/${enc(t)}/closes`),
  company: (t: string, r: Rules) => get<CompanyView>(`/api/companies/${enc(t)}?${rulesQuery(r)}`),
  search: (q: string) => get<SearchHit[]>(`/api/search?q=${enc(q)}&limit=10`),
  status: () => get<Status>("/api/status"),
  health: () => get<HealthReport>("/api/health"),
  screener: () => get<ScreenTable>("/api/screener"),
  scenarios: () => get<ScenarioTable>("/api/scenarios"),
  valuation: (t: string, body: ValuationRequest) => post<Valuation>(`/api/companies/${enc(t)}/valuation`, body),
  macro: (months: number) => get<MacroOverview>(`/api/macro?months=${months}`),
  macroAligned: (freq: MacroFreq) => get<MacroAligned>(`/api/macro/aligned?freq=${freq}`),
  macroSector: (id: string) => get<MacroSeries[]>(`/api/macro/sectors/${enc(id)}`),
};

const found = <T>(v: T | undefined): T => {
  if (v === undefined) throw new Error("Not found");
  return v;
};
const fromSnapshot: typeof live = {
  metrics: () => stat.snapshot().then((s) => s.metrics),
  chains: () => stat.snapshot().then((s) => s.chains),
  model: (id) => stat.part<Model>("models", id).then(found),
  profit: (id) =>
    stat.part<Pools>("profits", id).then((p) => {
      if (!p) throw new Error("This snapshot was made before the profit pool existed");
      return p;
    }),
  shock: (id) =>
    stat.part<ShockBase>("shocks", id).then((b) => {
      if (!b) throw new Error("This snapshot was made before the shock simulator existed");
      return b;
    }),
  geography: (id) =>
    stat.part<Geography>("geographies", id).then((g) => {
      if (!g) throw new Error("This snapshot was made before revenue by region existed");
      return g;
    }),
  signals: (scope) =>
    stat.part<Signals>("signals", scope).then((s) => {
      if (!s) throw new Error("This snapshot was made before early signals existed");
      return s;
    }),
  link: (id) => stat.part<LinkView>("links", id).then(found),
  linkHistory: (id) => stat.part<LinkHistory>("histories", id).then(found),
  linkQuarters: (id) => stat.part<LinkQuarters>("link_quarters", id).then(found),
  linkCloses: (id) => stat.part<LinkCloses>("link_closes", id).then(found),
  companyQuarters: (t) => stat.part<CompanyQuarters>("company_quarters", t.toUpperCase()).then(found),
  companyCloses: (t) => stat.part<CompanyCloses>("company_closes", t.toUpperCase()).then(found),
  company: (t) => stat.part<CompanyView>("companies", t.toUpperCase()).then(found),
  search: async (q) => stat.search({ ...(await stat.snapshot()), models: await stat.allModels() }, q),
  status: () => stat.snapshot().then((s) => s.status),
  health: () => stat.part<HealthReport>("health", "report").then(found),
  screener: () =>
    stat.part<ScreenTable>("screener", "table").then((t) => {
      if (!t) throw new Error("This snapshot was made before the screener existed");
      return t;
    }),
  scenarios: () =>
    stat.part<ScenarioTable>("scenarios", "table").then((t) => {
      if (!t) throw new Error("This snapshot has no scenario data: it was made without Damodaran's datasets, or before scenarios existed");
      return t;
    }),
  // a snapshot holds each company's valuation inputs; the model runs in the browser (engine.ts)
  valuation: (t, body) =>
    stat.part<ValuationBase>("valuation_bases", t.toUpperCase()).then((b) => {
      if (!b) throw new ApiError(409, "This snapshot has no valuation inputs for this company: no filed financials, or no Damodaran data when it was made.");
      try {
        return revalue(b, body);
      } catch (e) {
        throw new ApiError(422, (e as Error).message);
      }
    }),
  macro: (months) =>
    stat.part<MacroOverview>("macro", String(months)).then((m) => {
      if (!m) throw new Error("This snapshot has no macro data for that range");
      return m;
    }),
  macroAligned: (freq) =>
    stat.part<MacroAligned>("macro", freq).then((m) => {
      if (!m) throw new Error("This snapshot has no correlation data");
      return m;
    }),
  macroSector: (id) => stat.part<MacroSeries[]>("macro_sectors", id).then((s) => s ?? []),
};

export const api = stat.STATIC ? fromSnapshot : live;
