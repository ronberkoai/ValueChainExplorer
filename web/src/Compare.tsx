// Comparison: 2 to 5 companies or segments side by side, each figure with its place among peers, and how they got there.
//   /compare?c=NVDA,AMD,s:<segment id>&peers=industry&m=<metric of the chart>
import { useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type CompanyView, type LinkHistory, type MetricDef, type Model, type SearchHit } from "./api";
import { companyUrl } from "./Company";
import { aggNote, AvgPicker } from "./components";
import { aggValue, AVG_FIELD, AVGS, chainNoun, fmt, LTM_SOURCE, periodLabel, type Avg } from "./format";
import { figurePeriod, isLoss, Marks, PeerPicker, showValue, useScreen } from "./Screener";
import {
  BASES, commonStart, fiscalYearOf, indexed, itemKey, MAX_ITEMS, metricGroups, ordinal, parseItems, rankText, Screen, segmentRank,
  type Item, type Rank, type ScreenCompany, type YearLine,
} from "./screen";
import { chainUrl, usePageLabel, useShell } from "./shell";
import { useData } from "./useData";

/** One column of the comparison. */
type Col = {
  key: string;
  name: string;
  short: string;
  company?: ScreenCompany;
  segment?: { model: Model; id: string };
};
type Cell = { value: number | null; rank: Rank | null; note: string };

const COLORS = ["var(--k1)", "var(--k2)", "var(--k3)", "var(--k4)", "var(--k5)"];
const CHART_METRICS = ["revenue", "revenue_growth", "gross_margin", "operating_margin", "roic", "roe", "nim", "efficiency_ratio", "combined_ratio", "ffo_margin", "fcf_margin", "capex_pct_revenue", "rd_pct_revenue"];

