import { describe, expect, it } from "vitest";
import type { Model } from "./api";
import type { Geography } from "./geography";
import { book, buyers, chainsOf, customersOf, portfolioCsv, portfolioShock, regionsOf, runOn, stages, stress, type Portfolio } from "./portfolio";
import { number, parseHoldings, tickerOf } from "./portfolioimport";
import { Screen, type ScreenTable } from "./screen";
import { SETTINGS, type ShockBase } from "./shock";

const L = (chain: string, id: string, level: number, parent: string | null) => ({ chain, id, name: id.toUpperCase(), level, parent });
const table: ScreenTable = {
  as_of: "2026-12-11",
  metrics: ["revenue", "market_cap"],
  links: [L("m", "semis", 1, null), L("m", "chips", 2, "semis"), L("m", "tools", 2, "semis"), L("m", "soft", 1, null), L("m", "cloud", 2, "soft"), L("ai", "gpu", 1, null)],
  companies: [
    { ticker: "CHIP", name: "Chip Co", price: 100, at: [["chips", 0.8], ["tools", 0.2], ["gpu", 0.5]], values: [1000, 10_000] },
    { ticker: "CLOU", name: "Cloud Co", price: 50, at: [["cloud", 1]], values: [2000, 30_000] },
    { ticker: "BRK-B", name: "Holding Co", price: 500, at: [["soft", 1]], values: [500, 10_000] },
  ],
};
const s = new Screen(table);
const p = (holdings: Partial<Portfolio["holdings"][number]>[], cash = 0): Portfolio => ({ id: 1, name: "P", cash, holdings: holdings.map((h) => ({ ticker: "", shares: null, value: null, cost: null, ...h })) });
// 4,000 in chips, 4,000 in cloud, 1,000 in a fund, 1,000 in cash
const mine = book(p([{ ticker: "CHIP", shares: 40, cost: 80 }, { ticker: "CLOU", shares: 80 }, { ticker: "FUND", value: 1000 }], 1000), s);

describe("the book", () => {
  it("values shares at the close, and what has no price at the value entered", () => {
    expect(mine.total).toBe(10_000);
    expect(mine.known).toBe(8000);
    expect(mine.rows.map((r) => [r.h.ticker, r.value, r.weight, r.entered])).toEqual([["CHIP", 4000, 0.4, false], ["CLOU", 4000, 0.4, false], ["FUND", 1000, 0.1, true]]);
    expect(mine.rows[0].gain).toBeCloseTo(0.25);
    expect(mine.rows[0].owned).toBeCloseTo(0.4);
    expect(mine.equal).toBeCloseTo(1 / (2 * (4 / 9) ** 2 + (1 / 9) ** 2));
  });
  it("knows other share classes, and leaves out what can't be valued", () => {
    const b = book(p([{ ticker: "BRK-A", shares: 2 }, { ticker: "NONE", shares: 5 }]), s);
    expect(b.rows[0]).toMatchObject({ class: "BRK-B", price: 750_000, value: 1_500_000 });
    expect(b.rows[1]).toMatchObject({ c: null, value: null, weight: 0 });
    expect(book(p([]), s)).toMatchObject({ total: 0, equal: 0 });
  });
});

