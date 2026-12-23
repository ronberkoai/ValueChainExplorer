// Where revenue comes from: the Geography page of a chain (/chain/:chainId/geography?region=&link=&level=), the strip on a segment's
// panel and the Geography tab of a company page. The maths is in geography.ts, the figures in backend exposure.py.
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type CompanyGeography, type CompanyView, type GeoItem, type Model } from "./api";
import { companyUrl } from "./Company";
import { modelFor, modelIndex } from "./Explorer";
import { chainNoun, fiscalYear, pct, usd } from "./format";
import { companyRows, DEFAULT_REGION, exposure, geographyUrl, high, low, regionRows, shareOf, shareText, THIN, type Geography } from "./geography";
import { chainUrl, usePageLabel, useShell } from "./shell";
import { leavesOf, shockUrl } from "./shock";
import { useData } from "./useData";

const points = (v: number | null) => (v == null ? "–" : `${Math.abs(v) < 0.0005 ? "" : v > 0 ? "+" : "−"}${(Math.abs(v) * 100).toFixed(1)} pts`);

/** Solid up to what is certain, pale up to what is possible. */
function RangeBar({ lo, hi, top = 1 }: { lo: number; hi: number; top?: number }) {
  return (
    <span className="geobar" aria-hidden="true">
      <i style={{ width: `${Math.min(100, (lo / top) * 100)}%` }} />
      {hi - lo > 0.004 && <i className="may" style={{ width: `${Math.min(100 - (lo / top) * 100, ((hi - lo) / top) * 100)}%` }} />}
    </span>
  );
}

export default function GeographyPage() {
  const { chainId = "ai" } = useParams();
  const { rules } = useShell();
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const data = useData(`geography:${chainId}`, () => api.geography(chainId));
  const m = modelFor(chainId, model.data, model.stale as Model | undefined);
  const g = modelFor(chainId, data.data, data.stale as Geography | undefined);
  const err = model.error || data.error;
  if (err)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load revenue by region</h2>
          <p className="sub">{err}</p>
        </div>
      </div>
    );
  if (!m || !g) return <section className="band"><div className="panel skeleton tall" /></section>;
  if (!g.companies.some((c) => c.views))
    return (
      <section className="band">
        <div className="panel">
          <h2>No revenue by region yet</h2>
          <p className="sub">
            {g.read ? "None of this chain's companies breaks its revenue down by place." : <>Run <code>vce geography</code> to read it from the companies' annual reports.</>}
          </p>
        </div>
      </section>
    );
  return <Regions key={chainId} m={m} g={g} />;
}

