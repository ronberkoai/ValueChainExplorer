import { describe, expect, it } from "vitest";
import type { CompanyView, LinkHistory, Model } from "./api";
import { companyLine, segmentLine } from "./Compare";
import {
  applyFilters, commonStart, compareUrl, filtersParam, indexed, metricGroups, ordinal, parseFilters, parseItems, percentile, PRESETS, rankText, readBound,
  Screen, screenCsv, segmentRank, sectorKeys, segmentMultiples, showBound, sortRows, type ScreenCompany, type ScreenTable,
} from "./screen";

const co = (ticker: string, at: [string, number][], om: number | null, pe: number | null = null, more: Partial<ScreenCompany> = {}): ScreenCompany => ({
  ticker, name: `${ticker} Inc`, at, values: [100, om, pe], period: "2025-12-31", ...more,
});
const link = (chain: string, id: string, level: number, parent: string | null) => ({ chain, id, name: id.toUpperCase(), level, parent });
// tech > chips > (gpu, mem); gpu has six companies, mem two
const table: ScreenTable = {
  as_of: "2026-12-11",
  metrics: ["revenue", "operating_margin", "pe"],
  links: [
    link("market", "tech", 1, null), link("market", "chips", 2, "tech"), link("market", "gpu", 3, "chips"), link("market", "mem", 3, "chips"),
    link("ai", "stage", 1, null), link("ai", "accel", 2, "stage"),
  ],
  companies: [
    co("A", [["gpu", 1], ["accel", 0.3]], 0.1, 10),
    co("B", [["gpu", 1]], 0.2, null),
    co("C", [["gpu", 1]], 0.3, 30),
    co("D", [["gpu", 1]], 0.4),
    co("E", [["gpu", 1]], 0.5),
    co("F", [["gpu", 1]], 0.6),
    co("BAD", [["gpu", 1]], 9, null, { issue: "Wrong revenue." }),
    co("M1", [["mem", 1]], 0.25),
    co("M2", [["mem", 1]], null),
    co("X", [["accel", 0.7]], 0.05),
  ],
};
const s = new Screen(table);
const get = (t: string) => s.byTicker.get(t)!;

describe("percentiles", () => {
  it("counts the peers below, ties for half", () => {
    expect(percentile(3, [1, 2, 3, 4])).toBe(0.625);
    expect(percentile(0, [1, 2])).toBe(0);
    expect([0, 0.01, 0.02, 0.03, 0.11, 0.12, 0.13, 0.82, 1].map(ordinal)).toEqual(["0th", "1st", "2nd", "3rd", "11th", "12th", "13th", "82nd", "100th"]);
  });
  it("ranks among the segment, without the company itself or doubtful ones", () => {
    expect(s.rank(get("C"), "operating_margin", "segment")).toEqual({ pct: 0.4, n: 5, group: "GPU" });
    expect(s.rank(get("F"), "operating_margin", "segment")!.pct).toBe(1); // not below BAD's 900%
    expect(s.rank(get("BAD"), "operating_margin", "segment")).toBeNull();
    expect(s.rank(get("M2"), "operating_margin", "segment")).toBeNull();
  });
  it("widens the group until five peers report the figure", () => {
    expect(s.rank(get("M1"), "operating_margin", "segment")).toMatchObject({ n: 6, group: "CHIPS" });
    expect(s.rank(get("X"), "operating_margin", "sector")).toMatchObject({ n: 7, group: "All companies", pct: 0 });
    expect(s.rank(get("A"), "pe", "industry")).toBeNull(); // only one other P/E anywhere
  });
  it("says it in words", () => {
    expect(rankText({ pct: 0.4, n: 5, group: "GPU" })).toBe("Higher than 40% of 5 peers in GPU");
    expect(rankText({ pct: 1, n: 5, group: "GPU" })).toBe("Highest of 6 in GPU");
    expect(rankText({ pct: 0.5, n: 90, group: "All companies" })).toBe("Higher than 50% of all 90 other companies");
  });
  it("places a company in its whole-market segment first", () => {
    expect(s.home(get("A")).map((l) => l.id)).toEqual(["tech", "chips", "gpu"]);
    expect(s.home(get("X")).map((l) => l.id)).toEqual(["stage", "accel"]);
    expect(s.neighbours(get("M1"), 5).map((c) => c.ticker)).toEqual(["M2"]);
  });
  it("ranks a segment among those at its level", () => {
    const seg = (id: string, level: number, value: number | null) => ({ id, level, pool_usd: 0, metrics: value == null ? {} : { roic: { mode: "median", value, mean: 1 - value } } });
    const m = { name: "Whole market", links: [seg("top", 1, 0.9), ...[0.1, 0.2, 0.3, 0.4, 0.5, 0.6].map((v, i) => seg(`x${i}`, 2, v)), seg("none", 2, null)] } as unknown as Model;
    expect(segmentRank(m, "x5", "roic", "median")).toEqual({ pct: 1, n: 5, group: "Whole market segments" });
    expect(segmentRank(m, "x5", "roic", "mean")!.pct).toBe(0);
    expect(segmentRank(m, "top", "roic", "median")).toBeNull();
    expect(segmentRank(m, "none", "roic", "median")).toBeNull();
  });
});

