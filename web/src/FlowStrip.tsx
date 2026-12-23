// Before and after: one segment in the middle, who it buys from on the left, who it sells to on the right, and between
// them the optional mediators. Clicking a hexagon moves the middle there, so the chain can be walked step by step.
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { MetricDef, Model } from "./api";
import { companyUrl } from "./Company";
import { FiledList, share } from "./Customers";
import { around, filedEdges, graph, hexHeight, honeycomb, routes, type Edge, type Graph, type Point } from "./flows";
import { earns, fmt, usd } from "./format";
import { curve, Hex } from "./Hex";
import { chainUrl, useShell } from "./shell";

const S = 60; // hexagon side
const GUTTER = 46;
const TIP = 14; // room for outlines at the edge

type Spot = { key: string; id: string | null; at: Point; side: "up" | "down"; edge?: Edge; mediator?: boolean; more?: number; end?: string };

/** Where everything goes, with the centre hexagon at 0,0. */
export function stripSpots(g: Graph, id: string, cap: number): Spot[] {
  const a = around(g, id);
  const h = hexHeight(S);
  const out: Spot[] = [];
  for (const side of ["up", "down"] as const) {
    const dir = side === "up" ? -1 : 1;
    const other = (e: Edge) => (side === "up" ? e.from : e.to);
    const { direct, mediators } = a[side];
    let x = dir * (2 * S + GUTTER);
    if (mediators.length) {
      // a lone mediator sits above the middle, so the direct route stays visible beside it
      const ys = mediators.length === 1 ? [-0.55 * h] : mediators.map((_, i) => (i - (mediators.length - 1) / 2) * h);
      mediators.forEach((e, i) => out.push({ key: `${side}:m:${other(e)}`, id: other(e), at: { x, y: ys[i] }, side, edge: e, mediator: true }));
      x += dir * (2 * S + GUTTER);
    }
    const shown = direct.length > cap ? direct.slice(0, cap - 1) : direct;
    // customers outside the chain close the right side, when there is room for them
    const ends = side === "down" && shown.length === direct.length ? (g.nodes.get(id)?.end_markets ?? []).slice(0, Math.max(1, cap - shown.length)) : [];
    const spots = honeycomb(shown.length + ends.length + (shown.length < direct.length ? 1 : 0), S, 2, dir);
    ends.forEach((who, i) => {
      const q = spots[shown.length + i];
      out.push({ key: `end:${who}`, id: null, at: { x: x + q.x, y: q.y }, side, end: who });
    });
    shown.forEach((e, i) => out.push({ key: `${side}:${other(e)}`, id: other(e), at: { x: x + spots[i].x, y: spots[i].y }, side, edge: e }));
    if (shown.length < direct.length) {
      const p = spots[spots.length - 1];
      out.push({ key: `${side}:more`, id: null, at: { x: x + p.x, y: p.y }, side, more: direct.length - shown.length });
    }
  }
  return out;
}

