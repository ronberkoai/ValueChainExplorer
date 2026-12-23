// Company page: /company/:ticker?tab=overview|chain|customers|geography|financials|trends|valuation|peers. The tab and the valuation's
// inputs live in the URL, so a valuation can be bookmarked, shared or saved.
import { Link, useParams, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type CompanyView, type MetricDef, type SegmentProfit, type Value } from "./api";
import { latestClose, valuationClose } from "./close";
import CustomersTab from "./Customers";
import { ExposureTag, MetricCell, Spark } from "./components";
import { fiscalYear, fmt, LTM_SOURCE, marginSource, pct, periodLabel, usd } from "./format";
import { chainUrl, usePageLabel, useShell } from "./shell";
import FlowStrip from "./FlowStrip";
import { GeographyTab } from "./Geography";
import Follow from "./Follow";
import { compareUrl, sectorKeys, sectorMultiples } from "./screen";
import Trends from "./Trends";
import { useData } from "./useData";
import Valuation from "./Valuation";
import { money, perShare } from "./valuation";

export const TABS = [
  ["overview", "Overview"],
  ["chain", "Value chain"],
  ["customers", "Customers"],
  ["geography", "Regions"],
  ["financials", "Financials"],
  ["trends", "Trends"],
  ["valuation", "Valuation"],
  ["peers", "Peers"],
] as const;
export type Tab = (typeof TABS)[number][0];

export const companyUrl = (ticker: string, tab?: Tab) => `/company/${encodeURIComponent(ticker)}${tab && tab !== "overview" ? `?tab=${tab}` : ""}`;

const own = (c: Pick<CompanyView, "metrics">) => sectorKeys((k) => (c.metrics[k]?.value != null ? 1 : 0));
const HEAD_METRICS = ["revenue_growth", "gross_margin", "operating_margin", "roic", "fcf_margin"];
/** Market values (backend market.py): from end-of-day closes and the 10-K figures, shown in their own panel. */
export const MARKET_KEYS = ["market_cap", "enterprise_value", "net_debt", "ev_revenue", "ev_ebitda", "ev_ebit", "pe", "pb", "p_ffo"];