describe("filters", () => {
  const known = table.metrics;
  it("round-trip through the URL, dropping what is not known", () => {
    const f = parseFilters("operating_margin:0.2:,pe::20,nope:1:2,revenue::", known);
    expect(f).toEqual({ operating_margin: { min: 0.2, max: null }, pe: { min: null, max: 20 } });
    expect(parseFilters(filtersParam(f), known)).toEqual(f);
  });
  it("read what is typed in the metric's unit", () => {
    expect(readBound("15%", { unit: "ratio" })).toBe(0.15);
    expect(readBound("−7", { unit: "ratio" })).toBe(-0.07);
    expect(readBound("$1,000", { unit: "amount" })).toBe(1e12);
    expect(readBound("", { unit: "days" })).toBeNull();
    for (const t of ["-", "abc", "1.2.3"]) expect(readBound(t, { unit: "multiple" })).toBeUndefined();
    expect(showBound(0.07, { unit: "ratio" })).toBe("7");
    expect(showBound(2.5e9, { unit: "amount" })).toBe("2.5");
  });
  it("keep bounds inclusive and count companies missing a figure apart", () => {
    const r = applyFilters(s, table.companies, { operating_margin: { min: 0.1, max: 0.3 }, pe: { min: null, max: 20 } });
    expect(r.rows.map((c) => c.ticker)).toEqual(["A"]);
    expect(r.missing).toBe(3); // B, M1 (no P/E) and M2 (neither); C fails on its P/E
  });
  it("limit to segments or whole chains", () => {
    expect(s.within([])).toHaveLength(10);
    expect(s.within(["mem"]).map((c) => c.ticker)).toEqual(["M1", "M2"]);
    expect(s.within(["ai"]).map((c) => c.ticker)).toEqual(["A", "X"]);
    expect(s.within(["mem", "accel"]).map((c) => c.ticker)).toEqual(["A", "M1", "M2", "X"]);
  });
  it("sort missing figures last either way", () => {
    const pe = (desc: boolean) => sortRows([get("B"), get("A"), get("C")], { key: "pe", desc }, (c) => s.value(c, "pe")).map((c) => c.ticker);
    expect(pe(true)).toEqual(["C", "A", "B"]);
    expect(pe(false)).toEqual(["A", "C", "B"]);
  });
  it("presets survive the URL unchanged", () => {
    for (const p of PRESETS) expect(parseFilters(filtersParam(p.f), Object.keys(p.f))).toEqual(p.f);
  });
  it("groups every metric once, new ones too", () => {
    expect(metricGroups(["revenue", "pe", "brand_new"])).toEqual([
      { label: "Size", keys: ["revenue"] }, { label: "Multiples", keys: ["pe"] }, { label: "Other", keys: ["brand_new"] },
    ]);
  });
  it("exports figures with percentiles", () => {
    expect(screenCsv(s, [get("C")], ["operating_margin"], "segment")).toBe(
      "ticker,name,segment,country,period_end,close,operating_margin,operating_margin_percentile\nC,C Inc,TECH > CHIPS > GPU,,2025-12-31,,0.3,40\n",
    );
  });
});

