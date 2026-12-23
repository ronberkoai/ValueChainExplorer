// Pure helpers for the Valuation tab: input units, URL state for overrides, the value bridge, saved valuations.
import type { DcfValuation, EquityValuation, InputUnit } from "./api";
import { compact } from "./format";

const MINUS = "−";

/** The number a person types for an input: percentages as 12.5 for 12.5%, everything else as is. */
export function toField(unit: InputUnit, v: number | null | undefined): string {
  if (v == null || Number.isNaN(v)) return "";
  const x = unit === "pct" ? v * 100 : v;
  return String(Number(x.toFixed(unit === "usd_m" || unit === "shares_m" ? 0 : 4)));
}

/** Parse a typed value back to the model's units; empty means "use the default" (null), junk is undefined. */
export function fromField(unit: InputUnit, s: string): number | null | undefined {
  const t = s.trim().replace(/[,%$\s]/g, "").replace(MINUS, "-");
  if (!t) return null;
  const x = Number(t);
  if (!Number.isFinite(x)) return undefined;
  return unit === "pct" ? x / 100 : x;
}

/** An input's value for reading: 12.5%, 1.40x, 3,200 (millions), year 5. */
export function showInput(unit: InputUnit, v: number | null | undefined, currency = "USD"): string {
  if (v == null || Number.isNaN(v)) return "–";
  const sign = v < 0 ? MINUS : "";
  const a = Math.abs(v);
  if (unit === "pct") return `${sign}${(a * 100).toFixed(1)}%`;
  if (unit === "x") return `${sign}${a.toFixed(2)}`;
  if (unit === "year") return `year ${Math.round(v)}`;
  if (unit === "shares_m") return `${compact(v * 1e6)} shares`;
  return money(v, currency);
}

/** Millions of a currency, compact: $2.9T, 940M TWD. */
export const money = (millions: number | null | undefined, currency = "USD") =>
  millions == null ? "–" : (millions < 0 ? MINUS : "") + compact(Math.abs(millions) * 1e6, currency);

/** Value per share: $389.20, or 1,034 TWD. */
export function perShare(v: number | null | undefined, currency = "USD"): string {
  if (v == null || Number.isNaN(v)) return "–";
  const s = Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const sign = v < 0 ? MINUS : "";
  return currency === "USD" ? `${sign}$${s}` : `${sign}${s} ${currency}`;
}

// ---- URL state: overrides as "key:value,key:value" in ?o=

export function encodeOverrides(o: Record<string, number | null>): string {
  return Object.entries(o)
    .filter(([, v]) => v != null && Number.isFinite(v))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${Number((v as number).toPrecision(8))}`)
    .join(",");
}

export function decodeOverrides(s: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (s ?? "").split(",")) {
    const [k, v] = part.split(":");
    const x = Number(v);
    if (k && /^[a-z0-9_]+$/.test(k) && v !== undefined && v !== "" && Number.isFinite(x)) out[k] = x;
  }
  return out;
}

// ---- the bridge from cash flows to value per share

export type Step = { label: string; value: number; from: number; to: number; kind: "part" | "total" | "minus" };

/** Waterfall steps in millions: PV of years 1-10 + PV of terminal value = operations; then the equity bridge. */
export function bridge(r: DcfValuation["result"]): Step[] {
  if (!r.valid || r.pv_fcff == null || r.pv_terminal == null || r.value_of_operations == null || r.equity_value == null) return [];
  const steps: Step[] = [];
  let at = 0;
  const add = (label: string, v: number, kind: Step["kind"] = v < 0 ? "minus" : "part") => {
    if (Math.abs(v) < 1e-9 && kind !== "total") return;
    steps.push({ label, value: v, from: at, to: at + v, kind });
    at += v;
  };
  add("Cash flows, years 1-10 (present value)", r.pv_fcff);
  add("Terminal value (present value)", r.pv_terminal);
  // value_of_operations also carries the failure adjustment; show the difference so the steps add up
  const adj = r.value_of_operations - r.pv_fcff - r.pv_terminal;
  add("Adjustment for chance of failure", adj);
  steps.push({ label: "Value of operations", value: r.value_of_operations, from: 0, to: r.value_of_operations, kind: "total" });
  at = r.value_of_operations;
  add("+ Cash", r.cash);
  add("+ Non-operating assets", r.non_operating_assets);
  add("− Debt", -r.debt);
  add("− Minority interests", -r.minority_interests);
  add("− Employee options", -r.options_value);
  // anything the engine adds beyond these (rounding) goes into the last total
  steps.push({ label: "Equity value", value: r.equity_value, from: 0, to: r.equity_value, kind: "total" });
  return steps;
}

/** The same for equity.ts's model: today's equity, plus what it earns above (or below) its cost. */
export function equityBridge(v: EquityValuation): Step[] {
  const { book, pv_excess: excess, pv_terminal: later } = v.equity;
  const total = v.result.equity_value;
  if (!v.result.valid || excess == null || later == null || total == null) return [];
  const kind = (x: number): Step["kind"] => (x < 0 ? "minus" : "part");
  const steps: Step[] = [
    { label: v.method === "ffo" ? "Equity today, before property depreciation" : "Common equity today", value: book, from: 0, to: book, kind: "part" },
    { label: "Returns above their cost, years 1-10 (present value)", value: excess, from: book, to: book + excess, kind: kind(excess) },
  ];
  if (Math.abs(later) > 1e-9) steps.push({ label: "The same after year 10", value: later, from: book + excess, to: total, kind: kind(later) });
  return [...steps, { label: "Equity value", value: total, from: 0, to: total, kind: "total" }];
}

// ---- Monte Carlo display

/** Share of the histogram mass below a price, from bin counts (the bin holding the price is split linearly). */
export function shareBelow(h: { edges: number[]; counts: number[] }, price: number): number {
  const total = h.counts.reduce((a, b) => a + b, 0);
  if (!total) return 0;
  let below = 0;
  h.counts.forEach((c, i) => {
    const lo = h.edges[i];
    const hi = h.edges[i + 1];
    if (price >= hi) below += c;
    else if (price > lo) below += (c * (price - lo)) / (hi - lo);
  });
  return below / total;
}

// ---- saved valuations (this browser only)

/** `segment`: a scenario; value and price are then its value and market cap in US$m. */
export type Saved = { kind?: "segment"; ticker: string; name: string; value: number; price: number | null; currency: string; url: string; saved: string };
const SAVED_KEY = "vce.saved";

export function loadSaved(store: Pick<Storage, "getItem"> = localStorage): Saved[] {
  try {
    const v = JSON.parse(store.getItem(SAVED_KEY) || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Add or replace (same URL) a saved valuation, newest first. */
export function addSaved(list: Saved[], s: Saved): Saved[] {
  return [s, ...list.filter((x) => x.url !== s.url)].slice(0, 100);
}

export function storeSaved(list: Saved[], store: Pick<Storage, "setItem"> = localStorage): void {
  try {
    store.setItem(SAVED_KEY, JSON.stringify(list));
  } catch {
    /* private mode: the list lasts for this page */
  }
}
