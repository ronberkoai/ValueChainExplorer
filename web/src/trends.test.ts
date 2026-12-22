import { describe, expect, it } from "vitest";
import { growthReading, quarterBack, quarterEnd, quarterLabel, quarterOf, quarterPoints, rebased, windowPoints } from "./trends";

const pct = (v: number) => `${Math.round(v * 100)}%`;

describe("quarters", () => {
  it("names, dates and counts back", () => {
    expect(quarterLabel("2026Q3")).toBe("Q3'26");
    expect(quarterEnd("2026Q2")).toBe("2026-06-30");
    expect(quarterOf("2026-09-30")).toBe("Q3'26");
    expect(quarterOf("2026-10-01")).toBe("Q4'26");
    expect(quarterBack("2026Q1", 1)).toBe("2025Q4");
    expect(quarterBack("2026Q3", 12)).toBe("2023Q3");
  });
  it("leaves out quarters without a value, zero included as one", () => {
    expect(quarterPoints(["2025Q4", "2026Q1", "2026Q2"], [1, null, 0], "2025Q4")).toEqual([["2025-12-31", 1], ["2026-06-30", 0]]);
    expect(quarterPoints(["2025Q4", "2026Q1"], [1, 2], "2026Q1")).toEqual([["2026-03-31", 2]]);
    expect(quarterPoints(["2025Q4"], undefined, "2025Q1")).toEqual([]);
  });
});

describe("rebased", () => {
  const c = { days: ["2026-01-02", "2026-01-05", "2026-01-06", "2026-01-08"], closes: [10, 20, 22, 30] };
  it("measures from the window's first day and carries the last close over a missing day", () => {
    const got = rebased(c, ["2026-01-05", "2026-01-06", "2026-01-07", "2026-01-08"]);
    expect(got.map(([, v]) => Number(v.toFixed(3)))).toEqual([0, 0.1, 0.1, 0.5]);
  });
  it("has nothing for a company that listed after the start, or stopped trading", () => {
    expect(rebased(c, ["2025-11-03", "2026-01-05"])).toEqual([]);
    expect(rebased({ days: [], closes: [] }, ["2026-01-05"])).toEqual([]);
    expect(rebased(c, ["2026-01-05", "2026-03-02"]).length).toBe(1);
  });
  it("skips days without a median", () => {
    const w = { days: ["2026-01-05", "2026-01-06"], median: [0, null], market: null } as never;
    expect(windowPoints(w, "median")).toEqual([["2026-01-05", 0]]);
    expect(windowPoints(w, "market")).toEqual([]);
  });
});

describe("growthReading", () => {
  const of = (g: (number | null)[], qs = ["2026Q2", "2026Q3"]) =>
    growthReading({ quarters: qs.map((calendar) => ({ calendar })), metrics: { revenue_growth: g } } as never, pct);
  it("compares with the quarter before", () => {
    expect(of([0.2, 0.3])).toBe("Revenue grew 30% on a year earlier in Q3'26, up from 20% the quarter before.");
    expect(of([-0.2, -0.1])).toContain("fell 10% on a year earlier in Q3'26, a smaller fall than 20%");
    expect(of([-0.2, 0.1])).toContain("after falling 20%");
    expect(of([0.3, 0.301])).toContain("about the same pace");
  });
  it("does not compare across a gap", () => {
    expect(of([0.2, 0.3], ["2026Q1", "2026Q3"])).toBe("Revenue grew 30% on a year earlier in Q3'26.");
    expect(of([0.2, null])).toBeNull();
  });
});
