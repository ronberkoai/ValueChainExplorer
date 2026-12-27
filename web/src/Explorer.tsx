// Chain view: segments of every pillar at one resolution, the selected segment, and the focus company.
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import {
  api,
  rulesQuery,
  type CompanyView,
  type LinkView,
  type MetricDef,
  type Model,
  type ModelLink,
  type SubSegment,
} from "./api";
import { companyUrl } from "./Company";
import { aggNote, AvgPicker, Bar, MetricCell, ShareValue, Spark } from "./components";
import { aggValue, AVGS, axisPos, delta, fmt, isOutlier, multipleAxis, periodLabel, PILLAR_COLORS, pct, premium, reportedSplit, usd } from "./format";
import { chainUrl, useShell, usePageLabel } from "./shell";
import FlowStrip from "./FlowStrip";
import History from "./History";
import { MacroStrip } from "./Macro";
import { GeoStrip } from "./Geography";
import { geographyUrl } from "./geography";
import { profitUrl } from "./profit";
import { shockUrl } from "./shock";
import Scatter from "./Scatter";
import Follow from "./Follow";
import { compareUrl, sectorKeys, segmentKeys, segmentMultiples } from "./screen";
import { OWN } from "./static";
import { useData } from "./useData";

export const CORE_METRICS = ["gross_margin", "operating_margin", "capex_pct_revenue", "owc_pct_revenue"];
const COMMON = [...CORE_METRICS, "revenue_growth"];

/** Model helpers shared by the chain view, map and tree. */
export function modelIndex(m: Model) {
  const byId = new Map(m.links.map((l) => [l.id, l]));
  const pillars = m.links.filter((l) => l.level === 1);
  /** The top-level segment above `id`, or undefined when `id` isn't in this chain (a link from another chain's URL). */
  const pillarOf = (id: string): ModelLink | undefined => {
    let l = byId.get(id);
    while (l?.parent_id) l = byId.get(l.parent_id);
    return l;
  };
  const kids = (id: string) => m.links.filter((l) => l.parent_id === id);
  const color = (id: string) => PILLAR_COLORS[Math.max(0, pillars.indexOf(pillarOf(id)!)) % PILLAR_COLORS.length];
  return { byId, pillars, pillarOf, kids, color };
}

/** The model to draw for `chainId`: the loaded one, or while it loads the previous one only if it is the same chain.
 *  Another chain's model would let the view fill the URL with that chain's segments and then crash on them. */
export function modelFor<T extends { id: string }>(chainId: string, data: T | undefined, stale: T | undefined) {
  return data ?? (stale?.id === chainId ? stale : undefined);
}