export default function FlowStrip(p: {
  m: Model;
  defs: MetricDef[];
  /** the segment in the middle */
  center: string;
  onCenter: (id: string) => void;
  /** the company the page is about, and its own segments (at any level) */
  co?: { ticker: string; name: string; home: string; holds: Set<string> };
}) {
  const { m, center, co } = p;
  const { avg } = useShell();
  const uid = useId().replace(/:/g, "");
  const level = m.links.find((l) => l.id === center)?.level ?? 0;
  const g = useMemo(() => graph(m, level), [m, level]);
  const filed = useMemo(() => filedEdges(m, level), [m, level]);
  const [hover, setHover] = useState<string | null>(null);
  const [open, setOpen] = useState(false); // show every neighbour, not just the first few
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState(1200);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRoom(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    setHover(null);
    setOpen(false);
  }, [center]);

  const cap = open ? 99 : room >= 1080 ? 6 : 4;
  const spots = useMemo(() => stripSpots(g, center, cap), [g, center, cap]);
  const me = g.nodes.get(center);
  const h = hexHeight(S);
  const xs = spots.map((s) => s.at.x);
  // the middle stays in the middle, whatever is on either side
  const half = Math.max(0, ...xs.map(Math.abs)) + S + TIP;
  const top = Math.max(h / 2, ...spots.map((s) => h / 2 - s.at.y)) + TIP;
  const height = top + Math.max(h / 2, ...spots.map((s) => h / 2 + s.at.y)) + TIP;
  const width = 2 * half;
  useEffect(() => {
    if (box.current) box.current.scrollLeft = (width - box.current.clientWidth) / 2;
  }, [width, center, room]);

  if (!me || !m.flows?.length) return null;
  const abs = (q: Point): Point => ({ x: q.x + half, y: q.y + top });
  const mid = abs({ x: 0, y: 0 });
  const margin = p.defs.find((d) => d.key === "operating_margin");
  /** Operating margin, or the return on equity for banks and insurers. */
  const earned = (id: string): string => {
    const { roe, value } = earns(g.nodes.get(id)?.metrics, avg);
    return margin && value != null ? `${fmt(margin, value)} ${roe ? "ROE" : "margin"}` : "";
  };
  const info = around(g, center);
  const name = (id: string) => g.nodes.get(id)?.name ?? id;

  const lines: { key: string; d: string; cls: string; ends: string[] }[] = [];
  for (const s of spots) {
    if (s.end) lines.push({ key: s.key, d: curve(mid, abs(s.at), S), cls: "", ends: [s.key] });
    if (!s.edge) continue;
    const here = abs(s.at);
    const cls = filed.has(`${s.edge.from}>${s.edge.to}`) ? "fd" : s.edge.kind === "enable" ? "en" : s.edge.optional ? "op" : "";
    lines.push({ key: s.key, d: s.side === "up" ? curve(here, mid, S) : curve(mid, here, S), cls, ends: [s.key] });
    for (const v of s.mediator ? [] : s.edge.via) {
      const med = spots.find((x) => x.mediator && x.side === s.side && x.id === v);
      if (med) lines.push({ key: `${s.key}:${v}`, d: s.side === "up" ? curve(here, abs(med.at), S) : curve(abs(med.at), here, S), cls: "op", ends: [s.key, med.key] });
    }
  }
  const hot = spots.find((s) => s.key === hover);
  const evidence = hot?.edge && filed.get(`${hot.edge.from}>${hot.edge.to}`)?.links[0];
  const here = [...filed.values()].filter((e) => e.from === center || e.to === center).flatMap((e) => e.links).sort((a, b) => b.share - a.share);

  const steps = co && !co.holds.has(center) ? distance(g, co.home, center) : null;
  const ends = me.end_markets ?? [];
  const pool = me.pool_usd > 0 ? `${usd(me.pool_usd)} revenue pool` : null;
  return (
    <section className="flow" aria-label={`What comes before and after ${me.name}`}>
      <div className="flow-h">
        <span>{info.up.direct.length ? "Buys from" : "Start of this chain"}</span>
        <span>{info.down.direct.length || ends.length ? "Sells to" : "End of this chain"}</span>
      </div>
      <div className="flow-box" ref={box}>
        <div className="flow-in" style={{ width, height }}>
          <svg width={width} height={height} aria-hidden="true">
            <defs>
              <marker id={uid} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M0,0L8,4L0,8z" />
              </marker>
              <marker id={`${uid}f`} className="fd" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="4.5" markerHeight="4.5" orient="auto">
                <path d="M0,0L8,4L0,8z" />
              </marker>
            </defs>
            {lines.map((l) => (
              <path key={l.key} d={l.d} className={`${l.cls}${hover ? (l.ends.includes(hover) ? " hot" : " dim") : ""}`} markerEnd={`url(#${uid}${l.cls === "fd" ? "f" : ""})`} />
            ))}
          </svg>
          {spots.map((s) =>
            s.end ? (
              <Hex key={s.key} at={abs(s.at)} s={S} cls="end" name={s.end}>
                end customers
              </Hex>
            ) : s.id == null ? (
              <Hex key={s.key} at={abs(s.at)} s={S} cls="more" name={`${s.more} more`} onClick={() => setOpen(true)} />
            ) : (
              <Hex key={s.key} at={abs(s.at)} s={S} name={name(s.id)} onClick={() => p.onCenter(s.id!)} onHover={(on) => setHover(on ? s.key : null)}
                cls={`${s.mediator ? "med" : s.edge!.kind === "enable" ? "sup" : ""}${hover === s.key ? " hot" : ""}${co?.holds.has(s.id) ? " own" : ""}`}
                label={`${name(s.id)}, ${s.mediator ? "optional step" : s.side === "up" ? "before" : "after"}: ${s.edge!.what.join(", ")}`}>
                {s.mediator ? "optional" : s.edge!.kind === "enable" ? "supports" : earned(s.id)}
              </Hex>
            ),
          )}
          <Hex at={mid} s={S} name={me.name} cls={`mid${info.optional ? " med" : ""}`}>
            {co?.holds.has(center) ? co.ticker : earned(center)}
          </Hex>
        </div>
      </div>
      <p className="flow-say" aria-live="polite">
        {hot?.edge ? (
          <>
            <b>
              {name(hot.edge.from)} → {name(hot.edge.to)}
            </b>{" "}
            {hot.edge.what.join("; ")}.{hot.edge.via.length > 0 && !hot.mediator && ` ${hot.edge.notes.join(" ")}`}
            {evidence && ` Filed: ${evidence.buyer_name} is ${share(evidence.share)} of ${evidence.seller_name}'s ${evidence.scope ? `${evidence.scope} ` : ""}revenue.`}
          </>
        ) : (
          <>
            <b>{me.name}</b> {[pool, info.optional ? "an optional step: sellers can also deal direct" : null, ends.length ? `end customers: ${ends.join(", ").toLowerCase()}` : null].filter(Boolean).join(" · ")}
          </>
        )}
      </p>
      <div className="flow-foot">
        {steps && (
          <button className="chip" onClick={() => p.onCenter(co!.home)}>
            Back to {co!.name}
            <span className="muted">, {steps}</span>
          </button>
        )}
        {co && me.companies.length > 0 && (
          <span className="flow-cos">
            <span className="muted">Key companies</span>
            {me.companies.slice(0, 8).map((t) => (
              <Link key={t} to={companyUrl(t)} className={t === co?.ticker ? "on" : ""}>
                {t}
              </Link>
            ))}
          </span>
        )}
        <Link to={`/chain/${m.id}/network?link=${encodeURIComponent(center)}`}>See it in the network</Link>
        {co && <Link to={chainUrl(m.id, { link: center, co: co.ticker })}>Open the segment</Link>}
      </div>
      <Moves g={g} id={center} onCenter={p.onCenter} />
      {here.length > 0 && (
        <details className="moves" key={center}>
          <summary>
            {here.length} customer link{here.length === 1 ? "" : "s"} named in filings
          </summary>
          <FiledList links={here} max={12} />
          <p className="note">Seller → customer, with the customer's share of the seller's revenue, from annual reports. Placed in each company's main segment of this chain.</p>
        </details>
      )}
    </section>
  );
}

