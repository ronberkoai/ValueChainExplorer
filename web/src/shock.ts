// The shock simulator: spreads events over a chain's flows. The amounts and the events come from /api/chains/:id/shock
// (backend shock.py); everything here runs in the browser on leaf segments and is rolled up for display.
//
// Four things travel, one handover per step until they fade out:
//   demand    a buyer that sells less buys less, so its suppliers sell less (upstream)
//   spending  a buyer that cuts its budget does the same to them, with its own sales unchanged (upstream)
//   price     a dearer input raises the buyer's costs; it passes part on in its own prices (downstream)
//   shortage  a buyer that can't get an input makes less, as far as stocks and substitutes don't cover it (downstream)
import type { AlignedSeries, FiledLink, MacroAligned, MacroUnit, ModelLink } from "./api";
import type { Reach } from "./geography";
import { changes, fit, isClear, relative } from "./correlate";
import { ancestorAt } from "./flows";

export type Kind = "demand" | "spending" | "price" | "cost" | "supply";
export type EventHit = { at: string; kind: Kind; per: number; product: number; what: string[] | null; why: string;
  /** demand: `per` is of the sales in this region; each segment and company is hit by its own share of sales there */
  region?: string;
  /** cost: `per` is the segment's average; companies with more of their sales in this region pay more */
  by?: string;
};
export type ShockEvent = {
  id: string;
  name: string;
  group: string;
  unit: "pct" | "pt";
  default: number;
  min: number;
  max: number;
  step: number;
  text: string;
  series: string | null;
  hits: EventHit[];
  /** the region it starts with: it hits every segment by the share of its sales in the region picked */
  pick?: string;
};
export type ShockNode = {
  pool: number;
  /** the pool, or a stand-in for a segment without listed companies */
  size: number;
  margin: number | null;
  /** purchases for running costs and for investment, as shares of revenue */
  cost: number;
  capex: number;
  pass: { part: number; why: string } | null;
  /** sells or uses many things side by side: a missing input costs its share, and doesn't stop the rest */
  many: boolean;
};
/** known: a well-known share; filed: customers named in annual reports; size: estimated from the segments' sizes */
export type Trade = { from: string; to: string; what: string; kind: "supply" | "enable"; usd: number; basis: "known" | "filed" | "size" };
export type ShockCompany = { ticker: string; name: string; revenue: number; margin: number | null; parts: Record<string, number>;
  /** its margin in the segments it reports a profit for; elsewhere it has the company's */
  margins?: Record<string, number>;
};
export type ShockBase = { id: string; nodes: Record<string, ShockNode>; trade: Trade[]; companies: ShockCompany[]; events: ShockEvent[]; sample: boolean };

/** pass: part of a cost change passed on in prices; fixed: part of costs that stays when sales change; bridge: part of a
 *  missing input covered from stocks and substitutes */
export type Settings = { pass: number; fixed: number; bridge: number };
export const SETTINGS: Settings = { pass: 0.6, fixed: 0.3, bridge: 0.5 };
const ENABLE = 0.25; // a missing supporting input stops this much of what a missing part would
const FLOOR = -0.95;
const SEEN = 0.0005; // a change under 0.05% of revenue doesn't count as reaching a segment

/** One change to a leaf segment, sized. */
export type Hit = { at: string; kind: Kind; size: number; product: number; what: string[] | null; why: string; from: string;
  /** set when it depends on where the segment sells: the region, the segment's share of sales there, and the change of those sales */
  reach?: { region: string; share: number; of: number };
};
/** What the page's URL holds: events with sizes, and changes to single segments. */
export type Picked = { events: { id: string; size: number; region?: string }[]; own: { at: string; kind: Kind; size: number }[] };

/** The events a chain can offer: the ones about a region need to know who sells there. */
export const offered = (b: ShockBase, r: Reach | null): ShockBase =>
  r ? b : { ...b, events: b.events.filter((e) => !e.pick && !(e.hits.length && e.hits.every((h) => h.region))) };

