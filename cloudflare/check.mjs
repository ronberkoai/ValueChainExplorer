// Opens the published app the way its user does and says what is there. Changes nothing, and prints nothing of the watchlists:
// the log is public. Run by the live workflow; needs playwright-core and Chrome.
//   VCE_PASSWORD=... node check.mjs https://value-chain-explorer.<subdomain>.workers.dev
import { chromium } from "playwright-core";

const site = process.argv[2].replace(/\/$/, "");
let bad = 0;
const say = (ok, what) => {
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME, args: ["--no-proxy-server"] } : { channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
let errors = [];
page.on("pageerror", (e) => errors.push(e.message));
page.on("response", (r) => r.url().startsWith(site) && r.status() >= 400 && errors.push(`${r.status()} ${new URL(r.url()).pathname}`));

say((await fetch(`${site}/data/core.json`, { redirect: "manual" })).status === 303, "the data is closed without a login");
say((await fetch(`${site}/api/watch`)).status === 401, "the watchlists are closed without a login");
await page.goto(`${site}/screener`);
await page.fill("#p", process.env.VCE_PASSWORD);
await page.click("button");
await page.waitForURL("**/screener", { timeout: 20_000 });
say(true, "the password logs in");

// ---- the data
const get = (path) => page.evaluate((p) => fetch(p).then((r) => (r.ok ? r.json() : null)), path);
const core = await get("/data/core.json");
const all = async (key) => {
  const at = core.split[key];
  if (!at) return core[key] ?? {};
  const files = Array.from({ length: at.shards }, (_, i) => `/data/${at.group}${String(i).padStart(2, "0")}.json`);
  return Object.assign({}, ...(await Promise.all(files.map(get))).map((f) => f?.[key] ?? {}));
};
const companies = await all("companies");
const n = Object.keys(companies).length;
const count = (what, least, f) => {
  const k = Object.values(companies).filter(f).length;
  say(k >= least, `${k} of ${n} companies have ${what} (at least ${least} expected)`);
};
const has = (...keys) => (c) => keys.some((k) => c.metrics[k]?.value != null);
count("revenue from filings", 1400, (c) => c.metrics.revenue?.source?.startsWith("sec"));
count("a market cap", 1300, has("market_cap"));
count("a multiple (EV/revenue, EV/EBITDA or P/E)", 1200, has("ev_revenue", "ev_ebitda", "pe"));
count("bank, insurer or property figures", 110, has("nim", "efficiency_ratio", "combined_ratio", "loss_ratio", "ffo_margin", "p_ffo"));
count("a known share of sales in a region", 900, has("geo_us", "geo_emea", "geo_asia", "geo_china"));
const closes = Object.values(await all("company_closes")).filter((c) => c.days?.length);
const newest = closes.map((c) => c.days.at(-1)).sort().at(-1);
say(closes.length > 1300 && Date.now() - Date.parse(newest) < 6 * 864e5, `${closes.length} companies have daily closes, to ${newest}`);
const refresh = await get("/api/refresh");
for (const s of refresh.runs[0]?.steps ?? []) say(s.status !== "failed", `refresh, ${s.label}: ${s.status}. ${s.text}`);

// ---- the pages: what each must show, and nothing that says a part is missing
const missing = /could not (be )?load|no revenue by region yet|no customer data yet|no profit figures yet|no macro data yet|no filed financials yet|is not in the explorer|no signals yet/i;
const pages = [
  ["/", /technology/i],
  ["/chain/ai", /EV\/EBITDA|EV \/ EBITDA/i],
  ["/chain/ai?link=f-ai-compute-silicon-gpus-asics&co=NVDA", /segment/i],
  ["/chain/ai/network", /./],
  ["/chain/ai/profit", /profit/i],
  ["/chain/ai/geography?region=china", /Segments by share of revenue from/i],
  ["/chain/ai/shock", /export ban/i],
  ["/chain/ai/signals", /signal/i],
  ["/chain/ai/tree", /./],
  ["/company/NVDA", /Market values/i],
  ["/company/NVDA?tab=geography", /Where .* sells/i],
  ["/company/NVDA?tab=trends", /By quarter/i],
  ["/company/NVDA?tab=valuation", /cost of capital/i],
  ["/company/AMZN?tab=chain", /Reported business segments/i],
  ["/company/AVGO?tab=customers", /Customers and suppliers named in annual reports/i],
  ["/company/JPM", /ROE|return on equity/i],
  ["/company/JPM?tab=valuation", /return/i],
  ["/screener", /companies/i],
  ["/compare?c=NVDA,AMD", /./],
  ["/scenarios", /scenario/i],
  ["/macro", /10Y/i],
  ["/watchlist", /Watchlist/],
  ["/portfolio", /Portfolio/],
  ["/brief", /Brief/],
  ["/health", /Data health/i],
];
for (const [path, must] of pages) {
  errors = [];
  await page.goto(site + path);
  const text = await page
    .waitForFunction((re) => !document.querySelector(".skeleton") && new RegExp(re, "i").test(document.querySelector("#root").innerText) && document.querySelector("#root").innerText, must.source, { timeout: 20_000 })
    .then((h) => h.jsonValue(), () => null);
  const gap = text?.match(missing)?.[0];
  say(text && !gap && !errors.length, `${path}${text ? "" : ": did not show what it should"}${gap ? `: "${gap}"` : ""}${errors.length ? `: ${errors.join("; ")}` : ""}`);
}
await browser.close();
console.log(bad ? `${bad} checks failed.` : "Everything is there.");
process.exit(bad ? 1 : 0);
