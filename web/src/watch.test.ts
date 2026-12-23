import { describe, expect, it } from "vitest";
import type { MetricDef } from "./api";
import { runText, type Run } from "./Refresh";
import { dayText, figureLines, filingTitle, hasNews, listsWith, ordered, resultText, signed, when, type CompanyChanges, type Results, type SegmentChanges } from "./watch";

const co = (id: string, p: Partial<CompanyChanges> = {}): CompanyChanges => ({ kind: "company", id, added: "", name: id, price: null, filings: [], filing_count: 0, results: null, figures: [], ...p });
const price = (change: number | null) => ({ day: "2026-12-22", close: 1, change, big: null });
const q3: Results = { calendar: "2026Q3", period_end: "2026-10-25", filed: "2026-12-09", form: "10-Q", unit: "USD", revenue: 115.8e9, growth: 1.03, growth_before: 1.06, margin: 0.67, margin_before: 0.63 };

describe("wording", () => {
  it("names a filing by what it is about", () => {
    expect(filingTitle({ form: "8-K", items: ["2.02", "9.01"] })).toBe("Results");
    expect(filingTitle({ form: "8-K", items: ["5.02", "7.01"] })).toBe("Change of directors or officers, Information for investors");
    expect(filingTitle({ form: "8-K", items: ["9.01"] })).toBe("Company news");
    expect(filingTitle({ form: "10-K/A", items: [] })).toBe("Annual report (amended)");
    expect(filingTitle({ form: "XX", items: [] })).toBe("XX");
  });
  it("says what a quarter brought, and leaves out what is not known", () => {
    expect(resultText(q3)).toBe("Q3 2026: revenue $116B, +103% on a year earlier (+106% the quarter before). Operating margin 67%, from 63%.");
    expect(resultText({ ...q3, unit: "EUR", revenue: 2.5e9, growth: null, margin: null })).toBe("Q3 2026: revenue 2.5B EUR.");
  });
  it("signs changes", () => {
    expect([signed(0.0312), signed(-0.2), signed(0.0001), signed(0)]).toEqual(["+3.1%", "−20.0%", "0.0%", "0.0%"]);
  });
  it("tells times by day", () => {
    const now = new Date(2026, 11, 23, 12);
    expect(when(new Date(2026, 11, 23, 7, 2).toISOString(), now)).toBe("today at 07:02");
    expect(when(new Date(2026, 11, 24, 0, 1).toISOString(), now)).toBe("tomorrow at 00:01");
    expect(when(new Date(2026, 11, 22, 23, 59).toISOString(), now)).toBe("yesterday at 23:59");
    expect(when(new Date(2026, 11, 2, 7).toISOString(), now)).toBe("2 Dec at 07:00");
    expect(dayText("2026-12-18")).toBe("18 Dec");
  });
  it("sums up a refresh", () => {
    const now = new Date(2026, 11, 23, 12);
    const at = new Date(2026, 11, 23, 7).toISOString();
    const step = (label: string, status: "ok" | "failed" | "running") => ({ key: label, label, status, text: "" });
    const run = (status: Run["status"], ...steps: Run["steps"]): Run => ({ id: 1, cause: "schedule", started: at, finished: status === "running" ? null : at, status, steps });
    expect(runText(undefined)).toBe("Not refreshed yet.");
    expect(runText(run("ok", step("SEC filings", "ok")), now)).toBe("Refreshed today at 07:00.");
    expect(runText(run("partial", step("SEC filings", "failed"), step("Share prices", "ok")), now)).toBe("Refreshed today at 07:00, without SEC filings.");
    expect(runText(run("running", step("SEC filings", "ok"), step("Share prices", "running")))).toBe("Refreshing: Share prices…");
  });
});

describe("changed figures", () => {
  const def = (key: string, p: Partial<MetricDef>) => ({ key, label: key, unit: "ratio", axis_min: 0, axis_max: 1, higher_is_better: true, ...p }) as MetricDef;
  const defs = [def("margin", {}), def("days", { unit: "days", axis_max: 200, higher_is_better: false }), def("pe", { unit: "multiple", axis_max: 50, higher_is_better: null })];
  const row = (metric: string, before: number, after: number) => ({ metric, before, after, period: null });
  it("lists the largest first and leaves out what looks the same", () => {
    const out = figureLines([row("pe", 20, 21), row("margin", 0.1, 0.5), row("days", 50, 80), row("margin", 0.101, 0.102), row("unknown", 1, 2), row("pool_usd", 100e9, 110e9)], defs);
    expect(out.map((l) => l.key)).toEqual(["margin", "pool_usd", "days", "pe"]);
    expect(out[0]).toMatchObject({ before: "10%", after: "50%", change: "+40 pts", good: true });
    expect(out[2].good).toBe(false);
    expect(out[3].good).toBeNull();
  });
});

describe("order", () => {
  it("puts results first, then other news by the size of the move, then the quiet ones", () => {
    const seg = { kind: "segment", id: "s", added: "", name: "S", price: { change: 0.01, n: 5 }, reported: [{}], figures: [] } as unknown as SegmentChanges;
    const items = [co("quiet", { price: price(0.01) }), co("gone", { name: null }), co("moved", { price: price(-0.3) }), co("filed", { filing_count: 1, price: price(0.02) }), seg, co("reported", { results: q3, price: price(0.04) })];
    expect(ordered(items).map((i) => i.id)).toEqual(["reported", "s", "moved", "filed", "quiet", "gone"]);
    expect(items.filter(hasNews)).toHaveLength(4);
  });
  it("finds the lists an item is on", () => {
    const w = { seen: null, new: 0, lists: [{ id: 1, name: "a", items: [{ kind: "company" as const, id: "NVDA", added: "", name: "" }] }, { id: 2, name: "b", items: [] }] };
    expect(listsWith(w, "company", "NVDA")).toEqual([1]);
    expect(listsWith(w, "segment", "NVDA")).toEqual([]);
    expect(listsWith(null, "company", "NVDA")).toEqual([]);
  });
});