export function hitsOf(b: ShockBase, picked: Picked, leaves: (id: string) => string[], where: Reach | null = null): Hit[] {
  const out: Hit[] = [];
  // a segment whose companies don't say where they sell is left out, not guessed
  const regional = (at: string, region: string, of: number, why: string, from: string) => {
    const share = where?.segment(at, region);
    if (share && Math.abs(share * of) >= SEEN) out.push({ at, kind: "demand", size: share * of, product: share * of, what: null, why, from, reach: { region, share, of } });
  };
  for (const p of picked.events) {
    const e = b.events.find((x) => x.id === p.id);
    if (e?.pick) for (const at of Object.keys(b.nodes)) regional(at, p.region ?? e.pick, p.size, "", e.name);
    for (const h of e?.hits ?? []) {
      if (h.region) {
        regional(h.at, h.region, h.per * p.size, h.why, e!.name);
        continue;
      }
      const share = h.by ? where?.segment(h.at, h.by, true) : null;
      out.push({ at: h.at, kind: h.kind, size: h.per * p.size, product: h.product * p.size, what: h.what, why: h.why, from: e!.name, ...(h.by && share ? { reach: { region: h.by, share, of: h.per * p.size } } : {}) });
    }
  }
  for (const o of picked.own)
    for (const at of leaves(o.at)) if (b.nodes[at]) out.push({ at, kind: o.kind, size: o.size, product: o.size, what: null, why: "Your own change", from: "Your own change" });
  return out;
}

/** What reaches a leaf segment, all as shares of its revenue before the shock. */
export type State = {
  volume: number;
  /** change in its own selling price: the event's plus what it passes on */
  price: number;
  passed: number;
  cost: number;
  spending: number;
  demand: number;
  /** part of its output it can't make; 0 without a shortage */
  short: number;
  /** handovers until something reached it: 0 for a direct hit, null when nothing did */
  step: number | null;
};
export type Run = { at: Record<string, State>; edgePrice: number[]; steps: number };

type Group = { usd: number; lost: number; w: number };
/** Part of a buyer's output lost with a product, before stocks and substitutes. */
const lost = (n: ShockNode, g: Group) => (g.w * g.lost) / (n.many ? n.size * Math.max(n.cost, 0.05) : g.usd);