function Regions({ m, g }: { m: Model; g: Geography }) {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { setLevelControl } = useShell();
  const ix = useMemo(() => modelIndex(m), [m]);
  const leaves = useMemo(() => leavesOf(m.links), [m]);
  const region = g.views.find((v) => v.id === params.get("region")) ?? g.views.find((v) => v.id === DEFAULT_REGION)!;
  const view = g.views.indexOf(region);
  const asked = params.get("link");
  const link = asked && ix.byId.has(asked) ? asked : null;
  const level = (link && ix.byId.get(link)!.level) || Number(params.get("level")) || 2;
  const go = (q: Parameters<typeof geographyUrl>[1]) => navigate(geographyUrl(m.id, { region: region.id, link, level, ...q }));
  const key = params.toString();
  useEffect(() => {
    setLevelControl({
      level,
      onLevel: (t) => {
        let l = link ? ix.byId.get(link) : undefined;
        while (l && l.level > t && l.parent_id) l = ix.byId.get(l.parent_id);
        while (l && l.level < t) l = ix.kids(l.id)[0];
        go({ link: l?.id ?? null, level: t });
      },
    });
    return () => setLevelControl(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ix]);
  usePageLabel(`${m.name}: ${region.name}`);

  const every = useMemo(() => m.links.filter((l) => l.level === 1).flatMap((l) => leaves(l.id)), [m, leaves]);
  const rows = useMemo(() => regionRows(g, m.links, level, leaves, view), [g, m, level, leaves, view]);
  const all = useMemo(() => exposure(g, every, view), [g, every, view]);
  const lead = rows.find((r) => r.covered >= THIN && r.low > 0);
  const top = Math.max(...rows.map((r) => r.high), 0.05);
  const sel = rows.find((r) => r.id === link) ?? (link ? null : lead);
  const missing = m.links.filter((l) => l.level === level).length - rows.length;
  return (
    <section className="band">
      <div className="head">
        <h1>
          {shareText(all.low, all.high)} of the {chainNoun(m.name)}'s revenue comes from {region.name}
        </h1>
        <p>
          {lead && `Most exposed: ${lead.name}, ${shareText(lead.low, lead.high)}. `}
          {all.known} of {all.companies} companies, with {pct(all.covered)} of the revenue, say in their annual reports where they sell.
        </p>
      </div>
      <div className="georeg" role="group" aria-label="Region">
        {g.views.map((v) => (
          <button key={v.id} className="pill" aria-pressed={v === region} onClick={() => go({ region: v.id })}>
            {v.name}
          </button>
        ))}
      </div>
      <div className="netcols">
        <div className="panel">
          <h2>Segments by share of revenue from {region.name}</h2>
          <div className="tw">
            <table className="geotable">
              <thead>
                <tr>
                  <th>Segment</th>
                  <th className="bar" aria-hidden="true" />
                  <th>Share</th>
                  <th title="At least this much a year, from the companies that break it down">Sales there</th>
                  <th title="Change in a year, among companies that break the region out in both years; whole companies">Year change</th>
                  <th title="Part of the segment's revenue whose companies say where they sell">Covered</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={`${r.id === sel?.id ? "foc" : ""}${r.covered < THIN ? " part" : ""}`} tabIndex={0} onClick={() => go({ link: r.id })} onKeyDown={(e) => e.key === "Enter" && go({ link: r.id })}>
                    <td className="pfname"><i className="dot8" style={{ background: ix.color(r.id) }} /> {r.name}</td>
                    <td className="bar"><RangeBar lo={r.low} hi={r.high} top={top} /></td>
                    <td>{shareText(r.low, r.high)}</td>
                    <td>{r.usd >= 1e6 ? usd(r.usd) : "–"}</td>
                    <td>{points(r.change)}</td>
                    <td>{pct(r.covered)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mlegend">
            <span><i className="sw geosure" />reported there</span>
            <span><i className="sw geomay" />possible: inside a wider region the company reports</span>
          </div>
          <p className="note">
            Grey rows rest on under {pct(THIN)} of the segment's revenue.
            {missing > 0 && ` ${missing} ${missing === 1 ? "segment has" : "segments have"} no company with a breakdown.`} A company's split is that of its last fiscal
            year, applied to every segment it is in unless the report crosses the two.
          </p>
        </div>
        <aside className="panel z netside">
          {sel ? (
            <Segment id={sel.id} name={sel.name} m={m} g={g} view={view} leaves={leaves(sel.id)} />
          ) : (
            <>
              <h2>{link ? ix.byId.get(link)!.name : "No segment"}</h2>
              <p className="sub">None of its companies breaks its revenue down by place.</p>
            </>
          )}
        </aside>
      </div>
      <Companies g={g} view={view} leaves={every} name={region.name} />
      <details className="subs">
        <summary>What these figures are</summary>
        <p className="note">
          Companies must report revenue from their home country, from abroad, and from single countries that are material to them. Each chooses its own regions, and whether a sale counts where the
          customer is based, where it is billed or where the goods go. Chips billed in Taiwan or Hong Kong often end up elsewhere. A region no report names is shown as a range: a company
          that reports "Asia 30%" has between 0% and 30% in China. China includes Hong Kong and Macau, and Taiwan where a report only gives Greater China.
        </p>
      </details>
    </section>
  );
}

const MAIN = ["us", "canada", "latam", "emea", "china", "taiwan", "japan", "korea", "india", "asia"];

function Mix({ g, leaves, only = MAIN, chainId, linkId }: { g: Geography; leaves: string[]; only?: string[]; chainId: string; linkId: string }) {
  const rows = only
    .map((id) => g.views.findIndex((v) => v.id === id))
    .filter((i) => i >= 0)
    .map((i) => ({ v: g.views[i], e: exposure(g, leaves, i) }))
    .filter((r) => r.e.high >= 0.005);
  return (
    <ul className="geomix">
      {rows.map(({ v, e }) => (
        <li key={v.id}>
          <Link to={geographyUrl(chainId, { region: v.id, link: linkId })}>{v.name}</Link>
          <RangeBar lo={e.low} hi={e.high} />
          <span className="num">{shareText(e.low, e.high)}</span>
        </li>
      ))}
    </ul>
  );
}

function Segment({ id, name, m, g, view, leaves }: { id: string; name: string; m: Model; g: Geography; view: number; leaves: string[] }) {
  const region = g.views[view];
  const cos = companyRows(g, leaves, view, "usd").slice(0, 8);
  return (
    <>
      <h2>{name}</h2>
      <h3>Where it sells</h3>
      <Mix g={g} leaves={leaves} chainId={m.id} linkId={id} />
      <p className="note">Asia-Pacific includes the Asian countries above it.</p>
      <h3>Most sales in {region.name}</h3>
      {cos.length ? (
        <ul className="sk-why">
          {cos.map((r) => (
            <li key={r.c.ticker}>
              <span>
                <Link to={companyUrl(r.c.ticker, "geography")} title={r.c.name}>{r.c.ticker}</Link>
                <small>{r.low > 0 ? `${usd(r.low)}${r.high > r.low * 1.01 ? " or more" : ""}` : "Not broken out"}</small>
              </span>
              <span className="num">{shareText(r.low / r.revenue, r.high / r.revenue)}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="sub">No company reports sales there.</p>
      )}
      <div className="golinks">
        <Link className="cta" to={shockUrl(m.id, { picked: { events: [{ id: "region", size: -0.25, region: region.id }], own: [] }, link: id })}>
          Test a 25% drop there
        </Link>
        <Link to={chainUrl(m.id, { link: id })}>Open the segment</Link>
      </div>
    </>
  );
}

function Companies({ g, view, leaves, name }: { g: Geography; view: number; leaves: string[]; name: string }) {
  const [by, setBy] = useState<"usd" | "share">("share");
  const [all, setAll] = useState(false);
  const rows = useMemo(() => companyRows(g, leaves, view, by).filter((r) => r.low > 0 && (by === "usd" || r.revenue >= 1e9)), [g, view, leaves, by]);
  const top = Math.max(...rows.map((r) => r.high / r.revenue), 0.05);
  if (!rows.length) return null;
  return (
    <>
      <div className="sk-bar">
        <h2>Companies most exposed to {name}</h2>
        <div className="seg" role="group" aria-label="Rank by">
          <button aria-pressed={by === "share"} title="Companies above $1B of revenue in this chain" onClick={() => setBy("share")}>For their size</button>
          <button aria-pressed={by === "usd"} onClick={() => setBy("usd")}>In dollars</button>
        </div>
      </div>
      <div className="panel">
        <div className="tw">
          <table className="geotable">
            <thead><tr><th>Company</th><th className="bar" aria-hidden="true" /><th>Share</th><th>Sales there</th><th>Fiscal year</th></tr></thead>
            <tbody>
              {rows.slice(0, all ? 200 : 20).map((r) => (
                <tr key={r.c.ticker}>
                  <td><Link to={companyUrl(r.c.ticker, "geography")}><span className="t">{r.c.ticker}</span></Link><span className="nm">{r.c.name}</span></td>
                  <td className="bar"><RangeBar lo={r.low / r.revenue} hi={r.high / r.revenue} top={top} /></td>
                  <td>{shareText(r.low / r.revenue, r.high / r.revenue)}</td>
                  <td>{usd(r.low)}</td>
                  <td>{fiscalYear(r.c.period)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {rows.length > 20 && <button className="lnk2" onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show ${Math.min(rows.length, 200)}`}</button>}
      </div>
    </>
  );
}

/** On a segment's panel: its main regions in one glance. Nothing without data. */
export function GeoStrip({ chainId, linkId, links }: { chainId: string; linkId: string; links: Model["links"] }) {
  const data = useData(`geography:${chainId}`, () => api.geography(chainId));
  const g = modelFor(chainId, data.data, data.stale as Geography | undefined);
  const leaves = useMemo(() => leavesOf(links)(linkId), [links, linkId]);
  if (!g) return null;
  const e = exposure(g, leaves, 0);
  if (!e.known) return null;
  return (
    <div className="geostrip">
      <h3>Where it sells</h3>
      <Mix g={g} leaves={leaves} only={["us", "emea", "china", "asia"]} chainId={chainId} linkId={linkId} />
      <p className="note">
        From annual reports covering {pct(e.covered)} of its revenue. Asia-Pacific includes China. <Link to={geographyUrl(chainId, { link: linkId })}>All regions</Link>
      </p>
    </div>
  );
}

// ---- company tab

const AREA: Record<GeoItem["area"], string> = {
  us: "United States", north_america: "Americas, US not separate", americas: "Rest of the Americas", emea: "Europe, Middle East and Africa", china: "China", asia: "Rest of Asia-Pacific",
  abroad: "Abroad, not broken down", open: "Not broken down",
};

/** The sentence that sums up where a company sells. */
export function geoHeadline(name: string, g: CompanyGeography): string {
  const now = g.years[0];
  if (!now) return `${name}'s annual report has no breakdown of revenue by place that adds up.`;
  const top = [...now.items].filter((i) => i.area !== "open" && i.area !== "abroad").sort((a, b) => b.share - a.share)[0];
  if (g.basis === "stated") return `${name}'s report says that all of its revenue is from the United States.`;
  if (!top) return `${name}'s report doesn't name any single place.`;
  const china = now.views[g.views.findIndex((v) => v.id === "china")];
  const second = top.area === "china" || china == null || high(china) < 0.005 ? "" : ` China: ${shareOf(china)}.`;
  return `Largest market: ${top.label}, ${pct(top.share)} of revenue.${second}`;
}

export function GeographyTab({ c }: { c: CompanyView }) {
  const g = c.geography;
  if (!g)
    return (
      <div className="panel">
        <h2>No revenue by region yet</h2>
        <p className="sub">
          Run <code>vce geography {c.ticker}</code> to read it from the latest annual report.
        </p>
      </div>
    );
  const source = (
    <a className="lnk2" href={g.filing.url} target="_blank" rel="noreferrer">
      {g.filing.form}, {fiscalYear(g.filing.period)}
    </a>
  );
  const now = g.years[0];
  if (!now)
    return (
      <div className="panel">
        <h2>Where {c.name} sells</h2>
        <p className="sub">{geoHeadline(c.name, g)} {source}</p>
        <p className="note">Companies with one market often say so only in the text, and others give percentages in prose that carry no tag.</p>
      </div>
    );
  const top = Math.max(...now.items.map((i) => i.share));
  const labels = new Set(now.items.map((i) => i.label));
  const earlier = g.years.slice(1).filter((y) => y.items.some((i) => labels.has(i.label)));
  const chain = c.placements.find((p) => p.chain_id === "market") ?? c.placements[0];
  const cols = ["us", "emea", "asia", "china"].map((id) => g.views.findIndex((v) => v.id === id)).filter((i) => i >= 0);
  const regions = g.views.map((v, i) => ({ v, s: now.views[i] }));
  const open = regions.filter((r) => low(r.s) < 0.0005 && high(r.s) >= 0.005);
  return (
    <div className="geotab">
      <div className="panel">
        <h2>Where {c.name} sells</h2>
        <p className="sub">{geoHeadline(c.name, g)} {source}</p>
        {g.quote && <blockquote className="geoquote">{g.quote}</blockquote>}
        <div className="scroll">
          <table className="geotable">
            <thead>
              <tr>
                <th scope="col">As the report names it</th>
                <th className="bar" aria-hidden="true" />
                <th scope="col">{fiscalYear(now.period)}</th>
                {earlier.map((y) => <th scope="col" key={y.period}>{fiscalYear(y.period)}</th>)}
                <th scope="col" className="geoarea">Counted in</th>
              </tr>
            </thead>
            <tbody>
              {now.items.map((i) => (
                <tr key={i.label}>
                  <td className="pfname">{i.label}</td>
                  <td className="bar"><RangeBar lo={i.share} hi={i.share} top={top} /></td>
                  <td>{shareText(i.share)}</td>
                  {earlier.map((y) => {
                    const was = y.items.find((x) => x.label === i.label);
                    return <td key={y.period}>{was ? shareText(was.share) : "–"}</td>;
                  })}
                  <td className="geoarea muted">{AREA[i.area]}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="note">
          {g.basis_text}. The company decides whether a sale counts where the customer is based, billed or supplied.
          {earlier.length > 0 && " A dash means the report doesn't list that place for the year."}
        </p>
      </div>
      <div className="panel">
        <h2>By region</h2>
        <ul className="geomix wide">
          {regions.filter((r) => low(r.s) >= 0.0005).map(({ v, s }) => (
            <li key={v.id}>
              {chain ? <Link to={geographyUrl(chain.chain_id, { region: v.id, link: chain.path.find((x) => x.level === 2)?.id ?? chain.link_id })}>{v.name}</Link> : <span>{v.name}</span>}
              <RangeBar lo={low(s)} hi={high(s)} />
              <span className="num">{shareOf(s)}</span>
            </li>
          ))}
        </ul>
        <p className="note">
          {open.length > 0 && `Not broken out: ${open.map((r) => `${r.v.name} (${shareOf(r.s)})`).join(", ")}. `}
          A range means that the report only gives part of the region, or something wider that includes it. Regions overlap: Asia-Pacific includes China.
        </p>
      </div>
      {g.parts.length > 0 && (
        <div className="panel">
          <h2>By segment and region</h2>
          <div className="scroll">
            <table>
              <thead><tr><th scope="col">Segment or product</th>{cols.map((i) => <th scope="col" key={i}>{g.views[i].name}</th>)}</tr></thead>
              <tbody>
                {g.parts.map((p) => (
                  <tr key={p.label}><td className="pfname">{p.label}</td>{cols.map((i) => <td key={i}>{shareOf(p.views[i])}</td>)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
