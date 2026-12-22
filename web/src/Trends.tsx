// Quarterly trends and share prices. The company page's Trends tab (?tab=trends&m=&y=&w=&vs=): each quarter against a year
// earlier and against the segment's median, then the share price against the segment's and the S&P 500.
// SegmentQuarters and SegmentPrices are the other two views of a segment's History (History.tsx).
import { useLayoutEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { api, rulesQuery, type CompanyCloses, type CompanyQuarters, type CompanyView, type LinkCloses, type LinkQuarters, type MetricDef, type Placement } from "./api";
import { AVG_FIELD, AVGS, compact, fmt, pct, usd } from "./format";
import { showDate, windowLabel } from "./macro";
import TimeChart, { useWidth, type Line } from "./MacroChart";
import { useShell } from "./shell";
import { growthReading, quarterBack, quarterEnd, quarterLabel, quarterOf, quarterPoints, rebased, windowPoints } from "./trends";
import { useData } from "./useData";
import { perShare } from "./valuation";

const YEARS = [3, 5, 10, 20];
const MONTHS = [3, 6, 12, 24];
const TABLE = 8; // quarters

function Choice<T extends number | string>(p: { label: string; value: T; options: [T, string][]; onPick: (v: T) => void }) {
  return (
    <div className="seg sm" role="group" aria-label={p.label}>
      {p.options.map(([v, text]) => (
        <button key={v} aria-pressed={v === p.value} onClick={() => p.onPick(v)}>
          {text}
        </button>
      ))}
    </div>
  );
}

const signed = (v: number | null | undefined, digits = 0) => (v == null ? "–" : (v > 0 && Number((v * 100).toFixed(digits)) !== 0 ? "+" : "") + pct(v, digits));
const tone = (v: number | null | undefined) => (v == null ? "" : v < 0 ? "bad" : "good");
/** Percentages with a decimal under 10%, where a whole number would hide the move. */
const fine = (d: MetricDef, v: number | null | undefined) => (d.unit === "ratio" && v != null && Math.abs(v) < 0.1 ? pct(v, 1) : fmt(d, v));

/** Bars by calendar quarter; one gets faded when it is still being reported. */
function QuarterBars(p: { title: string; quarters: string[]; values: (number | null)[]; faded?: boolean[]; show: (v: number) => string; note?: (i: number) => string }) {
  const [at, setAt] = useState<number | null>(null);
  const fig = useRef<HTMLElement>(null);
  const vs = p.values.filter((v): v is number => v != null);
  const W = useWidth(fig, vs.length > 1);
  const H = 210,
    L = 52,
    R = W - 10,
    T = 18,
    B = H - 24;
  if (vs.length < 2) return <p className="note">Not enough quarters for a chart.</p>;
  const hi = Math.max(...vs, 0) * 1.05;
  const lo = Math.min(...vs, 0) * 1.05;
  const y = (v: number) => B - ((v - lo) / (hi - lo || 1)) * (B - T);
  const step = (R - L) / p.quarters.length;
  const w = Math.max(2, Math.min(24, step - 2));
  const every = Math.ceil(p.quarters.length / 4 / Math.min(6, (R - L) / 55)); // years between labels
  const i = at ?? p.quarters.length - 1;
  return (
    <figure className="mx-chart" ref={fig}>
      <figcaption className="tr-cap">
        {p.title}{" "}
        <span className="muted">
          · {quarterLabel(p.quarters[i])}: {p.values[i] == null ? "not reported" : p.show(p.values[i]!)}
          {p.note ? p.note(i) : ""}
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${p.title} by quarter`} onPointerLeave={() => setAt(null)}>
        <text x={L - 6} y={y(hi / 1.05) + 4} textAnchor="end" className="mx-ax">{p.show(hi / 1.05)}</text>
        <text x={L - 6} y={y(0) + 4} textAnchor="end" className="mx-ax">0</text>
        <line x1={L} x2={R} y1={y(0)} y2={y(0)} stroke="var(--na)" />
        {p.quarters.map((q, k) => {
          const v = p.values[k];
          const x = L + k * step;
          return (
            <g key={q} onPointerEnter={() => setAt(k)}>
              <rect x={x} y={T} width={step} height={B - T} fill="transparent" />
              {v != null && (
                <rect x={x + (step - w) / 2} y={Math.min(y(v), y(0))} width={w} height={Math.max(1, Math.abs(y(v) - y(0)))} rx={Math.min(3, w / 3)}
                  fill="var(--l1)" opacity={at === k ? 1 : p.faded?.[k] ? 0.35 : at == null ? 0.9 : 0.55} />
              )}
              {q[5] === "1" && (Number(q.slice(0, 4)) - Number(p.quarters[p.quarters.length - 1].slice(0, 4))) % every === 0 && (
                <text x={x + step / 2} y={H - 6} textAnchor="middle" className="mx-ax">{q.slice(0, 4)}</text>
              )}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}

// ---- company page

export default function Trends({ c, defs, home }: { c: CompanyView; defs: MetricDef[]; home?: Placement }) {
  const { rules } = useShell();
  const [params, setParams] = useSearchParams();
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v == null) next.delete(k);
    else next.set(k, v);
    setParams(next, { replace: true, preventScrollReset: true });
  };
  const path = home?.path ?? [];
  const vs = path.find((x) => x.id === params.get("vs")) ?? path[path.length - 1];
  const q = useData(`cq:${c.ticker}`, () => api.companyQuarters(c.ticker));
  const px = useData(`cc:${c.ticker}`, () => api.companyCloses(c.ticker));
  const lq = useData(vs ? `lq:${vs.id}:${rulesQuery(rules)}` : null, () => api.linkQuarters(vs.id, rules));
  const lc = useData(vs ? `lc:${vs.id}:${rulesQuery(rules)}` : null, () => api.linkCloses(vs.id, rules));
  return (
    <>
      {path.length > 0 && (
        <label className="flow-bar tr-vs">
          <span className="muted">Compare with</span>
          <select value={vs.id} onChange={(e) => set("vs", e.target.value === path[path.length - 1].id ? null : e.target.value)}>
            {[...path].reverse().map((x) => (
              <option key={x.id} value={x.id}>
                {x.name}
              </option>
            ))}
          </select>
        </label>
      )}
      <Quarters c={c} defs={defs} q={q.data} error={q.error} peers={lq.data} peerName={vs?.name} params={params} set={set} />
      <Prices c={c} px={px.data} error={px.error} peers={lc.data} peerName={vs?.name} params={params} set={set} />
    </>
  );
}

type Set = (k: string, v: string | null) => void;

function Quarters(p: { c: CompanyView; defs: MetricDef[]; q?: CompanyQuarters; error?: string; peers?: LinkQuarters; peerName?: string; params: URLSearchParams; set: Set }) {
  const { q } = p;
  if (p.error) return <Panel title="Quarters">No quarterly data: {p.error}.</Panel>;
  if (!q) return <div className="panel skeleton tall" />;
  const n = q.quarters.length;
  if (n < 2) return <Panel title="Quarters">{p.c.name} has no quarterly figures at the SEC. Most foreign companies file detailed figures there once a year.</Panel>;
  const years = YEARS.find((y) => String(y) === p.params.get("y")) ?? 5;
  const newest = q.quarters[n - 1].calendar;
  const from = quarterBack(newest, years * 4 - 1);
  const cals = q.quarters.map((x) => x.calendar);
  const keys = p.defs.filter((d) => q.metrics[d.key]);
  const def = keys.find((d) => d.key === p.params.get("m")) ?? keys.find((d) => d.key === "revenue_growth") ?? keys[0];
  const revenue = q.items.revenue;
  const shown = Array.from({ length: Math.min(years * 4, spanOf(cals[0], newest) + 1) }, (_, i) => quarterBack(newest, i)).reverse();
  const at = new Map(cals.map((x, i) => [x, i]));
  const lines: Line[] = def ? [{ id: "co", label: p.c.name, points: quarterPoints(cals, q.metrics[def.key], from) }] : [];
  const med = def && p.peers?.metrics[def.key];
  if (med) {
    const pts = quarterPoints(p.peers!.quarters, med.median, from).filter((x) => x[0] <= quarterEnd(newest));
    if (pts.length > 1) lines.push({ id: "seg", label: `${p.peerName}, median`, points: pts });
  }
  const money = (v: number) => compact(v, q.unit);
  const reading = growthReading(q, (v) => pct(v, 1));
  const segNow = p.peers?.metrics.revenue_growth?.median[p.peers.quarters.indexOf(newest)];
  return (
    <section className="panel tr-panel" aria-label="By quarter">
      <div className="tr-head">
        <h2>By quarter</h2>
        <Choice label="Years shown" value={years} options={YEARS.map((y) => [y, y === 20 ? "All" : `${y}Y`])} onPick={(y) => p.set("y", y === 5 ? null : String(y))} />
      </div>
      <p className="sub">
        {reading} {segNow != null && p.peerName && `The median of ${p.peerName} is ${signed(segNow, 1)}.`}
      </p>
      <div className="mx-grid">
        <QuarterBars title="Revenue" quarters={shown} values={shown.map((x) => (at.has(x) ? (revenue.values[at.get(x)!] ?? null) : null))} show={money}
          note={(i) => {
            const g = at.has(shown[i]) ? q.metrics.revenue_growth?.[at.get(shown[i])!] : null;
            return g == null ? "" : ` (${signed(g, 1)} on a year earlier)`;
          }}
        />
        {def && (
          <div>
            <div className="tr-cap">{def.key === "revenue_growth" ? "Revenue growth on a year earlier" : def.label}</div>
            <TimeChart fluid lines={lines} show={(v) => fine(def, v)} when={quarterOf} />
          </div>
        )}
      </div>
      <div className="hist-pick" role="group" aria-label="Figure shown by quarter">
        {keys.map((d) => (
          <button key={d.key} className={`chip${d === def ? " on" : ""}`} aria-pressed={d === def} onClick={() => p.set("m", d.key === "revenue_growth" ? null : d.key)}>
            {d.label}
          </button>
        ))}
      </div>
      <QuarterTable q={q} defs={keys} />
      <p className="note">
        Each quarter as first reported, with growth against the year-earlier figure in the same reports, so a restatement or spin-off does not look like growth or
        decline. The fourth quarter is the year less nine months. Segment medians line quarters up by the calendar quarter most of them fall in.
      </p>
    </section>
  );
}

const spanOf = (a: string, b: string) => (Number(b.slice(0, 4)) - Number(a.slice(0, 4))) * 4 + Number(b[5]) - Number(a[5]);

function QuarterTable({ q, defs }: { q: CompanyQuarters; defs: MetricDef[] }) {
  const from = Math.max(0, q.quarters.length - TABLE);
  const cols = q.quarters.slice(from);
  // on a narrow screen the table opens at its newest quarter
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollLeft = box.current.scrollWidth;
  }, [q]);
  const money = Object.entries(q.items).filter(([, x]) => x.prior && x.values.slice(from).some((v) => v != null));
  return (
    <div className="scroll tr-table" ref={box}>
      <table className="fin">
        <thead>
          <tr>
            <th scope="col">{q.unit === "USD" ? "US dollars" : q.unit}</th>
            {cols.map((x) => (
              <th scope="col" key={x.period_end} title={`Quarter to ${x.period_end}; ${x.form} filed ${x.filed}`}>
                {quarterLabel(x.calendar)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {money.map(([k, x]) => (
            <tr key={k}>
              <th scope="row" title={x.source ? `Latest from ${x.source}` : undefined}>{x.label}</th>
              {cols.map((c, i) => {
                const v = x.values[from + i];
                const was = x.prior![from + i];
                return (
                  <td key={c.period_end} className="num" title={was != null ? `A year earlier: ${compact(was)}` : undefined}>
                    {compact(v)}
                  </td>
                );
              })}
            </tr>
          ))}
          {defs.map((d) => (
            <tr key={d.key}>
              <th scope="row">{d.label}</th>
              {cols.map((c, i) => {
                const v = q.metrics[d.key][from + i];
                return (
                  <td key={c.period_end} className={`num${v != null && v < 0 ? " bad" : ""}`}>
                    {fine(d, v)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const Panel = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="panel z tr-panel">
    <h2>{title}</h2>
    <p className="sub">{children}</p>
  </section>
);

function Prices(p: { c: CompanyView; px?: CompanyCloses; error?: string; peers?: LinkCloses; peerName?: string; params: URLSearchParams; set: Set }) {
  const { px } = p;
  if (p.error) return <Panel title="Share price">No price history: {p.error}.</Panel>;
  if (!px) return <div className="panel skeleton tall" />;
  const n = px.days.length;
  if (n < 2) return <Panel title="Share price">No daily closes are stored for {p.c.ticker}.</Panel>;
  const months = MONTHS.find((m) => String(m) === p.params.get("w")) ?? 12;
  const w = p.peers?.windows[months];
  // without a segment line the company's own days are drawn
  const start = new Date(px.days[n - 1] + "T00:00:00Z");
  start.setUTCMonth(start.getUTCMonth() - months);
  const own = px.days.filter((d) => d >= start.toISOString().slice(0, 10));
  const lines: Line[] = [{ id: "co", label: p.c.name, points: rebased(px, w?.days ?? own) }];
  if (w) {
    lines.push({ id: "seg", label: `${p.peerName}, median of ${w.n}`, points: windowPoints(w, "median") });
    if (w.market) lines.push({ id: "mkt", label: "S&P 500", points: windowPoints(w, "market") });
  }
  const end = (m: number, key: "median" | "market") => {
    const x = p.peers?.windows[m]?.[key];
    return x ? (x[x.length - 1] ?? null) : null;
  };
  const last = px.closes[n - 1];
  const rows: [string, (m: number) => number | null][] = [
    [p.c.name, (m) => px.returns?.[m] ?? null],
    [p.peerName ? `${p.peerName}, median` : "", (m) => end(m, "median")],
    ["S&P 500", (m) => end(m, "market")],
  ];
  const peer = end(months, "median");
  const mine = px.returns?.[months] ?? null;
  return (
    <section className="panel tr-panel" aria-label="Share price">
      <div className="tr-head">
        <h2>Share price</h2>
        <Choice label="Time shown" value={months} options={MONTHS.map((m) => [m, windowLabel(m)])} onPick={(m) => p.set("w", m === 12 ? null : String(m))} />
      </div>
      <p className="sub">
        {perShare(last, "USD")} on {showDate(px.days[n - 1])}
        {px.high && px.low ? `, between a 12-month low of ${perShare(px.low, "USD")} and a high of ${perShare(px.high, "USD")}` : ""}.{" "}
        {px.stopped
          ? "No newer closes: the share may have left the market."
          : mine != null && peer != null && `Over ${windowLabel(months)}, ${Math.abs((mine - peer) * 100).toFixed(0)} points ${mine >= peer ? "ahead of" : "behind"} the median of ${p.peerName}.`}
      </p>
      {lines[0].points.length > 1 ? (
        <TimeChart fluid lines={lines} show={(v) => signed(v)} />
      ) : (
        <p className="note">{p.c.name} was not trading for the whole of this window.</p>
      )}
      <div className="scroll">
        <table className="fin tr-returns">
          <thead>
            <tr>
              <th scope="col">Price change</th>
              {MONTHS.map((m) => (
                <th scope="col" key={m}>{windowLabel(m)}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.filter(([name, f]) => name && MONTHS.some((m) => f(m) != null)).map(([name, f]) => (
              <tr key={name}>
                <th scope="row">{name}</th>
                {MONTHS.map((m) => (
                  <td key={m} className={`num ${tone(f(m))}`}>{signed(f(m), 1)}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Daily closes{px.volatility != null ? `; volatility over the last year is ${pct(px.volatility)} annualised` : ""}. Adjusted for splits
        {px.adjusted?.length ? ` (${px.adjusted.map(([d, f]) => `${Number(f.toFixed(3))} for 1 on ${showDate(d)}`).join(", ")})` : ""} and spin-offs{px.spin_offs?.length ? ` (${px.spin_offs.map(showDate).join(", ")})` : ""}. Dividends are not
        included, for the company, the segment or the index.
      </p>
    </section>
  );
}

// ---- segment panel

export function SegmentQuarters({ linkId, defs }: { linkId: string; defs: MetricDef[] }) {
  const { rules, avg } = useShell();
  const h = useData(`lq:${linkId}:${rulesQuery(rules)}`, () => api.linkQuarters(linkId, rules));
  const [key, setKey] = useState("revenue_growth");
  const [years, setYears] = useState(5);
  if (h.error) return <p className="note">No quarterly data: {h.error}.</p>;
  if (!h.data) return <div className="skeleton" style={{ height: 260 }} />;
  const d = h.data;
  const n = d.quarters.length;
  if (n < 2) return <p className="note">No quarterly figures: these companies file detailed figures with the SEC once a year.</p>;
  const from = d.quarters[Math.max(0, n - years * 4)];
  const keys = defs.filter((x) => d.metrics[x.key]);
  const def = keys.find((x) => x.key === key) ?? keys[0];
  const s = d.quarters.indexOf(from);
  // EV weights exist for today only, so that choice falls back on the median
  const use = avg === "ev" ? "median" : avg;
  const m = def && d.metrics[def.key];
  const word = AVGS.find((a) => a.id === use)!.long;
  const field = AVG_FIELD[use] as "median" | "mean" | "rev_wmean";
  const lines: Line[] = m
    ? [
        { id: "mid", label: word, points: quarterPoints(d.quarters, m[field], from) },
        ...(use === "median"
          ? [
              { id: "hi", label: "75th percentile", points: quarterPoints(d.quarters, m.p75, from) },
              { id: "lo", label: "25th percentile", points: quarterPoints(d.quarters, m.p25, from) },
            ]
          : []),
      ]
    : [];
  const lastFull = d.complete.lastIndexOf(true);
  const up = lastFull >= 0 ? d.speeding_up[lastFull] : null;
  const pool = lastFull >= 0 ? d.growth_like_for_like[lastFull] : null;
  return (
    <>
      <div className="tr-head">
        <p className="hist-note">
          Today's {d.companies} companies that report quarterly{d.yearly_only ? ` (${d.yearly_only} more report yearly)` : ""}, by calendar quarter.
          {pool != null && ` In ${quarterLabel(d.quarters[lastFull])} their revenue together was ${signed(pool, 1)} on a year earlier`}
          {pool != null && up != null ? `, and growth sped up at ${pct(up)} of them.` : pool != null ? "." : ""}
        </p>
        <Choice label="Years shown" value={years} options={YEARS.map((y) => [y, y === 20 ? "All" : `${y}Y`])} onPick={setYears} />
      </div>
      <div className="hist-grid">
        <QuarterBars title="Revenue pool" quarters={d.quarters.slice(s)} values={d.pool_usd.slice(s)} faded={d.complete.slice(s).map((x) => !x)} show={usd}
          note={(i) => (d.growth_like_for_like[s + i] == null ? "" : ` (${signed(d.growth_like_for_like[s + i], 1)} like for like)`) + (d.complete[s + i] ? "" : ", not all reported")}
        />
        {def && m && (
          <div>
            <div className="tr-cap">
              {def.label} <span className="muted">· {use === "median" ? "median and middle half" : word.toLowerCase()}</span>
            </div>
            <TimeChart fluid lines={lines} show={(v) => fine(def, v)} when={quarterOf} />
          </div>
        )}
      </div>
      <div className="hist-pick" role="group" aria-label="Metric shown by quarter">
        {keys.map((x) => (
          <button key={x.key} className={`chip${x === def ? " on" : ""}`} aria-pressed={x === def} onClick={() => setKey(x.key)}>
            {x.label}
          </button>
        ))}
      </div>
      {avg === "ev" && <p className="note">EV weights are only known for today, so quarters show the median.</p>}
      {def && m && (
        <details className="hist-table">
          <summary>Table</summary>
          <div className="scroll">
            <table className="tbl">
              <thead>
                <tr>
                  <th>Quarter</th>
                  <th>Revenue pool</th>
                  <th>Like-for-like growth</th>
                  <th>Growth sped up at</th>
                  <th>{def.label}, {word.toLowerCase()}</th>
                  <th>Companies</th>
                </tr>
              </thead>
              <tbody>
                {d.quarters.map((q, i) => i >= s && (
                  <tr key={q}>
                    <td>{quarterLabel(q)}</td>
                    <td>{usd(d.pool_usd[i])}</td>
                    <td>{signed(d.growth_like_for_like[i], 1)}</td>
                    <td>{pct(d.speeding_up[i])}</td>
                    <td>{fine(def, m[field][i])}</td>
                    <td>{m.n[i]}</td>
                  </tr>
                )).reverse()}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </>
  );
}

export function SegmentPrices({ linkId }: { linkId: string }) {
  const { rules } = useShell();
  const h = useData(`lc:${linkId}:${rulesQuery(rules)}`, () => api.linkCloses(linkId, rules));
  const [months, setMonths] = useState(12);
  if (h.error) return <p className="note">No price history: {h.error}.</p>;
  if (!h.data) return <div className="skeleton" style={{ height: 260 }} />;
  const w = h.data.windows[months];
  const lastOf = (xs?: (number | null)[]) => (xs ? (xs[xs.length - 1] ?? null) : null);
  const [mid, lo, hi, mkt] = w ? [lastOf(w.median), lastOf(w.p25), lastOf(w.p75), lastOf(w.market)] : [];
  return (
    <>
      <div className="tr-head">
        <p className="hist-note">
          {w
            ? `Median share price of ${w.n} companies ${signed(mid, 1)} over ${windowLabel(months)}${mkt != null ? `, the S&P 500 ${signed(mkt, 1)}` : ""}. The middle half lies between ${signed(lo)} and ${signed(hi)}.`
            : "Fewer than five companies here traded through this whole window."}
        </p>
        <Choice label="Time shown" value={months} options={MONTHS.map((m) => [m, windowLabel(m)])} onPick={setMonths} />
      </div>
      {w && (
        <TimeChart fluid show={(v) => signed(v)}
          lines={[{ id: "seg", label: "Segment median", points: windowPoints(w, "median") }, ...(w.market ? [{ id: "mkt", label: "S&P 500", points: windowPoints(w, "market") }] : [])]} />
      )}
      <p className="note">To {showDate(h.data.as_of)}, adjusted for splits and spin-offs, without dividends. Each company counts the same.</p>
    </>
  );
}
