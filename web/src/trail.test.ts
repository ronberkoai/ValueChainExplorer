import { describe, expect, it } from "vitest";
import { empty, label, record, visible } from "./trail";

describe("trail", () => {
  it("pushes, goes back and branches like a browser", () => {
    let t = record(empty, "PUSH", 0, "/a");
    t = record(t, "PUSH", 1, "/b");
    t = record(t, "PUSH", 2, "/c");
    t = record(t, "POP", 1, "/b");
    expect(t.idx).toBe(1);
    expect(t.entries.map((e) => e.url)).toEqual(["/a", "/b", "/c"]);
    t = record(t, "PUSH", 2, "/d");
    expect(t.entries.map((e) => e.url)).toEqual(["/a", "/b", "/d"]);
  });

  it("keeps labels on back and forward, and replaces in place", () => {
    let t = record(empty, "PUSH", 0, "/a");
    t = label(t, 0, "Foundry · TSM");
    t = record(t, "PUSH", 1, "/b");
    t = record(t, "POP", 0, "/a");
    expect(t.entries[0].label).toBe("Foundry · TSM");
    t = record(t, "REPLACE", 0, "/a2");
    expect(t.entries.map((e) => e.url)).toEqual(["/a2", "/b"]);
    expect(t.entries[0].label).toBe("Foundry · TSM");
  });

  it("starts mid-stack after a reload without losing alignment", () => {
    const t = record(empty, "POP", 3, "/x");
    expect(t.entries.length).toBe(4);
    expect(visible(t).map((v) => v.pos)).toEqual([3]);
  });

  it("shows the last n pages", () => {
    let t = empty;
    for (let i = 0; i < 10; i++) t = record(t, "PUSH", i, `/${i}`);
    expect(visible(t, 3).map((v) => v.entry.url)).toEqual(["/7", "/8", "/9"]);
  });
});
