// Correlations (/macro?v=corr): a matrix of the chosen series, one pair in depth (rolling correlation, scatter, which
// moves first), what changed lately, and what each US sector reacts to. The maths is in correlate.ts; the state lives
// in the URL: f = grid, w = window in years (0 = all), s = series, x and y = the pair, abs=1 = sectors not market-adjusted.
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api, type AlignedSeries, type MacroAligned, type MacroFreq } from "./api";
import { changes, DEFAULT_YEARS, describe, fit, isClear, leadLag, MAX_LAG, noise, pearson, relative, ROLL, rolling, shifts, windowStart, YEARS, type Corr, type Num } from "./correlate";
import TimeChart from "./MacroChart";
import { fullLabel, showDate, showDiff, ticks } from "./macro";
import { chainUrl, usePageLabel } from "./shell";
import { useData } from "./useData";

const FREQS: { id: MacroFreq; label: string; one: string; many: string; title: string }[] = [
  { id: "weekly", label: "Weekly", one: "week", many: "weeks", title: "Market series only: the most observations" },
  { id: "monthly", label: "Monthly", one: "month", many: "months", title: "Adds inflation, jobs, M2 and other monthly releases" },
  { id: "quarterly", label: "Quarterly", one: "quarter", many: "quarters", title: "Adds GDP, the national debt and its interest" },
];
const SETS: { id: string; label: string; freq?: MacroFreq; ids: string[] }[] = [
  { id: "cross", label: "Cross-asset", ids: ["SP500", "NASDAQNQUSS", "NASDAQNQEM", "DGS2", "DGS10", "DFII10", "T10YIE", "BAA10Y", "VIXCLS", "DTWEXBGS", "DCOILWTICO", "CBBTCUSD"] },
  { id: "prices", label: "Inflation", freq: "monthly", ids: ["CPIAUCSL", "PCEPILFE", "PPIACO", "CES0500000003", "MICH", "EXPINF1YR", "T10YIE", "DGS10", "DFF", "DCOILWTICO", "PALLFNFINDEXM", "NASDAQCOM"] },
  { id: "cycle", label: "Growth and jobs", freq: "monthly", ids: ["CFNAI", "INDPRO", "PAYEMS", "UNRATE", "JTSJOL", "RSAFS", "UMCSENT", "HOUST", "T10Y3M", "BAA10Y", "PCOPPUSDM", "NASDAQCOM"] },
  { id: "money", label: "Money and debt", freq: "quarterly", ids: ["M2LEVEL", "WALCL", "NETLIQ", "DFF", "GFDEBTN", "GFDEGDQ188S", "DEFICITGDP", "INTTAX", "DGS10", "THREEFYTP10", "DTWEXBGS", "NASDAQCOM"] },
];
const FACTORS = ["DGS10", "DFII10", "T10YIE", "T10Y2Y", "BAA10Y", "VIXCLS", "DCOILWTICO", "DTWEXBGS", "NFCI"];
const MARKET = "NASDAQNQUSL";
const MAX_SERIES = 16;

/** Indigo for moving together, orange for moving apart, paler as the link gets weaker; none when it could be noise. */
function tint(c: Corr) {
  if (c.r == null || !isClear(c)) return undefined;
  return { background: `color-mix(in oklab, var(${c.r > 0 ? "--l2" : "--l3"}) ${Math.round(12 + 58 * Math.min(1, Math.abs(c.r)))}%, var(--card))` };
}
const showR = (r: number | null) => (r == null ? "–" : `${r < 0 && Math.abs(r) >= 0.005 ? "−" : ""}${Math.abs(r).toFixed(2)}`);
/** A change on a series' own scale: log changes back to percent. */
const showMove = (s: AlignedSeries, v: number) => {
  if (s.kind === "rate") return showDiff(s, v);
  const p = 100 * (Math.exp(v) - 1);
  return `${p < 0 ? "−" : "+"}${Math.abs(p).toFixed(1)}%`;
};
const monthOf = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