/** Where `home` sits as seen from `id`: "2 steps upstream of here". */
export function distance(g: Graph, home: string, id: string): string {
  const down = routes(g, home, id, 1)[0]?.length;
  const up = routes(g, id, home, 1)[0]?.length;
  if (!down && !up) return "not directly connected";
  const isDown = !!down && (!up || down <= up);
  const n = (isDown ? down! : up!) - 1;
  return `${n} step${n === 1 ? "" : "s"} ${isDown ? "upstream" : "downstream"} of here`;
}

/** The strip in words: what moves on each side and when a mediator is used. */
export function Moves({ g, id, onCenter }: { g: Graph; id: string; onCenter: (id: string) => void }) {
  const a = around(g, id);
  const side = (title: string, es: Edge[], other: (e: Edge) => string) =>
    es.length > 0 && (
      <div>
        <h3>{title}</h3>
        <ul>
          {es.map((e) => (
            <li key={other(e)}>
              <button className="lnk2" onClick={() => onCenter(other(e))}>
                {g.nodes.get(other(e))?.name}
              </button>{" "}
              <span className="muted">{e.what.join("; ")}</span>
              {e.via.length > 0 && (
                <p className="via">
                  Direct or through {e.via.map((v) => g.nodes.get(v)?.name).join(" or ")}. {e.notes.join(" ")}
                </p>
              )}
            </li>
          ))}
        </ul>
      </div>
    );
  const supply = (es: Edge[]) => es.filter((e) => e.kind === "supply");
  const enable = (es: Edge[]) => es.filter((e) => e.kind === "enable");
  return (
    <details className="moves">
      <summary>What moves between them</summary>
      <div className="moves-g">
        {side("Buys from", supply(a.up.direct), (e) => e.from)}
        {side("Sells to", supply(a.down.direct), (e) => e.to)}
        {side("Supported by", enable(a.up.direct), (e) => e.from)}
        {side("Supports", enable(a.down.direct), (e) => e.to)}
      </div>
      <p className="note">
        Drawn by hand from how these industries work. It says how segments usually trade, not that two named companies do
        business.
      </p>
    </details>
  );
}
