import { describe, expect, it } from "vitest";
import type { Aggregate, MetricDef } from "./api";
import { aggValue, axisPos, compact, delta, exposure, fmt, heat, heatInk, isOutlier, marginSource, multipleAxis, pct, premium, chainNoun, reportedSplit, shareSource } from "./format";

const def = (unit: string, axis: [number, number] = [0, 1]): MetricDef => ({
  key: "k",
  label: "K",
  short: "K",
  unit,
  description: "",
  higher_is_better: true,
  aggregation: "median",
  visible: true,
  axis_min: axis[0],
  axis_max: axis[1],
  source: "registry",
});

describe("format", () => {
  it("formats ratios as percentages with a true minus", () => {
    expect(pct(0.256)).toBe("26%");
    expect(pct(-0.15)).toBe("−15%");
    expect(pct(-0.001)).toBe("0%");
    expect(pct(null)).toBe("–");
  });
  it("formats amounts compactly with their currency", () => {
    expect(compact(130_497_000_000, "USD")).toBe("$130B");
    expect(compact(2_894_300_000_000, "TWD")).toBe("2.9T TWD");
    expect(compact(-34_000_000_000, "USD")).toBe("−$34.0B");
    expect(compact(-40, null)).toBe("−40.0");
  });
  it("formats each metric unit", () => {
    expect(fmt(def("ratio"), 0.42)).toBe("42%");
    expect(fmt(def("days"), 72.6)).toBe("73d");
    expect(fmt(def("multiple"), -1.26)).toBe("−1.3x");
    expect(fmt(def("ratio"), null)).toBe("–");
  });
  it("labels differences in the metric's unit", () => {
    expect(delta(def("ratio"), 0.56, 0.33)).toBe("+23 pts");
    expect(delta(def("ratio"), 0.05, 0.1)).toBe("−5 pts");
    expect(delta(def("days"), 40, 52)).toBe("−12d");
    expect(delta(def("multiple"), 2.4, 2)).toBe("+0.4x");
  });
  it("flags values far outside the usual range", () => {
    const capex = def("ratio", [0, 0.5]);
    expect(isOutlier(capex, 0.9)).toBe(false);
    expect(isOutlier(capex, 1.2)).toBe(true);
    expect(isOutlier(capex, null)).toBe(false);
  });
  it("reads aggregates and exposure", () => {
    expect(aggValue({ mode: "figures", basis: "all", n: 3 })).toBeNull();
    expect(aggValue({ mode: "median", basis: "core", value: 0.2, p25: 0.1, p75: 0.3, n: 6, sample: false })).toBe(0.2);
    expect(exposure({ pure: true, core: true, share: 0.9 }).tag).toBe("pure play");
    expect(exposure({ pure: false, core: true, share: 0.2 }).tag).toBe("major");
    expect(exposure({ pure: false, core: false, share: 0.05 }).tag).toBe("partial");
  });
  it("colours losses red, missing values grey, and margins on a teal ramp through the brand colour", () => {
    expect(heat(-0.1)).toBe("var(--neg)");
    expect(heat(null)).toBe("var(--na)");
    expect(heat(0.225)).toBe("color-mix(in srgb, #00918e 100%, #003d3b)");
    expect(heat(0)).toContain("18%, #d7efee");
    expect(heatInk(0.01)).toBe("#0d1111");
    expect(heatInk(0.4)).toBe("#fff");
  });
});

it("says what a margin in a segment rests on", () => {
  const filed = { segments: ["Cloud"], measure: "operating profit", filed_margin: 0.3, kind: "fy" as const, form: "10-K", period: "2025-12-31" };
  expect(marginSource({ source: "reported", ...filed }, 0.3)).toEqual({ mark: "", title: "Cloud reported 30.0% (operating profit, fiscal year to 2025-12-31)" });
  expect(marginSource({ source: "wider", ...filed }, 0.25)).toMatchObject({ mark: "wider segment", title: expect.stringContaining("25.0% after its part of the costs") });
  expect(marginSource({ source: "company" }).mark).toBe("company-wide");
  expect(marginSource({ source: "whole" }).mark).toBe("");
});

describe("shareSource and reportedSplit", () => {
  it("marks estimates and explains reported shares", () => {
    expect(shareSource({ share_source: "estimate" }).mark).toBe("est.");
    expect(shareSource({}).mark).toBe("est.");
    const r = shareSource({ share_source: "reported", share_detail: { segments: ["Cloud"], form: "10-K", period: "2025-12-31" } });
    expect(r.mark).toBe("");
    expect(r.title).toContain("Cloud (10-K");
    expect(shareSource({ share_source: "mixed" }).mark).toBe("part est.");
    expect(shareSource({ share_source: "whole" }).mark).toBe("");
  });
  it("prefers business segments over products", () => {
    const items = [
      { axis: "us-gaap:StatementBusinessSegmentsAxis", value: 1 },
      { axis: "us-gaap:StatementBusinessSegmentsAxis", value: 2 },
      { axis: "srt:ProductOrServiceAxis", value: 3 },
      { axis: "srt:ProductOrServiceAxis", value: 4 },
    ];
    expect(reportedSplit(items)?.axis).toBe("segment");
    expect(reportedSplit(items.slice(1))?.axis).toBe("product");
    expect(reportedSplit(items.slice(3))).toBeNull();
  });
});

