// Macro page. Dashboard: where things stand, then panels of series from FRED and Damodaran (`vce macro` fetches them).
// Correlations (?v=corr): MacroCorr.tsx. The window (?r=months) and a highlighted series (?focus=ID) live in the URL.
// MacroStrip shows a sector's few driver series on its segment panels and links here.
import { lazy, Suspense, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type MacroOverview, type MacroPanel, type MacroSeries, type YieldCurve } from "./api";
import TimeChart from "./MacroChart";
import { fullLabel, polyline, rangePos, readings, showChange, showDate, showMacro, showPeriod, ticks, windowLabel, WINDOWS, type Box } from "./macro";
import { chainUrl, usePageLabel } from "./shell";
import { STATIC } from "./static";
import { useData } from "./useData";

const Correlations = lazy(() => import("./MacroCorr"));

const PANELS: { key: MacroPanel; title: string; sub: string; chart: string[] }[] = [
  { key: "equity", title: "Equity", sub: "Index levels, volatility and the price of risk", chart: ["SP500"] },
  { key: "sectors", title: "US sectors", sub: "Price change over the window; a sector opens on the market map", chart: [] },
  { key: "rates", title: "Rates", sub: "The Treasury curve today, a month ago and a year ago; pick a tile for its history", chart: [] },
  { key: "inflation", title: "Inflation and expectations", sub: "What prices did, and what markets and households expect", chart: ["CPIAUCSL", "PCEPILFE", "T10YIE"] },
  { key: "growth", title: "Growth and jobs", sub: "Output, hiring and the unemployment rate", chart: ["UNRATE"] },
  { key: "consumer", title: "Consumers and housing", sub: "Spending, sentiment, mortgages and house prices", chart: ["UMCSENT"] },
  { key: "money", title: "Money and the Fed", sub: "M2, the Fed's balance sheet and policy rate. Net liquidity is the balance sheet less Treasury cash and reverse repo", chart: ["M2LEVEL"] },
  { key: "debt", title: "Government debt", sub: "What the US owes, the deficit, and what the interest costs", chart: ["GFDEBTN"] },
  { key: "credit", title: "Credit", sub: "Spreads over Treasuries, bank lending standards and card delinquencies", chart: ["BAA10Y", "BAMLH0A0HYM2"] },
  { key: "commodities", title: "Commodities and currencies", sub: "Energy, metals, the dollar and bitcoin", chart: ["DCOILWTICO"] },
];

/** The correlation view for a series against the S&P 500, on the finest grid that has it. */
const corrUrl = (s: MacroSeries) =>
  `/macro?v=corr&x=${s.id}&y=${s.id === "SP500" ? "DGS10" : "SP500"}${s.freq === "quarterly" ? "&f=quarterly" : ""}`;

export default function Macro() {
  const [params] = useSearchParams();
  const corr = params.get("v") === "corr";
  return (
    <section className="band">
      <div className="head mx-head">
        <h1>Macro</h1>
        <nav className="seg" aria-label="Macro views">
          <Link to="/macro" aria-current={corr ? undefined : "page"}>
            Dashboard
          </Link>
          <Link to="/macro?v=corr" aria-current={corr ? "page" : undefined}>
            Correlations
          </Link>
        </nav>
      </div>
      {corr ? (
        <Suspense fallback={<div className="panel z skeleton tall" />}>
          <Correlations />
        </Suspense>
      ) : (
        <Dashboard />
      )}
    </section>
  );
}

