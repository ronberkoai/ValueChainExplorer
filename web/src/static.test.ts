import { describe, expect, it } from "vitest";
import type { Model } from "./api";
import { search, words, type Snapshot } from "./static";

const snap = {
  company_index: [
    { type: "company", ticker: "MU", name: "Micron Technology", link_id: "f-hbm", chain_id: "ai" },
    { type: "company", ticker: "MSFT", name: "Microsoft", link_id: "f-cloud", chain_id: "ai" },
  ],
  models: {
    ai: {
      links: [
        { id: "f-hbm", name: "High-Bandwidth Memory", drivers: ["KV-cache growth"], subsegment_names: [] },
        { id: "f-opt", name: "Scale-Out Fabrics", drivers: [], subsegment_names: [{ name: "Optical Transceivers", children: [] }] },
      ],
    } as unknown as Model,
  },
} as unknown as Snapshot;

describe("static search", () => {
  it("matches word starts", () => {
    expect(words("Scale-Out Fabrics", "out")).toBe(true);
    expect(words("Scale-Out Fabrics", "cale")).toBe(false);
  });
  it("puts an exact ticker first, then segments", () => {
    expect(search(snap, "mu").map((h) => (h.type === "company" ? h.ticker : h.link_id))).toEqual(["MU"]);
    expect(search(snap, "mi").map((h) => (h.type === "company" ? h.ticker : h.link_id))).toEqual(["MU", "MSFT"]);
    const opt = search(snap, "optical");
    expect(opt).toEqual([{ type: "segment", link_id: "f-opt", chain_id: "ai", name: "Scale-Out Fabrics", match: "subsegment", detail: "Optical Transceivers" }]);
    expect(search(snap, "kv")[0]).toMatchObject({ link_id: "f-hbm", match: "driver" });
  });
});