export default function MacroCorr() {
  const [params, setParams] = useSearchParams();
  const { hash } = useLocation();
  const freq = FREQS.find((f) => f.id === params.get("f")) ?? FREQS[1];
  const w = params.get("w");
  const years = w != null && YEARS[freq.id].includes(Number(w)) ? Number(w) : DEFAULT_YEARS[freq.id];
  const data = useData(`macro-aligned:${freq.id}`, () => api.macroAligned(freq.id));
  const a = data.data;
  usePageLabel("Macro correlations");

  const set = (changed: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changed)) v == null ? next.delete(k) : next.set(k, v);
    setParams(next, { replace: true });
  };
  useEffect(() => {
    if (a && hash === "#sectors") document.getElementById("sectors")?.scrollIntoView({ block: "start" });
  }, [a, hash]);

  const by = useMemo(() => new Map((a?.series ?? []).map((s) => [s.id, s])), [a]);
  const ch = useMemo(() => Object.fromEntries((a?.series ?? []).map((s) => [s.id, changes(s)])) as Record<string, Num[]>, [a]);

  const chosen = params.get("s")?.split(",").filter(Boolean) ?? SETS[0].ids;
  const ids = chosen.filter((id) => by.has(id));
  const left = chosen.filter((id) => !by.has(id));
  const activeSet = SETS.find((s) => s.ids.join() === chosen.join());
  const from = a ? windowStart(a.periods.length, freq.id, years) : 0;

  const pick = (k: "x" | "y", other: string | null) => {
    const id = params.get(k);
    if (id && by.has(id)) return id;
    // by default the 10-year yield against stocks, when the table has them
    const usual = (k === "x" ? ["DGS10"] : ["SP500", "NASDAQCOM"]).filter((i) => ids.includes(i));
    return [...usual, ...ids].find((i) => i !== other) ?? null;
  };
  const x = pick("x", params.get("y"));
  const y = pick("y", x);

  const controls = (
    <div className="mx-bar-row">
      <div className="seg" role="group" aria-label="Changes measured over">
        {FREQS.map((f) => (
          <button key={f.id} aria-pressed={f.id === freq.id} title={f.title} onClick={() => set({ f: f.id === "monthly" ? null : f.id, w: null })}>
            {f.label}
          </button>
        ))}
      </div>
      <div className="seg" role="group" aria-label="Window">
        {YEARS[freq.id].map((n) => (
          <button key={n} aria-pressed={n === years} onClick={() => set({ w: n === DEFAULT_YEARS[freq.id] ? null : String(n) })}>
            {n ? `${n}Y` : "Max"}
          </button>
        ))}
      </div>
      {a && a.periods.length > 0 && (
        <p className="muted">
          {freq.label} changes, {monthOf(a.periods[from])} to {freq.id === "weekly" ? showDate(a.periods[a.periods.length - 1]) : monthOf(a.periods[a.periods.length - 1])}
        </p>
      )}
    </div>
  );
  if (data.error) return <>{controls}<div className="panel z"><h2>No correlation data</h2><p className="sub">{data.error}</p></div></>;
  if (!a) return <>{controls}<div className="panel z skeleton tall" /></>;
  if (!a.series.length)
    return (
      <div className="panel z">
        <h2>No macro data yet</h2>
        <p className="sub">
          Fetch it with <code>uv run vce macro</code> in <code>backend/</code>.
        </p>
      </div>
    );
  const start = { a, by, ch, from, freq };
  return (
    <>
      {controls}
      <section className="panel mx-panel" aria-labelledby="mc-h">
        <h2 id="mc-h">What moves together</h2>
        <p className="sub">
          Correlation of {freq.one}ly changes, from −1 (opposite) to +1 (in step). Coloured cells are clear of chance; the rest are not. Pick a cell to look into the pair.
        </p>
        <div className="mx-sets">
          {SETS.map((s) => (
            <button key={s.id} className="pill" aria-pressed={s === activeSet}
              onClick={() => set({ s: s === SETS[0] ? null : s.ids.join(), x: null, y: null, ...(s.freq && s.freq !== freq.id ? { f: s.freq === "monthly" ? null : s.freq, w: null } : {}) })}>
              {s.label}
            </button>
          ))}
          <AddSeries series={a.series} ids={chosen} onAdd={(id) => set({ s: [...chosen, id].join() })} />
        </div>
        {left.length > 0 && <p className="note">{left.length} of the chosen series {left.length > 1 ? "are" : "is"} not published {freq.id}, so not shown here.</p>}
        <Matrix {...start} ids={ids} x={x} y={y} onPair={(px, py) => set({ x: px, y: py })} onRemove={ids.length > 2 ? (id) => set({ s: chosen.filter((c) => c !== id).join() }) : undefined} />
        <Legend />
      </section>
      {x && y && x !== y && <Pair {...start} x={by.get(x)!} y={by.get(y)!} onPick={(k, id) => set({ [k]: id })} onSwap={() => set({ x: y, y: x })} />}
      <div className="mx-grid">
        <Shifts {...start} ids={ids} onPair={(px, py) => set({ x: px, y: py })} />
        <Reading />
      </div>
      <Sectors {...start} absolute={params.get("abs") === "1"} onAbsolute={(on) => set({ abs: on ? "1" : null })} onPair={(px, py) => set({ x: px, y: py })} />
    </>
  );
}