describe("chainNoun", () => {
  it("lowercases a plain first word and keeps acronyms", () => {
    expect(chainNoun("Whole market")).toBe("whole market");
    expect(chainNoun("AI value chain")).toBe("AI value chain");
    expect(chainNoun("Food & agriculture")).toBe("food & agriculture chain");
  });
});

import { avgSeries, niceRange } from "./History";
describe("niceRange", () => {
  it("starts bars at zero and pads lines", () => {
    expect(niceRange([10, 20], true)[0]).toBe(0);
    const [lo, hi] = niceRange([0.1, 0.3], false);
    expect(lo).toBeLessThan(0.1);
    expect(hi).toBeGreaterThan(0.3);
    expect(niceRange([5, 5], false)[0]).toBeLessThan(5);
  });
});

describe("aggValue under each average", () => {
  const a: Aggregate = {
    mode: "median", basis: "core", value: 0.2, p25: 0.1, p75: 0.3, n: 6, sample: false,
    mean: 0.15, rev_wmean: 0.25, rev_n: 6, ev_wmean: null, ev_n: 3,
  };
  it("picks the chosen average, or null when it has too few weights", () => {
    expect(aggValue(a)).toBe(0.2);
    expect(aggValue(a, "mean")).toBe(0.15);
    expect(aggValue(a, "revenue")).toBe(0.25);
    expect(aggValue(a, "ev")).toBeNull();
  });
  it("shows a value reported for the segment whatever the choice, and nothing without a median", () => {
    expect(aggValue({ mode: "direct", value: 0.4, period: "2025-12-31", source: "manual: x" }, "ev")).toBe(0.4);
    expect(aggValue({ mode: "figures", basis: "all", n: 2 }, "mean")).toBeNull();
  });
  it("history falls back to empty for data without averages", () => {
    const m = { median: [0.1, 0.2], p25: [0, 0], p75: [0, 0], n: [5, 5] };
    expect(avgSeries(m, "revenue")).toEqual([null, null]);
    expect(avgSeries({ ...m, rev_wmean: [0.3, 0.4] }, "revenue")).toEqual([0.3, 0.4]);
    expect(avgSeries(m, "median")).toEqual([0.1, 0.2]);
  });
});

describe("periodLabel", () => {
  it("labels fiscal years and the last twelve months", async () => {
    const { periodLabel } = await import("./format");
    expect(periodLabel("2025-12-31")).toBe("FY2025");
    expect(periodLabel("2026-10-25", "sec-ltm")).toBe("LTM Q3'26"); // NVDA: 13 weeks to late October
    expect(periodLabel("2026-10-02", true)).toBe("LTM Q3'26"); // KO: 52/53-week quarter just past September
    expect(periodLabel("2026-01-25", true)).toBe("LTM Q4'25");
    expect(periodLabel("2026-03-31", true)).toBe("LTM Q1'26");
    expect(periodLabel("2026-10-25", "sec")).toBe("FY2026");
    expect(periodLabel(null)).toBe("");
  });
});

describe("multiples against a segment", () => {
  const m = def("multiple", [0, 40]);
  const agg = (p25: number, value: number, p75: number): Aggregate => ({ mode: "median", basis: "core", value, p25, p75, n: 6, sample: false });
  it("gives the distance as a premium or discount", () => {
    expect(premium(m, 27, 20)).toBe("+35%");
    expect(premium(m, 15, 20)).toBe("−25%");
    expect(premium(m, 20, 20)).toBe("+0%");
    expect(premium(m, 19.99, 20)).toBe("+0%"); // never "−0%"
  });
  it("gives the plain difference where a percentage means nothing", () => {
    expect(premium(m, -1.5, 2)).toBe("−3.5x"); // negative enterprise value
    expect(premium(m, 2, -1)).toBe("+3.0x");
  });
  it("fits the axis to the segment, not to the company", () => {
    const low = multipleAxis(m, agg(1, 2, 4));
    expect([low.axis_min, low.axis_max]).toEqual([0, 10]);
    expect(axisPos(low, 2)).toBe(20);
    expect(axisPos(low, 300)).toBe(100); // held at the edge, and marked as an outlier
    expect(isOutlier(low, 300)).toBe(true);
    expect(m.axis_max).toBe(40);
  });
  it("keeps the usual axis without a median or a positive range", () => {
    expect(multipleAxis(m, undefined)).toBe(m);
    expect(multipleAxis(m, { mode: "figures", basis: "all", n: 2 })).toBe(m);
    expect(multipleAxis(m, agg(-3, -2, -1))).toBe(m);
  });
});
