import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { changeHoldings, portfolios, setUpHoldings } from "../src/holdings";
import { changeSettings, noted, settings, unread, view, markSeen } from "../src/brief";
import { all, change, followed, Refused, setUp, type Sql } from "../src/lists";
import { keyFor, rightPassword, safeNext, sameSite, token, valid } from "../src/login";
import { asked, next, runs, start, type Run } from "../src/refreshes";

let sql: Sql;
beforeEach(() => {
  const db = new DatabaseSync(":memory:");
  sql = (q, ...args) => db.prepare(q).all(...args) as ReturnType<Sql>;
  setUp(sql);
});
const refused = (status: number, f: () => unknown) => {
  try {
    f();
  } catch (e) {
    expect(e).toBeInstanceOf(Refused);
    return expect((e as Refused).status).toBe(status);
  }
  throw new Error("not refused");
};

describe("watchlists", () => {
  it("follows, renames and deletes as the backend does", () => {
    const [first] = all(sql).lists;
    expect(first).toEqual({ id: 1, name: "My watchlist", items: [] });
    const base = "/api/watch/lists/1";
    change(sql, "PUT", `${base}/company/BRK-B`, {});
    const out = change(sql, "PUT", `${base}/segment/f-ai-x`, {});
    expect(out.lists[0].items.map((i) => [i.kind, i.id])).toEqual([["company", "BRK-B"], ["segment", "f-ai-x"]]);
    expect(change(sql, "PUT", `${base}/company/BRK-B`, {})).toEqual(out); // twice changes nothing
    expect(followed(sql)).toEqual([["company", "BRK-B"], ["segment", "f-ai-x"]]);
    const made = change(sql, "POST", "/api/watch/lists", { name: "  Power  names " });
    expect(made.lists[1]).toEqual({ id: made.id, name: "Power names", items: [] });
    refused(422, () => change(sql, "POST", "/api/watch/lists", { name: "power NAMES" }));
    refused(422, () => change(sql, "PATCH", `/api/watch/lists/${made.id}`, { name: " " }));
    refused(422, () => change(sql, "PATCH", `/api/watch/lists/${made.id}`, { name: "my watchlist" }));
    expect(change(sql, "PATCH", `/api/watch/lists/${made.id}`, { name: "Power Names" }).lists[1].name).toBe("Power Names");
    change(sql, "PUT", `/api/watch/lists/${made.id}/company/VRT`, {});
    expect(change(sql, "DELETE", `/api/watch/lists/${made.id}`, {}).lists).toHaveLength(1);
    expect(followed(sql)).toHaveLength(2);
    expect(change(sql, "DELETE", `${base}/company/BRK-B`, {}).lists[0].items).toHaveLength(1);
  });

  it("refuses what doesn't exist", () => {
    all(sql);
    for (const [m, p] of [["PUT", "/api/watch/lists/99/company/NVDA"], ["DELETE", "/api/watch/lists/99"], ["PATCH", "/api/watch/lists/99"], ["PUT", "/api/watch/lists/1/company/<b>"], ["PUT", "/api/watch/lists/1/fund/X"], ["POST", "/api/watch/lists/1"]]) {
      refused(404, () => change(sql, m, p, { name: "x" }));
    }
  });

  it("notes the last look with the close known then", () => {
    const w = change(sql, "POST", "/api/watch/seen", { close: "2026-12-22" });
    expect(w.close).toBe("2026-12-22");
    expect(w.seen).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00$/);
    expect(change(sql, "POST", "/api/watch/seen", { close: "<b>" }).close).toBeNull();
  });
});

describe("the brief", () => {
  it("keeps the settings, checked as the backend checks them", () => {
    expect(settings(sql)).toEqual({ day: 5, weekly: true, alerts: true, kinds: ["results", "news", "price", "margins", "multiples", "signals"], move: 0.1 });
    changeSettings(sql, { day: 0, kinds: ["price", "results"], move: 0.05, other: 1 });
    expect(settings(sql)).toEqual({ day: 0, weekly: true, alerts: true, kinds: ["results", "price"], move: 0.05 });
    for (const bad of [{ day: 7 }, { day: true }, { day: 1.5 }, { kinds: ["x"] }, { kinds: "price" }, { move: 0.2 }, { weekly: "yes" }]) refused(422, () => changeSettings(sql, bad));
    expect(settings(sql).day).toBe(0);
  });

  it("notes what is followed for the refresh, without the names of the lists", () => {
    all(sql);
    change(sql, "POST", "/api/watch/lists", { name: "Private name" });
    change(sql, "PUT", "/api/watch/lists/2/company/NVDA", {});
    const n = noted(sql, "https://app.test");
    expect(n).toMatchObject({ items: [["company", "NVDA"]], url: "https://app.test" });
    expect(JSON.stringify(n)).not.toContain("Private");
  });

  it("shows only what is for the page, and counts the alerts since the last look", () => {
    const state = { marks: { a: 1 }, shown: { alerts: [{ at: "2020-01-01T00:00:00+00:00" }, { at: "2999-01-01T00:00:00+00:00" }] } };
    expect(view(sql, null)).toMatchObject({ seen: null, brief: null });
    expect(JSON.stringify(view(sql, state))).not.toContain("marks");
    expect(unread(sql, state)).toEqual({ alerts: 2 });
    markSeen(sql);
    expect(unread(sql, state)).toEqual({ alerts: 1 });
  });
});