type Start = { a: MacroAligned; by: Map<string, AlignedSeries>; ch: Record<string, Num[]>; from: number; freq: (typeof FREQS)[number] };

function Options({ series }: { series: AlignedSeries[] }) {
  const groups = new Map<string, AlignedSeries[]>();
  for (const s of series) groups.set(GROUP[s.panel] ?? "Other", [...(groups.get(GROUP[s.panel] ?? "Other") ?? []), s]);
  return (
    <>
      {[...groups].map(([g, items]) => (
        <optgroup key={g} label={g}>
          {items.map((s) => (
            <option key={s.id} value={s.id}>
              {fullLabel(s)}
            </option>
          ))}
        </optgroup>
      ))}
    </>
  );
}
const GROUP: Record<string, string> = {
  equity: "Equity",
  market: "Equity",
  sectors: "US sectors",
  rates: "Rates",
  curve: "Rates",
  inflation: "Inflation and expectations",
  growth: "Growth and jobs",
  consumer: "Consumers and housing",
  money: "Money and the Fed",
  debt: "Government debt",
  credit: "Credit",
  buckets: "Credit",
  commodities: "Commodities and currencies",
};

function AddSeries(p: { series: AlignedSeries[]; ids: string[]; onAdd: (id: string) => void }) {
  if (p.ids.length >= MAX_SERIES) return <span className="muted">{MAX_SERIES} series is the most the table shows.</span>;
  return (
    <select className="mx-add" aria-label="Add a series" value="" onChange={(e) => e.target.value && p.onAdd(e.target.value)}>
      <option value="">Add a series…</option>
      <Options series={p.series.filter((s) => !p.ids.includes(s.id))} />
    </select>
  );
}

