import { describe, expect, it } from "vitest";
import type { CompanyView } from "./api";
import { homePlacement } from "./Company";

const c = (...ps: [string, string, number][]) => ({ placements: ps.map(([chain_id, link_id, share]) => ({ chain_id, link_id, share })) }) as unknown as CompanyView;

describe("homePlacement", () => {
  const nvda = c(["ai", "f-gpus", 0.85], ["market", "ms-semis", 1], ["semis", "semis-chips", 1]);
  it("starts where most revenue is, in the whole market on a tie", () => {
    expect(homePlacement(nvda, null)?.link_id).toBe("ms-semis");
    expect(homePlacement(c(["market", "a", 0.4], ["ai", "b", 0.9]), null)?.link_id).toBe("b");
  });
  it("follows the URL, ignores a segment the company is not in, and copes with no placement", () => {
    expect(homePlacement(nvda, "f-gpus")?.link_id).toBe("f-gpus");
    expect(homePlacement(nvda, "nope")?.link_id).toBe("ms-semis");
    expect(homePlacement(c(), null)).toBeUndefined();
  });
});
