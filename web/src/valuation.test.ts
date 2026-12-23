import { describe, expect, it } from "vitest";
import type { DcfValuation, EquityValuation } from "./api";
import { addSaved, bridge, equityBridge, decodeOverrides, encodeOverrides, fromField, perShare, shareBelow, showInput, toField } from "./valuation";

const result = (over: Partial<DcfValuation["result"]> = {}): DcfValuation["result"] => ({
  valid: true,
  value_per_share: 389.2,
  equity_value: 2892,
  value_of_operations: 2858,
  pv_fcff: 1146,
  pv_terminal: 1712,
  terminal_value: 4013,
  cash: 94,
  debt: 60,
  minority_interests: 0,
  non_operating_assets: 0,
  options_value: 0,
  shares: 7.43,
  upside: null,
  ...over,
});

describe("input fields", () => {
  it("types percentages as percent and reads them back as decimals", () => {
    expect(toField("pct", 0.178)).toBe("17.8");
    expect(fromField("pct", "17.8%")).toBeCloseTo(0.178);
    expect(fromField("x", "1.4")).toBe(1.4);
    expect(fromField("usd_m", "1,250")).toBe(1250);
    expect(fromField("pct", " ")).toBeNull();
    expect(fromField("pct", "abc")).toBeUndefined();
    expect(fromField("pct", "−2")).toBeCloseTo(-0.02);
  });
  it("shows inputs in their units", () => {
    expect(showInput("pct", 0.091)).toBe("9.1%");
    expect(showInput("x", 1.4)).toBe("1.40");
    expect(showInput("usd_m", 94000)).toBe("$94.0B");
    expect(showInput("year", 5)).toBe("year 5");
    expect(showInput("usd_m", -60000)).toBe("−$60.0B");
    expect(perShare(389.2)).toBe("$389.20");
    expect(perShare(1034, "TWD")).toBe("1,034.00 TWD");
  });
});

describe("overrides in the URL", () => {
  it("round-trips and drops empty or bad entries", () => {
    const s = encodeOverrides({ target_margin: 0.42, risk_free: null, growth_y1: 0.15 });
    expect(s).toBe("growth_y1:0.15,target_margin:0.42");
    expect(decodeOverrides(s)).toEqual({ growth_y1: 0.15, target_margin: 0.42 });
    expect(decodeOverrides("a:1,b:x,:3,c:,BAD-KEY:2")).toEqual({ a: 1 });
    expect(decodeOverrides(null)).toEqual({});
  });
});

describe("bridge", () => {
  it("adds up from cash flows to equity value", () => {
    const s = bridge(result());
    expect(s.map((x) => x.label)).toEqual([
      "Cash flows, years 1-10 (present value)",
      "Terminal value (present value)",
      "Value of operations",
      "+ Cash",
      "− Debt",
      "Equity value",
    ]);
    expect(s[1].to).toBeCloseTo(2858);
    const debt = s.find((x) => x.label === "− Debt")!;
    expect(debt.kind).toBe("minus");
    expect(debt.to).toBeCloseTo(2858 + 94 - 60);
  });
  it("shows the failure adjustment when there is one, and nothing for an invalid result", () => {
    const s = bridge(result({ value_of_operations: 2500 }));
    expect(s.find((x) => x.label.startsWith("Adjustment"))?.value).toBeCloseTo(-358);
    expect(bridge(result({ valid: false }))).toEqual([]);
  });
});

describe("equity bridge", () => {
  it("adds up from today's equity to its value", () => {
    const v = { method: "equity", result: { valid: true, equity_value: 90 }, equity: { book: 100, pv_excess: -15, pv_terminal: 5 } } as unknown as EquityValuation;
    expect(equityBridge(v).map((s) => [s.kind, s.from, s.to])).toEqual([["part", 0, 100], ["minus", 100, 85], ["part", 85, 90], ["total", 0, 90]]);
  });
});

describe("scenarios", () => {
  it("counts the share of scenarios below a price, splitting the bin it falls in", () => {
    const h = { edges: [0, 10, 20, 30], counts: [10, 20, 10] };
    expect(shareBelow(h, 10)).toBeCloseTo(0.25);
    expect(shareBelow(h, 15)).toBeCloseTo(0.5);
    expect(shareBelow(h, 99)).toBe(1);
    expect(shareBelow({ edges: [], counts: [] }, 5)).toBe(0);
  });
});

describe("saved valuations", () => {
  it("keeps the newest first and replaces the same URL", () => {
    const a = { ticker: "MSFT", name: "Microsoft", value: 389, price: null, currency: "USD", url: "/company/MSFT?tab=valuation", saved: "1" };
    const list = addSaved(addSaved([], a), { ...a, ticker: "NVDA", url: "/company/NVDA?tab=valuation" });
    const again = addSaved(list, { ...a, value: 400 });
    expect(again.map((x) => x.ticker)).toEqual(["MSFT", "NVDA"]);
    expect(again[0].value).toBe(400);
  });
});
