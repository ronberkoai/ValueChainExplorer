import { describe, expect, it } from "vitest";
import type { CompanyView } from "./api";
import { latestClose, valuationClose } from "./close";
import { countBy, filterFindings, type Finding } from "./health";

const f = (ticker: string, name: string, check: string, severity: Finding["severity"], isNew = false): Finding => ({
  ticker,
  name,
  check,
  severity,
  text: "",
  ...(isNew ? { new: true } : {}),
});
const all = [
  f("CNI", "Canadian National Railway", "no_revenue", "error"),
  f("SKYD", "Skydance", "no_market_cap", "error", true),
  f("AES", "AES Corp", "stale_price", "review"),
  f("TYGO", "Tigo Energy", "scale_fixed", "note"),
];
const pick = (show: string, onlyNew = false, q = "") => filterFindings(all, { show, onlyNew, q }).map((x) => x.ticker);

describe("data-health findings", () => {
  it("counts by severity", () => expect(countBy(all)).toEqual({ error: 2, review: 1, note: 1 }));
  it("filters by severity, check, new and company", () => {
    expect(pick("all")).toHaveLength(4);
    expect(pick("error")).toEqual(["CNI", "SKYD"]);
    expect(pick("scale_fixed")).toEqual(["TYGO"]);
    expect(pick("error", true)).toEqual(["SKYD"]);
    expect(pick("all", false, "tigo")).toEqual(["TYGO"]);
    expect(pick("all", false, " ae ")).toEqual(["AES"]);
    expect(pick("review", false, "cni")).toEqual([]);
  });
});

describe("latest close", () => {
  const co = (unit: string) =>
    ({
      metrics: { revenue: { value: 1, period: "2025-12-31", unit, source: "sec" } },
      history: {
        price: [{ value: 280, period: "2026-12-11", source: "massive" }],
        market_cap: [{ value: 1e12, period: "2026-12-11", source: "massive" }],
      },
    }) as unknown as CompanyView;
  it("is offered to a valuation only when the model is in dollars too", () => {
    expect(latestClose(co("TWD"))).toEqual({ price: 280, day: "2026-12-11" });
    expect(valuationClose(co("TWD"))).toBeNull();
    expect(valuationClose(co("USD"))).toEqual({ price: 280, day: "2026-12-11" });
    expect(latestClose({ ...co("USD"), history: {} })).toBeNull();
  });
});
