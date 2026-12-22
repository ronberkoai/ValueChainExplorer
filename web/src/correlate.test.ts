import { describe as group, expect, it } from "vitest";
import { changes, describe as words, fit, isClear, leadLag, noise, pearson, relative, rolling, shifts, windowStart, type Num } from "./correlate";

/** Repeatable noise in -0.5..0.5 */
function noiseSeries(seed: number, n: number): number[] {
  let s = seed;
  return Array.from({ length: n }, () => (s = (s * 16807) % 2147483647) / 2147483647 - 0.5);
}

group("correlations", () => {
  it("works on changes: logs for prices, differences for rates, nothing across a gap", () => {
    expect(changes({ kind: "rate", values: [4, 4.5, null, 5, 4] })).toEqual([null, 0.5, null, null, -1]);
    const p = changes({ kind: "price", values: [100, 110, -1, 50] });
    expect(p[1]).toBeCloseTo(Math.log(1.1), 12);
    expect(p.slice(2)).toEqual([null, null]); // no log of a negative price (WTI, April 2020)
  });

  it("gives Pearson's r on the periods both have", () => {
    const x: Num[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
    const y: Num[] = [2, 1, 4, 3, 6, 5, 8, 7, 10, 9, 12, 11, null];
    // by hand: Sxx = Syy = 143, Sxy = 137
    expect(pearson(x, y).r).toBeCloseTo(137 / 143, 10);
    expect(pearson(x, y).n).toBe(12);
    expect(pearson(x, x.map((v) => -(v as number))).r).toBeCloseTo(-1, 12);
    expect(pearson(x.slice(0, 11), y.slice(0, 11))).toEqual({ r: null, n: 11 });
    expect(pearson(x, x.map(() => 3)).r).toBeNull();
    const f = fit(x, x.map((v) => 3 * (v as number) + 1))!;
    expect(f.slope).toBeCloseTo(3, 10);
    expect(f.intercept).toBeCloseTo(1, 10);
  });

  it("tells a clear link from noise", () => {
    expect(noise(60)).toBeCloseTo(0.254, 3);
    expect(isClear({ r: 0.2, n: 60 })).toBe(false);
    expect(isClear({ r: 0.2, n: 260 })).toBe(true);
    expect(words({ r: -0.7, n: 60 })).toBe("strong negative link");
    expect(words({ r: 0.1, n: 60 })).toBe("no clear link");
  });

  it("finds which series moves first", () => {
    const x = noiseSeries(7, 200);
    const y = x.map((_, i) => (i >= 3 ? x[i - 3] : null)); // y repeats x three periods later
    const ll = leadLag(x, y, 6);
    const best = ll.reduce((a, b) => (Math.abs(b.r ?? 0) > Math.abs(a.r ?? 0) ? b : a));
    expect(best.lag).toBe(3);
    expect(best.r).toBeCloseTo(1, 10);
    expect(ll.map((l) => l.lag)).toEqual([-6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6]);
  });

  it("rolls, and spots a relationship that flipped", () => {
    const x = noiseSeries(11, 160);
    const e = noiseSeries(5, 160);
    const y = x.map((v, i) => (i < 124 ? v : -v) + 0.3 * e[i]);
    const r = rolling(x, y, 36);
    expect(r[34]).toBeNull();
    expect(r[40]!).toBeGreaterThan(0.8);
    expect(r[159]!).toBeLessThan(-0.8);
    const s = shifts({ x, y, e }, ["x", "y", "e"], 36);
    expect([s[0].a, s[0].b]).toEqual(["x", "y"]);
    expect(s[0].z).toBeLessThan(-1.96);
  });

  it("takes the market out of a sector and places windows", () => {
    expect(relative([0.03, null, 0.01], [0.01, 0.02, null])).toEqual([0.019999999999999997, null, null]);
    expect(windowStart(300, "monthly", 5)).toBe(240);
    expect(windowStart(30, "monthly", 5)).toBe(0);
    expect(windowStart(300, "weekly", 0)).toBe(0);
  });
});