describe("exposure", () => {
  it("splits holdings over the stages by revenue, next to the whole market", () => {
    const x = stages(mine, s, "m", 2);
    expect(x.rows.map((r) => [r.id, Math.round(r.usd)])).toEqual([["cloud", 4000], ["chips", 3200], ["tools", 800]]);
    expect(x.rows[1].market).toBeCloseTo(8000 / 50_000);
    expect(x.outside).toBeCloseTo(0);
    expect(stages(mine, s, "m", 1).rows.map((r) => r.id)).toEqual(["semis", "soft"]);
    const ai = stages(mine, s, "ai", 2); // half of one company
    expect(ai.rows[0].usd).toBe(2000);
    expect(ai.outside).toBe(6000);
    expect(ai.elsewhere.map((x) => [x.ticker, x.usd])).toEqual([["CLOU", 4000], ["CHIP", 2000]]);
    expect(chainsOf(mine, s)).toEqual(["m"]);
  });

  it("adds up customers the holdings share, but never unnamed ones", () => {
    const f = { scope: "", period: "2025-12-31", from: "chips", to: "cloud" };
    const customers = {
      links: [{ ...f, seller: "CHIP", seller_name: "Chip Co", buyer: "CLOU", buyer_name: "Cloud Co", share: 0.3 }, { ...f, scope: "Phones", seller: "CHIP", seller_name: "Chip Co", buyer: "BRK-B", buyer_name: "Holding Co", share: 0.9 }],
      others: [{ ...f, seller: "CLOU", seller_name: "Cloud Co", name: "Customer A", kind: "unnamed" as const, buyer: null, share: 0.2 }],
    } as unknown as Model["customers"];
    const x = customersOf(mine, [{ customers }, { customers }]);
    expect(x.shared).toHaveLength(1); // not the one that is of phones only, and not Customer A
    expect(x.shared[0]).toMatchObject({ name: "Cloud Co", usd: 1200, held: 4000 });
    expect(x.each.map((e) => [e.r.h.ticker, e.top])).toEqual([["CHIP", 0.3], ["CLOU", 0.2]]);
    expect(x.told).toBe(8000);
    expect(customersOf(mine, [{}])).toEqual({ shared: [], each: [], told: 0 });
  });

  it("keeps a region's range, over the holdings that say where they sell", () => {
    const at = { chips: 1 };
    const g: Geography = { id: "market", read: 2, views: [{ id: "us", name: "United States" }, { id: "china", name: "China" }], companies: [
      { ticker: "CHIP", name: "Chip Co", revenue: 1000, at, views: [0.5, [0, 0.4]] },
      { ticker: "CLOU", name: "Cloud Co", revenue: 2000, at },
    ] };
    const x = regionsOf(mine, s, [g, g]);
    expect(x.told).toBe(4000);
    expect(x.rows.map((r) => [r.id, r.low, r.high])).toEqual([["us", 0.5, 0.5], ["china", 0, 0.4]]);
    expect(x.rows[1].parts).toEqual([]);
    expect(x.rows[0].market).toEqual({ low: 0.5, high: 0.5 });
  });
});

const node = { size: 1000, pool: 1000, margin: 0.2, cost: 0.5, capex: 0, pass: null, many: false };
const base: ShockBase = {
  id: "m", sample: false, nodes: { chips: node, cloud: node }, trade: [{ from: "chips", to: "cloud", what: "chips", kind: "supply", usd: 400, basis: "size" }],
  companies: [{ ticker: "CHIP", name: "Chip Co", revenue: 1000, margin: 0.2, parts: { chips: 1 } }, { ticker: "CLOU", name: "Cloud Co", revenue: 2000, margin: null, parts: { cloud: 1 } }],
  events: [
    { id: "boom", name: "Boom", group: "", unit: "pct", default: 0.1, min: 0, max: 1, step: 0.1, text: "", series: null, hits: [{ at: "cloud", kind: "demand", per: 1, product: 1, what: null, why: "" }] },
    { id: "bust", name: "Bust", group: "", unit: "pct", default: -0.5, min: -1, max: 0, step: 0.1, text: "", series: null, hits: [{ at: "cloud", kind: "demand", per: 1, product: 1, what: null, why: "" }] },
  ],
};
const links = [{ id: "chips", name: "Chips", level: 1, parent_id: null }, { id: "cloud", name: "Cloud", level: 1, parent_id: null }] as Model["links"];

describe("a shock to the portfolio", () => {
  it("gives the owner's part of the profit before and after", () => {
    const ran = runOn(base, { links }, { events: [{ id: "bust", size: -0.5 }], own: [] }, SETTINGS, null);
    const x = portfolioShock(mine, base, ran.companies);
    const e = ran.companies[0];
    expect(e.sales).toBeCloseTo(-0.2); // the cloud buys 40% of the chips and buys half as many
    expect(x.before).toBeCloseTo(0.4 * 200);
    expect(x.change).toBeCloseTo(0.4 * (e.after! - e.before!));
    expect(x.part).toBeCloseTo(x.change / 80);
    expect(x.part).toBeCloseTo(x.market!);
    expect(x.blank.map((r) => r.h.ticker)).toEqual(["CLOU"]); // no profit figure: not in the total
    expect(x.counted).toBe(4000);
    expect(stress(mine, base, { links }, SETTINGS, null).map((r) => r.id)).toEqual(["bust", "boom"]);
  });
  it("says which stages buy from the holdings", () => {
    const x = buyers(mine, base, links, 1);
    expect(x.rows.map((r) => [r.id, r.usd])).toEqual([["cloud", 1600]]);
    expect(x.end).toBe(6400);
  });
});