export default function Company() {
  const { ticker = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const tab = (TABS.find(([k]) => k === params.get("tab"))?.[0] ?? "overview") as Tab;
  const { rules } = useShell();
  const t = ticker.toUpperCase();
  const company = useData(`co:${t}:${rulesQuery(rules)}`, () => api.company(t, rules));
  const defs = useData("metrics", api.metrics);
  const c = company.data;
  usePageLabel(c ? `${c.name}${tab !== "overview" ? ` · ${TABS.find(([k]) => k === tab)![1]}` : ""}` : null);

  if (company.error) {
    return (
      <section className="band">
        <div className="panel error">
          <h2>{t} is not in the explorer</h2>
          <p className="sub">{company.error}</p>
          <Link to="/">Back to the market map</Link>
        </div>
      </section>
    );
  }
  if (!c || !defs.data) return <section className="band"><div className="panel z skeleton tall" /></section>;
  const byKey = Object.fromEntries(defs.data.map((d) => [d.key, d]));
  const primary = homePlacement(c, params.get("seg"));
  const sample = Object.values(c.metrics).some((v) => v.source === "sample");

  const setTab = (k: Tab) => {
    const next = new URLSearchParams(params);
    if (k === "overview") next.delete("tab");
    else next.set("tab", k);
    setParams(next);
  };
  return (
    <>
      <section className="chead">
        {primary && (
          <nav className="cpath" aria-label="Where this company sits">
            <Link to={`/map/${primary.chain_id}`}>Market map</Link>
            {primary.path.map((x) => (
              <span key={x.id}>
                <span aria-hidden="true">›</span>
                <Link to={chainUrl(primary.chain_id, { link: x.id, co: c.ticker })}>{x.name}</Link>
              </span>
            ))}
          </nav>
        )}
        <div className="ctitle">
          <div>
            <h1>
              {c.name} <span className="tk">{c.ticker}</span> <Follow kind="company" id={c.ticker} />
            </h1>
            <p className="sub">
              {[c.sic_description, c.country, c.period && (c.ltm ? `latest 10-K + 10-Qs, ${periodLabel(c.period, true)}` : `latest 10-K ${fiscalYear(c.period)}`)].filter(Boolean).join(" · ")}
              {c.stale && <span className="stale"> latest filing over 18 months old</span>}
            </p>
          </div>
          <dl className="kpis">
            <div>
              <dt>Revenue{c.period ? ` ${periodLabel(c.period, c.ltm)}` : ""}</dt>
              <dd>{usd(c.revenue_usd)}</dd>
            </div>
            {(own(c) ?? HEAD_METRICS).filter((k) => byKey[k] && c.metrics[k]).map((k) => (
              <div key={k}>
                <dt>{byKey[k].label}</dt>
                <dd className={c.metrics[k].value != null && c.metrics[k].value! < 0 ? "bad" : ""}>{fmt(byKey[k], c.metrics[k].value)}</dd>
              </div>
            ))}
          </dl>
        </div>
        {c.placements.length > 0 && (
          <Position c={c} defs={defs.data} seg={params.get("seg")} at={params.get("at")}
            onMove={(seg, at) => {
              const next = new URLSearchParams(params);
              next.set("seg", seg);
              if (at && at !== seg) next.set("at", at);
              else next.delete("at");
              setParams(next, { replace: true, preventScrollReset: true });
            }}
          />
        )}
        <div className="ctabs" role="tablist" aria-label="Company views">
          {TABS.map(([k, label]) => (
            <button key={k} role="tab" aria-selected={k === tab} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </div>
      </section>
      <section className="band cbody">
        {sample && tab !== "valuation" && (
          <p className="note warn">Some figures are bundled sample values (rough approximations, not from filings).</p>
        )}
        {tab === "overview" && <Overview c={c} defs={defs.data} onTab={setTab} />}
        {tab === "chain" && <ChainTab c={c} />}
        {tab === "customers" && <CustomersTab key={c.ticker} c={c} />}
        {tab === "geography" && <GeographyTab key={c.ticker} c={c} />}
        {tab === "financials" && <Financials c={c} byKey={byKey} />}
        {tab === "trends" && <Trends key={c.ticker} c={c} defs={defs.data} home={primary} />}
        {tab === "valuation" && <Valuation ticker={c.ticker} close={valuationClose(c)} />}
        {tab === "peers" && <Peers c={c} defs={defs.data} />}
      </section>
    </>
  );
}

/** The segment a company page starts from: the one picked in the URL, else where most of its revenue is. The whole market
 *  wins a tie, as its segments are the sectors people know. */
export function homePlacement(c: Pick<CompanyView, "placements">, seg: string | null) {
  const lead = (x: CompanyView["placements"][number]) => x.share + (x.chain_id === "market" ? 0.001 : 0);
  return c.placements.find((x) => x.link_id === seg) ?? [...c.placements].sort((a, b) => lead(b) - lead(a))[0];
}

/** Where the company sits: its segment with what comes before and after it. `seg` picks one of its segments (it can be
 *  in several chains); `at` is the segment the user has walked to from there. */
function Position(p: { c: CompanyView; defs: MetricDef[]; seg: string | null; at: string | null; onMove: (seg: string, at?: string) => void }) {
  const { c } = p;
  const { rules } = useShell();
  const place = homePlacement(c, p.seg)!;
  const model = useData(`model:${place.chain_id}:${rulesQuery(rules)}`, () => api.model(place.chain_id, rules));
  const m = model.data;
  if (model.error) return null;
  if (!m) return <div className="skeleton" style={{ height: 330, marginTop: 14 }} />;
  if (!m.flows?.length) return null; // a snapshot made before flows existed
  const center = p.at && m.links.some((l) => l.id === p.at) ? p.at : place.link_id;
  const holds = new Set(c.placements.filter((x) => x.chain_id === place.chain_id).map((x) => x.link_id));
  return (
    <>
      {c.placements.length > 1 && (
        <label className="flow-bar">
          <span className="muted">Place in the value chain</span>
          <select value={place.link_id} onChange={(e) => p.onMove(e.target.value)}>
            {c.placements.map((x) => (
              <option key={x.link_id} value={x.link_id}>
                {x.chain_name}: {x.path[x.path.length - 1].name} ({x.share < 0.005 ? "under 1%" : pct(x.share)} of revenue)
              </option>
            ))}
          </select>
        </label>
      )}
      <FlowStrip m={m} defs={p.defs} center={center} onCenter={(id) => p.onMove(place.link_id, id)}
        co={{ ticker: c.ticker, name: c.name, home: place.link_id, holds }} />
    </>
  );
}

function Overview({ c, defs, onTab }: { c: CompanyView; defs: MetricDef[]; onTab: (t: Tab) => void }) {
  const shown = defs.filter((d) => d.visible && c.history[d.key]?.length && !MARKET_KEYS.includes(d.key) && !d.key.startsWith("return_"));
  return (
    <div className="ogrid">
      <MarketValues c={c} defs={defs} />
      <div className="mtiles">
        {shown.map((d) => {
          const h = c.history[d.key];
          const last = h[h.length - 1];
          return (
            <div className="mtile" key={d.key} title={d.description}>
              <span className="ml">{d.label}</span>
              <span className={`mv${last.value != null && last.value < 0 ? " bad" : ""}`}>{fmt(d, last.value)}</span>
              <Spark points={h.map((x) => x.value ?? 0)} />
              <span className="mp">
                {periodLabel(last.period, last.source)}
                {last.source === "sample" ? " · sample" : ""}
              </span>
            </div>
          );
        })}
      </div>
      <aside className="panel z">
        <h2>Where it sits</h2>
        <p className="sub">{c.placements.length} segment{c.placements.length === 1 ? "" : "s"} of the value chain, by share of revenue</p>
        <ul className="plist">
          {c.placements.slice(0, 6).map((p) => (
            <li key={p.link_id}>
              <Link to={chainUrl(p.chain_id, { link: p.link_id, co: c.ticker })}>{p.path[p.path.length - 1].name}</Link>
              <span className="muted">
                {pct(p.share)} <ExposureTag e={p} />
              </span>
            </li>
          ))}
        </ul>
        <div className="golinks">
          <button className="cta" onClick={() => onTab("valuation")}>
            Value {c.name}
          </button>
          <Link to={compareUrl([{ kind: "company", id: c.ticker }])}>Compare with peers</Link>
        </div>
      </aside>
    </div>
  );
}

/** Market cap, net debt, EV and multiples: the latest close, then each fiscal year-end. */
function MarketValues({ c, defs }: { c: CompanyView; defs: MetricDef[] }) {
  const rows = MARKET_KEYS.map((k) => defs.find((d) => d.key === k)).filter((d): d is MetricDef => !!d && !!c.history[d.key]?.length);
  if (!rows.length) return null;
  const close = latestClose(c);
  const periods = [...new Set(rows.flatMap((d) => c.history[d.key].map((x) => x.period)))].sort().reverse().slice(0, 4);
  const fiscal = new Map((c.history.fin_revenue ?? []).map((x) => [x.period, x.source]));
  const label = (p: string) => (fiscal.has(p) ? periodLabel(p, fiscal.get(p)) : `Close ${p}`);
  const show = (d: MetricDef, v: number | null | undefined) => (d.unit === "amount" ? usd(v) : fmt(d, v));
  return (
    <section className="panel mvals" aria-label="Market values">
      <h2>Market values</h2>
      <p className="sub">
        {close
          ? `From the ${close.day} close of ${perShare(close.price, "USD")} and the latest filings; earlier columns use the close nearest each fiscal year-end.`
          : "Net debt from the annual report. Load share prices (vce prices) for market cap, EV and multiples."}
      </p>
      <div className="scroll">
        <table className="fin">
          <thead>
            <tr>
              <th scope="col" />
              {periods.map((p) => (
                <th scope="col" key={p}>
                  {label(p)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((d) => {
              const by = Object.fromEntries(c.history[d.key].map((x) => [x.period, x]));
              return (
                <tr key={d.key}>
                  <th scope="row" title={d.description}>
                    {d.label}
                  </th>
                  {periods.map((p) => (
                    <td key={p} className="num" title={by[p]?.detail ?? undefined}>
                      {show(d, by[p]?.value)}
                    </td>
                  ))}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const MEASURES: Record<string, string> = {
  operating: "Operating profit", pretax: "Pre-tax profit", ebitda: "EBITDA", contribution: "Contribution profit", net: "Net profit", gross: "Gross profit",
};
/** Margin of every reported business segment as filed, latest first. A company can change its segments or its measure between years. */
function ReportedSegments({ periods }: { periods: SegmentProfit }) {
  const latest = periods[0];
  const shown = periods.filter((p) => p.measure === latest.measure).slice(0, 7);
  const has = (key: string) => shown.map((p) => p.items.find((i) => i.key === key));
  const total = latest.items.reduce((t, i) => t + i.profit, 0);
  return (
    <section className="panel" aria-label="Reported segments">
      <h2>Reported business segments</h2>
      <p className="sub">
        {MEASURES[latest.measure]} margin of each segment as the company files it, before costs it doesn't give by segment. Companies measure segment
        profit differently, so compare these within the company only.
      </p>
      <div className="scroll">
        <table className="fin">
          <thead>
            <tr>
              <th scope="col" />
              <th scope="col">Revenue</th>
              <th scope="col">Profit</th>
              {total > 0 && <th scope="col">Of all segments' profit</th>}
              {shown.map((p) => (
                <th scope="col" key={p.period}>
                  <a href={p.url} target="_blank" rel="noreferrer" title={`Open the ${p.form}`}>
                    {periodLabel(p.period, p.kind === "ltm")}
                  </a>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {latest.items.map((i) => (
              <tr key={i.key}>
                <th scope="row">{i.label}</th>
                <td className="num">{pct(i.revenue / latest.total)}</td>
                <td className={`num ${i.profit < 0 ? "bad" : ""}`}>{pct(i.profit / latest.total, 1)}</td>
                {total > 0 && <td className="num">{pct(i.profit / total)}</td>}
                {has(i.key).map((x, n) => (
                  <td key={shown[n].period} className={`num ${x && x.profit < 0 ? "bad" : ""}`}>
                    {x && x.revenue > 0 ? pct(x.profit / x.revenue, 1) : "–"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Revenue and profit are shares of the company's revenue, {latest.kind === "ltm" ? "over the last twelve months" : "in the last fiscal year"}. Segments can sell to each other, so the revenue can add
        up to more than 100%.
      </p>
    </section>
  );
}

function ChainTab({ c }: { c: CompanyView }) {
  return (
    <div className="ctab">
      <div className="panel">
        <h2>In {c.placements.length} segments</h2>
        <p className="sub">Each placement carries the share of the company's revenue from that segment, and its operating margin there where the company reports one. Hover a margin for its source.</p>
        <div className="scroll">
          <table className="stack">
            <thead>
              <tr>
                <th scope="col">Segment</th>
                <th scope="col" className="path">Path</th>
                <th scope="col">Share of revenue</th>
                <th scope="col">Revenue there</th>
                <th scope="col">Margin there</th>
                <th scope="col">Role</th>
              </tr>
            </thead>
            <tbody>
              {c.placements.map((p) => (
                <tr key={p.link_id}>
                  <td>
                    <Link to={chainUrl(p.chain_id, { link: p.link_id, co: c.ticker })}>{p.path[p.path.length - 1].name}</Link>
                  </td>
                  <td className="muted path">{p.path.slice(0, -1).map((x) => x.name).join(" › ")}</td>
                  <td className="num">{pct(p.share)}</td>
                  <td className="num">{usd(p.segment_revenue_usd)}</td>
                  <td className="num" title={marginSource(p.margin_detail, p.margin).title}>
                    {pct(p.margin)} <small className="est">{p.margin != null && marginSource(p.margin_detail).mark}</small>
                  </td>
                  <td>
                    <ExposureTag e={p} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {!!c.segment_profit?.length && <ReportedSegments periods={c.segment_profit} />}
    </div>
  );
}

const FIN_ROWS = [
  "revenue",
  "revenue_growth",
  "operating_income",
  "operating_margin",
  "pretax_income",
  "income_tax",
  "effective_tax",
  "interest_expense",
  "interest_coverage",
  "cash_and_securities",
  "total_debt",
  "operating_lease_liabilities",
  "minority_interests",
  "book_equity",
  "common_equity",
  "common_income",
  "property_equity",
  "ffo",
  "ffo_common",
  "shares_outstanding",
  "sales_to_capital",
];

function Financials({ c, byKey }: { c: CompanyView; byKey: Record<string, MetricDef> }) {
  const rows = FIN_ROWS.map((k) => ["fin_" + k, c.history["fin_" + k]] as const).filter(([, h]) => h?.length);
  if (!rows.length) {
    return (
      <div className="panel z">
        <h2>No filed financials yet</h2>
        <p className="sub">Run <code>vce ingest {c.ticker}</code> to read the last five 10-K filings.</p>
      </div>
    );
  }
  const periods = [...new Set(rows.flatMap(([, h]) => h.map((x) => x.period)))].sort();
  const ltm = new Set(rows.flatMap(([, h]) => h.filter((x) => x.source === LTM_SOURCE).map((x) => x.period)));
  const cell = (k: string, v: Value | undefined) => {
    if (!v || v.value == null) return "–";
    const d = byKey[k];
    if (d?.unit === "amount") return money(v.value / 1e6, v.unit ?? "USD");
    if (d?.unit === "count") return `${(v.value / 1e6).toLocaleString("en-US", { maximumFractionDigits: 0 })}m`;
    return d ? fmt(d, v.value) : String(v.value);
  };
  return (
    <div className="panel">
      <h2>Five years from 10-K filings, and the last twelve months</h2>
      <p className="sub">The figures the valuation starts from. An LTM column, when a 10-Q is newer than the last 10-K, adds its year to date and takes off the same months a year earlier. Hover a value for the XBRL tag it comes from.</p>
      <div className="scroll">
        <table className="fin">
          <thead>
            <tr>
              <th scope="col" />
              {periods.map((p) => (
                <th scope="col" key={p}>
                  {periodLabel(p, ltm.has(p))}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([k, h]) => (
              <tr key={k}>
                <th scope="row">{byKey[k]?.label ?? k}</th>
                {periods.map((p) => {
                  const v = h.find((x) => x.period === p);
                  return (
                    <td key={p} className="num" title={v?.detail ?? undefined}>
                      {cell(k, v)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Peers({ c, defs }: { c: CompanyView; defs: MetricDef[] }) {
  const { rules } = useShell();
  const leaf = c.placements[0]?.link_id;
  const link = useData(leaf ? `link:${leaf}:${rulesQuery(rules)}` : null, () => api.link(leaf!, rules));
  if (!leaf) return <div className="panel z">Not placed in a value chain segment.</div>;
  if (!link.data) return <div className="panel z skeleton tall" />;
  const sector = own(c);
  const want = sector ? [...sector, ...sectorMultiples(sector)] : ["revenue_growth", "gross_margin", "operating_margin", "roic", "ev_revenue", "ev_ebitda", "pe"];
  const cols = want.map((k) => defs.find((d) => d.key === k)).filter((d): d is MetricDef => !!d && link.data!.companies.some((x) => x.metrics[d.key]));
  const cos = link.data.companies.slice().sort((a, b) => (b.revenue_usd ?? 0) - (a.revenue_usd ?? 0));
  return (
    <div className="panel">
      <h2>Peers in {link.data.name}</h2>
      <p className="sub">Company-wide figures, largest first. Open any company to value it.</p>
      <div className="scroll">
        <table className="stack">
          <thead>
            <tr>
              <th scope="col">Company</th>
              <th scope="col">Revenue</th>
              {cols.map((d) => (
                <th scope="col" key={d.key}>
                  {d.short}
                </th>
              ))}
              <th scope="col" />
            </tr>
          </thead>
          <tbody>
            {cos.map((x) => (
              <tr key={x.ticker} className={x.ticker === c.ticker ? "me" : ""}>
                <td>
                  <Link to={companyUrl(x.ticker)}>{x.name}</Link> <span className="muted">{x.ticker}</span>
                </td>
                <td className="num">{usd(x.revenue_usd)}</td>
                {cols.map((d) => (
                  <MetricCell key={d.key} def={d} v={x.metrics[d.key]} />
                ))}
                <td>
                  <Link to={companyUrl(x.ticker, "valuation")}>Value it</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