describe("comparison", () => {
  it("reads up to five items from the URL", () => {
    expect(parseItems("nvda,s:f-hbm,NVDA,,a,b,c,d").map((i) => i.id)).toEqual(["NVDA", "f-hbm", "A", "B", "C"]);
    const url = compareUrl([{ kind: "company", id: "BRK.B" }, { kind: "segment", id: "x-1" }]);
    expect(parseItems(new URL(url, "http://x").searchParams.get("c"))).toEqual([{ kind: "company", id: "BRK.B" }, { kind: "segment", id: "x-1" }]);
  });
  it("lines up a company's fiscal years and its latest figure", () => {
    const v = (period: string, value: number, source = "sec") => ({ period, value, source });
    const c = { period: "2026-10-25", history: { roic: [v("2025-01-26", 1), v("2026-01-25", 2), v("2026-10-25", 3, "sec-ltm")], pe: [v("2024-01-28", 9)] } };
    const l = companyLine(c as unknown as CompanyView, "roic");
    expect([...l.years]).toEqual([[2024, 1], [2025, 2]]);
    expect(l.latest).toBe(3);
    expect(companyLine(c as unknown as CompanyView, "pe").latest).toBeNull(); // not reported for two years
  });
  it("takes the latest column of a segment out of its years", () => {
    const h = { years: [2024, 2025, 2026], labels: ["2024", "2025", "LTM Q3'26"], pool_usd: [10, 20, 30], complete: [true, true, true], metrics: {} } as unknown as LinkHistory;
    const l = segmentLine(h, "revenue", "median");
    expect([[...l.years.keys()], l.latest]).toEqual([[2024, 2025], 30]);
  });
  it("indexes revenue from the first year in common", () => {
    const a = { years: new Map([[2022, 50], [2023, 100], [2024, 150]]), latest: 200 };
    const b = { years: new Map([[2023, 10], [2024, 5]]), latest: null };
    expect(commonStart([a, b])).toBe(2023);
    const x = indexed(a, 2023);
    expect([[...x.years], x.latest]).toEqual([[[2023, 100], [2024, 150]], 200]);
    expect(commonStart([a, { years: new Map([[2030, 1]]), latest: 1 }])).toBeNull();
  });
});

describe("the figures that fit a sector", () => {
  const of = (n: Record<string, number>) => sectorKeys((k) => n[k] ?? 0);
  it("picks them by what most of the companies report", () => {
    expect(of({ revenue_growth: 9, roe: 9, nim: 8, efficiency_ratio: 9 })).toEqual(["revenue_growth", "roe", "nim", "efficiency_ratio"]);
    expect(of({ revenue_growth: 5, roe: 5, combined_ratio: 4, loss_ratio: 5 })).toEqual(["revenue_growth", "roe", "combined_ratio", "loss_ratio"]);
    expect(of({ revenue_growth: 6, roe: 6, ffo_margin: 5, operating_margin: 6 })).toEqual(["revenue_growth", "ffo_margin", "operating_margin", "roe"]);
    expect(of({ revenue_growth: 6, roe: 6, loss_ratio: 5, operating_margin: 6 })).toEqual(["revenue_growth", "loss_ratio", "operating_margin", "roe"]);
    expect(of({ revenue_growth: 6, roe: 6 })).toEqual(["revenue_growth", "roe"]);
  });
  it("compares multiples that suit the sector", () => {
    expect(segmentMultiples(null)).toEqual(["ev_revenue", "ev_ebitda", "ev_ebit", "pe", "pb"]);
    expect(segmentMultiples(["revenue_growth", "roe", "nim"])).toEqual(["pe", "pb"]); // enterprise value means little for a bank
    expect(segmentMultiples(["revenue_growth", "ffo_margin"])).toEqual(["p_ffo", "pb", "ev_ebitda"]);
  });
  it("leaves other sectors as they are", () => {
    expect(of({ revenue_growth: 9, roe: 9, operating_margin: 9 })).toBeNull();
    expect(of({ revenue_growth: 9, roe: 9, operating_margin: 9, nim: 1, efficiency_ratio: 2 })).toBeNull(); // one bank among fintechs
    expect(of({})).toBeNull();
  });
});