export function run(b: ShockBase, hits: Hit[], set: Settings = SETTINGS, maxSteps = 60): Run {
  const ids = Object.keys(b.nodes);
  const inn = new Map<string, number[]>(ids.map((id) => [id, []]));
  const out = new Map<string, number[]>(ids.map((id) => [id, []]));
  b.trade.forEach((t, i) => {
    out.get(t.from)!.push(i);
    inn.get(t.to)!.push(i);
  });
  const own = new Map(ids.map((id) => [id, { demand: 0, spending: 0, price: 0, cost: 0, supply: 0 }]));
  for (const h of hits) if (own.has(h.at)) own.get(h.at)![h.kind] += h.size;
  const passOf = (id: string) => b.nodes[id].pass?.part ?? set.pass;
  // the event's own change in the price of one product
  const priceHit = b.trade.map((t) => hits.reduce((s, h) => s + (h.kind === "price" && h.at === t.from && (!h.what || h.what.includes(t.what)) ? h.product : 0), 0));
  // a segment that buys and resells the same product passes on that product's price, not the average of all it buys
  const resale = b.trade.map((t) => (t.what ? inn.get(t.from)!.filter((i) => b.trade[i].what === t.what) : []));
  const running = (id: string) => b.nodes[id].cost / (b.nodes[id].cost + b.nodes[id].capex || 1);

  let at: Record<string, State> = Object.fromEntries(
    ids.map((id) => {
      const o = own.get(id)!;
      const short = Math.min(0.95, Math.max(0, -o.supply));
      const passed = passOf(id) * o.cost;
      const volume = Math.max(FLOOR, short ? Math.min(o.demand, -short) : o.demand);
      const hit = o.demand || o.spending || o.price || o.cost || o.supply;
      return [id, { volume, price: Math.max(FLOOR, o.price + passed), passed, cost: o.cost, spending: o.spending, demand: o.demand, short, step: hit ? 0 : null }];
    }),
  );
  let edgePrice = priceHit.map((p, i) => Math.max(FLOOR, p + (resale[i].length ? 0 : at[b.trade[i].from].passed)));
  let steps = 0;
  while (steps < maxSteps) {
    let moved = 0;
    const next: Record<string, State> = {};
    for (const id of ids) {
      const n = b.nodes[id];
      const o = own.get(id)!;
      let demand = o.demand;
      for (const i of out.get(id)!) {
        const t = b.trade[i];
        demand += (t.usd / n.size) * Math.max(-1, at[t.to].volume + at[t.to].spending);
      }
      let cost = o.cost;
      const groups = new Map<string, Group>();
      for (const i of inn.get(id)!) {
        const t = b.trade[i];
        cost += (t.usd / n.size) * running(id) * edgePrice[i];
        const g = groups.get(t.what) ?? { usd: 0, lost: 0, w: t.kind === "enable" ? ENABLE : 1 };
        g.usd += t.usd;
        g.lost += t.usd * at[t.from].short;
        groups.set(t.what, g);
      }
      const missing = Math.max(0, ...[...groups].filter(([what]) => what).map(([, g]) => lost(n, g))) * (1 - set.bridge);
      const short = Math.min(0.95, Math.max(-o.supply, missing, 0));
      const passed = passOf(id) * cost;
      const volume = Math.max(FLOOR, short ? Math.min(demand, -short) : demand);
      const was = at[id];
      const s: State = { volume, price: Math.max(FLOOR, o.price + passed), passed, cost, spending: o.spending, demand, short, step: was.step };
      if (s.step == null && Math.max(Math.abs(volume), Math.abs(cost), Math.abs(s.price)) >= SEEN) s.step = steps + 1;
      moved = Math.max(moved, Math.abs(s.volume - was.volume), Math.abs(s.cost - was.cost), Math.abs(s.short - was.short));
      next[id] = s;
    }
    if (moved < 1e-6) break;
    at = next;
    edgePrice = b.trade.map((t, i) => {
      const back = resale[i];
      if (!back.length) return Math.max(FLOOR, priceHit[i] + at[t.from].passed);
      const usd = back.reduce((s, k) => s + b.trade[k].usd, 0);
      const mean = back.reduce((s, k) => s + b.trade[k].usd * edgePrice[k], 0) / usd;
      return Math.max(FLOOR, priceHit[i] + passOf(t.from) * b.nodes[t.from].cost * mean);
    });
    steps++;
  }
  return { at, edgePrice, steps };
}

export const salesOf = (s: Pick<State, "volume" | "price">) => (1 + s.volume) * (1 + s.price) - 1;
/** The most that costs follow sales, per dollar of sales. Without it a company with heavy losses would gain by selling less. */
const FOLLOW = 0.9;
/** Operating profit after the shock, as a share of revenue before it. */
export function profitAfter(margin: number, s: Pick<State, "volume" | "price" | "cost">, fixed: number): number {
  const saved = Math.min(FOLLOW, (1 - margin) * (1 - fixed)) * s.volume;
  return (1 + s.volume) * (1 + s.price) - (1 - margin) - saved - s.cost * (1 + s.volume);
}

// ---- at the page's resolution

export type Effect = {
  id: string;
  name: string;
  pool: number;
  sales: number;
  volume: number;
  price: number;
  cost: number;
  /** operating profit in USD before and after, of the companies with a margin; null without any */
  before: number | null;
  after: number | null;
  /** profit change over revenue: what the colours show */
  weight: number | null;
  /** operating margin change */
  margin: number | null;
  step: number | null;
};

