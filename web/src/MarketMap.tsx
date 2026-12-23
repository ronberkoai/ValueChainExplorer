// Home: the whole AI value chain as a market map. Area is the revenue pool, colour a chosen metric's median.
import { hierarchy, treemap, treemapSquarify } from "d3-hierarchy";
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { api, rulesQuery, type MetricDef, type Model, type ModelLink } from "./api";
import { modelIndex } from "./Explorer";
import { earns, aggValue, AVGS, chainNoun, axisPos, fmt, heat, heatInk, pct, usd, type Avg } from "./format";
import { AvgPicker } from "./components";
import { chainUrl, useShell, usePageLabel } from "./shell";
import { useData } from "./useData";

const COLOR_BY = ["operating_margin", "gross_margin", "roe", "revenue_growth", "fcf_margin", "capex_pct_revenue", "geo_us", "geo_china"];

/** Colour scale top for a metric: about two thirds of its display axis. */
const topOf = (d: MetricDef) => Math.max(0.05, (d.axis_max ?? 1) * 0.65);

export default function MarketMap() {
  const { chainId, rules, avg, setAvg } = useShell();
  const avgName = AVGS.find((o) => o.id === avg)!.long.toLowerCase();
  const navigate = useNavigate();
  const defs = useData("metrics", api.metrics);
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const status = useData("status", api.status);
  const m = model.data ?? (model.stale as Model | undefined);
  const [key, setKey] = useState("operating_margin");
  const def = defs.data?.find((d) => d.key === key);
  usePageLabel("Market map");
  const open = (id: string) => navigate(chainUrl(chainId, { link: id }));

  if (model.error || defs.error)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load the market map</h2>
          <p className="sub">{model.error || defs.error}. Check that the API is running (vce serve) and the chain is loaded (vce load).</p>
        </div>
      </div>
    );
  if (!m || !def || !defs.data)
    return (
      <section className="band">
        <div className="fig skeleton" />
      </section>
    );
  const ix = modelIndex(m);
  const segs = m.links.filter((l) => l.level === 2);
  const ranked = segs
    .map((s) => ({ s, a: s.metrics[key], v: aggValue(s.metrics[key], avg) }))
    .sort((x, y) => (y.v ?? -Infinity) - (x.v ?? -Infinity));
  const better = def.higher_is_better !== false;
  const lead = better ? ranked[0] : ranked.filter((r) => r.v != null).slice(-1)[0];
  const total = ix.pillars.reduce((s, p) => s + p.pool_usd, 0);
  const title =
    key === "operating_margin"
      ? `Richest margins in the ${chainNoun(m.name)}: ${lead.s.name}`
      : key.startsWith("geo_")
        ? `Most ${def.label[0].toLowerCase()}${def.label.slice(1)}: ${lead.s.name}`
        : `Leads on ${def.label.toLowerCase()}: ${lead.s.name}`;

  return (
    <>
      <section className="band">
        <div className="head">
          <h1>{title}</h1>
          <p>
            {usd(total)} of revenue across {m.company_count} listed companies {"·"} area is each segment's revenue pool, colour its
            {" "}{avgName} {def.label.toLowerCase()}
          </p>
        </div>
        <div className="mapwrap">
          <div>
            <Treemap m={m} ix={ix} def={def} avg={avg} onOpen={open} />
            <div className="mlegend">
              <label className="pickm">
                Colour and rank by{" "}
                <select value={key} onChange={(e) => setKey(e.target.value)}>
                  {COLOR_BY.map((k) => defs.data!.find((d) => d.key === k)).filter((d): d is MetricDef => !!d).map((d) => (
                    <option key={d.key} value={d.key}>
                      {d.label}
                    </option>
                  ))}
                </select>
              </label>
              <AvgPicker avg={avg} onAvg={setAvg} compact />
              <span>
                {fmt(def, 0)}
                <span className="ramp" style={{ background: `linear-gradient(90deg, ${heat(0, 1)}, ${heat(0.5, 1)}, ${heat(1, 1)})` }} />
                {fmt(def, topOf(def))}+
              </span>
              <span>
                <i className="sw neg" /> negative <i className="sw na" /> too few companies
              </span>
            </div>
            <p className="note">
              A company counts in each segment with its estimated share of revenue, so diversified giants add only the relevant part.
              Click a tile to open the segment.
            </p>
          </div>
          <div className="rank">
            <h2>Segments by {def.label.toLowerCase()}</h2>
            <p className="sub">{AVGS.find((o) => o.id === avg)!.long} with the middle half of companies. Grey rows have fewer than 5 companies with figures.</p>
            {ranked.map(({ s, a, v }) => (
              <button key={s.id} className={`rrow${v == null ? " qual" : ""}`} onClick={() => open(s.id)} title={s.name}>
                <span className="nm">
                  <i style={{ background: ix.color(s.id) }} />
                  {s.name}
                </span>
                <span className="rtrack">
                  {v != null && def.axis_min != null && def.axis_min < 0 && <span className="z" style={{ left: `${axisPos(def, 0)}%` }} />}
                  {a?.mode === "median" && (
                    <span className="q" style={{ left: `${axisPos(def, a.p25)}%`, width: `${axisPos(def, a.p75) - axisPos(def, a.p25)}%` }} />
                  )}
                  {v != null && <span className={`d${v < 0 ? " n" : ""}`} style={{ left: `${axisPos(def, v)}%` }} />}
                </span>
                <span className="num">{v == null ? "n/a" : fmt(def, v)}</span>
              </button>
            ))}
          </div>
        </div>
      </section>
      <section className="band tight">
        <div className="kpis six">
          {ix.pillars.map((p) => {
            const { roe, value } = earns(p.metrics, avg);
            return (
              <button key={p.id} className="kpi pk" onClick={() => open(p.id)}>
                <div className="l">
                  <i style={{ background: ix.color(p.id) }} />
                  {p.name}
                </div>
                <div className="fig-n">{usd(p.pool_usd)}</div>
                <div className="r">
                  {pct(total ? p.pool_usd / total : 0)} of revenue {"·"} {roe ? "ROE" : "op. margin"} {pct(value)} {"·"} {p.company_count} companies
                </div>
              </button>
            );
          })}
        </div>
        <p className="note">
          Figures: latest fiscal year from 10-K, 20-F and 40-F filings via SEC EDGAR, for {m.companies_with_figures} of {m.company_count}{" "}
          companies{status.data?.last_sec_ingest ? `, pulled ${asOf(status.data.last_sec_ingest)}` : ""}.{m.id === "ai" ? " Segment descriptions, drivers and sub-segments come from the AI Value Chain Atlas." : " Companies are placed by their SEC industry code (SIC), with hand-picked exceptions; each counts wholly in one segment."} Non-USD revenue is converted
          at annual average rates. <Link to="/health">See what the data check found</Link>.
        </p>
      </section>
    </>
  );
}

