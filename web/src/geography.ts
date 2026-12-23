// Where companies and segments sell: roll-up of /api/chains/:id/geography (backend exposure.py). A share is a number when the
// company breaks the region out, and [at least, at most] when its report only gives something wider ("Asia 30%" is 0 to 30%
// in China). A segment is its companies' revenue there times their share; companies without a breakdown are left out and
// counted in `covered`.
import type { ModelLink } from "./api";
import { pct } from "./format";

export type Share = number | [number, number];
export type GeoView = { id: string; name: string };
export type GeoCompany = {
  ticker: string;
  name: string;
  /** in USD, all of it */
  revenue: number;
  /** leaf segment -> share of its revenue */
  at: Record<string, number>;
  /** the fiscal year the shares are of; missing without a breakdown */
  period?: string;
  basis?: string;
  /** one share per region, in the order of Geography.views */
  views?: Share[];
  /** the year before */
  before?: Share[];
  /** leaf segments whose reported segments have a breakdown of their own */
  own?: Record<string, Share[]>;
};
export type Geography = { id: string; views: GeoView[]; read: number; companies: GeoCompany[] };

export const low = (s: Share) => (typeof s === "number" ? s : s[0]);
export const high = (s: Share) => (typeof s === "number" ? s : s[1]);
export const DEFAULT_REGION = "china";
/** With less of the segment's revenue broken down than this, its share says little. */
export const THIN = 0.25;

/** "9%", "9% to 14%", "under 1%", "up to 30%" */
export function shareText(lo: number, hi: number = lo): string {
  const f = (v: number) => (v > 0 && v < 0.005 ? "<1%" : pct(v));
  if (f(lo) === f(hi)) return f(lo);
  if (lo < 0.005) return `up to ${f(hi)}`;
  return `${pct(lo)} to ${pct(hi)}`;
}
export const shareOf = (s: Share) => shareText(low(s), high(s));

/** A company's share in a leaf segment: of the segment's own breakdown where the filing has one, else of the whole company. */
export const companyShare = (c: GeoCompany, leaf: string, view: number): Share | null => c.own?.[leaf]?.[view] ?? c.views?.[view] ?? null;

export type Exposure = {
  /** share of the covered revenue sold in the region: at least, at most */
  low: number;
  high: number;
  /** USD a year, at least */
  usd: number;
  revenue: number;
  /** part of the revenue whose companies break it down by place */
  covered: number;
  /** companies with a breakdown, and all of them */
  known: number;
  companies: number;
  /** change of the share in a year, among companies that break the region out in both; null when they are too few */
  change: number | null;
};

/** A company's revenue in these leaf segments and its part in the region; null without revenue there. */
export function inRegion(c: GeoCompany, leaves: Iterable<string>, view: number): { revenue: number; low: number | null; high: number | null } | null {
  const mine = [...leaves].filter((l) => c.at[l] > 0);
  const placed = mine.reduce((s, l) => s + c.at[l], 0);
  if (!placed) return null;
  const scale = c.revenue * Math.min(1, 1 / placed); // shares can add up to a little over 1
  let [lo, hi] = [0, 0];
  for (const l of mine) {
    const s = companyShare(c, l, view);
    if (s == null) return { revenue: scale * placed, low: null, high: null };
    lo += scale * c.at[l] * low(s);
    hi += scale * c.at[l] * high(s);
  }
  return { revenue: scale * placed, low: lo, high: hi };
}

export function exposure(g: Geography, leaves: string[], view: number): Exposure {
  const e = { revenue: 0, covered: 0, lo: 0, hi: 0, known: 0, companies: 0, both: 0, moved: 0 };
  for (const c of g.companies) {
    const x = inRegion(c, leaves, view);
    if (!x) continue;
    e.companies++;
    e.revenue += x.revenue;
    if (x.low == null) continue;
    e.known++;
    e.covered += x.revenue;
    e.lo += x.low;
    e.hi += x.high!;
    const [now, was] = [c.views![view], c.before?.[view]];
    if (typeof now === "number" && typeof was === "number") {
      e.both += x.revenue;
      e.moved += x.revenue * (now - was);
    }
  }
  const of = e.covered || 1;
  return {
    low: e.lo / of, high: e.hi / of, usd: e.lo, revenue: e.revenue, covered: e.revenue ? e.covered / e.revenue : 0, known: e.known, companies: e.companies,
    change: e.both && e.both >= 0.5 * e.covered ? e.moved / e.both : null,
  };
}

export type RegionRow = Exposure & { id: string; name: string };
type Links = Pick<ModelLink, "id" | "name" | "level">[];
/** Every segment of a level with its share in the region, most exposed first; those without a breakdown are left out. */
export function regionRows(g: Geography, links: Links, level: number, leaves: (id: string) => string[], view: number): RegionRow[] {
  return links
    .filter((l) => l.level === level)
    .map((l) => ({ id: l.id, name: l.name, ...exposure(g, leaves(l.id), view) }))
    .filter((r) => r.known)
    .sort((a, b) => b.low - a.low || b.high - a.high);
}

export type CompanyRow = { c: GeoCompany; revenue: number; low: number; high: number };
/** Companies with revenue in these segments that report the region or something wider, by what they sell there. */
export function companyRows(g: Geography, leaves: string[], view: number, by: "usd" | "share"): CompanyRow[] {
  const out: CompanyRow[] = [];
  for (const c of g.companies) {
    const x = inRegion(c, leaves, view);
    if (x && x.low != null && x.high! > 0.0005 * x.revenue) out.push({ c, revenue: x.revenue, low: x.low, high: x.high! });
  }
  const val = (r: CompanyRow) => (by === "usd" ? r.low : r.low / r.revenue);
  return out.sort((a, b) => val(b) - val(a) || b.high - a.high);
}

export function geographyUrl(chainId: string, q: { region?: string; link?: string | null; level?: number } = {}) {
  const s = new URLSearchParams();
  if (q.region && q.region !== DEFAULT_REGION) s.set("region", q.region);
  if (q.link) s.set("link", q.link);
  else if (q.level) s.set("level", String(q.level));
  return `/chain/${chainId}/geography${s.size ? "?" + s : ""}`;
}

/** What the shock simulator needs: the share sold in a region, by leaf segment and by company, null when unknown. It is the least
 *  that reports show, or with `exact` a figure from only the companies that break the region out. */
export type Reach = {
  segment: (leaf: string, region: string, exact?: boolean) => number | null;
  company: (ticker: string, leaf: string, region: string, exact?: boolean) => number | null;
};
export function reach(g: Geography): Reach {
  const view = new Map(g.views.map((v, i) => [v.id, i]));
  const by = new Map(g.companies.map((c) => [c.ticker, c]));
  const seen = new Map<string, number | null>();
  const share = (c: GeoCompany | undefined, leaf: string, region: string, exact?: boolean) => {
    const s = c && view.has(region) ? companyShare(c, leaf, view.get(region)!) : null;
    return s == null || (exact && typeof s !== "number") ? null : low(s);
  };
  return {
    segment(leaf, region, exact) {
      const key = `${leaf}|${region}|${exact ? 1 : 0}`;
      if (!seen.has(key)) {
        let [part, of] = [0, 0];
        for (const c of g.companies) {
          const s = c.at[leaf] ? share(c, leaf, region, exact) : null;
          if (s == null) continue;
          of += c.revenue * c.at[leaf];
          part += c.revenue * c.at[leaf] * s;
        }
        seen.set(key, of ? part / of : null);
      }
      return seen.get(key)!;
    },
    company: (ticker, leaf, region, exact) => share(by.get(ticker), leaf, region, exact),
  };
}