type Links = Pick<ModelLink, "id" | "name" | "level" | "parent_id">[];
export function leavesOf(links: Links) {
  const kids = new Map<string, string[]>();
  for (const l of links) if (l.parent_id) kids.set(l.parent_id, [...(kids.get(l.parent_id) ?? []), l.id]);
  const walk = (id: string): string[] => (kids.has(id) ? kids.get(id)!.flatMap(walk) : [id]);
  return walk;
}

export function effects(b: ShockBase, r: Run, links: Links, level: number, set: Settings): Effect[] {
  const leaves = leavesOf(links);
  return links
    .filter((l) => l.level === level)
    .map(({ id, name }) => {
      const ls = leaves(id).filter((x) => b.nodes[x]);
      const size = ls.reduce((s, x) => s + b.nodes[x].size, 0) || 1;
      const mean = (f: (s: State) => number) => ls.reduce((s, x) => s + b.nodes[x].size * f(r.at[x]), 0) / size;
      const priced = ls.filter((x) => b.nodes[x].margin != null && b.nodes[x].pool > 0);
      const pool = priced.reduce((s, x) => s + b.nodes[x].pool, 0);
      const before = priced.length ? priced.reduce((s, x) => s + b.nodes[x].pool * b.nodes[x].margin!, 0) : null;
      const after = priced.length ? priced.reduce((s, x) => s + b.nodes[x].pool * profitAfter(b.nodes[x].margin!, r.at[x], set.fixed), 0) : null;
      const revenue = priced.reduce((s, x) => s + b.nodes[x].pool * (1 + salesOf(r.at[x])), 0);
      const steps = ls.map((x) => r.at[x].step).filter((x): x is number => x != null);
      return {
        id, name, pool: ls.reduce((s, x) => s + b.nodes[x].pool, 0), before, after,
        sales: mean(salesOf), volume: mean((s) => s.volume), price: mean((s) => s.price), cost: mean((s) => s.cost),
        weight: before == null || after == null ? null : (after - before) / pool,
        margin: before == null || after == null || revenue <= 0 ? null : after / revenue - before / pool,
        step: steps.length ? Math.min(...steps) : null,
      };
    });
}
export const change = (e: Pick<Effect, "before" | "after">) => (e.before == null || e.after == null ? null : e.after - e.before);

