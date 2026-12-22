// Profit pools and bottlenecks: what the Profit page works out from /api/chains/:id/profit (backend profit.py).
import type { MarginDetail, MarginSource, ModelLink } from "./api";
import { reach, type Graph } from "./flows";

export type StageCompany = {
  ticker: string;
  name: string;
  share: number;
  /** pretax: a bank, insurer or other company that reports no operating income */
  basis: "operating" | "pretax";
  revenue: number;
  margin: number | null;
  /** of the whole company */
  company_margin?: number | null;
  /** what the margin here rests on; mixed: its parts differ */
  source?: MarginSource | "mixed" | null;
  /** the reported segments behind it */
  filed?: MarginDetail[];
  /** by period, null where the company has no figure */
  profit: (number | null)[];
  /** counted wholly here, while another chain splits it: [segment, share of revenue, share of profit where reported], largest first */
  elsewhere?: { chain: string; parts: [string, number, (number | null)?][] };
};
/** One segment; the arrays run over `Pools.periods`, the last being each company's latest figures. */
export type Stage = {
  revenue: (number | null)[];
  profit: (number | null)[];
  margin: (number | null)[];
  /** part of today's segment revenue whose companies are in that period's profit */
  coverage: number[];
  /** Herfindahl index of segment revenue among the listed companies, 0 to 1 */
  hhi: (number | null)[];
  top_share: (number | null)[];
  companies: number;
  with_revenue: number;
  with_profit: number;
  pretax_usd: number;
  /** profit at the margin of the reported segments themselves, of a larger reported segment, and of the whole company for
   *  companies only partly here */
  reported_usd?: number;
  wider_usd?: number;
  split_usd: number;
  top: StageCompany[];
};
export type Pools = { id: string; periods: string[]; sample: boolean; stages: Record<string, Stage> };

export const COVERED = 0.8; // a period counts when it covers this much of today's segment
export const last = <T,>(xs: T[]): T | undefined => xs[xs.length - 1];

/** Profit of the segments that make one, added up by period: what shares are taken of. Losses are left out, so the
 *  shares add up to 100% and a loss-making segment has none. */
export function earned(stages: Stage[], periods: number): number[] {
  return Array.from({ length: periods }, (_, i) => stages.reduce((s, x) => s + Math.max(0, x.profit[i] ?? 0), 0));
}

/** Leaders without SEC filings anywhere in a segment. They are listed on its finest parts. */
export function unlisted(links: Pick<ModelLink, "id" | "parent_id" | "others">[], id: string): string[] {
  const own = links.find((l) => l.id === id)?.others ?? [];
  return [...new Set([...own, ...links.filter((l) => l.parent_id === id).flatMap((l) => unlisted(links, l.id))])];
}

/** The first period that covers enough of today's segment to compare with, or -1 when only the latest does. */
export function firstCovered(s: Stage): number {
  const i = s.coverage.findIndex((c, j) => c >= COVERED && s.profit[j] != null);
  return i === s.coverage.length - 1 ? -1 : i;
}

export type Row = {
  id: string;
  name: string;
  stage: Stage;
  profit: number | null;
  /** share of the chain's profit now and in the first covered period; null for a loss or no figure */
  share: number | null;
  was: number | null;
  from: number; // that period's index, -1 without one
  change: number | null; // in share of profit; a loss counts as 0
};

export function rows(p: Pools, links: Pick<ModelLink, "id" | "name">[]): Row[] {
  const got = links.filter((l) => p.stages[l.id]);
  const total = earned(got.map((l) => p.stages[l.id]), p.periods.length);
  const n = p.periods.length - 1;
  return got.map(({ id, name }) => {
    const stage = p.stages[id];
    const at = (i: number) => (i < 0 || stage.profit[i] == null || stage.profit[i]! < 0 || !total[i] ? null : stage.profit[i]! / total[i]);
    const from = firstCovered(stage);
    const share = at(n);
    const was = at(from);
    return { id, name, stage, profit: stage.profit[n], share, was, from, change: from < 0 || stage.profit[n] == null ? null : (share ?? 0) - (was ?? 0) };
  });
}

// ---- bottlenecks