export default function Explorer() {
  const { chainId = "ai" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { rules, setLevelControl } = useShell();
  const rq = rulesQuery(rules);
  const co = params.get("co")?.toUpperCase() || null;
  const linkId = params.get("link");
  const levelParam = Number(params.get("level")) || undefined;

  const defs = useData("metrics", api.metrics);
  const model = useData(`model:${chainId}:${rq}`, () => api.model(chainId, rules));
  const link = useData(linkId ? `link:${linkId}:${rq}` : null, () => api.link(linkId!, rules));
  const company = useData(co ? `co:${co}:${rq}` : null, () => api.company(co!, rules));
  const m = modelFor(chainId, model.data, model.stale as Model | undefined);
  const ix = useMemo(() => (m ? modelIndex(m) : null), [m]);
  const lvAny = link.data ?? (link.stale as LinkView | undefined);
  const lv = lvAny && ix?.byId.has(lvAny.id) ? lvAny : undefined;
  const level = (linkId && ix?.byId.get(linkId)?.level) || levelParam || 2;

  const go = (p: { link?: string | null; co?: string | null }, replace = false) =>
    navigate(chainUrl(chainId, { link: p.link === undefined ? linkId : p.link, co: p.co === undefined ? co : p.co }), { replace });

  /** The segment at `target` level that best matches the current one (and holds the focus company). */
  const relevel = (target: number): string | undefined => {
    if (!ix) return;
    const top = company.data?.placements.find((p) => p.chain_id === chainId);
    const fromCo = top?.path.find((x) => x.level === target)?.id;
    const cur = linkId ? ix.byId.get(linkId) : undefined;
    if (!cur) return fromCo ?? m!.links.find((l) => l.level === target)?.id;
    if (target < cur.level) {
      let l = cur;
      while (l.level > target && l.parent_id) l = ix.byId.get(l.parent_id)!;
      return l.id;
    }
    // finer: stay under the current segment, on the focus company's branch when it is there
    const inside = top?.path.some((x) => x.id === cur.id) ? fromCo : undefined;
    if (inside) return inside;
    let l = cur;
    while (l.level < target && ix.kids(l.id).length) l = ix.kids(l.id)[0];
    return l.id;
  };

  useEffect(() => {
    setLevelControl({ level, onLevel: (t) => go({ link: relevel(t) }) });
    return () => setLevelControl(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, linkId, co, ix, company.data]);

  // Fill in what the URL leaves out without adding a history entry: the segment holding the focus
  // company at this level, or the focus company of a segment (its top core company by operating margin).
  useEffect(() => {
    if (!ix) return;
    if (linkId && model.data && !ix.byId.has(linkId)) {
      go({ link: null }, true); // a segment from another chain (old link or bookmark): start at this chain's first
      return;
    }
    if (!linkId) {
      if (co && !company.data && !company.error) return;
      const place = company.data?.placements.find((p) => p.chain_id === chainId);
      const id = place?.path.find((x) => x.level === level)?.id ?? m!.links.find((l) => l.level === level)?.id;
      if (id) go({ link: id }, true);
      return;
    }
    if (link.data && link.data.id === linkId && (!co || !link.data.companies.some((c) => c.ticker === co))) {
      const best = pickDefault(link.data);
      if (best !== co) go({ co: best ?? null }, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ix, link.data, company.data, company.error, linkId, co]);

  // Keyboard: Esc goes up a level, left/right arrows move along the chain
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (el instanceof HTMLInputElement || el.closest?.("[role=dialog]") || e.metaKey || e.ctrlKey || e.altKey) return;
      if (!ix || !linkId) return;
      const cur = ix.byId.get(linkId);
      if (!cur) return;
      if (e.key === "Escape" && cur.parent_id) go({ link: cur.parent_id });
      else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        const row = m!.links.filter((l) => l.level === cur.level);
        const next = row[row.indexOf(cur) + (e.key === "ArrowLeft" ? -1 : 1)];
        if (next) go({ link: next.id });
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ix, linkId, co]);

  usePageLabel(lv && lv.id === linkId ? (co ? `${lv.name} · ${co}` : lv.name) : null);

  const err = defs.error || model.error || link.error;
  if (err)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load this page</h2>
          <p className="sub">{err}. Check that the API is running (vce serve) and the chain is loaded (vce load).</p>
        </div>
      </div>
    );
  const byKey = new Map((defs.data ?? []).map((d) => [d.key, d]));
  const pick = (keys: string[]) => keys.map((k) => byKey.get(k)).filter((d): d is MetricDef => !!d);
  const rail = (l: ModelLink) => pick(segmentKeys(l.metrics)?.slice(0, 4) ?? CORE_METRICS);
  // a segment of banks, insurers or property companies shows their figures in place of margins and capital needs
  const own = lv && sectorKeys((k) => lv.companies.filter((c) => c.metrics[k]?.value != null).length);
  const figures = lv ? pick([...new Set([...(own ?? COMMON), ...lv.metric_set])]) : [];
  const sample = m?.links.some((l) => Object.values(l.metrics).some((a) => a.mode === "median" && a.sample));

  return (
    <>
      <section className="band">
        <div className="head">
          <h1>{(lv && ix?.pillarOf(lv.id)?.name) ?? m?.name ?? " "}</h1>
          {m && (
            <p>
              {m.name} {"·"} {m.links.filter((l) => l.level === level).length} segments at this resolution
              <span className="keys"> {"·"} ← → to move, Esc to zoom out</span>
            </p>
          )}
        </div>
        {m && ix && defs.data ? (
          <Rail m={m} ix={ix} level={level} defs={rail} selected={linkId} co={co} company={company.data} onSelect={(id) => go({ link: id })} />
        ) : (
          <div className="rail skeleton" />
        )}
        {m && ix && defs.data && linkId && ix.byId.has(linkId) && (
          <FlowStrip m={m} defs={defs.data} center={linkId} onCenter={(id) => go({ link: id })} />
        )}
      </section>
      <section className="band tight">
        <div className="cols">
          {lv && defs.data && ix ? (
            <SegmentPanel
              link={lv}
              links={model.data?.links}
              defs={figures}
              lead={own ? own[1] : undefined}
              color={ix.color(lv.id)}
              co={co}
              onCompany={(t) => go({ co: t })}
              onLink={(id) => go({ link: id })}
            />
          ) : (
            <div className="panel skeleton tall" />
          )}
          {company.data && lv && defs.data && ix ? (
            <CompanyPanel
              company={company.data}
              link={lv}
              defs={figures}
              multiples={pick(segmentMultiples(own))}
              chainId={chainId}
              color={(id) => ix.color(id)}
              onPlacement={(leaf) => {
                // open the placement at the current resolution
                const path = company.data!.placements.find((p) => p.link_id === leaf)?.path ?? [];
                go({ link: path.find((x) => x.level === level)?.id ?? leaf });
              }}
            />
          ) : (
            <div className="panel z skeleton tall" />
          )}
        </div>
        {sample && (
          <p className="note warn">
            Some figures are bundled sample values (rough approximations, not from filings). Run <code>vce ingest</code> with
            your SEC User-Agent to replace them with figures from 10-K, 20-F and 40-F filings.
          </p>
        )}
      </section>
    </>
  );
}

function pickDefault(l: LinkView): string | undefined {
  const score = (c: LinkView["companies"][number]) =>
    (c.core ? 1000 : 0) + (c.metrics.operating_margin?.value ?? c.metrics.roe?.value ?? -100);
  return l.companies.slice().sort((a, b) => score(b) - score(a))[0]?.ticker;
}

function Rail(p: {
  m: Model;
  ix: ReturnType<typeof modelIndex>;
  level: number;
  defs: (l: ModelLink) => MetricDef[];
  selected: string | null;
  co: string | null;
  company?: CompanyView;
  onSelect: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector(".lc.sel")?.scrollIntoView({ block: "nearest", inline: "center", behavior: "smooth" });
  }, [p.selected, p.level]);
  const { avg } = useShell();
  const held = new Set(p.company?.placements.flatMap((pl) => pl.path.map((x) => x.id)) ?? []);
  return (
    <div className="rail" ref={ref} key={p.level}>
      {p.ix.pillars.map((pp) => {
        const nodes = p.m.links.filter((l) => l.level === p.level && p.ix.pillarOf(l.id)?.id === pp.id);
        return (
          <div className="grp" key={pp.id}>
            {p.level > 1 && (
              <span className="gl">
                <i style={{ background: p.ix.color(pp.id) }} />
                {pp.name}
              </span>
            )}
            {nodes.map((l, i) => (
              <div className="link" key={l.id} style={{ animationDelay: `${i * 25}ms` }}>
                <button className={`lc${l.id === p.selected ? " sel" : ""}`} onClick={() => p.onSelect(l.id)} title={l.description}>
                  {p.co && held.has(l.id) && <span className="pin">{p.co}</span>}
                  <div className="k">
                    <span style={{ color: p.ix.color(l.id) }} aria-hidden="true">
                      {"●"}
                    </span>
                    <span>
                      {l.company_count} cos{l.pool_usd > 0 ? ` · ${usd(l.pool_usd)}` : ""}
                    </span>
                  </div>
                  <h3>{l.name}</h3>
                  {p.defs(l).every((d) => aggValue(l.metrics[d.key], avg) == null) ? (
                    <div className="qualnote">
                      {l.company_count
                        ? `${l.company_count} listed ${l.company_count > 1 ? "companies" : "company"}, too few for a median`
                        : "No listed pure play. Qualitative only"}
                    </div>
                  ) : (
                    p.defs(l).map((d) => {
                      const v = aggValue(l.metrics[d.key], avg);
                      return (
                        <div className="mrow" key={d.key}>
                          <span>{d.short}</span>
                          {v != null ? <Bar def={d} v={v} /> : <i />}
                          <span className="num">{fmt(d, v)}</span>
                        </div>
                      );
                    })
                  )}
                </button>
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

function SegmentPanel(p: {
  link: LinkView;
  /** every segment of its chain, for the roll-up by region */
  links?: ModelLink[];
  defs: MetricDef[];
  /** the figure the history opens on, when it isn't the operating margin */
  lead?: string;
  color: string;
  co: string | null;
  onCompany: (t: string) => void;
  onLink: (id: string) => void;
}) {
  const l = p.link;
  const { avg, setAvg } = useShell();
  const [sortKey, setSortKey] = useState("segment_revenue_usd");
  const [coreOnly, setCoreOnly] = useState(false);
  const def = p.defs.find((d) => d.key === sortKey);
  const sortVal = (c: LinkView["companies"][number]) =>
    sortKey === "segment_revenue_usd" ? (c.segment_revenue_usd ?? -1) : sortKey === "share" ? c.share : (c.metrics[sortKey]?.value ?? -Infinity);
  const cos = l.companies.filter((c) => !coreOnly || c.core).sort((a, b) => sortVal(b) - sortVal(a));
  const th = (key: string, label: string, title: string) => (
    <th key={key} aria-sort={key === sortKey ? "descending" : undefined}>
      <button className={`th${key === sortKey ? " on" : ""}`} onClick={() => setSortKey(key)} title={title}>
        {label}
      </button>
    </th>
  );
  const parent = l.path.length > 1 ? l.path[l.path.length - 2] : null;
  return (
    <div className="panel">
      <div className="eyebrow">
        {l.path.slice(0, -1).map((x) => (
          <button key={x.id} className="up" onClick={() => p.onLink(x.id)}>
            {x.name} ›
          </button>
        ))}
        {l.added && <span className="badge" title="Not in the source atlas; added to place listed companies">added segment</span>}
      </div>
      <h2>
        <span className="dot" style={{ background: p.color }} aria-hidden="true" />
        {l.name} <Follow kind="segment" id={l.id} />
      </h2>
      <p className="desc">{l.description}</p>
      {l.drivers.length > 0 && (
        <div className="chips" aria-label="Demand drivers">
          {l.drivers.map((d) => (
            <span key={d} className="chip drv">
              {d}
            </span>
          ))}
        </div>
      )}
      <div className="avg-row">
        <span className="muted">Segment figures as</span>
        <AvgPicker avg={avg} onAvg={setAvg} compact />
        <Link className="chip" to={compareUrl([{ kind: "segment", id: l.id }])}>
          Compare segment
        </Link>
        <Link className="chip" to={`/screener?in=${encodeURIComponent(l.id)}`}>
          Screen its companies
        </Link>
        <Link className="chip" to={`/scenarios?in=${encodeURIComponent(l.id)}`}>
          Value under scenarios
        </Link>
        <Link className="chip" to={profitUrl(l.chain.id, { link: l.id })}>
          Profit pool
        </Link>
        <Link className="chip" to={geographyUrl(l.chain.id, { link: l.id })}>
          Regions
        </Link>
        <Link className="chip" to={shockUrl(l.chain.id, { link: l.id })}>
          Shocks
        </Link>
      </div>
      <MacroStrip sectorId={l.path[0]?.id ?? l.id} />
      <div className="kpis">
        <div className="kpi" title="Sum of each company's revenue in this segment (revenue × share), in US dollars">
          <div className="l">Revenue pool</div>
          <div className="fig-n">{l.pool_usd > 0 ? usd(l.pool_usd) : "–"}</div>
          <div className="r">
            {l.company_count} listed {l.company_count === 1 ? "company" : "companies"} {"·"} {l.core_count} core ({l.pure_count} pure
            play)
            {l.pool_usd > 0 && l.pool_estimated_usd ? (
              <span title="Part of the pool that rests on estimated revenue shares rather than reported segment revenue">
                {" · "}
                {pct(l.pool_estimated_usd / l.pool_usd)} from estimated shares
              </span>
            ) : null}
          </div>
        </div>
        {p.defs.map((d) => {
          const a = l.metrics[d.key];
          return (
            <div className={`kpi${aggValue(a, avg) == null ? " q" : ""}`} key={d.key} title={d.description}>
              <div className="l">{d.label}</div>
              <div className="fig-n">{fmt(d, aggValue(a, avg))}</div>
              <div className="r">{aggNote(a, d, l.company_count, avg)}</div>
            </div>
          );
        })}
      </div>
      {p.links && <GeoStrip chainId={l.chain.id} linkId={l.id} links={p.links} />}
      <History key={p.lead ?? ""} linkId={l.id} defs={p.defs} defaultMetric={p.lead} />
      {l.others.length > 0 && (
        <p className="others">
          <b>Also leading, no SEC figures:</b> {l.others.join(", ")}
        </p>
      )}
      {l.companies.length > 0 && (
        <>
          <Scatter companies={l.companies} co={p.co} onCompany={p.onCompany} />
          <div className="tablebar">
            {!OWN ? (
              <span />
            ) : (
              <button className="chip" onClick={() => downloadCsv(l, p.defs)} title="Download this table as a CSV file">
                Download CSV
              </button>
            )}
            <label className="tog">
              <input type="checkbox" checked={coreOnly} onChange={(e) => setCoreOnly(e.target.checked)} /> Core companies only
            </label>
          </div>
          <div className="tw">
            <table>
              <thead>
                <tr>
                  <th>Company</th>
                  {th("share", "Share", "Share of the company's revenue from this segment: reported where the filing breaks it out, else estimated (est.)")}
                  {th("segment_revenue_usd", "Seg. revenue", "Company revenue in USD × its share in this segment")}
                  {p.defs.map((d) => th(d.key, d.short, `${d.label}. Sort by it`))}
                </tr>
              </thead>
              <tbody>
                {cos.map((c) => (
                  <tr key={c.ticker} className={c.ticker === p.co ? "foc" : c.core ? "" : "part"} tabIndex={0}
                    onClick={() => p.onCompany(c.ticker)} onKeyDown={(e) => e.key === "Enter" && p.onCompany(c.ticker)}>
                    <td>
                      <span className="t">{c.ticker}</span>
                      <span className="nm">{c.name}</span>
                      {c.stale && (
                        <span className="stale" title={`Latest filing is for ${periodLabel(c.period, c.ltm)}, more than 18 months ago`}>
                          {periodLabel(c.period, c.ltm)}
                        </span>
                      )}
                    </td>
                    <td>
                      <ShareValue e={c} />
                    </td>
                    <td title={c.fx_note ?? undefined}>{usd(c.segment_revenue_usd)}</td>
                    {p.defs.map((d) => (
                      <MetricCell key={d.key} def={d} v={c.metrics[d.key]} />
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            Sorted by {sortKey === "segment_revenue_usd" ? "segment revenue" : sortKey === "share" ? "share" : def?.label.toLowerCase()}.
            Grey rows are partial players; their figures cover the whole company. Dotted underline: outlier.
          </p>
        </>
      )}
      {(l.peers.length > 1 || l.children.length > 0) && (
        <div className="nav2">
          {l.children.length > 0 && (
            <div>
              <span className="muted">Zoom in:</span>
              {l.children.map((c) => (
                <button key={c.id} className="chip" onClick={() => p.onLink(c.id)}>
                  {c.name}
                </button>
              ))}
            </div>
          )}
          {l.peers.length > 1 && (
            <div>
              <span className="muted">{parent ? `Also in ${parent.name}:` : "Other pillars:"}</span>
              {l.peers
                .filter((x) => x.id !== l.id)
                .map((x) => (
                  <button key={x.id} className="chip" onClick={() => p.onLink(x.id)}>
                    {x.name}
                  </button>
                ))}
            </div>
          )}
        </div>
      )}
      {l.subsegments.length > 0 && (
        <details className="subs">
          <summary>
            {l.subsegment_count} sub-segments {"·"} descriptive, no figures
          </summary>
          <SubList items={l.subsegments} />
        </details>
      )}
    </div>
  );
}

/** The segment's company table as CSV: exposure, revenue and every metric with its fiscal year. */
export function segmentCsv(l: LinkView, defs: MetricDef[]): string {
  const q = (v: unknown) => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const head = ["ticker", "name", "share", "share_source", "exposure", "segment_revenue_usd", "revenue_usd", "fiscal_year_end",
    ...defs.map((d) => d.key)];
  const rows = l.companies.map((c) => [c.ticker, c.name, c.share, c.share_source ?? "estimate", c.pure ? "pure" : c.core ? "major" : "partial",
    c.segment_revenue_usd == null ? null : Math.round(c.segment_revenue_usd), c.revenue_usd == null ? null : Math.round(c.revenue_usd),
    c.period, ...defs.map((d) => c.metrics[d.key]?.value)]);
  return [head, ...rows].map((r) => r.map(q).join(",")).join("\n") + "\n";
}

function downloadCsv(l: LinkView, defs: MetricDef[]) {
  const url = URL.createObjectURL(new Blob([segmentCsv(l, defs)], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: `${l.id}.csv` });
  a.click();
  URL.revokeObjectURL(url);
}

function SubList({ items }: { items: SubSegment[] }) {
  return (
    <ul>
      {items.map((s) => (
        <li key={s.name}>
          <b>{s.name}</b>
          <span className="muted"> {s.description}</span>
          {s.children && s.children.length > 0 && <SubList items={s.children} />}
        </li>
      ))}
    </ul>
  );
}

/** Revenue by reported segment (or product line) from the company's latest annual filing. */
function ReportedRevenueList({ r }: { r: NonNullable<CompanyView["reported_revenue"]> }) {
  const split = reportedSplit(r.items);
  if (!split) return null;
  const top = Math.max(...split.items.map((i) => i.value));
  const overlap = split.items.reduce((a, i) => a + i.value, 0) > r.total * 1.02;
  return (
    <details className="reported">
      <summary>
        Reported revenue by {split.axis === "segment" ? "segment" : "product or service"}{" "}
        <span className="muted">
          {r.form}, fiscal year to {r.period}
        </span>
      </summary>
      <ul>
        {split.items.map((i) => (
          <li key={i.member} title={i.member}>
            <span className="rn">{i.label}</span>
            <span className="rb">
              <i style={{ width: `${Math.max(2, (i.value / top) * 100)}%` }} />
            </span>
            <span className="rv">{pct(i.value / r.total)}</span>
          </li>
        ))}
      </ul>
      <p className="note">
        {overlap ? "Some lines overlap: the filing reports both a group and its parts. " : ""}
        Shares of reported revenue{r.unit.toLowerCase().includes("usd") ? "" : ` (${r.unit.replace(/^U_/, "")})`}.{" "}
        <a href={r.url} target="_blank" rel="noreferrer">
          Open the filing
        </a>
      </p>
    </details>
  );
}

/** One figure of the focus company against its segment: value, distance from the segment's average, and both on a line.
 *  A `multiple` gets an axis that fits the segment and its distance in per cent (a premium or discount). */
function CompareRow({ def, c, link, compare, multiple }: { def: MetricDef; c: CompanyView; link: LinkView; compare: boolean; multiple?: boolean }) {
  const { avg } = useShell();
  const avgName = avg === "median" ? "median" : AVGS.find((o) => o.id === avg)!.label.toLowerCase();
  const v = c.metrics[def.key];
  const a = link.metrics[def.key];
  const d = multiple ? multipleAxis(def, a) : def;
  const md = aggValue(a, avg);
  const hist = (c.history[d.key] ?? []).map((h) => h.value).filter((x): x is number => x != null);
  const worse = v?.value != null && md != null && d.higher_is_better != null && v.value < md === d.higher_is_better;
  return (
    <div className="cm">
      <div className="lab">
        <span title={d.description}>{d.label}</span>
        <span>
          <Spark points={hist} />
          <b className={isOutlier(d, v?.value) ? "out" : ""} title={v?.detail ?? (v ? `${periodLabel(v.period, v.source)} · ${v.source}` : multiple ? "No meaningful figure" : "Not reported")}>
            {fmt(d, v?.value)}
          </b>{" "}
          {v?.value != null && md != null && compare ? (
            <span className={worse ? "bad" : "muted"} title={multiple ? `Segment ${avgName} ${fmt(d, md)}` : undefined}>
              {(multiple ? premium : delta)(d, v.value, md)} vs {avgName}
            </span>
          ) : null}
        </span>
      </div>
      <div className="track">
        {a?.mode === "median" && (
          <span className="band2" style={{ left: `${axisPos(d, a.p25)}%`, width: `${axisPos(d, a.p75) - axisPos(d, a.p25)}%` }} />
        )}
        {md != null && <span className="md" style={{ left: `${axisPos(d, md)}%` }} />}
        {v?.value != null && <span className="dt" style={{ left: `${axisPos(d, v.value)}%` }} />}
      </div>
    </div>
  );
}

function CompanyPanel(p: {
  company: CompanyView;
  link: LinkView;
  defs: MetricDef[];
  multiples: MetricDef[];
  chainId: string;
  color: (linkId: string) => string;
  onPlacement: (leafId: string) => void;
}) {
  const c = p.company;
  const { avg } = useShell();
  const avgName = avg === "median" ? "median" : AVGS.find((o) => o.id === avg)!.label.toLowerCase();
  const here = p.link.companies.find((x) => x.ticker === c.ticker);
  const places = c.placements.filter((x) => x.chain_id === p.chainId);
  const multiples = p.multiples.filter((d) => c.metrics[d.key]?.value != null || p.link.metrics[d.key]?.mode === "median");
  const close = c.metrics.market_cap?.period;
  const priced = close != null || multiples.some((d) => c.metrics[d.key]?.value != null);
  return (
    <div className="panel z">
      <div className="eyebrow">Focus company</div>
      <h2>
        {c.name} <span className="muted">{c.ticker}</span>
      </h2>
      <p className="sub">
        {[
          c.revenue_usd != null ? `Revenue ${usd(c.revenue_usd)} (${periodLabel(c.period, c.ltm)})` : "No revenue figure",
          c.country,
          c.sic_description,
        ]
          .filter(Boolean)
          .join(" · ")}
        {c.fx_note && <span className="muted"> {"·"} converted: {c.fx_note}</span>}
        {c.stale && <span className="stale"> latest filing over 18 months old</span>}
      </p>
      <div className="golinks">
        <Link className="cta" to={companyUrl(c.ticker, "valuation")}>
          Value {c.ticker}
        </Link>
        <Link to={companyUrl(c.ticker)}>Company page</Link>
      </div>
      <div className="places" aria-label="Segments this company is in">
        {places.map((pl) => (
          <button key={pl.link_id} className={`place${pl.path.some((x) => x.id === p.link.id) ? " on" : ""}`} onClick={() => p.onPlacement(pl.link_id)}
            title={pl.path.map((x) => x.name).join(" › ")}>
            <i style={{ background: p.color(pl.link_id) }} />
            <span className="pn">{pl.path[pl.path.length - 1].name}</span>
            <span className="ps">
              <ShareValue e={{ ...pl, share_source: pl.share_detail?.source ?? pl.share_source }} />
            </span>
          </button>
        ))}
      </div>
      {c.reported_revenue && <ReportedRevenueList r={c.reported_revenue} />}
      <div className="legend">
        <span>{c.ticker}</span>
        <span className="m">Segment {avgName}</span>
        <span className="q">Middle half</span>
      </div>
      <div className="cmp">
        {p.defs.map((d) => (
          <CompareRow key={d.key} def={d} c={c} link={p.link} compare={!!here} />
        ))}
      </div>
      {multiples.length > 0 && (
        <>
          <h3 className="cmph">
            Valuation multiples {close && <span className="muted">at the {close} close</span>}
          </h3>
          {!priced && <p className="note">No multiples for {c.ticker}: it has no share price on file. The segment's are shown.</p>}
          <div className="cmp">
            {multiples.map((d) => (
              <CompareRow key={d.key} def={d} c={c} link={p.link} compare={!!here} multiple />
            ))}
          </div>
        </>
      )}
      <p className="note">
        {here && !here.core
          ? `A partial player here: about ${Math.round(here.share * 100)}% of its revenue. Its figures cover the whole company. `
          : ""}
        Lines show up to five fiscal years. Hover a value for the filing it came from.
        {priced && " Multiples use the share price near each fiscal year-end, then the latest close; no figure where earnings or equity are negative."}
      </p>
    </div>
  );
}
