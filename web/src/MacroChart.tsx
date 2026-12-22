// Time chart for the Macro page: up to three lines on one axis, NBER recessions shaded, and a crosshair that reads
// every line at the date under the pointer (arrow keys move it too).
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { polyline, showDate, ticks, type Box } from "./macro";

export type Line = { id: string; label: string; points: [string, number][] };
export const LINE_COLORS = ["var(--l1)", "var(--l2)", "var(--l3)"];

const WIDTH = 560,
  H = 210;

/** The width an element is drawn at, so that a chart can use it and keep its text at reading size. */
export function useWidth(ref: RefObject<Element | null>, on = true): number {
  const [w, setW] = useState(WIDTH);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!on || !el) return;
    const read = () => setW(Math.max(240, Math.round(el.getBoundingClientRect().width)) || WIDTH);
    read();
    const o = new ResizeObserver(read);
    o.observe(el);
    return () => o.disconnect();
  }, [ref, on]);
  return w;
}

export default function TimeChart(p: {
  lines: Line[];
  show: (v: number) => string;
  recessions?: [string, string][];
  /** what the shaded spans are, when not recessions */
  shadeLabel?: string;
  /** fixed y range, e.g. -1..1 for correlations */
  y?: [number, number];
  /** fixed first and last day, to line charts up under each other */
  x?: [string, string];
  /** a horizontal reference line with its label */
  mark?: { value: number; label: string };
  monthly?: boolean;
  /** how a date reads under the pointer, e.g. a quarter */
  when?: (d: string) => string;
  /** drawn at the width there is, instead of scaled to it */
  fluid?: boolean;
}) {
  const [at, setAt] = useState<number | null>(null);
  const svg = useRef<SVGSVGElement>(null);
  const plot = useRef<HTMLDivElement>(null);
  const all = p.lines.flatMap((l) => l.points);
  const W = useWidth(plot, !!p.fluid && all.length > 1);
  const BOX: Box = { l: 52, r: W - 10, t: 10, b: H - 24 };
  if (all.length < 2) return <p className="note">Not enough history in this window for a chart.</p>;
  const ts = all.map((q) => Date.parse(q[0]));
  const x: [number, number] = p.x ? [Date.parse(p.x[0]), Date.parse(p.x[1])] : [ts.reduce((a, b) => Math.min(a, b)), ts.reduce((a, b) => Math.max(a, b))];
  const ys = all.map((q) => q[1]).concat(p.mark ? [p.mark.value] : []);
  const lo = ys.reduce((a, b) => Math.min(a, b));
  const hi = ys.reduce((a, b) => Math.max(a, b));
  const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.05 || 1;
  const y = p.y ?? ([lo - pad, hi + pad] as [number, number]);
  const sx = (t: number) => BOX.l + ((t - x[0]) / (x[1] - x[0] || 1)) * (BOX.r - BOX.l);
  const sy = (v: number) => BOX.b - ((v - y[0]) / (y[1] - y[0])) * (BOX.b - BOX.t);
  const long = x[1] - x[0] > 3 * 365 * 864e5;
  const xt = [0, 1, 2, 3].map((i) => x[0] + ((x[1] - x[0]) * i) / 3);
  // the dates the crosshair stops at: those of the line with the most points
  const stops = p.lines.reduce((a, b) => (b.points.length > a.points.length ? b : a)).points.map((q) => Date.parse(q[0]));
  const nearest = (pts: [string, number][], t: number) => {
    let best: [string, number] | null = null;
    for (const q of pts) if (!best || Math.abs(Date.parse(q[0]) - t) < Math.abs(Date.parse(best[0]) - t)) best = q;
    // a line that has not started yet has no reading there
    return best && Math.abs(Date.parse(best[0]) - t) <= Math.max(100 * 864e5, (x[1] - x[0]) / 100) ? best : null;
  };
  const onMove = (e: PointerEvent) => {
    const r = svg.current!.getBoundingClientRect();
    const t = x[0] + (((e.clientX - r.left) / r.width) * W - BOX.l) * ((x[1] - x[0]) / (BOX.r - BOX.l));
    let i = 0;
    stops.forEach((s, k) => Math.abs(s - t) < Math.abs(stops[i] - t) && (i = k));
    setAt(i);
  };
  const onKey = (e: KeyboardEvent) => {
    const d = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (!d) return;
    e.preventDefault();
    e.stopPropagation();
    setAt(Math.max(0, Math.min(stops.length - 1, (at ?? stops.length - 1) + d)));
  };
  const t = at != null ? stops[Math.min(at, stops.length - 1)] : null;
  const reads = t == null ? [] : p.lines.map((l) => ({ l, q: nearest(l.points, t) }));
  const date = (d: string) => (p.when ? p.when(d) : p.monthly ? new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }) : showDate(d));
  return (
    <figure className="mx-chart">
      <div className="mx-plot" ref={plot}>
        <svg ref={svg} viewBox={`0 0 ${W} ${H}`} role="img" tabIndex={0} aria-label={`${p.lines.map((l) => l.label).join(", ")}. Arrow keys read values.`}
          onPointerMove={onMove} onPointerDown={onMove} onPointerLeave={() => setAt(null)} onBlur={() => setAt(null)} onKeyDown={onKey}>
          {(p.recessions ?? []).map(([a, b]) => {
            const x0 = Math.max(BOX.l, sx(Date.parse(a)));
            const x1 = Math.min(BOX.r, sx(Date.parse(b) + 30 * 864e5));
            return x1 > x0 ? (
              <rect key={a} x={x0} y={BOX.t} width={x1 - x0} height={BOX.b - BOX.t} className="mx-rec">
                <title>{p.shadeLabel ?? "NBER recession"}</title>
              </rect>
            ) : null;
          })}
          {ticks(y[0], y[1]).map((v) => (
            <g key={v}>
              <line x1={BOX.l} x2={BOX.r} y1={sy(v)} y2={sy(v)} stroke={v === 0 ? "var(--na)" : "var(--line)"} />
              <text x={BOX.l - 6} y={sy(v) + 4} textAnchor="end" className="mx-ax">
                {p.show(v)}
              </text>
            </g>
          ))}
          {xt.map((v, i) => (
            <text key={v} x={sx(v)} y={H - 6} textAnchor={i === 0 ? "start" : i === 3 ? "end" : "middle"} className="mx-ax">
              {new Date(v).toLocaleDateString("en-US", long ? { year: "numeric", timeZone: "UTC" } : { month: "short", year: "2-digit", timeZone: "UTC" })}
            </text>
          ))}
          {p.mark && (
            <g>
              <line x1={BOX.l} x2={BOX.r} y1={sy(p.mark.value)} y2={sy(p.mark.value)} stroke="var(--mute)" strokeDasharray="4 3" />
              <text x={BOX.r} y={sy(p.mark.value) - 5} textAnchor="end" className="mx-ax">
                {p.mark.label}
              </text>
            </g>
          )}
          {p.lines.map((l, i) => (
            <polyline key={l.id} points={polyline(l.points, x, y, BOX)} fill="none" stroke={LINE_COLORS[i]} strokeWidth="2" strokeLinejoin="round" />
          ))}
          {t != null && <line x1={sx(t)} x2={sx(t)} y1={BOX.t} y2={BOX.b} stroke="var(--mute)" />}
          {reads.map(({ l, q }, i) => q && <circle key={l.id} cx={sx(Date.parse(q[0]))} cy={sy(q[1])} r="4" fill={LINE_COLORS[i]} stroke="var(--card)" strokeWidth="2" />)}
        </svg>
        {t != null && (
          <div className="mx-tip" style={sx(t) > W / 2 ? { right: `${100 - (sx(t) / W) * 100 + 2}%` } : { left: `${(sx(t) / W) * 100 + 2}%` }}>
            {reads.map(({ l, q }, i) =>
              q ? (
                <div key={l.id}>
                  <i style={{ background: LINE_COLORS[i] }} />
                  <b>{p.show(q[1])}</b> {p.lines.length > 1 && l.label} <span className="muted">{date(q[0])}</span>
                </div>
              ) : null,
            )}
          </div>
        )}
      </div>
      {p.lines.length > 1 && (
        <figcaption className="mx-legend">
          {p.lines.map((l, i) => (
            <span key={l.id}>
              <i style={{ background: LINE_COLORS[i] }} />
              {l.label}
            </span>
          ))}
        </figcaption>
      )}
    </figure>
  );
}