/** One reason a segment is affected. value: share of its revenue (sales lost, or costs added). */
export type Reason = { channel: "buyers" | "inputs" | "shortage"; other: string; value: number; what: string[]; basis: Trade["basis"] };
/** How the shock gets from one segment to its neighbours: every handover at `level`, by receiving segment. */
export function handovers(b: ShockBase, r: Run, links: Links, level: number): Map<string, Reason[]> {
  const at = ancestorAt({ links: links as ModelLink[] }, level);
  const size = new Map<string, number>();
  for (const [id, n] of Object.entries(b.nodes)) {
    const a = at(id);
    if (a) size.set(a, (size.get(a) ?? 0) + n.size);
  }
  const got = new Map<string, Reason>();
  const put = (to: string, other: string, channel: Reason["channel"], usd: number, t: Trade) => {
    const [x, y] = [at(to), at(other)];
    if (!x || !y || !usd) return;
    const key = `${x}|${y}|${channel}`;
    const e = got.get(key) ?? { channel, other: y, value: 0, what: [], basis: t.basis };
    e.value += usd / size.get(x)!;
    if (t.what && !e.what.includes(t.what)) e.what.push(t.what);
    if (t.basis === "filed") e.basis = "filed";
    got.set(key, e);
  };
  // for every segment short of something, the product it misses most
  const groups = new Map<string, Group & { to: string; what: string }>();
  for (const t of b.trade) {
    if (!t.what || !r.at[t.to].short) continue;
    const g = groups.get(`${t.to}|${t.what}`) ?? { to: t.to, what: t.what, usd: 0, lost: 0, w: t.kind === "enable" ? ENABLE : 1 };
    g.usd += t.usd;
    g.lost += t.usd * r.at[t.from].short;
    groups.set(`${t.to}|${t.what}`, g);
  }
  const scarce = new Map<string, Group & { what: string }>();
  for (const g of groups.values()) {
    const top = scarce.get(g.to);
    if (g.lost && (!top || lost(b.nodes[g.to], g) > lost(b.nodes[g.to], top))) scarce.set(g.to, g);
  }
  b.trade.forEach((t, i) => {
    const n = b.nodes[t.to];
    const buyer = r.at[t.to];
    put(t.from, t.to, "buyers", t.usd * Math.max(-1, buyer.volume + buyer.spending), t);
    put(t.to, t.from, "inputs", (t.usd * n.cost * r.edgePrice[i]) / (n.cost + n.capex || 1), t);
    // the missing product holds the buyer back as a whole, not by its share of the costs
    if (t.what && t.what === scarce.get(t.to)?.what && r.at[t.from].short && buyer.volume <= -buyer.short + 1e-9)
      put(t.to, t.from, "shortage", (-buyer.short * n.size * t.usd * r.at[t.from].short) / scarce.get(t.to)!.lost, t);
  });
  const by = new Map<string, Reason[]>();
  for (const [key, e] of got) {
    if (Math.abs(e.value) < SEEN) continue;
    const to = key.split("|")[0];
    by.set(to, [...(by.get(to) ?? []), e]);
  }
  for (const es of by.values()) es.sort((x, y) => Math.abs(y.value) - Math.abs(x.value));
  return by;
}

// ---- companies

export type CompanyEffect = {
  ticker: string;
  name: string;
  revenue: number;
  sales: number;
  before: number | null;
  after: number | null;
  /** profit change over the company's revenue */
  weight: number | null;
  /** customers its report names whose segment's purchases changed, largest share first */
  named: { buyer: string; share: number; change: number }[];
  parts: string[];
  /** its own shares of sales in the regions the events are about, where they replaced its segments' */
  regions: { region: string; share: number }[];
};
/** What a company's own sales in a region add to its segment's average: to its volume, and to its costs. Costs are shared out by exact
 *  figures only: a carmaker that reports "North America" would otherwise count as selling nothing in the United States. */
function ownReach(ticker: string, leaf: string, hits: Hit[], where: Reach | null) {
  const out = { volume: 0, cost: 0, regions: [] as CompanyEffect["regions"] };
  for (const h of hits) {
    const share = h.at === leaf && h.reach ? where?.company(ticker, leaf, h.reach.region, h.kind === "cost") : null;
    if (share == null) continue;
    if (h.kind === "demand") out.volume += h.reach!.of * share - h.size;
    else out.cost += h.size * (share / h.reach!.share - 1);
    out.regions.push({ region: h.reach!.region, share });
  }
  return out;
}

/** Every company's result: its segments' effects on its revenue there, at its margin there. A customer named in its annual report
 *  replaces the segment's average customer for that part of its sales. Only the revenue placed in this chain is counted. */