/** Few suppliers: at most `suppliers` equal-sized ones (1 / HHI). High margin: `gap` above the chain's typical one. */
export type Rule = { suppliers: number; gap: number };
export const RULE: Rule = { suppliers: 4, gap: 0.05 };
export const FLOOR = 0.15; // no margin below this counts as high, however thin the rest of the chain's are
export const MIN_LISTED = 3; // with fewer listed companies, concentration says who is listed, not who supplies

export type Judged = {
  id: string;
  name: string;
  stage: Stage;
  suppliers: number;
  margin: number;
  /** few: too few listed companies to judge */
  verdict: "bottleneck" | "few" | "no";
  /** in how many of the covered periods the margin was high against that period's chain */
  held: number;
  of: number;
  /** segments that buy from it directly, and those that depend on it at any distance */
  buyers: number;
  downstream: number;
  /** every sale can also go around it */
  optional: boolean;
};

const median = (xs: number[]): number | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** The margin that counts as high in each period: the median segment's plus the gap, and never below FLOOR. */
export function bars(stages: Stage[], periods: number, rule: Rule): number[] {
  return Array.from({ length: periods }, (_, i) => {
    const typical = median(stages.map((s) => s.margin[i]).filter((v): v is number => v != null));
    return Math.max(FLOOR, (typical ?? 0) + rule.gap);
  });
}

/** Every segment with a margin and a concentration, bottlenecks first, then by profit. */
export function judge(p: Pools, links: Pick<ModelLink, "id" | "name">[], g: Graph | null, rule: Rule = RULE): Judged[] {
  const got = links.filter((l) => p.stages[l.id]);
  const n = p.periods.length - 1;
  const bar = bars(got.map((l) => p.stages[l.id]), p.periods.length, rule);
  const out: Judged[] = [];
  for (const { id, name } of got) {
    const stage = p.stages[id];
    const margin = stage.margin[n];
    const hhi = stage.hhi[n];
    if (margin == null || !hhi) continue;
    const covered = stage.margin.map((m, i) => ({ m, i })).filter((x) => x.m != null && stage.coverage[x.i] >= COVERED);
    const down = g?.down.get(id)?.filter((e) => e.kind === "supply") ?? [];
    const suppliers = 1 / hhi;
    const high = margin >= bar[n] && suppliers <= rule.suppliers;
    out.push({
      id,
      name,
      stage,
      suppliers,
      margin,
      verdict: !high ? "no" : stage.with_revenue < MIN_LISTED ? "few" : "bottleneck",
      held: covered.filter((x) => x.m! >= bar[x.i]).length,
      of: covered.length,
      buyers: new Set(down.map((e) => e.to)).size,
      downstream: g ? reach(g, id, "down").size : 0,
      optional: down.length > 0 && down.every((e) => e.optional),
    });
  }
  const rank = { bottleneck: 0, few: 1, no: 2 };
  return out.sort((a, b) => rank[a.verdict] - rank[b.verdict] || (b.stage.profit[n] ?? 0) - (a.stage.profit[n] ?? 0));
}

/** Whether a bottleneck's margin is a habit or recent: most stages have good years. */
export function lasting(j: Pick<Judged, "held" | "of">): "lasting" | "recent" | "unknown" {
  if (j.of < 3) return "unknown";
  return j.held >= j.of - 1 ? "lasting" : "recent";
}

/** The bottleneck rule in a page's URL (n, gap in points), and back; the defaults are left out. */
export const ruleOf = (q: URLSearchParams): Rule => ({
  suppliers: Number(q.get("n")) || RULE.suppliers,
  gap: q.has("gap") ? (Number(q.get("gap")) || 0) / 100 : RULE.gap,
});
export function putRule(q: URLSearchParams, rule: Rule) {
  if (rule.suppliers !== RULE.suppliers) q.set("n", String(rule.suppliers));
  if (rule.gap !== RULE.gap) q.set("gap", String(Math.round(rule.gap * 100)));
}

export const profitUrl = (chainId: string, q: { view?: "pool" | "bottlenecks"; link?: string | null; level?: number; rule?: Rule }) => {
  const s = new URLSearchParams();
  if (q.view === "bottlenecks") s.set("v", q.view);
  if (q.link) s.set("link", q.link);
  if (q.level && !q.link) s.set("level", String(q.level));
  if (q.rule) putRule(s, q.rule);
  return `/chain/${chainId}/profit${s.size ? "?" + s : ""}`;
};
