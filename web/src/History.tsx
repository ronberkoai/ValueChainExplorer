// History of a segment, industry or sector: revenue pool and a metric's median (or chosen average) by fiscal year.
import { useState } from "react";
import { api, rulesQuery, type LinkHistory, type MetricDef } from "./api";
import { AVG_FIELD, AVGS, fmt, pct, usd, type Avg } from "./format";
import { useShell } from "./shell";
import { SegmentPrices, SegmentQuarters } from "./Trends";
import { useData } from "./useData";

const W = 560;
const H = 150;
const PAD = { l: 44, r: 12, t: 16, b: 34 };

/** Tick label of the i-th column: its fiscal year, or "LTM Q3'26" for the latest column. */
const tick = (d: LinkHistory, i: number) => d.labels?.[i] ?? String(d.years[i]);
/** The latest column: each company's last twelve months, or its latest fiscal year where no 10-Q is newer. */
const isLatest = (d: LinkHistory, i: number) => !!d.labels?.[i] && !/^\d+$/.test(d.labels[i]);
/** Long label for tooltips. */
const long = (d: LinkHistory, i: number) =>
  isLatest(d, i) ? `${tick(d, i)} (each company's last twelve months, or latest fiscal year)` : `FY${d.years[i]}`;

/** x position of the i-th of n years, in the middle of its slot. */
const xAt = (i: number, n: number) => PAD.l + ((i + 0.5) * (W - PAD.l - PAD.r)) / n;

export function niceRange(vals: number[], zero: boolean): [number, number] {
  let lo = Math.min(...vals, zero ? 0 : Infinity);
  let hi = Math.max(...vals, zero ? 0 : -Infinity);
  if (lo === hi) [lo, hi] = [lo - Math.abs(lo || 1) * 0.1, hi + Math.abs(hi || 1) * 0.1];
  const pad = (hi - lo) * 0.08;
  return [zero && lo >= 0 ? 0 : lo - pad, hi + pad];
}

type View = "years" | "quarters" | "prices";
const VIEWS: [View, string][] = [["years", "Years"], ["quarters", "Quarters"], ["prices", "Share prices"]];
let lastView: View = "years"; // kept while moving from segment to segment

export default function History(p: { linkId: string; defs: MetricDef[]; defaultMetric?: string }) {
  const [view, setView] = useState<View>(lastView);
  return (
    <section className="history" aria-label="History">
      <div className="hist-head">
        <h3>History</h3>
        <div className="seg sm" role="group" aria-label="What to show over time">
          {VIEWS.map(([k, label]) => (
            <button key={k} aria-pressed={k === view} onClick={() => setView((lastView = k))}>
              {label}
            </button>
          ))}
        </div>
      </div>
      {view === "years" && <Years {...p} />}
      {view === "quarters" && <SegmentQuarters linkId={p.linkId} defs={p.defs} />}
      {view === "prices" && <SegmentPrices linkId={p.linkId} />}
    </section>
  );
}

function Years(p: { linkId: string; defs: MetricDef[]; defaultMetric?: string }) {
  const { rules, avg } = useShell();
  const h = useData(`history:${p.linkId}:${rulesQuery(rules)}`, () => api.linkHistory(p.linkId, rules));
  const [key, setKey] = useState(p.defaultMetric ?? "operating_margin");
  if (h.error) return null;
  if (!h.data) return <div className="skeleton" style={{ height: 160 }} />;
  const d = h.data;
  if (d.years.length < 2) return <p className="note">Not enough fiscal years to chart.</p>;
  const def = p.defs.find((x) => x.key === key) ?? p.defs[0];
  return (
    <>
      <p className="hist-note">
        Today's {d.companies} companies by fiscal year, then LTM: each company's last twelve months (or latest fiscal year). Faded years are still being filed.
      </p>
      <div className="hist-grid">
        <PoolChart d={d} />
        <MedianChart d={d} def={def} avg={avg} />
      </div>
      <div className="hist-pick" role="group" aria-label="Metric shown over time">
        {p.defs
          .filter((x) => d.metrics[x.key])
          .map((x) => (
            <button key={x.key} className={`chip${x.key === def.key ? " on" : ""}`} aria-pressed={x.key === def.key} onClick={() => setKey(x.key)}>
              {x.short || x.label}
            </button>
          ))}
      </div>
      <details className="hist-table">
        <summary>Table</summary>
        <HistoryTable d={d} def={def} avg={avg} />
      </details>
    </>
  );
}