export function companyEffects(b: ShockBase, r: Run, set: Settings, filed: FiledLink[] = [], hits: Hit[] = [], where: Reach | null = null): CompanyEffect[] {
  const by = new Map<string, FiledLink[]>();
  for (const f of filed) if (!f.scope) by.set(f.seller, [...(by.get(f.seller) ?? []), f]);
  const reached = new Map<string, Hit[]>();
  for (const h of hits) if (h.reach) reached.set(h.at, [...(reached.get(h.at) ?? []), h]);
  return b.companies.map((c) => {
    const regions = new Map<string, number>();
    let sales = 0;
    let after = 0;
    let earned = 0; // operating profit now, over the company's revenue
    const own = (leaf: string) => c.margins?.[leaf] ?? c.margin!;
    const named: CompanyEffect["named"] = [];
    const placed = Object.values(c.parts).reduce((s, x) => s + x, 0);
    const parts = Object.entries(c.parts).sort((x, y) => y[1] - x[1]);
    for (const [leaf, share] of parts) {
      let s = r.at[leaf];
      if (reached.has(leaf)) {
        const mine = ownReach(c.ticker, leaf, reached.get(leaf)!, where);
        // it raises its prices by its own costs: one that sells elsewhere neither pays the duty nor gains from it
        const price = s.price + (b.nodes[leaf].pass?.part ?? set.pass) * mine.cost;
        s = { ...s, volume: s.short ? s.volume : Math.max(FLOOR, s.volume + mine.volume), cost: s.cost + mine.cost, price: Math.max(FLOOR, price) };
        for (const x of mine.regions) if (!regions.has(x.region)) regions.set(x.region, x.share);
      }
      const mine = (by.get(c.ticker) ?? []).filter((f) => f.from === leaf && r.at[f.to]);
      if (mine.length && !s.short) {
        const total = mine.reduce((x, f) => x + f.share, 0) / share;
        const scale = total > 1 ? 1 / total : 1;
        let volume = s.volume * Math.max(0, 1 - total);
        for (const f of mine) {
          const d = Math.max(-1, r.at[f.to].volume + r.at[f.to].spending);
          volume += (f.share / share) * scale * d;
          if (Math.abs(d) >= SEEN) named.push({ buyer: f.buyer_name, share: f.share, change: d });
        }
        s = { ...s, volume: Math.max(FLOOR, volume) };
      }
      sales += share * salesOf(s);
      if (c.margin != null) {
        earned += share * own(leaf);
        after += share * profitAfter(own(leaf), s, set.fixed);
      }
    }
    const before = c.margin == null ? null : c.revenue * earned;
    return {
      ticker: c.ticker, name: c.name, revenue: c.revenue * placed, sales: placed ? sales / placed : 0,
      before, after: before == null ? null : c.revenue * after, weight: before == null || !placed ? null : (after - earned) / placed,
      named: named.sort((x, y) => y.share - x.share), parts: parts.map(([leaf]) => leaf),
      regions: [...regions].map(([region, share]) => ({ region, share })),
    };
  });
}

// ---- what history says about an event with a macro series

export type Evidence = {
  label: string;
  unit: MacroUnit;
  now: number;
  then: number;
  period: string;
  /** how often a 12-month change was at least this large in this direction, and over how many months that was counted */
  often: number | null;
  of: number;
  since: string;
  /** sector index move against the market's for a move of this size, where the link is clear */
  sectors: { sector: string; label: string; move: number; r: number; n: number }[];
};
const MARKET = "NASDAQNQUSL";
export function evidence(m: MacroAligned, e: Pick<ShockEvent, "series" | "unit">, size: number, years = 10): Evidence | null {
  const s = m.series.find((x) => x.id === e.series);
  if (!s || !size) return null;
  const end = s.values.reduce<number>((k, v, i) => (v != null ? i : k), -1);
  if (end < 0) return null;
  const now = s.values[end]!;
  const pt = e.unit === "pt";
  const moved = (a: number, b: number) => (pt ? (b - a) / 100 : a > 0 ? b / a - 1 : NaN);
  const year = s.values.map((v, i) => (i >= 12 && v != null && s.values[i - 12] != null ? moved(s.values[i - 12]!, v) : NaN)).filter(Number.isFinite);
  const often = year.length >= 60 ? year.filter((c) => (size > 0 ? c >= size : c <= size)).length / year.length : null;
  // changes as correlate.ts has them: differences for rates, log changes for prices
  const x = changes(pt ? { kind: "rate", values: s.values } : { kind: "price", values: s.values });
  const step = pt ? size * 100 : Math.log(1 + size);
  const from = Math.max(0, m.periods.length - years * 12);
  const mk = m.series.find((q) => q.id === MARKET);
  const market = mk && changes(mk);
  const sectors = !market ? [] : m.series
    .filter((q): q is AlignedSeries & { sector: string } => q.panel === "sectors" && !!q.sector)
    .flatMap((q) => {
      const f = fit(x, relative(changes(q), market), from);
      return f && isClear(f) ? [{ sector: q.sector, label: q.label, move: Math.exp(f.slope * step) - 1, r: f.r, n: f.n }] : [];
    })
    .sort((a, b) => b.move - a.move);
  const first = s.values.findIndex((v) => v != null);
  return { label: s.label, unit: s.unit, now, then: pt ? now + size * 100 : now * (1 + size), period: m.periods[end], often, of: year.length, since: m.periods[first], sectors };
}

