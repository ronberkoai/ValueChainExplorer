// Macro & markets page: equity, rates, credit, the economy and sector drivers, from FRED and Damodaran
// (`vce macro` fetches them). The window (?r=months) and a highlighted series (?focus=ID) live in the URL.
// MacroStrip shows a sector's few driver series on its segment panels and links here.
import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type MacroOverview, type MacroPanel, type MacroSeries, type YieldCurve } from "./api";
import { polyline, rangePos, showChange, showDate, showMacro, ticks, windowLabel, WINDOWS, type Box } from "./macro";
import { usePageLabel } from "./shell";
import { STATIC } from "./static";
import { useData } from "./useData";

const PANELS: { key: MacroPanel | "drivers"; title: string; sub: string }[] = [
  { key: "equity", title: "Equity", sub: "Index levels, volatility and the price of risk" },
  { key: "rates", title: "Rates", sub: "US Treasury curve today, a month ago and a year ago" },
  { key: "credit", title: "Credit", sub: "ICE BofA option-adjusted spreads; the bar shows today within the window's range" },
  { key: "economy", title: "Economy", sub: "Inflation, growth, jobs and money" },
  { key: "drivers", title: "Sector drivers", sub: "Prices and activity the sector strips link to" },
];
const DEFAULT_CHART: Record<string, string[]> = {
  equity: ["SP500"],
  credit: ["BAMLH0A0HYM2", "BAMLC0A4CBBB", "BAMLC0A0CM"],
  economy: ["CPIAUCSL", "PCEPILFE", "T10YIE"],
};
const COLORS = ["var(--co2)", "var(--neg)", "var(--mute)"];

export default function Macro() {
  const [params, setParams] = useSearchParams();
  const months = WINDOWS.includes(Number(params.get("r"))) ? Number(params.get("r")) : 12;
  const focus = params.get("focus");
  const data = useData(`macro:${months}`, () => api.macro(months));
  const o = data.data ?? data.stale;
  usePageLabel(`Macro & markets · ${windowLabel(months)}`);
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
    <section className="band">
      <div className="head mx-head">
        <div>
          <h1>Macro &amp; markets</h1>
          <p>{o?.as_of ? `Latest daily close ${showDate(o.as_of)}; monthly and quarterly series as released.` : "Loading…"}</p>
        </div>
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
          <div className={`mx-grid${data.data ? "" : " busy"}`}>
            {PANELS.map((p) => (
              <Panel key={p.key} o={o} panel={p} focus={focus} onFocus={(id) => set("focus", id)} />
            ))}
          </div>
          <Sources o={o} />
        </>
      )}
    </section>
  );
}

function Empty({ message }: { message: string }) {
  return (
    <section className="band">
      <div className="panel z">
        <h2>No market data yet</h2>
        <p className="sub">{message}</p>
        {!STATIC && (
          <p className="note">
            Fetch it with <code>uv run vce macro</code> in <code>backend/</code>: FRED and Damodaran's monthly implied ERP, no key
            needed.
          </p>
        )}
      </div>
    </section>
  );
}

function Panel(p: {
  o: MacroOverview;
  panel: (typeof PANELS)[number];
  focus: string | null;
  onFocus: (id: string) => void;
}) {
  const items = p.o.panels[p.panel.key as MacroPanel] ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  if (!items.length) return null;
  const inPanel = (id: string | null) => (id && items.some((s) => s.id === id) ? id : null);
  const chosen = inPanel(picked) ?? inPanel(p.focus);
  const ids = chosen ? [chosen] : (DEFAULT_CHART[p.panel.key] ?? [items[0].id]).filter((id) => items.some((s) => s.id === id));
  const shown = ids.map((id) => items.find((s) => s.id === id)!);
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
            on={ids.includes(s.id) && p.panel.key !== "rates"}
            focus={p.focus === s.id}
            bar={p.panel.key === "credit"}
            onClick={() => {
              setPicked(s.id === picked ? null : s.id);
              p.onFocus(s.id);
            }}
          />
        ))}
      </div>
      {p.panel.key === "rates" && p.o.curve ? (
        <Curve c={p.o.curve} />
      ) : (
        <Lines series={shown} />
      )}
    </section>
  );
}