describe("the login", () => {
  it("takes only its own, current cookies", async () => {
    const key = await keyFor("s", "correct horse");
    const t = await token(key);
    expect(await valid(key, t)).toBe(true);
    for (const bad of [null, "", "9" + t, t.slice(0, -1) + (t.endsWith("0") ? "1" : "0"), "².a", t + ".x"]) expect(await valid(key, bad)).toBe(false);
    expect(await valid(key, t, Date.now() + 91 * 864e5)).toBe(false);
    expect(await valid(await keyFor("s", "other"), t)).toBe(false);
    expect(await rightPassword("correct horse", "correct horse")).toBe(true);
    expect(await rightPassword("correct hors", "correct horse")).toBe(false);
  });

  it("never leads to another site, or takes changes from one", () => {
    for (const bad of [null, "", "https://evil.test", "//evil.test", "/\\evil.test", "/login?next=/", "/a\nb"]) expect(safeNext(bad)).toBe("/");
    expect(safeNext("/company/NVDA?tab=trends")).toBe("/company/NVDA?tab=trends");
    const from = (origin?: string) => sameSite(new Request("https://app.test/api", { method: "POST", headers: origin ? { origin } : {} }));
    expect([from(), from("https://app.test"), from("https://evil.test"), from("null")]).toEqual([true, true, false, false]);
  });
});

describe("refreshes", () => {
  it("knows the next one, in winter and summer time", () => {
    expect(next(new Date("2026-12-23T12:04:00Z"))).toBe("2026-12-23T12:05:00+00:00");
    expect(next(new Date("2026-12-23T12:05:00Z"))).toBe("2026-12-23T23:05:00+00:00");
    expect(next(new Date("2026-07-01T23:00:00Z"))).toBe("2026-07-02T11:05:00+00:00");
  });

  it("shows a run that never ended as cut off", () => {
    const at = new Date("2026-12-23T20:00:00Z");
    const run = asked([{ id: 4 } as Run], new Date("2026-12-23T12:05:00Z"));
    expect(run.id).toBe(5);
    expect(runs({ runs: [run] }, at)[0].status).toBe("stopped");
    expect(runs({ runs: [run] }, new Date("2026-12-23T13:00:00Z"))[0].status).toBe("running");
    expect(runs(null, at)).toEqual([]);
  });

  it("starts the workflow on GitHub", async () => {
    let asked = "";
    const ok = await start("me/app", "t", (async (u: string, init: RequestInit) => {
      asked = `${init.method} ${u} ${init.body}`;
      return new Response(null, { status: 204 });
    }) as typeof fetch);
    expect(ok).toBe(true);
    expect(asked).toBe('POST https://api.github.com/repos/me/app/actions/workflows/publish.yml/dispatches {"ref":"main"}');
  });
});

describe("portfolios", () => {
  it("adds, changes and deletes as the backend does", () => {
    setUpHoldings(sql);
    expect(portfolios(sql)).toEqual({ portfolios: [] });
    const { id, portfolios: made } = changeHoldings(sql, "POST", "/api/portfolio", { name: "  Long  term " });
    expect(made).toEqual([{ id, name: "Long term", cash: 0, holdings: [] }]);
    const path = `/api/portfolio/${id}`;
    const [p] = changeHoldings(sql, "PATCH", path, { cash: 500, set: [{ ticker: "NVDA", shares: 10, cost: 90 }, { ticker: "SPY", value: 1000 }] }).portfolios;
    expect(p).toEqual({ id, name: "Long term", cash: 500, holdings: [{ ticker: "NVDA", shares: 10, value: null, cost: 90 }, { ticker: "SPY", shares: null, value: 1000, cost: null }] });
    const [q] = changeHoldings(sql, "PATCH", path, { set: [{ ticker: "NVDA", shares: 12 }], remove: ["SPY"] }).portfolios;
    expect(q.holdings).toEqual([{ ticker: "NVDA", shares: 12, value: null, cost: null }]);
    expect(changeHoldings(sql, "PATCH", path, { replace: true, set: [{ ticker: "BRK-B", shares: 1 }] }).portfolios[0].holdings.map((h) => h.ticker)).toEqual(["BRK-B"]);
    refused(422, () => changeHoldings(sql, "POST", "/api/portfolio", { name: "LONG term" }));
    expect(followed(sql)).toEqual([]); // what is held is not among what the workflow is told
    expect(changeHoldings(sql, "DELETE", path, {})).toEqual({ portfolios: [] });
    refused(404, () => changeHoldings(sql, "DELETE", path, {}));
  });

  it("refuses what the backend refuses", () => {
    setUpHoldings(sql);
    const { id } = changeHoldings(sql, "POST", "/api/portfolio", { name: "P" });
    const many = Array.from({ length: 1001 }, (_, i) => ({ ticker: `T${i}`, shares: 1 }));
    for (const body of [{ set: [{ ticker: "NVDA" }] }, { set: [{ ticker: "nvda", shares: 1 }] }, { set: [{ ticker: "<b>", shares: 1 }] }, { set: [{ ticker: "NVDA", shares: -1 }] }, { set: [{ ticker: "NVDA", shares: "1" }] }, { set: ["NVDA"] }, { set: "NVDA" }, { cash: -1 }, { name: " " }, { set: many }])
      refused(422, () => changeHoldings(sql, "PATCH", `/api/portfolio/${id}`, body));
    // what is held never goes in an address
    refused(404, () => changeHoldings(sql, "PUT", `/api/portfolio/${id}/NVDA`, {}));
  });
});
