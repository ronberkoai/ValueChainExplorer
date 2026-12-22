// Early signals: what the Signals page works out from /api/signals/:scope (backend signals.py).

export type SignalKey = "seller_revenue" | "buyer_revenue" | "buyer_capex" | "buyer_inventory";
/** strong: holds up after counting every test; possible: could be luck; none: no lead */
export type Grade = "strong" | "possible" | "none";
export type SignalTest = {
  /** the seller and the buyer: segments, or tickers for named customers */
  from: string;
  to: string;
  signal: SignalKey;
  /** which of them moves first */
  leader: "up" | "down";
  /** quarters ahead with the best fit, and the partial correlation at 1, 2, ... quarters */
  quarters: number;
  r: number;
  lags: number[];
  /** chance of a fit this good without a lead, and the share of flukes among tests at least this good */
  p: number;
  q: number;
  n: number;
  halves: [number, number];
  /** cut in squared forecast error, using only what was known at the time */
  skill: number | null;
  /** what the latest reading adds to the follower's growth against an average one; null when it is old */
  effect: number | null;
  beyond: boolean;
  grade: Grade;
  /** days between the leader's report and the follower's */
  notice: number | null;
  latest: string;
  due: string;
  start: string;
  /** growth by quarter from `start`: the leader's figure and the follower's revenue */
  x: number[];
  y: number[];
};
export type Tally = Record<SignalKey, { tests: number; passed: number; held: number }>;
export type Signals = {
  id: string;
  made: string | null;
  /** the quarters changed since */
  stale: boolean;
  tests: SignalTest[];
  untested: { from: string; to: string; why: string }[];
  family: { linked: Tally; unlinked: Tally };
  names?: Record<string, string>;
};

export const CUSTOMERS = "customers";
export const FDR = 0.1; // backend signals.FDR
export const P_POSSIBLE = 0.05;
export const PANDEMIC: [string, string] = ["2020Q1", "2022Q2"];

/** What is read, off which side. The follower is always the other side's revenue growth. */
export const SIGNALS: Record<SignalKey, { label: string; what: string; when: string }> = {
  seller_revenue: { label: "Seller's sales", what: "revenue growth", when: "grows faster" },
  buyer_revenue: { label: "Buyer's sales", what: "revenue growth", when: "grows faster" },
  buyer_capex: { label: "Buyer's capex", what: "capital spending growth", when: "spends more on capex" },
  buyer_inventory: { label: "Buyer's inventory", what: "inventory growth less sales growth", when: "builds stock faster than sales" },
};
export const KEYS = Object.keys(SIGNALS) as SignalKey[];
export const GRADES: Record<Grade, string> = { strong: "Holds up", possible: "Could be luck", none: "No lead" };

export const leaderOf = (t: Pick<SignalTest, "from" | "to" | "leader">) => (t.leader === "up" ? t.from : t.to);
export const followerOf = (t: Pick<SignalTest, "from" | "to" | "leader">) => (t.leader === "up" ? t.to : t.from);
export const keyOf = (t: Pick<SignalTest, "from" | "to" | "signal">) => `${t.from}>${t.to}:${t.signal}`;

const index = (quarter: string) => Number(quarter.slice(0, 4)) * 4 + Number(quarter[5]) - 1;
/** The last day of the quarter `ahead` quarters after `quarter`. */
export function quarterEnd(quarter: string, ahead = 0): string {
  const i = index(quarter) + ahead;
  return new Date(Date.UTC(Math.floor(i / 4), ((i % 4) + 1) * 3, 0)).toISOString().slice(0, 10);
}
export const quarterName = (quarter: string) => `Q${quarter[5]} ${quarter.slice(0, 4)}`;
export const quarterOf = (day: string) => `Q${Math.ceil(Number(day.slice(5, 7)) / 3)} ${day.slice(0, 4)}`;
/** Chart points of a series, moved `ahead` quarters later. */
export const points = (start: string, values: number[], ahead = 0): [string, number][] => values.map((v, i) => [quarterEnd(start, i + ahead), v]);

export type Rates = { linked: number; unlinked: number; tests: number; blank: number; verdict: "more" | "maybe" | "same" };
/** How often linked and unlinked pairs pass the p-value and both other checks. "more" needs a gap of 2.58 standard errors: the
 *  tests of one link overlap, so the usual 1.96 would be passed too easily. */
export function rates(f: Signals["family"], keys: SignalKey[] = KEYS): Rates {
  const sum = (t: Tally, k: "tests" | "held") => keys.reduce((s, x) => s + t[x][k], 0);
  const [n, m, a, b] = [sum(f.linked, "tests"), sum(f.unlinked, "tests"), sum(f.linked, "held"), sum(f.unlinked, "held")];
  const linked = n ? a / n : 0;
  const unlinked = m ? b / m : 0;
  const all = n + m ? (a + b) / (n + m) : 0;
  const se = n && m ? Math.sqrt(all * (1 - all) * (1 / n + 1 / m)) : 0;
  const z = se ? (linked - unlinked) / se : 0;
  return { linked, unlinked, tests: n, blank: m, verdict: z >= 2.58 ? "more" : z >= 1.645 ? "maybe" : "same" };
}

/** The checks behind a grade, in words. */
export function checks(t: SignalTest, tests: number): { ok: boolean; text: string }[] {
  const sign = t.signal === "buyer_inventory" ? -1 : 1;
  const pc = (v: number) => (v < 0.001 ? "under 0.1%" : `${(v * 100).toFixed(v < 0.0995 ? 1 : 0)}%`);
  const half = t.halves.filter((r) => r * sign > 0).length;
  return [
    { ok: t.p < P_POSSIBLE, text: `Without a lead, a fit this good comes up ${pc(t.p)} of the time.` },
    { ok: t.q <= FDR, text: `Counting all ${tests.toLocaleString("en-US")} tests, about ${pc(t.q)} of the leads this good are luck.` },
    { ok: half === 2, text: half === 2 ? "It shows in both halves of the history." : half ? "It shows in only one half of the history." : "It shows in neither half of the history." },
    {
      ok: (t.skill ?? 0) > 0,
      text:
        t.skill == null ? "Too little history to try it on past forecasts." : t.skill > 0 ? `It would have cut past forecast errors by ${pc(t.skill)} (squared).` : "It would have made past forecasts worse.",
    },
  ];
}

export type PageQuery = { view?: "links" | "customers"; level?: number; signal?: SignalKey | null; all?: boolean; pick?: string | null };
export const signalsUrl = (chainId: string, q: PageQuery) => {
  const s = new URLSearchParams();
  if (q.view === "customers") s.set("v", q.view);
  else if (q.level) s.set("level", String(q.level));
  if (q.signal) s.set("sig", q.signal);
  if (q.all) s.set("all", "1");
  if (q.pick) s.set("pick", q.pick);
  return `/chain/${chainId}/signals${s.size ? "?" + s : ""}`;
};
