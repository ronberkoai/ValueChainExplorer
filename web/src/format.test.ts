import { describe, expect, it } from "vitest";
import { compact, deltaPts, pct } from "./format";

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
  });
  it("labels point differences", () => {
    expect(deltaPts(0.56, 0.33)).toBe("+23 pts");
    expect(deltaPts(0.05, 0.1)).toBe("−5 pts");
  });
});