// ---- the page's URL

const KINDS: Kind[] = ["demand", "spending", "price", "cost", "supply"];
const num = (v: number) => String(Number(v.toFixed(4)));
/** e=oil:0.3,rates:0.01,region:-0.25:japan & x=<segment>:demand:-0.2; without either the page opens on the chain's first event. */
export function readPicked(q: URLSearchParams, b: ShockBase, known: (id: string) => boolean, regions: string[] = []): Picked {
  if (!q.has("e") && !q.has("x")) return { events: b.events.filter((e) => !e.pick).slice(0, 1).map((e) => ({ id: e.id, size: e.default })), own: [] };
  const events: Picked["events"] = [];
  for (const p of (q.get("e") ?? "").split(",")) {
    const [id, v, region] = p.split(":");
    const e = b.events.find((x) => x.id === id);
    if (!e || events.some((x) => x.id === id)) continue;
    const size = v === undefined || v === "" || !Number.isFinite(Number(v)) ? e.default : Number(v);
    events.push({ id, size: Math.max(e.min, Math.min(e.max, size)), ...(e.pick && regions.includes(region) ? { region } : {}) });
  }
  const own: Picked["own"] = [];
  for (const p of (q.get("x") ?? "").split(",")) {
    const [at, kind, v] = p.split(":");
    if (!known(at) || !KINDS.includes(kind as Kind) || !Number.isFinite(Number(v))) continue;
    own.push({ at, kind: kind as Kind, size: Math.max(-0.9, Math.min(kind === "supply" ? 0 : 1, Number(v))) });
  }
  return { events, own };
}
export function readSettings(q: URLSearchParams): Settings {
  const get = (k: string, d: number) => (q.has(k) && Number.isFinite(Number(q.get(k))) ? Math.max(0, Math.min(1, Number(q.get(k)))) : d);
  return { pass: get("pt", SETTINGS.pass), fixed: get("fc", SETTINGS.fixed), bridge: get("br", SETTINGS.bridge) };
}
export type ShockQuery = { picked?: Picked; link?: string | null; level?: number; steps?: number | null; set?: Settings; show?: string };
export function shockUrl(chainId: string, q: ShockQuery) {
  const s: string[] = [];
  if (q.picked) {
    s.push("e=" + q.picked.events.map((e) => `${e.id}:${num(e.size)}${e.region ? `:${e.region}` : ""}`).join(","));
    if (q.picked.own.length) s.push("x=" + q.picked.own.map((o) => `${o.at}:${o.kind}:${num(o.size)}`).join(","));
  }
  if (q.link) s.push("link=" + encodeURIComponent(q.link));
  else if (q.level) s.push(`level=${q.level}`);
  if (q.steps != null) s.push(`n=${q.steps}`);
  if (q.show && q.show !== "profit") s.push(`show=${q.show}`);
  if (q.set) for (const [k, key] of [["pt", "pass"], ["fc", "fixed"], ["br", "bridge"]] as const) if (q.set[key] !== SETTINGS[key]) s.push(`${k}=${num(q.set[key])}`);
  return `/chain/${chainId}/shock${s.length ? "?" + s.join("&") : ""}`;
}