export default function Compare() {
  const [params, setParams] = useSearchParams();
  const { rules, avg, setAvg } = useShell();
  const { screen: s, error } = useScreen();
  const defs = useData("metrics", api.metrics);
  const items = parseItems(params.get("c"));
  const basis = BASES.find((b) => b.id === params.get("peers"))?.id ?? "industry";
  const segChains = s ? [...new Set(items.flatMap((i) => (i.kind === "segment" && s.links.has(i.id) ? [s.links.get(i.id)!.chain] : [])))].sort() : [];
  const rq = rulesQuery(rules);
  const models = useData(segChains.length ? `models:${segChains.join()}:${rq}` : null, () => Promise.all(segChains.map((c) => api.model(c, rules))));

  const cols: Col[] = [];
  const unknown: string[] = [];
  if (s)
    for (const i of items) {
      if (i.kind === "company") {
        const c = s.byTicker.get(i.id);
        if (c) cols.push({ key: itemKey(i), name: c.name, short: c.ticker, company: c });
        else unknown.push(i.id);
      } else if (s.links.has(i.id)) {
        const l = s.links.get(i.id)!;
        const model = models.data?.find((m) => m.id === l.chain);
        if (model) cols.push({ key: itemKey(i), name: l.name, short: l.name, segment: { model, id: l.id } });
      } else unknown.push(i.id);
    }
  usePageLabel(cols.length ? `Compare ${cols.map((c) => c.short).join(", ")}` : "Compare");

  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const setItems = (next: Item[]) => set("c", next.map(itemKey).join(","));
  const add = (i: Item) => setItems([...items.filter((x) => itemKey(x) !== itemKey(i)), i].slice(0, MAX_ITEMS));

  const err = error || defs.error || models.error;
  if (err)
    return (
      <section className="band">
        <div className="panel error">
          <h2>The comparison could not be loaded</h2>
          <p className="sub">{err}</p>
        </div>
      </section>
    );
  if (!s || !defs.data || (segChains.length > 0 && !models.data)) return <section className="band"><div className="panel z skeleton tall" /></section>;

  const companies = cols.flatMap((c) => (c.company ? [c.company] : []));
  const lead = companies[0];
  const suggest = lead && items.length < MAX_ITEMS ? s.neighbours(lead, MAX_ITEMS + 3).filter((c) => !companies.includes(c)).slice(0, 5) : [];
  const home = lead ? s.home(lead) : [];
  return (
    <section className="band sc">
      <div className="head">
        <h1>Compare</h1>
        <p>
          Up to {MAX_ITEMS} companies or segments, each figure with its place among peers. <Link to="/screener">Find companies in the screener</Link>
        </p>
      </div>
      {unknown.length > 0 && <p className="note warn">Not in the explorer: {unknown.join(", ")}</p>}
      {items.length < MAX_ITEMS && (
        <div className="cp-add">
          <AddBox has={new Set(items.map(itemKey))} onAdd={add} />
          {suggest.length > 0 && (
            <div className="chips" role="group" aria-label="Suggested peers">
              <span className="muted">Largest in {home[home.length - 1]?.name}:</span>
              {suggest.map((c) => (
                <button key={c.ticker} className="chip" title={c.name} onClick={() => add({ kind: "company", id: c.ticker })}>
                  + {c.ticker}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {cols.length === 0 ? (
        <div className="panel z">
          <h2>Nothing to compare yet</h2>
          <p className="sub">Search for a company or a segment above, or pick companies in the screener.</p>
        </div>
      ) : (
        <>
          <div className="sc-bar">
            {companies.length > 0 && <PeerPicker basis={basis} onBasis={(b) => set("peers", b === "industry" ? null : b)} />}
            {companies.length < cols.length && (
              <div className="cp-avg">
                <span className="muted">Segments as</span>
                <AvgPicker avg={avg} onAvg={setAvg} compact />
              </div>
            )}
          </div>
          <Table s={s} cols={cols} defs={defs.data} cell={(c, d) => cellOf(s, c, d, basis, avg)} onRemove={(k) => setItems(items.filter((i) => itemKey(i) !== k))} />
          <p className="note">
            The bar runs from the lowest peer (left) to the highest (right); the number is the percentile. High is not always good: a high multiple is expensive.
            {companies.length > 0 && " A company with too few peers reporting a figure is ranked in the next wider group."}
            {companies.length < cols.length && ` A segment shows its ${AVGS.find((a) => a.id === avg)!.long.toLowerCase()} and is ranked among its chain's segments; its revenue is the revenue pool.`}
          </p>
          <Trend cols={cols} defs={defs.data} avg={avg} metric={params.get("m")} onMetric={(m) => set("m", m === "revenue" ? null : m)} />
        </>
      )}
    </section>
  );
}

function cellOf(s: Screen, c: Col, d: MetricDef, basis: Parameters<Screen["rank"]>[2], avg: Avg): Cell {
  if (c.company) return { value: s.value(c.company, d.key), rank: s.rank(c.company, d.key, basis), note: figurePeriod(c.company, d.key) };
  const { model, id } = c.segment!;
  const l = model.links.find((x) => x.id === id)!;
  if (d.key === "revenue") return { value: l.pool_usd || null, rank: segmentRank(model, id, d.key, avg), note: `${l.company_count} companies` };
  return { value: aggValue(l.metrics[d.key], avg), rank: segmentRank(model, id, d.key, avg), note: aggNote(l.metrics[d.key], d, l.company_count, avg) };
}

function Table({ s, cols, defs, cell, onRemove }: { s: Screen; cols: Col[]; defs: MetricDef[]; cell: (c: Col, d: MetricDef) => Cell; onRemove: (key: string) => void }) {
  const byKey = new Map(defs.map((d) => [d.key, d]));
  const groups = metricGroups(s.table.metrics.filter((k) => byKey.has(k)));
  return (
    <div className="scroll">
      <table className="cp-table">
        <thead>
          <tr>
            <th scope="col">
              <span className="vh">Figure</span>
            </th>
            {cols.map((c, i) => {
              const path = c.company ? s.home(c.company) : s.path(c.segment!.id).slice(0, -1);
              return (
                <th scope="col" key={c.key}>
                  <div className="cp-h">
                    <i style={{ background: COLORS[i] }} aria-hidden="true" />
                    <Link to={c.company ? companyUrl(c.company.ticker) : chainUrl(c.segment!.model.id, { link: c.segment!.id })}>{c.name}</Link>
                    <button className="mx-x" aria-label={`Remove ${c.name}`} title="Remove" onClick={() => onRemove(c.key)}>
                      ×
                    </button>
                  </div>
                  <div className="cp-s">
                    {c.company ? `${c.company.ticker} · ${path[path.length - 1]?.name ?? "Not placed"}` : `Segment of ${[chainNoun(c.segment!.model.name), ...path.map((p) => p.name)].pop()}`}
                    {c.company && <Marks c={c.company} />}
                  </div>
                </th>
              );
            })}
          </tr>
        </thead>
        {groups.map((g) => {
          const rows = g.keys.map((k) => ({ d: byKey.get(k)!, cells: cols.map((c) => cell(c, byKey.get(k)!)) })).filter((r) => r.cells.some((x) => x.value != null));
          if (!rows.length) return null;
          return (
            <tbody key={g.label}>
              <tr className="cp-g">
                <th scope="rowgroup" colSpan={cols.length + 1}>
                  {g.label}
                </th>
              </tr>
              {rows.map(({ d, cells }) => (
                <tr key={d.key}>
                  <th scope="row" title={d.description}>
                    {d.label}
                  </th>
                  {cells.map((x, i) => (
                    <td key={cols[i].key} title={x.value == null ? "Not reported, or not meaningful" : `${x.note}. ${rankText(x.rank)}`}>
                      <div className="cp-c">
                        <b className={`num${isLoss(d, x.value) ? " bad" : ""}`}>{showValue(d, x.value)}</b>
                        {x.rank ? (
                          <span className="cp-r">
                            <span className="cp-t" aria-hidden="true">
                              <i style={{ left: `${x.rank.pct * 100}%`, background: COLORS[i] }} />
                            </span>
                            <span aria-label={rankText(x.rank)}>{ordinal(x.rank.pct)}</span>
                          </span>
                        ) : null}
                      </div>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
    </div>
  );
}

/** Company or segment search that adds a column. */
function AddBox({ has, onAdd }: { has: Set<string>; onAdd: (i: Item) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const item = (h: SearchHit): Item => (h.type === "company" ? { kind: "company", id: h.ticker } : { kind: "segment", id: h.link_id });
  const chains = useData("chains", api.chains);
  useEffect(() => {
    const t = q.trim();
    if (!t) return setHits(null);
    let live = true;
    const timer = setTimeout(() => api.search(t).then((h) => live && (setHits(h), setActive(0)), () => live && setHits([])), 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q]);
  const open = hits?.filter((h) => !has.has(itemKey(item(h))));
  const pick = (h: SearchHit) => {
    onAdd(item(h));
    setQ("");
    setHits(null);
    input.current?.focus();
  };
  return (
    <div className="cp-box">
      <input ref={input} type="search" value={q} placeholder="Add a company or segment" aria-label="Add a company or segment" autoComplete="off"
        onChange={(e) => setQ(e.target.value)} onBlur={() => setTimeout(() => setHits(null), 150)}
        onKeyDown={(e) => {
          if (e.key === "Escape") setQ("");
          if (!open?.length) return;
          if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, open.length - 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          else if (e.key === "Enter") pick(open[Math.min(active, open.length - 1)]);
          else return;
          e.preventDefault();
        }}
      />
      {open && (
        <div className="sugg">
          {open.length === 0 && <div className="empty">Nothing to add for “{q}”</div>}
          {open.map((h, i) => (
            <button key={itemKey(item(h))} className={i === active ? "on" : ""} onMouseDown={(e) => (e.preventDefault(), pick(h))}>
              <b className={h.type === "company" ? "" : "sg"}>{h.type === "company" ? h.ticker : "Segment"}</b>
              <span>
                {h.name}
                {h.type === "segment" && <em> · {chains.data?.find((c) => c.id === h.chain_id)?.name}</em>}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---- how they got there

export function companyLine(c: CompanyView, key: string): YearLine {
  const h = (c.history[key] ?? []).filter((x) => x.value != null && x.source !== "sample");
  const years = new Map(h.filter((x) => x.source !== LTM_SOURCE).map((x) => [fiscalYearOf(x.period), x.value!]));
  // the latest column: the last twelve months, else the latest fiscal year, and nothing when that is not current
  const last = h[h.length - 1];
  return { years, latest: last && c.period && Date.parse(c.period) - Date.parse(last.period) < 400 * 864e5 ? last.value : null };
}

export function segmentLine(h: LinkHistory, key: string, avg: Avg): YearLine {
  const vs = key === "revenue" ? h.pool_usd : (h.metrics[key]?.[AVG_FIELD[avg]] ?? []);
  const n = h.years.length;
  // the last column is the latest figures, not a fiscal year (its label is "LTM Q3'26" or "Latest")
  const tail = n > 0 && !/^\d{4}$/.test(h.labels?.[n - 1] ?? String(h.years[n - 1]));
  const years = new Map<number, number>();
  for (let i = 0; i < n - (tail ? 1 : 0); i++) if (vs[i] != null && h.complete[i] !== false) years.set(h.years[i], vs[i]!);
  return { years, latest: tail ? (vs[n - 1] ?? null) : null };
}

function Trend({ cols, defs, avg, metric, onMetric }: { cols: Col[]; defs: MetricDef[]; avg: Avg; metric: string | null; onMetric: (m: string) => void }) {
  const { rules } = useShell();
  const rq = rulesQuery(rules);
  const { data, error } = useData(`trend:${cols.map((c) => c.key).join()}:${rq}`, () =>
    Promise.all(cols.map(async (c) => (c.company ? { co: await api.company(c.company.ticker, rules) } : { seg: await api.linkHistory(c.segment!.id, rules) }))),
  );
  if (error) return <p className="note">The history could not be loaded: {error}</p>;
  if (!data) return <div className="panel skeleton" style={{ height: 360, marginTop: 18 }} />;
  const lineOf = (x: (typeof data)[number], key: string) => ("co" in x ? companyLine(x.co!, key) : segmentLine(x.seg!, key, avg));
  const any = (key: string) => data.some((x) => { const l = lineOf(x, key); return l.years.size > 0 || l.latest != null; });
  const options = CHART_METRICS.map((k) => defs.find((d) => d.key === k)).filter((d): d is MetricDef => !!d && (d.key === "revenue" || any(d.key)));
  const d = options.find((x) => x.key === metric) ?? options[0];
  const raw = data.map((x) => lineOf(x, d.key));
  const isRevenue = d.key === "revenue";
  const start = isRevenue ? commonStart(raw) : null;
  const lines = isRevenue ? (start == null ? [] : raw.map((l) => indexed(l, start))) : raw;
  const show = (v: number) => (isRevenue ? v.toFixed(0) : fmt(d, v));
  const ends = [...new Set(cols.map((c) => (c.company ? periodLabel(c.company.period, c.company.ltm) : "")).filter(Boolean))];
  return (
    <section className="panel cp-trend" aria-label="Over time">
      <h2>Over time</h2>
      <div className="hist-pick" role="group" aria-label="Figure to chart">
        {options.map((o) => (
          <button key={o.key} className={`chip${o === d ? " on" : ""}`} aria-pressed={o === d} onClick={() => onMetric(o.key)}>
            {o.label}
          </button>
        ))}
      </div>
      <p className="sub">
        {isRevenue
          ? start != null
            ? `Revenue indexed to 100 in fiscal ${start}, in each company's reporting currency.`
            : "These have no fiscal year of revenue in common to index from."
          : `${d.label} by fiscal year.`}{" "}
        The last point is the latest figure{ends.length === 1 ? ` (${ends[0]})` : ""}; years ending January to May count as the year before.
      </p>
      <YearChart lines={lines} names={cols.map((c) => c.short)} show={show} zero={!isRevenue} />
    </section>
  );
}

const W = 900,
  H = 300,
  L = 52,
  R = W - 150,
  T = 14,
  B = H - 28;

/** Round axis values covering lo..hi, about five of them. */
function axis(lo: number, hi: number): number[] {
  const raw = (hi - lo || Math.abs(hi) || 1) / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((x) => x >= raw)!;
  const out: number[] = [];
  for (let i = Math.floor(lo / step + 1e-9); i <= Math.ceil(hi / step - 1e-9); i++) out.push(i * step);
  return out;
}

/** Lines by fiscal year with a last "Latest" column, labelled at their ends, and every value at the pointer's year. */
function YearChart({ lines, names, show, zero }: { lines: YearLine[]; names: string[]; show: (v: number) => string; zero: boolean }) {
  const [at, setAt] = useState<number | null>(null);
  const years = [...new Set(lines.flatMap((l) => [...l.years.keys()]))].sort();
  const cols: (number | null)[] = [...years, null]; // null: the latest figure
  const get = (l: YearLine, c: number | null) => (c == null ? l.latest : l.years.get(c)) ?? null;
  const all = lines.flatMap((l) => cols.map((c) => get(l, c))).filter((v): v is number => v != null);
  if (years.length < 2 || all.length < 2) return <p className="note">Not enough years for a chart.</p>;
  const tk = axis(Math.min(...all, ...(zero ? [0] : [])), Math.max(...all, ...(zero ? [0] : [])));
  const [lo, hi] = [tk[0], tk[tk.length - 1]];
  const x = (i: number) => L + (i / (cols.length - 1)) * (R - L);
  const y = (v: number) => B - ((v - lo) / (hi - lo || 1)) * (B - T);
  const name = (c: number | null) => (c == null ? "Latest" : String(c));
  // end labels, pushed apart so that they never overlap
  const ends = lines
    .map((l, i) => {
      const last = cols.map((c, k) => ({ k, v: get(l, c) })).filter((q) => q.v != null).pop();
      return last ? { i, k: last.k, at: y(last.v!), y: y(last.v!) } : null;
    })
    .filter((e): e is NonNullable<typeof e> => !!e)
    .sort((a, b) => a.at - b.at);
  ends.forEach((e, k) => k > 0 && (e.y = Math.max(e.y, ends[k - 1].y + 15)));
  const over = (ends[ends.length - 1]?.y ?? 0) - (B + 4);
  if (over > 0) for (let k = ends.length - 1, cap = B + 4; k >= 0; k--, cap -= 15) ends[k].y = Math.min(ends[k].y, cap);
  const cut = (n: string) => (n.length > 17 ? n.slice(0, 16) + "…" : n);
  const read = (clientX: number, el: SVGSVGElement) => {
    const r = el.getBoundingClientRect();
    const i = Math.round(((((clientX - r.left) / r.width) * W - L) / (R - L)) * (cols.length - 1));
    setAt(Math.max(0, Math.min(cols.length - 1, i)));
  };
  return (
    <>
      <div className="scroll"><div className="cp-chart">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" tabIndex={0} aria-label={`${names.join(", ")} by fiscal year. Arrow keys read values; the table below has them all.`}
          onPointerMove={(e) => read(e.clientX, e.currentTarget)} onPointerDown={(e) => read(e.clientX, e.currentTarget)}
          onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)}
          onKeyDown={(e) => {
            const dir = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
            if (!dir) return;
            e.preventDefault();
            setAt(Math.max(0, Math.min(cols.length - 1, (at ?? cols.length) + dir)));
          }}>
          {tk.map((v) => (
            <g key={v}>
              <line x1={L} x2={R} y1={y(v)} y2={y(v)} stroke={v === 0 ? "var(--na)" : "var(--line)"} />
              <text x={L - 8} y={y(v) + 4} textAnchor="end">
                {show(v)}
              </text>
            </g>
          ))}
          {cols.map((c, i) => (
            <text key={name(c)} x={x(i)} y={H - 6} textAnchor="middle">
              {name(c)}
            </text>
          ))}
          {at != null && <line x1={x(at)} x2={x(at)} y1={T} y2={B} stroke="var(--mute)" />}
          {lines.map((l, i) => {
            // a missing year breaks the line, except those after the last one filed: the latest figure follows on
            const filed = Math.max(...cols.map((c, k) => (c != null && get(l, c) != null ? k : -1)));
            let pen = false;
            const path = cols
              .map((c, k) => {
                const v = get(l, c);
                const cmd = v == null ? "" : `${pen ? "L" : "M"}${x(k).toFixed(1)},${y(v).toFixed(1)}`;
                if (v != null || k < filed) pen = v != null;
                return cmd;
              })
              .join("");
            return (
              <g key={i}>
                <path d={path} fill="none" stroke={COLORS[i]} strokeWidth="2" strokeLinejoin="round" />
                {cols.map((c, k) => {
                  const v = get(l, c);
                  return v == null ? null : <circle key={k} cx={x(k)} cy={y(v)} r={at === k ? 5 : 4} fill={COLORS[i]} stroke="var(--card)" strokeWidth="2" />;
                })}
              </g>
            );
          })}
          {ends.map((e) => (
            <text key={e.i} x={x(e.k) + 10} y={e.y + 4} className="cp-end">
              {cut(names[e.i])}
            </text>
          ))}
        </svg>
        {at != null && (
          <div className="mx-tip" style={x(at) > W / 2 ? { right: `${100 - (x(at) / W) * 100 + 2}%` } : { left: `${(x(at) / W) * 100 + 2}%` }}>
            <div className="muted">{name(cols[at])}</div>
            {lines.map((l, i) => {
              const v = get(l, cols[at]);
              return (
                <div key={i}>
                  <i style={{ background: COLORS[i] }} />
                  <b>{v == null ? "–" : show(v)}</b> {names[i]}
                </div>
              );
            })}
          </div>
        )}
      </div></div>
      <div className="mx-legend">
        {names.map((n, i) => (
          <span key={i}>
            <i style={{ background: COLORS[i] }} />
            {n}
          </span>
        ))}
      </div>
      <details className="hist-table">
        <summary>Show as a table</summary>
        <div className="scroll">
          <table className="fin">
            <thead>
              <tr>
                <th scope="col" />
                {cols.map((c) => (
                  <th scope="col" key={name(c)}>
                    {name(c)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <th scope="row">{names[i]}</th>
                  {cols.map((c) => {
                    const v = get(l, c);
                    return <td key={name(c)}>{v == null ? "–" : show(v)}</td>;
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}