function Matrix(p: Start & { ids: string[]; x: string | null; y: string | null; onPair: (x: string, y: string) => void; onRemove?: (id: string) => void }) {
  const { ids, ch, by, from } = p;
  const cells = useMemo(() => ids.map((r, i) => ids.slice(0, i).map((c) => pearson(ch[c], ch[r], from))), [ids.join(), ch, from]); // eslint-disable-line react-hooks/exhaustive-deps
  if (ids.length < 2) return <p className="note">Add at least two series.</p>;
  return (
    <div className="scroll">
      <table className="mx-cor">
        <thead>
          <tr>
            <td />
            {ids.slice(0, -1).map((c) => (
              <th key={c} scope="col">
                <span>{fullLabel(by.get(c)!)}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ids.map((r, i) => (
            <tr key={r}>
              <th scope="row">
                {fullLabel(by.get(r)!)}
                {p.onRemove && (
                  <button className="mx-x" aria-label={`Remove ${by.get(r)!.label}`} title="Remove" onClick={() => p.onRemove!(r)}>
                    ×
                  </button>
                )}
              </th>
              {cells[i].map((c, j) => {
                const on = (ids[j] === p.x && r === p.y) || (ids[j] === p.y && r === p.x);
                return (
                  <td key={ids[j]}>
                    <button className={`mx-c${isClear(c) ? "" : " faint"}`} style={tint(c)} aria-pressed={on} onClick={() => p.onPair(ids[j], r)}
                      title={`${by.get(ids[j])!.label} and ${by.get(r)!.label}: ${showR(c.r)}, ${describe(c)}, ${c.n} ${p.freq.many}`}>
                      {showR(c.r)}
                    </button>
                  </td>
                );
              })}
              {ids.slice(i, -1).map((c) => (
                <td key={c} />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Legend() {
  return (
    <p className="mx-legend">
      <span>−1 moves opposite</span>
      <span className="mx-ramp" aria-hidden="true" />
      <span>+1 moves together</span>
      <span>Grey figures: could be chance</span>
    </p>
  );
}

function Pair(p: Start & { x: AlignedSeries; y: AlignedSeries; onPick: (k: "x" | "y", id: string) => void; onSwap: () => void }) {
  const { a, ch, from, freq, x, y } = p;
  const xs = ch[x.id];
  const ys = ch[y.id];
  const f = useMemo(() => fit(xs, ys, from), [xs, ys, from]);
  const c = pearson(xs, ys, from);
  const roll = useMemo(() => rolling(xs, ys, ROLL[freq.id]).flatMap((r, i) => (r == null ? [] : [[a.periods[i], r] as [string, number]])), [xs, ys, freq.id, a.periods]);
  const all = pearson(xs, ys);
  const lags = useMemo(() => leadLag(xs, ys, MAX_LAG[freq.id], from), [xs, ys, freq.id, from]);
  const best = lags.reduce((m, l) => (Math.abs(l.r ?? 0) > Math.abs(m.r ?? 0) ? l : m), lags[MAX_LAG[freq.id]]);
  const zero = lags[MAX_LAG[freq.id]];
  // a peak away from zero counts only when it is clear of chance after looking at every lag, and beats lag zero
  const strict = Math.tanh(3 / Math.sqrt(Math.max(1, best.n - 3)));
  const leads = best.lag !== 0 && best.r != null && Math.abs(best.r) >= strict && Math.abs(best.r) > Math.abs(zero.r ?? 0) + 0.05;
  const [lx, ly] = [fullLabel(x), fullLabel(y)];
  return (
    <section className="panel mx-panel mx-pair" aria-labelledby="mp-h">
      <h2 id="mp-h">
        {lx} and {ly}
      </h2>
      <div className="mx-sets">
        <select className="mx-add" aria-label="First series" value={x.id} onChange={(e) => p.onPick("x", e.target.value)}>
          <Options series={a.series.filter((s) => s.id !== y.id)} />
        </select>
        <button className="pill" onClick={p.onSwap} title="Swap the two">
          Swap
        </button>
        <select className="mx-add" aria-label="Second series" value={y.id} onChange={(e) => p.onPick("y", e.target.value)}>
          <Options series={a.series.filter((s) => s.id !== x.id)} />
        </select>
      </div>
      <p className="mx-say">
        {f ? (
          <>
            <b>
              {showR(c.r)}, {describe(c)}
            </b>{" "}
            over {c.n} {freq.many}.{" "}
            {isClear(c) && (
              <>
                A typical {freq.one}ly rise in {lx} ({showMove(x, f.sdx)}) went with {showMove(y, f.slope * f.sdx)} in {ly} on average.{" "}
              </>
            )}
            {leads && best.r != null && (
              <>
                The link is strongest when {best.lag > 0 ? lx : ly} moves {Math.abs(best.lag)} {Math.abs(best.lag) > 1 ? freq.many : freq.one} earlier ({showR(best.r)}).
              </>
            )}
          </>
        ) : (
          `Only ${c.n} ${freq.many} have both series in this window; at least 12 are needed.`
        )}
      </p>
      <div className="mx-three">
        <div>
          <h3>How the link changed</h3>
          <p className="sub">
            Correlation over the {ROLL[freq.id]} {freq.many} to each date, all stored history
          </p>
          <TimeChart lines={[{ id: "r", label: "Correlation", points: roll }]} show={(v) => showR(v)} y={[-1, 1]} recessions={a.recessions} monthly={freq.id !== "weekly"}
            mark={all.r == null ? undefined : { value: all.r, label: `whole history ${showR(all.r)}` }} />
        </div>
        <div>
          <h3>Every {freq.one}</h3>
          <p className="sub">Changes in both, with the average line; the last 12 {freq.many} filled</p>
          {f ? <Dots x={x} y={y} xs={xs} ys={ys} from={from} periods={a.periods} line={f} weekly={freq.id === "weekly"} /> : <p className="note">Too little data in this window.</p>}
        </div>
        <div>
          <h3>Which moves first</h3>
          <p className="sub">
            Correlation when one is shifted; bars past the dashed lines are clear of chance
          </p>
          <Lags lags={lags} x={lx} y={ly} freq={freq} />
        </div>
      </div>
    </section>
  );
}

const W = 360,
  H = 210,
  B = { l: 50, r: W - 8, t: 10, b: H - 38 };

function Dots(p: { x: AlignedSeries; y: AlignedSeries; xs: Num[]; ys: Num[]; from: number; periods: string[]; line: { slope: number; intercept: number }; weekly: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const pts = p.periods.flatMap((d, i) => (i >= p.from && p.xs[i] != null && p.ys[i] != null ? [{ d, i, x: p.xs[i] as number, y: p.ys[i] as number }] : []));
  const range = (vs: number[]): [number, number] => {
    const lo = Math.min(...vs);
    const hi = Math.max(...vs);
    return [lo - (hi - lo) * 0.05, hi + (hi - lo) * 0.05];
  };
  const X = range(pts.map((q) => q.x));
  const Y = range(pts.map((q) => q.y));
  const sx = (v: number) => B.l + ((v - X[0]) / (X[1] - X[0])) * (B.r - B.l);
  const sy = (v: number) => B.b - ((v - Y[0]) / (Y[1] - Y[0])) * (B.b - B.t);
  const recent = p.periods.length - 12;
  const h = pts.find((q) => q.i === hover);
  return (
    <figure className="mx-chart">
      <div className="mx-plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${pts.length} changes in ${p.x.label} against ${p.y.label}`} onPointerLeave={() => setHover(null)}
          onPointerMove={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const mx = ((e.clientX - r.left) / r.width) * W;
            const my = ((e.clientY - r.top) / r.height) * H;
            let best = -1;
            let bd = 18 ** 2;
            for (const q of pts) {
              const d = (sx(q.x) - mx) ** 2 + (sy(q.y) - my) ** 2;
              if (d < bd) [bd, best] = [d, q.i];
            }
            setHover(best < 0 ? null : best);
          }}>
          {ticks(Y[0], Y[1]).map((v) => (
            <g key={`y${v}`}>
              <line x1={B.l} x2={B.r} y1={sy(v)} y2={sy(v)} stroke={v === 0 ? "var(--na)" : "var(--line)"} />
              <text x={B.l - 5} y={sy(v) + 4} textAnchor="end" className="mx-ax">
                {tick(p.y, v)}
              </text>
            </g>
          ))}
          {ticks(X[0], X[1], 3).map((v) => (
            <g key={`x${v}`}>
              <line x1={sx(v)} x2={sx(v)} y1={B.t} y2={B.b} stroke={v === 0 ? "var(--na)" : "var(--line)"} />
              <text x={sx(v)} y={B.b + 14} textAnchor="middle" className="mx-ax">
                {tick(p.x, v)}
              </text>
            </g>
          ))}
          <text x={B.r} y={H - 5} textAnchor="end" className="mx-ax">
            Change in {fullLabel(p.x)} →
          </text>
          <clipPath id="mx-clip">
            <rect x={B.l} y={B.t} width={B.r - B.l} height={B.b - B.t} />
          </clipPath>
          <line clipPath="url(#mx-clip)" x1={sx(X[0])} x2={sx(X[1])} y1={sy(p.line.intercept + p.line.slope * X[0])} y2={sy(p.line.intercept + p.line.slope * X[1])} stroke="var(--mute)" strokeWidth="1.5" />
          {pts.map((q) => (
            <circle key={q.i} cx={sx(q.x)} cy={sy(q.y)} r={q.i === hover ? 5.5 : 3.8} className={`mx-dot${q.i >= recent ? " new" : ""}`} />
          ))}
        </svg>
        {h && (
          <div className="mx-tip" style={sx(h.x) > W / 2 ? { right: `${100 - (sx(h.x) / W) * 100 + 3}%` } : { left: `${(sx(h.x) / W) * 100 + 3}%` }}>
            <div className="muted">{p.weekly ? `Week to ${showDate(h.d)}` : monthOf(h.d)}</div>
            <div>
              <b>{showMove(p.x, h.x)}</b> {p.x.label}
            </div>
            <div>
              <b>{showMove(p.y, h.y)}</b> {p.y.label}
            </div>
          </div>
        )}
      </div>
    </figure>
  );
}
/** Axis label for a change: short, with no plus sign. */
const tick = (s: AlignedSeries, v: number) => (v === 0 ? "0" : s.kind === "price" ? `${v < 0 ? "−" : ""}${Number(Math.abs(v * 100).toPrecision(3))}%` : `${v < 0 ? "−" : ""}${Number(Math.abs(v).toPrecision(3))}`);

function Lags(p: { lags: ReturnType<typeof leadLag>; x: string; y: string; freq: Start["freq"] }) {
  const [hover, setHover] = useState<number | null>(null);
  const n = p.lags.length;
  const step = (B.r - B.l) / n;
  const top = Math.max(0.4, ...p.lags.map((l) => Math.abs(l.r ?? 0))) * 1.08;
  const sy = (v: number) => (B.t + B.b) / 2 - (v / top) * ((B.b - B.t) / 2);
  const max = (n - 1) / 2;
  const limit = noise(Math.min(...p.lags.map((l) => l.n)));
  const h = hover == null ? null : p.lags[hover];
  return (
    <figure className="mx-chart">
      <div className="mx-plot">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Correlation at each lead and lag" onPointerLeave={() => setHover(null)}>
          {ticks(-top, top).map((v) => (
            <g key={v}>
              <line x1={B.l} x2={B.r} y1={sy(v)} y2={sy(v)} stroke={v === 0 ? "var(--na)" : "var(--line)"} />
              <text x={B.l - 5} y={sy(v) + 4} textAnchor="end" className="mx-ax">
                {showR(v)}
              </text>
            </g>
          ))}
          {limit < top &&
            [limit, -limit].map((v) => <line key={v} x1={B.l} x2={B.r} y1={sy(v)} y2={sy(v)} stroke="var(--mute)" strokeDasharray="4 3" />)}
          {p.lags.map((l, i) => {
            const x = B.l + i * step;
            const v = l.r ?? 0;
            return (
              <g key={l.lag} onPointerEnter={() => setHover(i)}>
                <rect x={x} y={B.t} width={step} height={B.b - B.t} fill={hover === i ? "var(--glow)" : "transparent"} />
                <rect x={x + 1} y={Math.min(sy(0), sy(v))} width={Math.max(1, step - 2)} height={Math.abs(sy(v) - sy(0))} rx="2" fill={l.lag === 0 ? "var(--l1)" : "var(--l2)"} />
              </g>
            );
          })}
          <text x={B.l + (max + 0.5) * step} y={B.b + 14} textAnchor="middle" className="mx-ax">
            same {p.freq.one}
          </text>
          <text x={B.l} y={H - 5} className="mx-ax">
            ← {cut(p.y)} first
          </text>
          <text x={B.r} y={H - 5} textAnchor="end" className="mx-ax">
            {cut(p.x)} first →
          </text>
        </svg>
        {h && (
          <div className="mx-tip" style={h.lag > 0 ? { right: "50%" } : { left: "52%" }}>
            <b>{showR(h.r)}</b> {h.lag === 0 ? `same ${p.freq.one}` : `${h.lag > 0 ? p.x : p.y} ${Math.abs(h.lag)} ${Math.abs(h.lag) > 1 ? p.freq.many : p.freq.one} earlier`}
          </div>
        )}
      </div>
    </figure>
  );
}
const cut = (s: string) => (s.length > 24 ? s.slice(0, 23).trimEnd() + "…" : s);

function Shifts(p: Start & { ids: string[]; onPair: (x: string, y: string) => void }) {
  const size = ROLL[p.freq.id];
  const rows = useMemo(() => shifts(p.ch, p.ids, size).slice(0, 8), [p.ch, p.ids.join(), size]); // eslint-disable-line react-hooks/exhaustive-deps
  const name = (id: string) => fullLabel(p.by.get(id)!);
  return (
    <section className="panel mx-panel" aria-labelledby="ms-h">
      <h2 id="ms-h">What changed</h2>
      <p className="sub">
        Pairs in the table whose link over the last {size} {p.freq.many} differs from all the years before by more than chance
      </p>
      {rows.length ? (
        <table className="fin mx-shift">
          <thead>
            <tr>
              <th scope="col">Pair</th>
              <th scope="col">Before</th>
              <th scope="col">Now</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.a + s.b}>
                <th scope="row">
                  <button className="mx-link" onClick={() => p.onPair(s.a, s.b)}>
                    {name(s.a)} and {name(s.b)}
                  </button>
                </th>
                <td className="num">{showR(s.before.r)}</td>
                <td className="num">
                  <b>{showR(s.now.r)}</b>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="note">No pair in the table has changed by more than chance would explain.</p>
      )}
    </section>
  );
}

function Reading() {
  return (
    <section className="panel z mx-panel" aria-labelledby="mr-h">
      <h2 id="mr-h">Reading these figures</h2>
      <ul className="mx-how">
        <li>Correlations use changes, not levels: % changes for prices and money amounts, differences for rates, spreads and percentages. Two series that both just grow would otherwise look tied.</li>
        <li>A correlation says two things moved together, not that one caused the other. It is one average over the window, and links break: check how the link changed.</li>
        <li>Clear of chance means beyond the 95% range for unrelated series. With 66 pairs in a table, about three pass by luck.</li>
        <li>Some pairs are tied by construction: the 10Y yield is its real yield plus breakeven inflation, and net liquidity contains the Fed's balance sheet.</li>
        <li>Economic data come out weeks after the month they describe and get revised, so a series that seems to move first may not have been known first. IMF commodity prices are monthly averages, which softens their links to month-end prices.</li>
        <li>FRED carries the S&amp;P 500 and Dow for ten years and ICE BofA spreads for about three, so their windows are shorter; the cell's tooltip gives the count.</li>
      </ul>
    </section>
  );
}

function Sectors(p: Start & { absolute: boolean; onAbsolute: (on: boolean) => void; onPair: (x: string, y: string) => void }) {
  const { a, ch, by, from } = p;
  const sectors = a.series.filter((s) => s.sector);
  const factors = FACTORS.filter((f) => by.has(f));
  const market = ch[MARKET];
  const adjust = !p.absolute && !!market;
  const rows = useMemo(
    () =>
      sectors.map((s) => {
        const ys = adjust ? relative(ch[s.id], market) : ch[s.id];
        return { s, cells: factors.map((f) => ({ f, c: pearson(ch[f], ys, from), line: fit(ch[f], ys, from) })) };
      }),
    [a, ch, from, adjust], // eslint-disable-line react-hooks/exhaustive-deps
  );
  if (!sectors.length || !factors.length) return null;
  return (
    <section className="panel mx-panel mx-pair" id="sectors" aria-labelledby="mse-h">
      <h2 id="mse-h">What each sector reacts to</h2>
      <p className="sub">
        {adjust
          ? "Correlation of each sector's return over the market's (US large caps) with the change in each driver: what sets the sector apart from the market"
          : "Correlation of each sector's own return with the change in each driver; most of it is the whole market moving"}
      </p>
      <div className="seg mx-inline" role="group" aria-label="Sector return">
        <button aria-pressed={!p.absolute} onClick={() => p.onAbsolute(false)}>
          Against the market
        </button>
        <button aria-pressed={p.absolute} onClick={() => p.onAbsolute(true)}>
          Own return
        </button>
      </div>
      <div className="scroll">
        <table className="mx-cor wide">
          <thead>
            <tr>
              <td />
              {factors.map((f) => (
                <th key={f} scope="col">
                  <span>{fullLabel(by.get(f)!)}</span>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ s, cells }) => (
              <tr key={s.id}>
                <th scope="row">
                  <Link to={chainUrl("market", { link: s.sector })}>{s.label}</Link>
                </th>
                {cells.map(({ f, c, line }) => (
                  <td key={f}>
                    <button className={`mx-c${isClear(c) ? "" : " faint"}`} style={tint(c)}
                      onClick={() => {
                        p.onPair(f, s.id);
                        document.getElementById("mp-h")?.scrollIntoView({ block: "start", behavior: "smooth" });
                      }}
                      title={`${s.label} and ${by.get(f)!.label}: ${showR(c.r)}, ${describe(c)}, ${c.n} ${p.freq.many}.${line ? ` A typical rise (${showMove(by.get(f)!, line.sdx)}) went with ${showMove(s, line.slope * line.sdx)}${adjust ? " against the market" : ""}.` : ""}`}>
                      {showR(c.r)}
                    </button>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Nasdaq US Benchmark sector indices, without dividends; consumer discretionary and staples start in September 2020. Telecommunications stands in for our media and telecom sector.
        A cell opens the pair above on the sector's own return.
      </p>
    </section>
  );
}