function PoolChart({ d }: { d: LinkHistory }) {
  const n = d.years.length;
  const [, hi] = niceRange(d.pool_usd, true);
  const y = (v: number) => PAD.t + (1 - v / hi) * (H - PAD.t - PAD.b);
  const bw = Math.min(36, ((W - PAD.l - PAD.r) / n) * 0.55);
  return (
    <figure className="hist-fig">
      <figcaption>
        Revenue pool <span className="muted">· like-for-like growth below</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Revenue pool by fiscal year">
        <line x1={PAD.l} x2={W - PAD.r} y1={y(0)} y2={y(0)} className="axis" />
        <text x={PAD.l - 6} y={y(hi) + 4} className="tick" textAnchor="end">{usd(hi)}</text>
        {d.years.map((yr, i) => {
          const v = d.pool_usd[i];
          const x = xAt(i, n);
          const g = d.growth_like_for_like[i];
          return (
            <g key={yr} className={`${d.complete[i] ? "" : "partial"}${isLatest(d, i) ? " latest" : ""}`}>
              <rect x={x - bw / 2} y={y(v)} width={bw} height={Math.max(1, y(0) - y(v))} rx={4} className="bar">
                <title>
                  {`${long(d, i)}: ${usd(v)} from ${Math.round(d.coverage[i] * d.companies)} of ${d.companies} companies` +
                    (g != null ? ` · like-for-like growth ${pct(g, 1)}` : "") +
                    (d.complete[i] ? "" : " · still being filed")}
                </title>
              </rect>
              {i === n - 1 || i === 0 ? (
                <text x={x} y={y(v) - 4} className="val" textAnchor="middle">{usd(v)}</text>
              ) : null}
              <text x={x} y={H - PAD.b + 14} className="tick" textAnchor="middle">{tick(d, i)}</text>
              {g != null && (
                <text x={x} y={H - PAD.b + 27} className={`tick ${g < 0 ? "neg" : "pos"}`} textAnchor="middle">
                  {g >= 0 ? "+" : ""}
                  {pct(g)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

/** The chosen average's series for a metric (all nulls when the data predates averages). */
export function avgSeries(m: LinkHistory["metrics"][string], avg: Avg): (number | null)[] {
  return m[AVG_FIELD[avg]] ?? m.median.map(() => null);
}

const avgWord = (avg: Avg) => (avg === "median" ? "median" : AVGS.find((o) => o.id === avg)!.long.toLowerCase());

function MedianChart({ d, def, avg }: { d: LinkHistory; def: MetricDef; avg: Avg }) {
  const m = d.metrics[def.key];
  const n = d.years.length;
  const line = avgSeries(m, avg);
  const word = avgWord(avg);
  const pts = d.years.map((yr, i) => ({ yr, i, v: line[i], lo: m.p25[i], hi: m.p75[i], ok: d.complete[i] }));
  const have = pts.filter((q) => q.v != null);
  if (have.length < 2)
    return (
      <figure className="hist-fig">
        <figcaption>{def.label}</figcaption>
        <p className="note">
          {avg === "ev"
            ? "Too few companies have an enterprise value in most years (share prices go back two years), so there is no EV-weighted series to chart."
            : `Fewer than five companies report this in most years, so there is no ${word} to chart.`}
        </p>
      </figure>
    );
  const all = have.flatMap((q) => [q.v!, q.lo ?? q.v!, q.hi ?? q.v!]);
  const [lo, hi] = niceRange(all, false);
  const y = (v: number) => PAD.t + (1 - (v - lo) / (hi - lo)) * (H - PAD.t - PAD.b);
  const band =
    have
      .map((q, j) => `${j ? "L" : "M"}${xAt(q.i, n)},${y(q.hi ?? q.v!)}`)
      .join("") +
    [...have]
      .reverse()
      .map((q) => `L${xAt(q.i, n)},${y(q.lo ?? q.v!)}`)
      .join("") +
    "Z";
  // solid line through complete years, dashed into a year still being filed
  const segs = have.slice(1).map((q, j) => {
    const a = have[j];
    return (
      <line key={q.yr} x1={xAt(a.i, n)} y1={y(a.v!)} x2={xAt(q.i, n)} y2={y(q.v!)} className={`line${q.ok && a.ok && !isLatest(d, q.i) ? "" : " dashed"}`} />
    );
  });
  return (
    <figure className="hist-fig">
      <figcaption>
        {def.label} <span className="muted">· {word} and middle half</span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${def.label} ${word} by fiscal year`}>
        {lo < 0 && hi > 0 && <line x1={PAD.l} x2={W - PAD.r} y1={y(0)} y2={y(0)} className="axis" />}
        <text x={PAD.l - 6} y={y(hi) + 4} className="tick" textAnchor="end">{fmt(def, hi)}</text>
        <text x={PAD.l - 6} y={y(lo)} className="tick" textAnchor="end">{fmt(def, lo)}</text>
        <path d={band} className="band" />
        {segs}
        {pts.map((q) => (
          <g key={q.yr} className={`${q.ok ? "" : "partial"}${isLatest(d, q.i) ? " latest" : ""}`}>
            <text x={xAt(q.i, n)} y={H - PAD.b + 14} className="tick" textAnchor="middle">{tick(d, q.i)}</text>
            {q.v != null && (
              <circle cx={xAt(q.i, n)} cy={y(q.v)} r={4.5} className="dot">
                <title>
                  {`${long(d, q.i)}: ${word} ${fmt(def, q.v)}` +
                    (q.lo != null && q.hi != null ? `, middle half ${fmt(def, q.lo)} to ${fmt(def, q.hi)}` : "") +
                    ` · ${m.n[q.i]} companies` +
                    (q.ok ? "" : " · still being filed")}
                </title>
              </circle>
            )}
          </g>
        ))}
        {(() => {
          const last = have[have.length - 1];
          return (
            <text x={xAt(last.i, n)} y={y(last.v!) - 9} className="val" textAnchor="middle">{fmt(def, last.v)}</text>
          );
        })()}
      </svg>
    </figure>
  );
}

function HistoryTable({ d, def, avg }: { d: LinkHistory; def: MetricDef; avg: Avg }) {
  const m = d.metrics[def.key];
  const line = avgSeries(m, avg);
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>Fiscal year</th>
          <th>Revenue pool</th>
          <th>Like-for-like growth</th>
          <th>Coverage</th>
          <th>{def.label} median</th>
          {avg !== "median" && <th>{AVGS.find((o) => o.id === avg)!.long}</th>}
          <th>Companies</th>
        </tr>
      </thead>
      <tbody>
        {d.years.map((yr, i) => (
          <tr key={yr}>
            <td>{tick(d, i)}</td>
            <td>{usd(d.pool_usd[i])}</td>
            <td>{d.growth_like_for_like[i] == null ? "–" : pct(d.growth_like_for_like[i], 1)}</td>
            <td>{pct(d.coverage[i])}</td>
            <td>{fmt(def, m.median[i])}</td>
            {avg !== "median" && <td>{fmt(def, line[i])}</td>}
            <td>{m.n[i]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
