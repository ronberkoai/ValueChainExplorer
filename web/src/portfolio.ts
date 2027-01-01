// The user's portfolios (no React): what they hold, and what that exposes them to. Holdings come from /api/portfolio (backend
// holdings.py, cloudflare/src/holdings.ts); everything else is worked out here from the same data as the other pages, so what
// is held never leaves the browser except to be stored. It never goes in an address either: servers log those.
import { get, send, type CustomerKind, type Model, type ModelLink } from "./api";
import { ancestorAt } from "./flows";
import { high, low, type Geography } from "./geography";
import type { Screen, ScreenCompany, ScreenLink } from "./screen";
import { companyEffects, hitsOf, leavesOf, run, type CompanyEffect, type Hit, type Picked, type Run, type Settings, type ShockBase } from "./shock";
import type { Reach } from "./geography";

export type Holding = { ticker: string; shares: number | null; value: number | null; cost: number | null };
export type Portfolio = { id: number; name: string; cash: number; holdings: Holding[] };
type Answer = { portfolios: Portfolio[]; id?: number };
export type Change = { name?: string; cash?: number; set?: Partial<Holding>[]; remove?: string[]; replace?: boolean };

export const loadPortfolios = () => get<Answer>("/api/portfolio");
export const addPortfolio = (name: string) => send<Answer & { id: number }>("POST", "/api/portfolio", { name });
export const changePortfolio = (id: number, c: Change) => send<Answer>("PATCH", `/api/portfolio/${id}`, c);
export const deletePortfolio = (id: number) => send<Answer>("DELETE", `/api/portfolio/${id}`);

/** Other common shares of a company the app has under one ticker: [that ticker, how many of its shares one of these is worth].
 *  Prices of two classes differ a little, so a value from here is close, not exact. */
export const CLASSES: Record<string, [string, number]> = {
  GOOG: ["GOOGL", 1], "BRK-A": ["BRK-B", 1500], FOX: ["FOXA", 1], NWS: ["NWSA", 1], UA: ["UAA", 1], Z: ["ZG", 1], "LEN-B": ["LEN", 1], "HEI-A": ["HEI", 1],
  "BF-A": ["BF-B", 1], "UHAL-B": ["UHAL", 1], LBTYK: ["LBTYA", 1], LBTYB: ["LBTYA", 1], LILAK: ["LILA", 1], FWONK: ["FWONA", 1], "PBR-A": ["PBR", 1],
  "WSO-B": ["WSO", 1], "TAP-A": ["TAP", 1],
};

export type Position = {
  h: Holding;
  /** null: not a company of the app, such as a fund */
  c: ScreenCompany | null;
  /** the share class its price is from, when that is not the one held */
  class: string | null;
  price: number | null;
  /** USD; null when there is neither a price nor a value entered */
  value: number | null;
  /** the value is the one entered, not shares at the latest close */
  entered: boolean;
  /** of the whole portfolio, cash included */
  weight: number;
  /** gain on what was paid; null without a cost */
  gain: number | null;
  /** part of the company owned */
  owned: number | null;
};
export type Book = { rows: Position[]; total: number; cash: number; /** value in companies of the app */ known: number; /** as spread as this many equal holdings */ equal: number };

export function book(p: Portfolio, s: Screen): Book {
  const rows = p.holdings.map((h): Position => {
    const other = s.byTicker.has(h.ticker) ? undefined : CLASSES[h.ticker];
    const c = s.byTicker.get(other?.[0] ?? h.ticker) ?? null;
    const price = c?.price == null ? null : c.price * (other?.[1] ?? 1);
    const priced = price != null && h.shares != null;
    const value = priced ? price * h.shares! : h.value;
    const paid = h.cost != null && h.shares != null ? h.cost * h.shares : null;
    const cap = c && s.value(c, "market_cap");
    return {
      h, c, class: c && other ? other[0] : null, price, value, entered: !priced && value != null, weight: 0,
      gain: paid && value != null ? value / paid - 1 : null, owned: cap && value != null ? value / cap : null,
    };
  });
  const invested = rows.reduce((t, r) => t + (r.value ?? 0), 0);
  const total = invested + p.cash;
  for (const r of rows) r.weight = total ? (r.value ?? 0) / total : 0;
  rows.sort((a, b) => (b.value ?? -1) - (a.value ?? -1));
  const squares = rows.reduce((t, r) => t + (invested ? (r.value ?? 0) / invested : 0) ** 2, 0);
  return { rows, total, cash: p.cash, known: rows.reduce((t, r) => t + (r.c ? (r.value ?? 0) : 0), 0), equal: squares ? 1 / squares : 0 };
}