function Dashboard() {
  const [params, setParams] = useSearchParams();
  const months = WINDOWS.includes(Number(params.get("r"))) ? Number(params.get("r")) : 12;
  const focus = params.get("focus");
  const data = useData(`macro:${months}`, () => api.macro(months));
  const o = data.data ?? data.stale;
  usePageLabel("Macro");
  const set = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v == null) next.delete(k);
    else next.set(k, v);
    setParams(next, { replace: true });
  };
  useEffect(() => {
    if (focus && o) document.getElementById(`mx-${focus}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focus, o]);

  if (data.error && !o) return <Empty message={data.error} />;
  const empty = o && Object.values(o.panels).every((p) => !p.length);
  return (
    <>
      <div className="mx-bar-row">
        <p className="muted">{o?.as_of ? `Latest daily value ${showDate(o.as_of)}; monthly and quarterly series as released. Shaded: US recessions.` : "Loading…"}</p>
        <div className="mx-rng" role="group" aria-label="Window">
          {WINDOWS.map((m) => (
            <button key={m} aria-pressed={m === months} onClick={() => set("r", m === 12 ? null : String(m))}>
              {windowLabel(m)}
            </button>
          ))}
        </div>
      </div>
      {!o ? (
        <div className="mx-grid">
          {PANELS.slice(0, 4).map((p) => (
            <div key={p.key} className="panel z skeleton tall" />
          ))}
        </div>
      ) : empty ? (
        <Empty message="No macro data stored yet." />
      ) : (
        <>
          <Standing o={o} />
          <div className={`mx-grid${data.data ? "" : " busy"}`}>
            {PANELS.map((p) => (
              <Panel key={p.key} o={o} panel={p} focus={focus} onFocus={(id) => set("focus", id)} />
            ))}
          </div>
          <Sources o={o} />
        </>
      )}
    </>
  );
}

function Empty({ message }: { message: string }) {
  return (
      <div className="panel z">
        <h2>No macro data yet</h2>
        <p className="sub">{message}</p>
        {!STATIC && (
          <p className="note">
            Fetch it with <code>uv run vce macro</code> in <code>backend/</code>: FRED and Damodaran's monthly implied ERP, no key
            needed.
          </p>
        )}
      </div>
  );
}

/** Ten plain readings of the cycle, each against its own history. */
function Standing({ o }: { o: MacroOverview }) {
  const rs = readings(Object.values(o.panels).flat());
  if (!rs.length) return null;
  return (
    <section className="mx-now" aria-label="Where things stand">
      <h2>Where things stand</h2>
      <div className="mx-reads">
        {rs.map((r) => (
          <Link key={r.id} to={`/macro?focus=${r.id}`} replace className="mx-read">
            <span className="l">{r.title}</span>
            <b>{r.state}</b>
            <span className="v">{r.value}</span>
            {r.percentile != null && (
              <span className="mx-bar" aria-hidden="true">
                <i style={{ left: `${r.percentile}%` }} />
              </span>
            )}
            <span className="w">{r.detail}</span>
          </Link>
        ))}
      </div>
    </section>
  );
}

function Panel(p: {
  o: MacroOverview;
  panel: (typeof PANELS)[number];
  focus: string | null;
  onFocus: (id: string | null) => void;
}) {
  const items = p.o.panels[p.panel.key] ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  if (!items.length) return null;
  const inPanel = (id: string | null) => (id && items.some((s) => s.id === id) ? id : null);
  const chosen = inPanel(picked) ?? inPanel(p.focus);
  const ids = chosen ? [chosen] : p.panel.chart.filter((id) => items.some((s) => s.id === id));
  const shown = ids.map((id) => items.find((s) => s.id === id)!);
  if (p.panel.key === "sectors") return <Sectors items={items} title={p.panel.title} sub={p.panel.sub} months={p.o.months} />;
  return (
    <section className="panel mx-panel" aria-labelledby={`mx-h-${p.panel.key}`}>
      <h2 id={`mx-h-${p.panel.key}`}>{p.panel.title}</h2>
      <p className="sub">{p.panel.sub}</p>
      <div className="mx-tiles">
        {items.map((s) => (
          <Tile
            key={s.id}
            s={s}
            months={p.o.months}
            on={ids.includes(s.id)}
            focus={p.focus === s.id}
            onClick={() => {
              const off = s.id === chosen;
              setPicked(off ? null : s.id);
              p.onFocus(off ? null : s.id);
            }}
          />
        ))}
      </div>
      {!shown.length && p.o.curve ? (
        <Curve c={p.o.curve} />
      ) : shown.length ? (
        <>
          <p className="mx-ctitle">
            <b>{shown.map(fullLabel).join(", ")}</b>
            {chosen && <Link to={corrUrl(shown[0])}>Correlations ›</Link>}
          </p>
          <TimeChart lines={shown.map((s) => ({ id: s.id, label: fullLabel(s), points: s.points ?? [] }))} show={(v) => showMacro(shown[0], v)} recessions={p.o.recessions}
            monthly={shown.every((s) => s.freq === "monthly" || s.freq === "quarterly")} />
        </>
      ) : null}
    </section>
  );
}

/** Sector indices ranked by their change over the window. */
function Sectors(p: { items: MacroSeries[]; title: string; sub: string; months: number }) {
  const rows = p.items.filter((s) => s.change != null).sort((a, b) => b.change! - a.change!);
  const missing = p.items.filter((s) => s.change == null);
  const max = Math.max(...rows.map((s) => Math.abs(s.change!)), 0.01);
  const min = Math.min(0, ...rows.map((s) => s.change!));
  const zero = (-min / (Math.max(0, ...rows.map((s) => s.change!)) - min || max)) * 100;
  const scale = 100 / (Math.max(0, ...rows.map((s) => s.change!)) - min || max);
  return (
    <section className="panel mx-panel" aria-labelledby="mx-h-sectors">
      <h2 id="mx-h-sectors">
        {p.title}, {windowLabel(p.months)}
      </h2>
      <p className="sub">{p.sub}</p>
      <div className="mx-secs">
        {rows.map((s) => (
          <Link key={s.id} id={`mx-${s.id}`} to={chainUrl("market", { link: s.sector })} title={`Nasdaq US Benchmark ${s.label} index: ${showMacro(s, s.value)} on ${showDate(s.date)}`}>
            <span>{s.label}</span>
            <span className="t">
              <i className={s.change! < 0 ? "n" : ""} style={{ left: `${s.change! < 0 ? zero - Math.abs(s.change!) * scale : zero}%`, width: `${Math.max(0.5, Math.abs(s.change!) * scale)}%` }} />
              <u style={{ left: `${zero}%` }} />
            </span>
            <span className="num">{showChange(s)}</span>
          </Link>
        ))}
      </div>
      {missing.length > 0 && (
        <p className="note">
          {missing.map((s) => `${s.label} (from ${showDate(missing[0].from)})`).join(", ")}: shorter than this window.
        </p>
      )}
      <p className="note">
        Nasdaq US Benchmark sector indices, without dividends. <Link to="/macro?v=corr#sectors">What each sector reacts to ›</Link>
      </p>
    </section>
  );
}

const source = (s: MacroSeries) =>
  s.source === "damodaran" ? "Damodaran" : s.source === "derived" ? `Worked out from ${s.of?.join(", ")}` : `FRED ${s.base ?? s.id}`;

function Tile(p: { s: MacroSeries; months: number; on: boolean; focus: boolean; onClick: () => void }) {
  const s = p.s;
  const ch = showChange(s);
  return (
    <button
      id={`mx-${s.id}`}
      className={`kpi mx-tile${p.on ? " on" : ""}${p.focus ? " focus" : ""}`}
      onClick={p.onClick}
      aria-pressed={p.on}
      title={`${fullLabel(s)}: ${showMacro(s, s.value)} (${showPeriod(s)}).${s.percentile == null ? "" : ` At or above ${s.percentile}% of readings since ${s.from.slice(0, 4)}.`} ${source(s)}${s.attribution ? `, © ${s.attribution}` : ""}`}
    >
      <span className="l">{fullLabel(s)}</span>
      <span className="fig-n">{showMacro(s, s.value)}</span>
      <span className="r">
        {ch ? `${ch} over ${windowLabel(p.months)}` : `From ${s.from.slice(0, 4)}`}
        {s.freq !== "daily" && <span className="mx-when"> · {showPeriod(s)}</span>}
      </span>
      {s.low != null && s.high != null && (
        <span className="mx-bar" title={`Range over ${windowLabel(p.months)}: ${showMacro(s, s.low)} to ${showMacro(s, s.high)}`}>
          <i style={{ left: `${rangePos(s)}%` }} />
        </span>
      )}
      {s.points && s.points.length > 1 && <Spark points={s.points} />}
    </button>
  );
}

function Spark({ points }: { points: [string, number][] }) {
  const ys = points.map((p) => p[1]);
  const x: [number, number] = [Date.parse(points[0][0]), Date.parse(points[points.length - 1][0])];
  return (
    <svg className="mx-spark" viewBox="0 0 120 26" preserveAspectRatio="none" aria-hidden="true">
      <polyline
        points={polyline(points, x, [Math.min(...ys), Math.max(...ys)], { l: 0, r: 120, t: 2, b: 24 })}
        fill="none"
        stroke="var(--co2)"
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

const W = 560,
  H = 210,
  BOX: Box = { l: 52, r: W - 10, t: 10, b: H - 24 };

/** Labels for the curve's axis: the short tenors sit too close together to name them all. */
const NAMED = new Set(["3M", "1Y", "2Y", "5Y", "7Y", "10Y", "20Y", "30Y"]);

function Curve({ c }: { c: YieldCurve }) {
  const vals = c.lines.flatMap((l) => l.values.filter((v): v is number => v != null));
  if (!vals.length) return null;
  const y: [number, number] = [Math.min(...vals) - 0.15, Math.max(...vals) + 0.15];
  // square-root spacing keeps the short end readable next to 30 years
  const r = (t: number) => Math.sqrt(t);
  const t0 = r(c.tenors[0]);
  const t1 = r(c.tenors[c.tenors.length - 1]);
  const sx = (t: number) => BOX.l + ((r(t) - t0) / (t1 - t0 || 1)) * (BOX.r - BOX.l - 6);
  const sy = (v: number) => BOX.b - ((v - y[0]) / (y[1] - y[0])) * (BOX.b - BOX.t);
  const style = {
    today: { stroke: "var(--l1)", width: 2.5, dash: undefined, label: "Today" },
    month: { stroke: "var(--l2)", width: 1.75, dash: undefined, label: "1 month earlier" },
    year: { stroke: "var(--mute)", width: 1.5, dash: "4 3", label: "1 year earlier" },
  } as const;
  const path = (vs: (number | null)[]) =>
    vs
      .map((v, i) => (v == null ? null : `${sx(c.tenors[i]).toFixed(1)},${sy(v).toFixed(1)}`))
      .filter(Boolean)
      .join(" ");
  return (
    <figure className="mx-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="US Treasury yield curve">
        {ticks(y[0], y[1]).map((t) => (
          <g key={t}>
            <line x1={BOX.l} x2={BOX.r} y1={sy(t)} y2={sy(t)} stroke="var(--line)" />
            <text x={BOX.l - 6} y={sy(t) + 4} textAnchor="end" className="mx-ax">
              {t.toFixed(1)}%
            </text>
          </g>
        ))}
        {c.labels.map((lb, i) =>
          NAMED.has(lb) ? (
            <text key={lb} x={sx(c.tenors[i])} y={H - 6} textAnchor="middle" className="mx-ax">
              {lb}
            </text>
          ) : null,
        )}
        {[...c.lines].reverse().map((l) => (
          <polyline key={l.key} points={path(l.values)} fill="none" stroke={style[l.key].stroke} strokeWidth={style[l.key].width} strokeDasharray={style[l.key].dash} />
        ))}
        {c.lines[0].values.map((v, i) =>
          v == null ? null : (
            <circle key={i} cx={sx(c.tenors[i])} cy={sy(v)} r={3} fill="var(--l1)">
              <title>{c.lines.map((l) => `${c.labels[i]}, ${showDate(l.date)}: ${l.values[i]?.toFixed(2) ?? "–"}%`).join("\n")}</title>
            </circle>
          ),
        )}
      </svg>
      <figcaption className="mx-legend">
        {c.lines.map((l) => (
          <span key={l.key}>
            <i style={{ background: style[l.key].stroke }} />
            {style[l.key].label}, {showDate(l.date)}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

function Sources({ o }: { o: MacroOverview }) {
  const all = Object.values(o.panels).flat();
  const owners = [...new Set(all.map((s) => s.attribution).filter(Boolean))];
  return (
    <p className="note mx-src">
      Sources: <a href="https://fred.stlouisfed.org">FRED, Federal Reserve Bank of St. Louis</a> (series{" "}
      {all
        .filter((s) => s.source === "fred" && !s.base)
        .map((s) => s.id)
        .join(", ")}
      ) and Aswath Damodaran's monthly implied equity risk premium (
      <a href="https://pages.stern.nyu.edu/~adamodar/">NYU Stern</a>). Third-party series © {owners.join("; ")}, shown with attribution.
      {o.fetched_at && ` Fetched ${o.fetched_at.slice(0, 10)}.`}
    </p>
  );
}

/** A sector's driver series, on its segment panels; links to the Macro page with the series highlighted. */
export function MacroStrip({ sectorId }: { sectorId: string }) {
  const d = useData(`macro-sector:${sectorId}`, () => api.macroSector(sectorId));
  if (!d.data?.length) return null;
  return (
    <div className="mx-strip" aria-label="Macro drivers">
      {d.data.map((s) => (
        <Link key={s.id} className="mx-chip" to={`/macro?focus=${encodeURIComponent(s.id)}`} title={`${s.label} (${showPeriod(s)}); see it on the Macro page`}>
          <span className="l">{fullLabel(s)}</span>
          <span className="v">
            {showMacro(s, s.value)}
            {s.change != null && <span className="muted"> {showChange(s)} 1Y</span>}
          </span>
          <span className="w">{s.why}</span>
        </Link>
      ))}
    </div>
  );
}
