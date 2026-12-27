import { describe, expect, it } from "vitest";
import type { Valuation, ValuationRequest } from "./api";
import cases from "./engine.cases.json";
import { normInv, percentile, revalue, rng, type ValuationBase } from "./engine";

const base = cases.base as unknown as ValuationBase;
type Case = { request: ValuationRequest; expected: Valuation };

/** Same number to 1e-8 relative (the cases file keeps 10 significant digits). */
function close(a: unknown, b: unknown, path = ""): void {
  if (typeof b === "number") {
    expect(typeof a, path).toBe("number");
    expect(Math.abs((a as number) - b), path).toBeLessThanOrEqual(1e-8 * Math.max(1, Math.abs(b)));
  } else if (Array.isArray(b)) {
    expect((a as unknown[]).length, path).toBe(b.length);
    b.forEach((x, i) => close((a as unknown[])[i], x, `${path}[${i}]`));
  } else if (b && typeof b === "object") {
    for (const k of Object.keys(b)) close((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], `${path}.${k}`);
  } else expect(a, path).toEqual(b);
}

describe("browser valuation engine matches the backend (finkit)", () => {
  ([["DCF", cases], ["return on equity", cases.equity], ["FFO", cases.ffo]] as [string, unknown][]).forEach(([model, set]) => {
    const { base, cases: list } = set as { base: ValuationBase; cases: Case[] };
    list.forEach(({ request, expected }, n) => {
      it(`${model} ${n}: ${JSON.stringify(request)}`, () => {
        const got = revalue(base, { ...request, monte_carlo: true, runs: 20_000 });
        const { monte_carlo: mc, industries: _i, ...deterministic } = expected;
        close(got.inputs, expected.inputs, "inputs");
        close({ ...got, monte_carlo: null, industries: null }, { ...deterministic, monte_carlo: null, industries: null });
        if (!mc) return expect(got.monte_carlo).toBeNull();
        const g = got.monte_carlo!;
        close(g.specs, mc.specs, "specs");
        close(g.tornado, mc.tornado, "tornado");
        // different random draws, same distribution: within a few standard errors
        const se = (mc.sd ?? 0) / Math.sqrt(mc.runs);
        expect(Math.abs((g.mean ?? 0) - (mc.mean ?? 0))).toBeLessThan(6 * se + 1e-9);
        expect(Math.abs((g.percentiles["50"] ?? 0) - (mc.percentiles["50"] ?? 0))).toBeLessThan(0.02 * Math.abs(mc.percentiles["50"] ?? 1) + 1e-9);
        expect(Math.abs((g.sd ?? 0) - (mc.sd ?? 0))).toBeLessThan(0.05 * (mc.sd ?? 0) + 1e-9);
        expect(g.valid_share).toBeCloseTo(mc.valid_share, 2);
        if (mc.p_above_price != null) expect(Math.abs((g.p_above_price ?? 0) - mc.p_above_price)).toBeLessThan(0.02);
      });
    });
  });

  it("is reproducible and refuses what the snapshot can't answer", () => {
    const a = revalue(base, { monte_carlo: true, runs: 2000 });
    const b = revalue(base, { monte_carlo: true, runs: 2000 });
    expect(a.monte_carlo!.mean).toBe(b.monte_carlo!.mean);
    expect(() => revalue(base, { industry: "Banks (Regional)" })).toThrow(/suggested industry/);
    expect(() => revalue(base, { overrides: { nope: 1 } })).toThrow(/Unknown inputs: nope/);
    expect(() => revalue(base, { monte_carlo: true, specs: { target_margin: { kind: "Uniform", params: [0.3, 0.2] } } })).toThrow(/low <= high/);
  });

  it("has accurate helpers", () => {
    expect(normInv(0.9)).toBeCloseTo(1.2815515655446004, 8);
    expect(normInv(0.01)).toBeCloseTo(-2.3263478740408408, 8);
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    const r = rng(1);
    const xs = Array.from({ length: 20000 }, r.normal);
    const m = xs.reduce((s, x) => s + x, 0) / xs.length;
    expect(Math.abs(m)).toBeLessThan(0.03);
  });
});