/** One holding's part in a row of a table, in USD. */
export type Part = { ticker: string; name: string; usd: number };
const byUsd = (a: { usd: number }, b: { usd: number }) => b.usd - a.usd;
/** Companies held twice (two share classes) are one here. */
function add(parts: Part[], r: Position, usd: number) {
  const p = parts.find((x) => x.ticker === r.c!.ticker);
  if (p) p.usd += usd;
  else parts.push({ ticker: r.c!.ticker, name: r.c!.name, usd });
}

/** The chains to read so that every holding is in one of them: the whole market, and one for each holding it doesn't place. */
export function chainsOf(b: Book, s: Screen): string[] {
  const out = new Set<string>();
  for (const r of b.rows) {
    const mine = new Set((r.c?.at ?? []).map(([leaf]) => s.links.get(leaf)?.chain).filter((x): x is string => !!x));
    if (mine.size && !mine.has("market") && ![...out].some((c) => mine.has(c))) out.add([...mine][0]);
  }
  const market = s.table.links.some((l) => l.chain === "market");
  return market ? ["market", ...out] : [...out];
}

// ---- by stage of a value chain

export type Stage = { id: string; name: string; usd: number; parts: Part[]; /** the stage's part of the market value of every company in the app */ market: number };
export type Stages = { rows: Stage[]; /** value in companies of the app, but in business outside this chain, and whose */ outside: number; elsewhere: Part[] };

/** What each stage of a chain stands for in a company: its share of revenue there. Stages finer than `level` count in the one they are part of. */
function split(s: Screen, c: ScreenCompany, chain: string, level: number): Map<string, { l: ScreenLink; share: number }> {
  const out = new Map<string, { l: ScreenLink; share: number }>();
  let sum = 0;
  for (const [leaf, share] of c.at) {
    const path = s.path(leaf);
    if (path[0]?.chain !== chain) continue;
    const l = path.filter((x) => x.level <= level).pop() ?? path[0];
    sum += share;
    out.set(l.id, { l, share: (out.get(l.id)?.share ?? 0) + share });
  }
  if (sum > 1) for (const x of out.values()) x.share /= sum; // shares can add up to a little over 1
  return out;
}

export function stages(b: Book, s: Screen, chain: string, level: number): Stages {
  const rows = new Map<string, Stage>();
  let inside = 0;
  const elsewhere: Part[] = [];
  for (const r of b.rows) {
    if (!r.c || !r.value) continue;
    const parts = [...split(s, r.c, chain, level).values()];
    const rest = 1 - parts.reduce((t, x) => t + x.share, 0);
    if (rest > 0.0005) add(elsewhere, r, r.value * rest);
    for (const { l, share } of parts) {
      const row = rows.get(l.id) ?? { id: l.id, name: l.name, usd: 0, parts: [], market: 0 };
      row.usd += r.value * share;
      inside += r.value * share;
      add(row.parts, r, r.value * share);
      rows.set(l.id, row);
    }
  }
  let all = 0;
  for (const c of s.table.companies) {
    const cap = s.value(c, "market_cap");
    if (!cap || c.issue) continue;
    all += cap;
    for (const [id, x] of split(s, c, chain, level)) {
      const row = rows.get(id);
      if (row) row.market += cap * x.share;
    }
  }
  for (const r of rows.values()) {
    r.market = all ? r.market / all : 0;
    r.parts.sort(byUsd);
  }
  return { rows: [...rows.values()].sort(byUsd), outside: Math.max(0, b.known - inside), elsewhere: elsewhere.sort(byUsd) };
}

// ---- by customer

export type CustomerRow = { key: string; name: string; kind: CustomerKind; /** its ticker, when it is a company of the app */ buyer: string | null; usd: number; parts: (Part & { share: number })[]; /** it is held too, with this value */ held: number };
export type Dependence = { r: Position; customers: { name: string; kind: CustomerKind; buyer: string | null; share: number; scope: string; period: string }[]; /** the largest single one's share of the whole company's sales */ top: number };
export type Customers = { shared: CustomerRow[]; each: Dependence[]; /** value of the holdings whose report gives a customer's share */ told: number };

/** Customers named in the annual reports of the holdings. A company reports those above about 10% of its sales, so these are the
 *  large ones only. `models` are those of chainsOf: a customer found in two of them counts once. */
