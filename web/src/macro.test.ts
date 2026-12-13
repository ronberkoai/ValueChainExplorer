import { describe, expect, it } from "vitest";
import { polyline, rangePos, showChange, showMacro, ticks, windowLabel } from "./macro";

describe("macro formats", () => {
  it("shows values in their unit", () => {
    expect(showMacro({ unit: "pct" }, 4.931)).toBe("4.93%");
    expect(showMacro({ unit: "pt" }, -0.1)).toBe("−0.10 pt");
    expect(showMacro({ unit: "index" }, 7066.17)).toBe("7,066");
    expect(showMacro({ unit: "index" }, 26.23)).toBe("26.2");
    expect(showMacro({ unit: "usd" }, 84.21)).toBe("$84.21");
    expect(showMacro({ unit: "usd" }, 14507.9)).toBe("$14,508");
    expect(showMacro({ unit: "pct" }, null)).toBe("–");
  });
  it("shows changes as percent for levels and points for rates", () => {
    expect(showChange({ change: 0.024, change_kind: "relative" })).toBe("+2.4%");
    expect(showChange({ change: -0.5, change_kind: "points" })).toBe("−0.50 pt");
    expect(showChange({ change: null, change_kind: "points" })).toBe("");
    expect(showChange({ change: -0.0001, change_kind: "relative" })).toBe("±0.0%");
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
