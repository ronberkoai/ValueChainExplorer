// Segment scatter: each company's revenue growth (x) against operating margin (y; return on equity
// where most companies report no margin, as banks do), sized by its segment revenue.
// Core companies are filled, partial players hollow; the focus company carries a ring. Values beyond the axis
// range are pinned to the edge and say so in the tooltip.
import { useState } from "react";
import type { LinkCompany } from "./api";
import { pct, usd } from "./format";

const W = 640,
  H = 300,
  M = { l: 44, r: 14, t: 12, b: 34 };
const X: [number, number] = [-0.3, 0.8];
const Y: [number, number] = [-0.4, 0.7];

const clamp = (v: number, [lo, hi]: [number, number]) => Math.max(lo, Math.min(hi, v));
const sx = (v: number) => M.l + ((clamp(v, X) - X[0]) / (X[1] - X[0])) * (W - M.l - M.r);
const sy = (v: number) => H - M.b - ((clamp(v, Y) - Y[0]) / (Y[1] - Y[0])) * (H - M.t - M.b);

export default function Scatter(p: { companies: LinkCompany[]; co: string | null; onCompany: (t: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const with_ = (k: string) => p.companies.filter((c) => c.metrics[k]?.value != null).length;
  const roe = with_("roe") > 2 * with_("operating_margin");
  const [y, short] = roe ? ["Return on equity", "return on equity"] : ["Operating margin", "op. margin"];
  const pts = p.companies
    .map((c) => ({ c, g: c.metrics.revenue_growth?.value, m: c.metrics[roe ? "roe" : "operating_margin"]?.value }))
    .filter((x): x is { c: LinkCompany; g: number; m: number } => x.g != null && x.m != null);
  if (pts.length < 3) return null;
  const maxRev = Math.max(...pts.map((x) => x.c.segment_revenue_usd ?? 0), 1);
  const r = (c: LinkCompany) => 4 + 14 * Math.sqrt((c.segment_revenue_usd ?? 0) / maxRev);
  // label the largest few and the focus company; the rest show on hover
  const labelled = new Set(
    pts
      .slice()
      .sort((a, b) => (b.c.segment_revenue_usd ?? 0) - (a.c.segment_revenue_usd ?? 0))
      .slice(0, 5)
      .map((x) => x.c.ticker),
  );
  if (p.co) labelled.add(p.co);
  const xt = [-0.2, 0, 0.2, 0.4, 0.6, 0.8];
  const yt = [-0.4, -0.2, 0, 0.2, 0.4, 0.6];
  const h = pts.find((x) => x.c.ticker === hover);
  const drawOrder = pts.slice().sort((a, b) => r(b.c) - r(a.c));
  return (
    <figure className="scat">
      <figcaption>
        <b>Growth against {roe ? "return on equity" : "margin"}</b>
        <span className="muted"> {"·"} size is segment revenue {"·"} </span>
        <span className="lg core">core</span> <span className="lg part">partial</span>
      </figcaption>
      <div className="scatw">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Scatter of revenue growth against ${y.toLowerCase()}`}>
          {yt.map((v) => (
            <g key={`y${v}`}>
              <line x1={M.l} x2={W - M.r} y1={sy(v)} y2={sy(v)} className={v === 0 ? "ax0" : "grid"} />
              <text x={M.l - 6} y={sy(v) + 4} textAnchor="end">
                {pct(v)}
              </text>
            </g>
          ))}
          {xt.map((v) => (
            <g key={`x${v}`}>
              <line y1={M.t} y2={H - M.b} x1={sx(v)} x2={sx(v)} className={v === 0 ? "ax0" : "grid"} />
              <text x={sx(v)} y={H - M.b + 16} textAnchor="middle">
                {pct(v)}
              </text>
            </g>
          ))}
          <text x={W - M.r} y={H - 4} textAnchor="end" className="atitle">
            Revenue growth →
          </text>
          <text x={M.l + 4} y={M.t + 10} className="atitle">
            ↑ {y}
          </text>
          {drawOrder.map(({ c, g, m }) => (
            <circle key={c.ticker} cx={sx(g)} cy={sy(m)} r={r(c)}
              className={`pt${c.core ? " core" : ""}${c.ticker === p.co ? " foc" : ""}${c.ticker === hover ? " hov" : ""}`}
              onMouseEnter={() => setHover(c.ticker)} onMouseLeave={() => setHover(null)} onClick={() => p.onCompany(c.ticker)} />
          ))}
          {pts
            .filter((x) => labelled.has(x.c.ticker))
            .map(({ c, g, m }) => (
              <text key={`l${c.ticker}`} x={sx(g) + r(c) + 3} y={sy(m) + 4} className="plab2">
                {c.ticker}
              </text>
            ))}
        </svg>
        {h && (
          <div className="tip" style={{ left: `${(sx(h.g) / W) * 100}%`, top: `${(sy(h.m) / H) * 100}%` }}>
            <b>
              {h.c.ticker} {h.c.name}
            </b>
            <div>
              Growth {pct(h.g)} {"·"} {short} {pct(h.m)}
              {(h.g !== clamp(h.g, X) || h.m !== clamp(h.m, Y)) && " · off the chart, pinned to the edge"}
            </div>
            <div className="muted">
              {usd(h.c.segment_revenue_usd)} in this segment {"·"} {Math.round(h.c.share * 100)}% of its revenue
            </div>
          </div>
        )}
      </div>
    </figure>
  );
}
