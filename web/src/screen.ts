// The screener's logic (no React): filters and sorting over the table of every company (backend screen.py), peer
// groups and percentiles. The comparison page uses the same peer groups. Everything runs in the browser, so a static
// snapshot screens exactly like the server.
import { aggValue, type Avg } from "./format";
import type { Aggregate, MetricDef, Model } from "./api";

export type ScreenLink = { chain: string; id: string; name: string; level: number; parent: string | null };
export type ScreenCompany = {
  ticker: string;
  name: string;
  country?: string;
  period?: string;
  ltm?: boolean;
  close?: string;
  /** the close itself, in US dollars */
  price?: number;
  stale?: boolean;
  sample?: boolean;
  /** an error the data check found: shown with a mark, and left out of the percentiles */
  issue?: string;
  /** [leaf segment, share of the company's revenue there] in every chain */
  at: [string, number][];
  /** part of the company's value in the leaf segments it reports a profit for, by that profit (backend segprofit.py) */
  worth?: Record<string, number>;
  /** in the order of ScreenTable.metrics; null when not reported or no longer current */
  values: (number | null)[];
  /** period of the figures that are not from the latest one */
  older?: Record<string, string>;
};
export type ScreenTable = { as_of: string | null; metrics: string[]; links: ScreenLink[]; companies: ScreenCompany[] };

/** Peers of a company: its fine segment, the industry around it, its sector, or every company. */
export type Basis = "segment" | "industry" | "sector" | "all";
export const BASES: { id: Basis; label: string }[] = [
  { id: "segment", label: "Segment" },
  { id: "industry", label: "Industry" },
  { id: "sector", label: "Sector" },
  { id: "all", label: "All companies" },
];
export const MIN_PEERS = 5; // other companies with the metric; with fewer, the next wider group is used
const PURE = 0.5; // a peer has at least half of its revenue in the segment, when there are enough of those

export type Rank = { pct: number; n: number; group: string };

/** Share of `others` below v, ties counting half: 0 is the lowest, 1 the highest. */
export function percentile(v: number, others: number[]): number {
  let below = 0;
  for (const o of others) below += o < v ? 1 : o === v ? 0.5 : 0;
  return below / others.length;
}

