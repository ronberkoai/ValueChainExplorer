import { describe, expect, it } from "vitest";
import type { MacroSeries } from "./api";
import { polyline, rangePos, showChange, showMacro, showPeriod, readings, ticks, windowLabel } from "./macro";

describe("macro formats", () => {
  it("shows values in their unit", () => {
    expect(showMacro({ unit: "pct" }, 4.931)).toBe("4.93%");
    expect(showMacro({ unit: "pt" }, -0.1)).toBe("−0.10 pt");
    expect(showMacro({ unit: "index" }, 7066.17)).toBe("7,066");
    expect(showMacro({ unit: "index" }, 26.23)).toBe("26.2");
    expect(showMacro({ unit: "usd" }, 84.21)).toBe("$84.21");
    expect(showMacro({ unit: "usd" }, 14507.9)).toBe("$14,508");
    expect(showMacro({ unit: "pct" }, null)).toBe("–");
    expect(showMacro({ unit: "usd_t" }, 40.1718)).toBe("$40.2T");
    expect(showMacro({ unit: "usd_t" }, -2.122)).toBe("−$2.12T");
    expect(showMacro({ unit: "usd_t" }, 0.8497)).toBe("$850B");
    expect(showMacro({ unit: "usd_t" }, 0.000296)).toBe("$0.3B");
    expect(showMacro({ unit: "k" }, 7739)).toBe("7.74M");
    expect(showMacro({ unit: "k" }, -6)).toBe("−6K");
    expect(showMacro({ unit: "fx" }, 1.0693)).toBe("1.069");
    expect(showMacro({ unit: "pct" }, -0.001)).toBe("0.00%");
  });
  it("shows changes as percent for levels and points for rates", () => {
    expect(showChange({ change: 0.024, change_kind: "relative", unit: "index" })).toBe("+2.4%");
    expect(showChange({ change: -0.5, change_kind: "points", unit: "pct" })).toBe("−0.50 pt");
    expect(showChange({ change: null, change_kind: "points", unit: "pct" })).toBe("");
    expect(showChange({ change: -0.0001, change_kind: "relative", unit: "index" })).toBe("±0.0%");
  });
  it("shows a rate's change in its own unit", () => {
    expect(showChange({ change: 5.9, change_kind: "points", unit: "index" })).toBe("+5.90");
    expect(showChange({ change: -0.5124, change_kind: "points", unit: "usd_t" })).toBe("−$512B");
  });
  it("names the period a reading covers", () => {
    expect(showPeriod({ freq: "quarterly", date: "2026-07-01" })).toBe("Q3 2026");
    expect(showPeriod({ freq: "monthly", date: "2026-11-01" })).toBe("Nov 2026");
    expect(showPeriod({ freq: "daily", date: "2026-12-18" })).toBe("Dec 18, 2026");
  });
  it("reads where things stand from the series there are", () => {
    const s = (id: string, value: number, percentile: number) => ({ id, value, percentile, unit: "pct", from: "2000-01-03" }) as MacroSeries;
    const r = readings([s("T10Y3M", -0.2, 6), s("PCEPILFE", 3.26, 90), s("VIXCLS", 40, 97)]);
    expect(r.map((x) => x.state)).toEqual(["Inverted", "1.3 pt above target", "Stressed"]);
    expect(r[1].detail).toBe("At or above 90% of readings since 2000");
  });
  it("places today in the window's range", () => {
    expect(rangePos({ value: 3, low: 2, high: 4 })).toBe(50);
    expect(rangePos({ value: 4, low: 2, high: 4 })).toBe(100);
    expect(rangePos({ value: 1, low: 1, high: 1 })).toBe(50);
  });
  it("labels windows and makes round ticks", () => {
    expect([6, 12, 120].map(windowLabel)).toEqual(["6M", "1Y", "10Y"]);
    expect(ticks(3.4, 5.4)).toEqual([3.5, 4, 4.5, 5]);
    expect(ticks(0, 10, 2)).toEqual([0, 5, 10]);
  });
  it("draws points into a box", () => {
    const x: [number, number] = [Date.parse("2026-01-01"), Date.parse("2026-01-03")];
    const pts = polyline(
      [
        ["2026-01-01", 0],
        ["2026-01-03", 10],
      ],
      x,
      [0, 10],
      { l: 0, r: 100, t: 0, b: 50 },
    );
    expect(pts).toBe("0.0,50.0 100.0,0.0");
  });
});