export function customersOf(b: Book, models: Pick<Model, "customers">[]): Customers {
  const filed = new Map<string, Dependence["customers"]>();
  const put = (seller: string, x: Dependence["customers"][number]) => {
    const had = filed.get(seller) ?? [];
    if (!had.some((y) => y.scope === x.scope && (x.buyer ? y.buyer === x.buyer : y.name === x.name))) filed.set(seller, [...had, x]);
  };
  for (const m of models) for (const f of m.customers?.links ?? []) put(f.seller, { name: f.buyer_name, kind: "named", buyer: f.buyer, share: f.share, scope: f.scope, period: f.period });
  for (const m of models) for (const f of m.customers?.others ?? []) put(f.seller, { name: f.name, kind: f.kind, buyer: f.buyer, share: f.share, scope: f.scope, period: f.period });
  const held = new Map<string, number>();
  for (const r of b.rows) if (r.c) held.set(r.c.ticker, (held.get(r.c.ticker) ?? 0) + (r.value ?? 0));
  const shared = new Map<string, CustomerRow>();
  const each: Dependence[] = [];
  let told = 0;
  for (const r of b.rows) {
    const mine = r.c && filed.get(r.c.ticker);
    if (!r.c || !r.value || !mine) continue;
    told += r.value;
    const customers = [...mine].sort((x, y) => Number(!!x.scope) - Number(!!y.scope) || y.share - x.share);
    const whole = customers.filter((x) => !x.scope);
    each.push({ r, customers, top: Math.max(0, ...whole.map((x) => x.share)) });
    const sum = whole.reduce((t, x) => t + x.share, 0);
    for (const x of whole) {
      if (x.kind === "unnamed" || x.kind === "group") continue; // "Customer A" of two companies need not be the same one
      const key = x.buyer ?? `${x.kind}:${x.name}`;
      const row = shared.get(key) ?? { key, name: x.name, kind: x.kind, buyer: x.buyer, usd: 0, parts: [], held: (x.buyer && held.get(x.buyer)) || 0 };
      const share = x.share / Math.max(1, sum);
      row.usd += r.value * share;
      row.parts.push({ ticker: r.c.ticker, name: r.c.name, usd: r.value * share, share: x.share });
      shared.set(key, row);
    }
  }
  for (const c of shared.values()) c.parts.sort(byUsd);
  return { shared: [...shared.values()].sort(byUsd), each: each.sort((x, y) => y.top - x.top || y.r.value! - x.r.value!), told };
}

export type BuyerRow = { id: string; name: string; usd: number; parts: Part[] };
/** The segments that buy from the holdings, from the shock simulator's estimate of who buys how much from whom. */
export function buyers(b: Book, base: ShockBase, links: Pick<ModelLink, "id" | "name" | "level" | "parent_id">[], level: number): { rows: BuyerRow[]; /** sold in the chain's segments, but to nobody in it: households, governments, other companies */ end: number } {
  const at = ancestorAt({ links: links as ModelLink[] }, level);
  const names = new Map(links.map((l) => [l.id, l.name]));
  const parts = new Map(base.companies.map((c) => [c.ticker, c.parts]));
  const out = new Map<string, BuyerRow>();
  let [placed, sold] = [0, 0];
  for (const r of b.rows) {
    const mine = r.c && parts.get(r.c.ticker);
    if (!r.c || !r.value || !mine) continue;
    const scale = 1 / Math.max(1, Object.values(mine).reduce((t, x) => t + x, 0));
    for (const [leaf, share] of Object.entries(mine)) {
      const n = base.nodes[leaf];
      if (!n) continue;
      const here = r.value * share * scale;
      placed += here;
      for (const t of base.trade) {
        const to = t.from === leaf ? at(t.to) : undefined;
        if (!to) continue;
        const usd = (here * t.usd) / n.size;
        const row = out.get(to) ?? { id: to, name: names.get(to)!, usd: 0, parts: [] };
        row.usd += usd;
        sold += usd;
        add(row.parts, r, usd);
        out.set(to, row);
      }
    }
  }
  for (const x of out.values()) x.parts.sort(byUsd);
  return { rows: [...out.values()].sort(byUsd), end: Math.max(0, placed - sold) };
}

// ---- by region

export type RegionExposure = { id: string; name: string; /** of the value whose companies say where they sell: at least, at most */ low: number; high: number; parts: (Part & { low: number; high: number })[]; /** the same, for every company by market value */ market: { low: number; high: number } | null };
export type Regions = { rows: RegionExposure[]; /** value of the holdings with a breakdown */ told: number };

/** `all`: the geographies of chainsOf; a company's split over regions is the same in each. */
export function regionsOf(b: Book, s: Screen, all: Geography[]): Regions {
  const g = all[0];
  const by = new Map(all.flatMap((x) => x.companies).filter((c) => c.views).map((c) => [c.ticker, c.views!]));
  const mine = b.rows.filter((r) => r.c && r.value && by.has(r.c.ticker));
  const told = mine.reduce((t, r) => t + r.value!, 0);
  const caps = s.table.companies.flatMap((c) => {
    const cap = c.issue ? null : s.value(c, "market_cap");
    return cap && by.has(c.ticker) ? [{ cap, views: by.get(c.ticker)! }] : [];
  });
  const cap = caps.reduce((t, x) => t + x.cap, 0);
  const rows = g.views.map(({ id, name }, i): RegionExposure => {
    const parts: RegionExposure["parts"] = [];
    let [lo, hi] = [0, 0];
    for (const r of mine) {
      const v = by.get(r.c!.ticker)![i];
      lo += r.value! * low(v);
      hi += r.value! * high(v);
      if (low(v) > 0) parts.push({ ticker: r.c!.ticker, name: r.c!.name, usd: r.value! * low(v), low: low(v), high: high(v) });
    }
    const mean = (f: typeof low) => caps.reduce((t, x) => t + x.cap * f(x.views[i]), 0) / cap;
    return { id, name, low: told ? lo / told : 0, high: told ? hi / told : 0, parts: parts.sort(byUsd), market: cap ? { low: mean(low), high: mean(high) } : null };
  });
  return { rows: rows.sort((x, y) => y.low - x.low || y.high - x.high), told };
}

