import { describe, expect, it } from "vitest";
import type { LinkView, MetricDef } from "./api";
import { segmentCsv } from "./Explorer";

describe("segment CSV", () => {
  it("writes exposure, revenue and metrics, quoting names", () => {
    const def = { key: "operating_margin" } as MetricDef;
    const l = {
      companies: [
        { ticker: "AAA", name: 'Acme, "Inc"', share: 0.4, share_source: "reported", pure: false, core: true, segment_revenue_usd: 1e9 + 0.4,
          revenue_usd: 2.5e9, period: "2025-12-31", metrics: { operating_margin: { value: 0.12, period: "2025-12-31", source: "sec" } } },
      ],
    } as unknown as LinkView;
    expect(segmentCsv(l, [def])).toBe(
      "ticker,name,share,share_source,exposure,segment_revenue_usd,revenue_usd,fiscal_year_end,operating_margin\n" +
        'AAA,"Acme, ""Inc""",0.4,reported,major,1000000000,2500000000,2025-12-31,0.12\n',
    );
  });
});