describe("reading holdings", () => {
  it("reads lines as people write them", () => {
    const x = parseHoldings("NVDA 100 45.20\nmsft, 25\nbrk.b\t1,000\nSPY $12,000\nCash 5,000\nAAPL 10 shares at $150.5\nTSM,5,90\n\nhello");
    expect(x.holdings).toEqual([
      { ticker: "NVDA", shares: 100, value: null, cost: 45.2 },
      { ticker: "MSFT", shares: 25, value: null, cost: null },
      { ticker: "BRK-B", shares: 1000, value: null, cost: null },
      { ticker: "SPY", shares: null, value: 12000, cost: null },
      { ticker: "AAPL", shares: 10, value: null, cost: 150.5 },
      { ticker: "TSM", shares: 5, value: null, cost: 90 },
    ]);
    expect(x.cash).toBe(5000);
    expect(x.skipped).toEqual([{ line: "hello", why: "No number of shares or value" }]);
  });

  it("reads a broker's file, adding up accounts", () => {
    const x = parseHoldings(
      'Positions as of today\n\nAccount,Symbol,Description,Quantity,Last Price,Current Value,Cost Basis Total,Average Cost Basis\n' +
        'A,NVDA,NVIDIA CORP,10,$127.00,"$1,270.00","$500.00",$50.00\nB,NVDA,NVIDIA CORP,30,$127.00,"$3,810.00","$3,000.00",$100.00\n' +
        'A,SPAXX**,HELD IN MONEY MARKET,,,"$2,500.10",,\nA,AMD,ADVANCED MICRO,-5,$200,"-$1,000",,\nA,-NVDA270115C200,NVDA CALL,1,$5,$500,$400,$4\nA,Pending Activity,,,,$12.00,,\n"Total",,,,,"$7,580.10",,\n',
    );
    expect(x.holdings).toEqual([{ ticker: "NVDA", shares: 40, value: 5080, cost: 87.5 }]);
    expect(x.cash).toBeCloseTo(2500.1);
    expect(x.skipped.map((r) => r.why)).toEqual(["Short positions are not covered", "Not a ticker of a share or fund", "Not a ticker of a share or fund"]);
  });

  it("works out the cost per share, skips other currencies' values, and tells the share CASH from cash", () => {
    expect(parseHoldings("Ticker;Shares;Total cost;Currency\nNVDA;10;1.234,50;USD\nSAP;4;400,5;EUR").holdings).toEqual([
      { ticker: "NVDA", shares: 10, value: null, cost: 123.45 },
      { ticker: "SAP", shares: 4, value: null, cost: null },
    ]);
    const x = parseHoldings("Symbol,Quantity,Market Value\nCASH,10,700\nUSD,300,300");
    expect(x.holdings.map((h) => h.ticker)).toEqual(["CASH"]);
    expect(x.cash).toBe(300);
  });

  it("reads back its own file", () => {
    const x = parseHoldings(portfolioCsv(mine));
    expect(x.cash).toBe(1000);
    expect(x.skipped).toEqual([]);
    expect(x.holdings.map((h) => [h.ticker, h.shares, h.value, h.cost])).toEqual([["CHIP", 40, 4000, 80], ["CLOU", 80, 4000, null], ["FUND", null, 1000, null]]);
  });

  it("knows numbers and tickers", () => {
    expect(["$1,234.5", "(12)", "1.234,50", "abc", "", "-3", "0.5"].map((x) => number(x))).toEqual([1234.5, -12, 1234.5, null, null, -3, 0.5]);
    expect(number("12,5", true)).toBe(12.5);
    expect(["brk/b", "NASDAQ:NVDA", "NVDA US Equity", "<b>", "123", "AAPL250117C00100000"].map(tickerOf)).toEqual(["BRK-B", "NVDA", "NVDA", null, null, null]);
  });
});