// ---- a shock to the whole portfolio

export type ShockRow = {
  r: Position;
  e: CompanyEffect;
  /** the owner's part of the company's yearly operating profit now, and what the shock does to it; null without a profit figure or market value */
  before: number | null;
  change: number | null;
  /** change of the company's whole operating profit; null for one that earns nothing now */
  part: number | null;
};
export type PortfolioShock = {
  rows: ShockRow[];
  before: number;
  change: number;
  /** null when the holdings together earn nothing */
  part: number | null;
  /** the same for every company of the chain together */
  market: number | null;
  /** value of the holdings counted */
  counted: number;
  /** holdings of the app left out, and why: not in this chain, or no operating profit figure */
  absent: Position[];
  blank: Position[];
};

export function portfolioShock(b: Book, base: ShockBase, effects: CompanyEffect[]): PortfolioShock {
  const co = new Map(base.companies.map((c) => [c.ticker, c]));
  const eff = new Map(effects.map((e) => [e.ticker, e]));
  const out: PortfolioShock = { rows: [], before: 0, change: 0, part: null, market: null, counted: 0, absent: [], blank: [] };
  for (const r of b.rows) {
    if (!r.c || !r.value) continue;
    const [c, e] = [co.get(r.c.ticker), eff.get(r.c.ticker)];
    if (!c || !e) {
      out.absent.push(r);
      continue;
    }
    const known = c.margin != null && r.owned != null && e.before != null && e.after != null;
    const profit = c.margin == null ? null : c.revenue * c.margin;
    const before = known ? r.owned! * profit! : null;
    const change = known ? r.owned! * (e.after! - e.before!) : null;
    out.rows.push({ r, e, before, change, part: known && profit! > 0 ? (e.after! - e.before!) / profit! : null });
    if (!known) {
      out.blank.push(r);
      continue;
    }
    out.before += before!;
    out.change += change!;
    out.counted += r.value;
  }
  if (out.before > 0) out.part = out.change / out.before;
  let [now, moved] = [0, 0];
  for (const c of base.companies) {
    const e = eff.get(c.ticker);
    if (c.margin == null || e?.before == null || e.after == null) continue;
    now += c.revenue * c.margin;
    moved += e.after - e.before;
  }
  if (now > 0) out.market = moved / now;
  out.rows.sort((x, y) => (x.change ?? 0) - (y.change ?? 0));
  return out;
}

export type Stress = { id: string; name: string; size: number; p: PortfolioShock };
export type Ran = { hits: Hit[]; run: Run; companies: CompanyEffect[] };
export function runOn(base: ShockBase, m: Pick<Model, "links" | "customers">, picked: Picked, set: Settings, where: Reach | null): Ran {
  const hits = hitsOf(base, picked, leavesOf(m.links), where);
  const r = run(base, hits, set);
  return { hits, run: r, companies: companyEffects(base, r, set, m.customers?.links, hits, where) };
}
/** Every event of a chain at its usual size, one at a time, worst for the portfolio first. */
export function stress(b: Book, base: ShockBase, m: Pick<Model, "links" | "customers">, set: Settings, where: Reach | null): Stress[] {
  return base.events
    .map((e) => ({ id: e.id, name: e.name, size: e.default, p: portfolioShock(b, base, runOn(base, m, { events: [{ id: e.id, size: e.default }], own: [] }, set, where).companies) }))
    .sort((x, y) => x.p.change - y.p.change);
}

// ---- files

const cell = (v: string | number | null) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
/** The holdings as a file that can be read back in. */
export const portfolioCsv = (b: Book) =>
  [["ticker", "name", "shares", "cost_per_share", "price", "market_value", "weight"], ...b.rows.map((r) => [r.h.ticker, r.c?.name ?? null, r.h.shares, r.h.cost, r.price, r.value == null ? null : Math.round(r.value * 100) / 100, Math.round(r.weight * 1e4) / 1e4]), ...(b.cash ? [["CASH", null, null, null, null, b.cash, Math.round((b.cash / b.total) * 1e4) / 1e4]] : [])]
    .map((r) => r.map(cell).join(",") + "\n").join("");
