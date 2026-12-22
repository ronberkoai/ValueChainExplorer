import { describe, expect, it, vi } from "vitest";
import type { Model } from "./api";
import { allModels, search, shard, words, type Snapshot } from "./static";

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

describe("shards", () => {
  it("hash ids like the backend", () => {
    // the same values are asserted in backend/tests/test_queries.py
    expect(["NVDA", "MSFT", "a1", "mkt-semis"].map((k) => shard(k, 64))).toEqual([22, 51, 39, 49]);
    expect(shard("", 7)).toBe(0x811c9dc5 % 7);
  });
});

describe("split snapshot", () => {
  it("gathers every chain's model from its shards", async () => {
    const n = (id: string) => `data/n${String(shard(id, 16)).padStart(2, "0")}.json`;
    const files: Record<string, unknown> = {
      "data/core.json": { chains: [{ id: "ai" }, { id: "market" }], split: { models: { group: "n", shards: 16 } } },
      [n("ai")]: { models: { ai: { id: "ai" } } },
      [n("market")]: { models: { market: { id: "market" } } },
    };
    vi.stubGlobal("fetch", async (path: string) => ({ ok: path in files, status: path in files ? 200 : 404, json: async () => files[path] }));
    expect(await allModels()).toEqual({ ai: { id: "ai" }, market: { id: "market" } });
    vi.unstubAllGlobals();
  });
});