function Tile(p: { s: MacroSeries; months: number; on: boolean; focus: boolean; bar: boolean; onClick: () => void }) {
  const s = p.s;
  const ch = showChange(s);
  const up = (s.change ?? 0) >= 0;
  return (
    <button
      id={`mx-${s.id}`}
      className={`kpi mx-tile${p.on ? " on" : ""}${p.focus ? " focus" : ""}`}
      onClick={p.onClick}
      aria-pressed={p.on}
      title={`${s.label}${s.transform === "yoy" ? ", year on year" : ""}: ${showMacro(s, s.value)} on ${showDate(s.date)}. ${s.source === "fred" ? `FRED ${s.id}` : "Damodaran"}${s.attribution ? `, © ${s.attribution}` : ""}`}
    >
      <span className="l">
        {s.label}
        {s.transform === "yoy" && ", y/y"}
      </span>
      <span className="fig-n">{showMacro(s, s.value)}</span>
      <span className="r">
        {ch && <span className={up ? "mx-up" : "mx-dn"}>{ch}</span>} {ch && `over ${windowLabel(p.months)}`}
        {s.freq !== "daily" && <span className="mx-when"> · {showDate(s.date)}</span>}
      </span>
      {p.bar && s.low != null && s.high != null && (
        <span className="mx-bar" aria-label={`Range ${showMacro(s, s.low)} to ${showMacro(s, s.high)}`}>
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
  H = 200,
  BOX: Box = { l: 46, r: W - 10, t: 10, b: H - 24 };

function Lines({ series }: { series: MacroSeries[] }) {
  const all = series.flatMap((s) => s.points ?? []);
  if (all.length < 2) return null;
  const ts = all.map((p) => Date.parse(p[0]));
  const ys = all.map((p) => p[1]);
  const x: [number, number] = [Math.min(...ts), Math.max(...ts)];
  const pad = (Math.max(...ys) - Math.min(...ys)) * 0.08 || 1;
  const y: [number, number] = [Math.min(...ys) - pad, Math.max(...ys) + pad];
  const unit = series[0];
  const sy = (v: number) => BOX.b - ((v - y[0]) / (y[1] - y[0])) * (BOX.b - BOX.t);
  const sx = (t: number) => BOX.l + ((t - x[0]) / (x[1] - x[0] || 1)) * (BOX.r - BOX.l);
  const xt = [0, 1, 2, 3].map((i) => x[0] + ((x[1] - x[0]) * i) / 3);
  return (
    <figure className="mx-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={series.map((s) => s.label).join(", ")}>
        {ticks(y[0], y[1]).map((t) => (
          <g key={t}>
            <line x1={BOX.l} x2={BOX.r} y1={sy(t)} y2={sy(t)} stroke="var(--line)" />
            <text x={BOX.l - 6} y={sy(t) + 4} textAnchor="end" className="mx-ax">
              {showMacro(unit, t)}
            </text>
          </g>
        ))}
        {xt.map((t, i) => (
          <text key={t} x={sx(t)} y={H - 6} textAnchor={i === 0 ? "start" : i === 3 ? "end" : "middle"} className="mx-ax">
            {new Date(t).toLocaleDateString("en-US", { month: "short", year: "2-digit", timeZone: "UTC" })}
          </text>
        ))}
        {series.map((s, i) => (
          <polyline key={s.id} points={polyline(s.points ?? [], x, y, BOX)} fill="none" stroke={COLORS[i % COLORS.length]} strokeWidth={i ? 1.6 : 2} />
        ))}
      </svg>
      <figcaption className="mx-legend">
        {series.map((s, i) => (
          <span key={s.id}>
            <i style={{ background: COLORS[i % COLORS.length] }} />
            {s.label}
            {s.transform === "yoy" && ", y/y"}
          </span>
        ))}
      </figcaption>
    </figure>
  );
}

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
    today: { stroke: "var(--co2)", width: 2.5, dash: undefined, label: "Today" },
    month: { stroke: "var(--ghost, #b9c3e6)", width: 2, dash: undefined, label: "1 month earlier" },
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
        {c.labels.map((lb, i) => (
          <text key={lb} x={sx(c.tenors[i])} y={H - 6} textAnchor="middle" className="mx-ax">
            {lb}
          </text>
        ))}
        {[...c.lines].reverse().map((l) => (
          <polyline key={l.key} points={path(l.values)} fill="none" stroke={style[l.key].stroke} strokeWidth={style[l.key].width} strokeDasharray={style[l.key].dash} />
        ))}
        {c.lines[0].values.map((v, i) =>
          v == null ? null : (
            <circle key={i} cx={sx(c.tenors[i])} cy={sy(v)} r={3} fill="var(--co2)">
              <title>{`${c.labels[i]}: ${v.toFixed(2)}%`}</title>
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
        .filter((s) => s.source === "fred")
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
        <Link key={s.id} className="mx-chip" to={`/macro?focus=${encodeURIComponent(s.id)}`} title={`${s.label} on ${showDate(s.date)}; see it on the Macro page`}>
          <span className="l">
            {s.label}
            {s.transform === "yoy" && ", y/y"}
          </span>
          <span className="v">
            {showMacro(s, s.value)}
            {s.change != null && <span className={(s.change ?? 0) >= 0 ? "mx-up" : "mx-dn"}> {showChange(s)} 1Y</span>}
          </span>
          <span className="w">{s.why}</span>
        </Link>
      ))}
    </div>
  );
}