type Tile = { id: string; x0: number; y0: number; x1: number; y1: number; depth: number; link: ModelLink };

function Treemap(p: { m: Model; ix: ReturnType<typeof modelIndex>; def: MetricDef; avg: Avg; onOpen: (id: string) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setSize({ w: el.clientWidth, h: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const tiles = useMemo<Tile[]>(() => {
    if (!size.w) return [];
    type N = { id: string; link?: ModelLink; children?: N[]; value?: number };
    const root: N = {
      id: "root",
      children: p.ix.pillars.map((pp) => ({
        id: pp.id,
        link: pp,
        children: p.ix.kids(pp.id).map((s) => ({ id: s.id, link: s, value: Math.max(0, s.pool_usd) })),
      })),
    };
    const h = hierarchy(root)
      .sum((d) => d.value ?? 0)
      .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
    treemap<N>().tile(treemapSquarify.ratio(1.2)).size([size.w, size.h]).paddingTop((n) => (n.depth === 1 ? 18 : 0)).round(true)(h);
    return h
      .descendants()
      .filter((n) => n.depth > 0 && (n.value ?? 0) > 0)
      .map((n) => {
        const r = n as unknown as { x0: number; y0: number; x1: number; y1: number };
        return { id: n.data.id, x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1, depth: n.depth, link: n.data.link! };
      });
  }, [p.m, p.ix, size]);
  const top = topOf(p.def);
  return (
    <div className="fig" ref={ref} role="img" aria-label="Treemap of revenue pools by pillar and segment">
      {tiles.map((t) => {
        const w = t.x1 - t.x0,
          h = t.y1 - t.y0;
        const style = { left: t.x0, top: t.y0, width: w, height: h };
        if (t.depth === 1)
          return (
            <span key={t.id} className="plab" style={{ left: t.x0, top: t.y0, maxWidth: w, background: p.ix.color(t.id) }}>
              {t.link.name} {"·"} {usd(t.link.pool_usd)}
            </span>
          );
        const v = aggValue(t.link.metrics[p.def.key], p.avg);
        const scaled = v == null ? null : v / top;
        const big = w > 100 && h > 54,
          mid = !big && w > 64 && h > 26;
        return (
          <div key={t.id} className="tile" tabIndex={0} role="button"
            style={{ ...style, background: heat(scaled, 1), color: heatInk(scaled, 1), ["--lc" as string]: Math.max(1, Math.floor((h - (big ? 30 : 12)) / 16)) }}
            title={`${t.link.name}: ${usd(t.link.pool_usd)} revenue pool, ${t.link.company_count} companies, ${AVGS.find((o) => o.id === p.avg)!.long.toLowerCase()} ${p.def.label.toLowerCase()} ${v == null ? "n/a" : fmt(p.def, v)}`}
            onClick={() => p.onOpen(t.id)} onKeyDown={(e) => e.key === "Enter" && p.onOpen(t.id)}>
            {(big || mid) && <b>{t.link.name}</b>}
            {big && (
              <span>
                {usd(t.link.pool_usd)} {"·"} {v == null ? "n/a" : fmt(p.def, v)}
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

/** "12 Dec 2026" from an SQLite UTC timestamp. */
export function asOf(ts: string): string {
  const d = new Date(ts.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}