/** "82nd", "1st", "11th" */
export function ordinal(pct: number): string {
  const n = Math.round(pct * 100);
  const t = n % 100;
  return n + (t > 10 && t < 14 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th"));
}

/** A rank in words: "Higher than 82% of 34 peers in Semiconductors". */
export function rankText(r: Rank | null): string {
  if (!r) return "Too few peers to rank";
  const all = r.group === "All companies";
  const where = all ? "companies" : `in ${r.group}`;
  if (r.pct === 1) return `Highest of ${r.n + 1} ${where}`;
  if (r.pct === 0) return `Lowest of ${r.n + 1} ${where}`;
  return `Higher than ${Math.round(r.pct * 100)}% of ${all ? `all ${r.n} other companies` : `${r.n} peers ${where}`}`;
}

/** `share`: of the company's revenue; `worth`: of its value, by profit where it reports one for its segments, else the same */
type Member = { c: ScreenCompany; share: number; worth: number };

/** Lookups over the table, built once: segments, who is in them, and each company's place among its peers. */
export class Screen {
  readonly byTicker: Map<string, ScreenCompany>;
  readonly links: Map<string, ScreenLink>;
  private col: Map<string, number>;
  private members = new Map<string, Member[]>(); // any segment, coarse or fine -> its companies
  private ranks = new Map<string, Rank | null>();

  constructor(readonly table: ScreenTable) {
    this.byTicker = new Map(table.companies.map((c) => [c.ticker, c]));
    this.links = new Map(table.links.map((l) => [l.id, l]));
    this.col = new Map(table.metrics.map((k, i) => [k, i]));
    for (const c of table.companies) {
      const parts = new Map<string, Member>();
      for (const [leaf, s] of c.at)
        for (const l of this.path(leaf)) {
          const p = parts.get(l.id) ?? { c, share: 0, worth: 0 };
          parts.set(l.id, { c, share: Math.min(1, p.share + s), worth: Math.min(1, p.worth + (c.worth?.[leaf] ?? s)) });
        }
      for (const [id, p] of parts) {
        const list = this.members.get(id);
        if (list) list.push(p);
        else this.members.set(id, [p]);
      }
    }
  }

  value(c: ScreenCompany, key: string): number | null {
    return c.values[this.col.get(key) ?? -1] ?? null;
  }

  /** The segment and what it is part of, coarsest first. */
  path(id: string): ScreenLink[] {
    const out: ScreenLink[] = [];
    for (let l = this.links.get(id); l; l = l.parent ? this.links.get(l.parent) : undefined) out.unshift(l);
    return out;
  }

  /** Where a company belongs when it has to be one place: its whole-market segment, else where most of its revenue is. */
  home(c: ScreenCompany): ScreenLink[] {
    let best: ScreenLink[] = [];
    let lead = -1;
    for (const [leaf, share] of c.at) {
      const p = this.path(leaf);
      const x = share + (p[0]?.chain === "market" ? 1 : 0);
      if (x > lead) [best, lead] = [p, x];
    }
    return best;
  }

  /** A segment's companies, each with the share of its revenue and of its value there. */
  membersOf(id: string): readonly Member[] {
    return this.members.get(id) ?? [];
  }

  /** Companies in any of the segments or whole chains named; an empty list means every company. */
  within(ids: string[]): ScreenCompany[] {
    if (!ids.length) return this.table.companies;
    const tops = ids.flatMap((id) => (this.links.has(id) ? [id] : this.table.links.filter((l) => l.chain === id && !l.parent).map((l) => l.id)));
    const seen = new Set(tops.flatMap((id) => (this.members.get(id) ?? []).map((m) => m.c.ticker)));
    return this.table.companies.filter((c) => seen.has(c.ticker));
  }

  /** Largest companies sharing the finest segment of `c`, for "compare with". */
  neighbours(c: ScreenCompany, n: number): ScreenCompany[] {
    const home = this.home(c);
    const leaf = home[home.length - 1];
    if (!leaf) return [];
    return (this.members.get(leaf.id) ?? [])
      .filter((m) => m.c !== c)
      .sort((a, b) => (this.value(b.c, "revenue") ?? 0) * b.share - (this.value(a.c, "revenue") ?? 0) * a.share)
      .slice(0, n)
      .map((m) => m.c);
  }

  /** The company's percentile among its peers for a metric. A group with fewer than MIN_PEERS others that report the
   *  metric gives way to the next wider one. Null without a value, or when the data check doubts the company. */
  rank(c: ScreenCompany, key: string, basis: Basis): Rank | null {
    const id = `${c.ticker}|${key}|${basis}`;
    const known = this.ranks.get(id);
    if (known !== undefined) return known;
    const r = this.computeRank(c, key, basis);
    this.ranks.set(id, r);
    return r;
  }

  private computeRank(c: ScreenCompany, key: string, basis: Basis): Rank | null {
    const v = this.value(c, key);
    if (v == null || c.issue || c.sample) return null;
    const others = (ms: Member[]) => {
      const out: number[] = [];
      for (const m of ms) {
        const x = m.c === c || m.c.issue || m.c.sample ? null : this.value(m.c, key);
        if (x != null) out.push(x);
      }
      return out;
    };
    const home = this.home(c);
    const from = basis === "segment" ? home.length : basis === "industry" ? Math.min(2, home.length) : basis === "sector" ? 1 : 0;
    for (let i = Math.min(from, home.length); i > 0; i--) {
      const ms = this.members.get(home[i - 1].id) ?? [];
      const pure = others(ms.filter((m) => m.share >= PURE));
      const use = pure.length >= MIN_PEERS ? pure : others(ms);
      if (use.length >= MIN_PEERS) return { pct: percentile(v, use), n: use.length, group: home[i - 1].name };
    }
    const all = others(this.table.companies.map((x) => ({ c: x, share: 1, worth: 1 })));
    return all.length >= MIN_PEERS ? { pct: percentile(v, all), n: all.length, group: "All companies" } : null;
  }
}

/** A segment's percentile among the segments of its chain at the same resolution, for the chosen average. */
export function segmentRank(m: Model, id: string, key: string, avg: Avg): Rank | null {
  const link = m.links.find((l) => l.id === id);
  if (!link) return null;
  const get = (l: Model["links"][number]) => (key === "revenue" ? l.pool_usd || null : aggValue(l.metrics[key], avg));
  const v = get(link);
  if (v == null) return null;
  const others = m.links.filter((l) => l.level === link.level && l.id !== id).map(get).filter((x): x is number => x != null);
  return others.length >= MIN_PEERS ? { pct: percentile(v, others), n: others.length, group: `${m.name} segments` } : null;
}

// ---- filters

export type Range = { min: number | null; max: number | null };
export type Filters = Record<string, Range>;
export type Sort = { key: string; desc: boolean };

const bound = (s: string | undefined) => (s?.trim() && Number.isFinite(Number(s)) ? Number(s) : null);

/** "roic:0.15:,pe::20" <-> {roic: {min: 0.15, max: null}, pe: {min: null, max: 20}} */
export function parseFilters(s: string | null, known: string[]): Filters {
  const out: Filters = {};
  for (const part of (s ?? "").split(",")) {
    const [key, lo, hi] = part.split(":");
    const r = { min: bound(lo), max: bound(hi) };
    if (known.includes(key) && (r.min != null || r.max != null)) out[key] = r;
  }
  return out;
}
export const filtersParam = (f: Filters): string =>
  Object.entries(f)
    .filter(([, r]) => r.min != null || r.max != null)
    .map(([k, r]) => `${k}:${r.min ?? ""}:${r.max ?? ""}`)
    .join(",");

/** What the inputs are typed in: percent for ratios, billions of dollars for amounts, else the figure itself. */
export const inputScale = (d: Pick<MetricDef, "unit">) => (d.unit === "ratio" || d.unit === "points" ? 0.01 : d.unit === "amount" ? 1e9 : 1);
export const inputUnit = (d: Pick<MetricDef, "unit">) => (d.unit === "ratio" ? "%" : d.unit === "points" ? "pts" : d.unit === "amount" ? "$B" : d.unit === "days" ? "days" : "x");
/** A typed bound in the metric's own unit; undefined when it is not a number (yet), null when empty. */
export function readBound(text: string, d: Pick<MetricDef, "unit">): number | null | undefined {
  const s = text.trim().replace(/−/g, "-").replace(/pts|[%x$,\s]/gi, "");
  if (!s) return null;
  if (!/^[-+]?(\d+\.?\d*|\.\d+)$/.test(s)) return undefined;
  return Number((Number(s) * inputScale(d)).toPrecision(12));
}
export const showBound = (v: number | null, d: Pick<MetricDef, "unit">) => (v == null ? "" : String(Number((v / inputScale(d)).toPrecision(10))));

/** Companies passing every filter, and how many were dropped only because a filtered figure is missing. */
export function applyFilters(s: Screen, list: ScreenCompany[], f: Filters): { rows: ScreenCompany[]; missing: number } {
  const fs = Object.entries(f);
  const rows: ScreenCompany[] = [];
  let missing = 0;
  for (const c of list) {
    let fails = false;
    let gap = false;
    for (const [k, r] of fs) {
      const v = s.value(c, k);
      if (v == null) gap = true;
      else if ((r.min != null && v < r.min) || (r.max != null && v > r.max)) {
        fails = true;
        break;
      }
    }
    if (fails) continue;
    if (gap) missing++;
    else rows.push(c);
  }
  return { rows, missing };
}

/** Sorted by a figure (or by name); companies without it always come last. */
export function sortRows(rows: ScreenCompany[], sort: Sort, get: (c: ScreenCompany) => number | null): ScreenCompany[] {
  const dir = sort.desc ? -1 : 1;
  if (sort.key === "name") return [...rows].sort((a, b) => dir * a.name.localeCompare(b.name));
  return rows
    .map((c) => ({ c, v: get(c) }))
    .sort((a, b) => (a.v == null || b.v == null ? Number(a.v == null) - Number(b.v == null) : dir * (a.v - b.v)) || a.c.name.localeCompare(b.c.name))
    .map((x) => x.c);
}

/** The middle half of a metric across a list, shown under its filter as a guide. */
export function middleHalf(s: Screen, list: ScreenCompany[], key: string): [number, number] | null {
  const vs = list.map((c) => s.value(c, key)).filter((v): v is number => v != null).sort((a, b) => a - b);
  if (vs.length < MIN_PEERS) return null;
  const q = (p: number) => {
    const i = (vs.length - 1) * p;
    const lo = Math.floor(i);
    return vs[lo] + ((vs[lo + 1] ?? vs[lo]) - vs[lo]) * (i - lo);
  };
  return [q(0.25), q(0.75)];
}

export type Preset = { id: string; label: string; about: string; f: Filters; sort: Sort };
const min = (v: number): Range => ({ min: v, max: null });
const max = (v: number): Range => ({ min: null, max: v });
export const PRESETS: Preset[] = [
  {
    id: "quality",
    label: "Growing and profitable",
    about: "Revenue up at least 10%, operating margin and return on capital of at least 15%",
    f: { revenue_growth: min(0.1), operating_margin: min(0.15), roic: min(0.15) },
    sort: { key: "roic", desc: true },
  },
  {
    id: "value",
    label: "Cheap for its returns",
    about: "At most 10x EBITDA with a return on capital of at least 10%",
    f: { ev_ebitda: max(10), roic: min(0.1) },
    sort: { key: "ev_ebitda", desc: false },
  },
  {
    id: "cash",
    label: "Cash generators",
    about: "At least 20% of revenue left as free cash flow, and net debt of at most 1x EBITDA",
    f: { fcf_margin: min(0.2), net_debt_ebitda: max(1) },
    sort: { key: "fcf_margin", desc: true },
  },
  {
    id: "growth",
    label: "Fast growers",
    about: "Revenue of at least $1B, up 30% or more",
    f: { revenue: min(1e9), revenue_growth: min(0.3) },
    sort: { key: "revenue_growth", desc: true },
  },
  {
    id: "build",
    label: "Heavy investors",
    about: "Capital spending of at least 15% of revenue and twice depreciation",
    f: { capex_pct_revenue: min(0.15), capex_to_depreciation: min(2) },
    sort: { key: "capex_pct_revenue", desc: true },
  },
  {
    id: "speeding",
    label: "Speeding up",
    about: "Latest quarter's revenue up at least 10% on a year earlier, faster than the quarter before, with a wider operating margin",
    f: { quarter_growth: min(0.1), quarter_acceleration: min(0.01), quarter_margin_change: min(0) },
    sort: { key: "quarter_acceleration", desc: true },
  },
  {
    id: "banks",
    label: "Profitable banks",
    about: "Return on equity of at least 12% on a net interest margin of at least 3%, cheapest against book value first",
    f: { roe: min(0.12), nim: min(0.03) },
    sort: { key: "pb", desc: false },
  },
  {
    id: "insurers",
    label: "Disciplined insurers",
    about: "Combined ratio of at most 95% and a return on equity of at least 12%, cheapest against book value first",
    f: { combined_ratio: max(0.95), roe: min(0.12) },
    sort: { key: "pb", desc: false },
  },
  {
    id: "property",
    label: "Property at a low price",
    about: "Property companies at no more than 15x funds from operations (FFO), with at least 35% of revenue left as FFO",
    f: { p_ffo: max(15), ffo_margin: min(0.35) },
    sort: { key: "p_ffo", desc: false },
  },
];

// ---- the figures that fit a sector

/** The figures that say most about banks, insurers and property companies, or null for everyone else. `n`: how many
 *  companies of the group report a figure (1 or 0 for one company). */
export function sectorKeys(n: (key: string) => number): string[] | null {
  const margin = n("operating_margin");
  const lends = Math.max(n("nim"), n("efficiency_ratio"));
  const insures = n("combined_ratio");
  const lets = n("ffo_margin");
  const out = new Set<string>();
  const add = (...keys: string[]) => keys.filter((k) => n(k) > 0).forEach((k) => out.add(k));
  if (lends + insures > 0 && lends + insures >= margin) add("revenue_growth", "roe", "nim", "efficiency_ratio", "combined_ratio", "loss_ratio");
  if (lets > 0 && lets * 2 >= margin) add("revenue_growth", "ffo_margin", "operating_margin", "roe");
  if (!out.size && n("loss_ratio") > 0 && n("loss_ratio") * 2 >= margin) add("revenue_growth", "loss_ratio", "operating_margin", "roe"); // health plans
  if (!out.size && n("roe") > 2 * margin) add("revenue_growth", "roe", "loss_ratio"); // life insurers, lenders without deposits
  return out.size ? [...out] : null;
}
/** The same for a segment, from the figures it has a median for. */
export const segmentKeys = (metrics: Record<string, Aggregate>) =>
  sectorKeys((k) => {
    const a = metrics[k];
    return a?.mode === "median" ? a.n : 0;
  });
/** Price multiples that suit those companies: enterprise value means little where debt is raw material. */
export const sectorMultiples = (keys: string[]) => (keys.includes("ffo_margin") ? ["p_ffo", "pb", "ev_ebitda"] : ["pe", "pb"]);
/** The multiples a company is compared with its segment on; `keys` as from sectorKeys. */
export const segmentMultiples = (keys: string[] | null | undefined) => (keys ? sectorMultiples(keys) : ["ev_revenue", "ev_ebitda", "ev_ebit", "pe", "pb"]);

// ---- table and comparison

export const COLUMNS = ["revenue", "market_cap", "revenue_growth", "gross_margin", "operating_margin", "roic", "ev_revenue", "ev_ebitda", "pe"];
export const GROUPS: { label: string; keys: string[] }[] = [
  { label: "Size", keys: ["revenue", "market_cap", "enterprise_value"] },
  { label: "Growth and margins", keys: ["revenue_growth", "gross_margin", "operating_margin", "fcf_margin"] },
  { label: "Latest quarter", keys: ["quarter_growth", "quarter_acceleration", "quarter_margin_change"] },
  { label: "Share price", keys: ["return_3m", "return_12m"] },
  { label: "Returns and capital", keys: ["roic", "roe", "net_debt_ebitda", "capex_pct_revenue", "capex_to_depreciation", "owc_pct_revenue", "inventory_days"] },
  { label: "Multiples", keys: ["ev_revenue", "ev_ebitda", "ev_ebit", "pe", "pb", "p_ffo"] },
  { label: "Banks, insurers and property", keys: ["nim", "efficiency_ratio", "combined_ratio", "loss_ratio", "ffo_margin"] },
  { label: "Where it sells", keys: ["geo_us", "geo_emea", "geo_asia", "geo_china"] },
  { label: "Spending", keys: ["rd_pct_revenue", "sbc_pct_revenue"] },
];

/** GROUPS cut to the metrics there are, with any metric added since in a group of its own. */
export function metricGroups(keys: string[]): { label: string; keys: string[] }[] {
  const placed = new Set(GROUPS.flatMap((g) => g.keys));
  const rest = keys.filter((k) => !placed.has(k));
  return [...GROUPS.map((g) => ({ ...g, keys: g.keys.filter((k) => keys.includes(k)) })), { label: "Other", keys: rest }].filter((g) => g.keys.length);
}

export function screenCsv(s: Screen, rows: ScreenCompany[], keys: string[], basis: Basis): string {
  const q = (v: unknown) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const head = ["ticker", "name", "segment", "country", "period_end", "close", ...keys.flatMap((k) => [k, `${k}_percentile`])];
  const body = rows.map((c) => [
    c.ticker, c.name, s.home(c).map((l) => l.name).join(" > "), c.country, c.period, c.close,
    ...keys.flatMap((k) => {
      const r = s.rank(c, k, basis);
      return [s.value(c, k), r && Math.round(r.pct * 100)];
    }),
  ]);
  return [head, ...body].map((r) => r.map(q).join(",")).join("\n") + "\n";
}

export const MAX_ITEMS = 5;
/** What is compared: "NVDA" is a company, "s:<segment id>" a segment. */
export type Item = { kind: "company" | "segment"; id: string };
export const itemKey = (i: Item) => (i.kind === "segment" ? `s:${i.id}` : i.id);
export function parseItems(s: string | null): Item[] {
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const raw of (s ?? "").split(",")) {
    const t = raw.trim();
    if (!t) continue;
    const item: Item = t.startsWith("s:") ? { kind: "segment", id: t.slice(2) } : { kind: "company", id: t.toUpperCase() };
    if (!item.id || seen.has(itemKey(item))) continue;
    seen.add(itemKey(item));
    out.push(item);
  }
  return out.slice(0, MAX_ITEMS);
}
export const compareUrl = (items: Item[]) => `/compare${items.length ? `?c=${items.map((i) => encodeURIComponent(itemKey(i))).join(",")}` : ""}`;

/** Calendar year a fiscal year mostly falls in (backend queries.fiscal_year): ending January to May is the year before. */
export const fiscalYearOf = (period: string) => Number(period.slice(0, 4)) - (Number(period.slice(5, 7)) < 6 ? 1 : 0);

/** One line of the comparison chart: values by fiscal year, then the latest figure. */
export type YearLine = { years: Map<number, number>; latest: number | null };
/** Every value as a multiple of the line's own value in `year` (100 = that year); empty when it has none above zero. */
export function indexed(l: YearLine, year: number): YearLine {
  const base = l.years.get(year);
  if (!base || base <= 0) return { years: new Map(), latest: null };
  return { years: new Map([...l.years].filter(([y]) => y >= year).map(([y, v]) => [y, (v / base) * 100])), latest: l.latest == null ? null : (l.latest / base) * 100 };
}
/** The first year every line has, so that indexed lines start together. */
export function commonStart(ls: YearLine[]): number | null {
  const sets = ls.filter((l) => l.years.size);
  const ys = [...(sets[0]?.years.keys() ?? [])].filter((y) => sets.every((l) => l.years.has(y)));
  return ys.length ? Math.min(...ys) : null;
}
