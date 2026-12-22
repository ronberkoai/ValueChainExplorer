import { describe, expect, it } from "vitest";
import { checks, followerOf, KEYS, leaderOf, points, quarterEnd, quarterOf, rates, signalsUrl, type SignalTest, type Tally } from "./signals";

const t: SignalTest = {
  from: "a", to: "b", signal: "buyer_inventory", leader: "down", quarters: 2, r: -0.5, lags: [-0.2, -0.5, -0.1, 0], p: 0.01, q: 0.3, n: 50,
  halves: [-0.4, -0.3], skill: 0.2, effect: 0.02, beyond: false, grade: "possible", notice: 180, latest: "2026Q3", due: "2027Q1", start: "2010Q1", x: [], y: [],
};
const tally = (tests: number, held: number): Tally => Object.fromEntries(KEYS.map((k) => [k, { tests, passed: held, held }])) as Tally;

describe("signals", () => {
  it("knows who moves first", () => {
    expect([leaderOf(t), followerOf(t)]).toEqual(["b", "a"]);
    expect(leaderOf({ ...t, leader: "up" })).toBe("a");
  });
  it("moves a series later by whole quarters", () => {
    expect(quarterEnd("2026Q3", 2)).toBe("2027-03-31");
    expect(quarterEnd("2020Q1", -1)).toBe("2019-12-31");
    expect(points("2025Q4", [1, 2], 1)).toEqual([["2026-03-31", 1], ["2026-06-30", 2]]);
    expect(quarterOf("2026-06-30")).toBe("Q2 2026");
  });
  it("compares linked pairs with unlinked ones", () => {
    expect(rates({ linked: tally(450, 27), unlinked: tally(530, 33) }).verdict).toBe("same");
    expect(rates({ linked: tally(450, 60), unlinked: tally(530, 30) }).verdict).toBe("more");
    expect(rates({ linked: tally(130, 8), unlinked: tally(260, 9.5) }).verdict).toBe("maybe");
    expect(rates({ linked: tally(0, 0), unlinked: tally(0, 0) })).toMatchObject({ linked: 0, unlinked: 0, verdict: "same" });
  });
  it("judges the halves by the expected direction", () => {
    expect(checks(t, 1800).map((c) => c.ok)).toEqual([true, false, true, true]);
    expect(checks({ ...t, halves: [-0.4, 0.1] }, 1800)[2]).toEqual({ ok: false, text: "It shows in only one half of the history." });
    expect(checks({ ...t, signal: "seller_revenue" }, 1800)[2].ok).toBe(false);
    expect(checks({ ...t, skill: null }, 1800)[3].ok).toBe(false);
  });
  it("keeps the page in the URL", () => {
    expect(signalsUrl("ai", {})).toBe("/chain/ai/signals");
    expect(signalsUrl("ai", { level: 3, signal: "buyer_capex", all: true, pick: "a>b:buyer_capex" })).toBe("/chain/ai/signals?level=3&sig=buyer_capex&all=1&pick=a%3Eb%3Abuyer_capex");
    expect(signalsUrl("ai", { view: "customers", level: 3 })).toBe("/chain/ai/signals?v=customers");
  });
});
