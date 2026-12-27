import { describe, expect, it } from "vitest";
import cases from "./watch.cases.json?raw";
import type { Changes, WatchList } from "./watch";
import { changes, newFilings, type CompanyData, type Info, type LinkData } from "./watchlocal";

// written by backend/tests/watch_cases.py
type Look = { at: string; close: string | null } | null;
const f = JSON.parse(cases) as {
  today: string;
  data: { watch: Record<string, CompanyData>; watch_links: Record<string, LinkData>; watch_info: { all: Info } };
  cases: { name: string; seen: Look; window: string; list: WatchList; changes: Changes }[];
};
const info = f.data.watch_info.all;
const links = new Map(Object.entries(f.data.watch_links));
const companies = new Map(Object.entries(f.data.watch));

/** Numbers to 5 digits: the data is rounded before the browser works with it. */
const near = (x: unknown): unknown => {
  if (typeof x === "number") return Number(x.toPrecision(5));
  if (Array.isArray(x)) return x.map(near);
  if (x && typeof x === "object") return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, near(v)]));
  return x;
};
const byMetric = (c: Changes) => ({
  ...c,
  items: c.items.map((i) => (i.name == null ? i : { ...i, figures: [...i.figures].sort((a, b) => (a.metric < b.metric ? -1 : 1)) })),
});

describe("the watchlist in the browser", () => {
  it.each(f.cases)("matches the backend: $name", (c) => {
    expect(near(byMetric(changes(c.list, c.seen, c.window, f.today, info, links, companies)))).toEqual(near(byMetric(c.changes)));
  });

  it("has cases worth checking", () => {
    const all = f.cases.flatMap((c) => c.changes.items).filter((i) => i.name != null);
    expect(all.some((i) => i.kind === "company" && i.price?.big && i.results)).toBe(true);
    expect(all.some((i) => i.kind === "company" && i.filing_count > i.filings.length)).toBe(true);
    expect(all.some((i) => i.kind === "segment" && i.reported.length > 1 && i.price)).toBe(true);
    expect(all.some((i) => i.figures.some((x) => x.from))).toBe(true);
  });

  it("counts each new filing once", () => {
    const at = { at: "2026-12-18T20:00:00+00:00", close: null };
    expect(newFilings(["NVDA", "NVDA", "GONE"], at, f.today, info)).toBe(3);
    expect(newFilings(["NVDA"], { ...at, at: "2026-12-20T00:00:00+00:00" }, f.today, info)).toBe(0);
    expect(newFilings(["NVDA"], null, f.today, info)).toBe(2); // filed in the last week
  });
});
