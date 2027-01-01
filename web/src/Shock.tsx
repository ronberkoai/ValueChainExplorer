// Shock simulator of a chain: pick events, see which segments and companies feel them, how and after how many steps.
// /chain/:chainId/shock?e=oil:0.3&x=<segment>:demand:-0.2&link=&level=&n=&show=&pt=&fc=&br= ; the maths is in shock.ts, the
// amounts and events come from backend shock.py.
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type Model } from "./api";
import { companyUrl } from "./Company";
import { modelFor, modelIndex } from "./Explorer";
import { geographyUrl, reach, type Geography, type GeoView } from "./geography";
import { graph, networkLayout, type Graph } from "./flows";
import { chainNoun, pct, usd } from "./format";
import { curve, Hex } from "./Hex";
import { showMacro } from "./macro";
import { encodeScenario } from "./scenario";
import { chainUrl, usePageLabel, useShell } from "./shell";
import {
  change, companyEffects, effects, evidence, handovers, hitsOf, leavesOf, offered, readPicked, readSettings, run, SETTINGS, shockUrl,
  type CompanyEffect, type Effect, type Kind, type Picked, type Reason, type Settings, type ShockBase, type ShockEvent, type ShockQuery,
} from "./shock";
import { useData } from "./useData";

const PAD = 40;
const SEEN = 0.0005;
export const KINDS: { id: Kind; label: string; min: number; max: number }[] = [
  { id: "demand", label: "Customers buy", min: -0.8, max: 0.8 },
  { id: "spending", label: "It spends with suppliers", min: -0.8, max: 0.8 },
  { id: "price", label: "Its prices", min: -0.8, max: 1 },
  { id: "cost", label: "Its costs, as a share of sales", min: -0.3, max: 0.3 },
  { id: "supply", label: "It can deliver", min: -0.8, max: 0 },
];
const SHOW = [
  ["profit", "Profit", "Change in operating profit, as a share of sales before the shock"],
  ["sales", "Sales", "Change in revenue"],
  ["margin", "Margin", "Change in operating margin, in points"],
] as const;
type Show = (typeof SHOW)[number][0];

export const signed = (v: number, digits = 1) => `${v > 0 ? "+" : ""}${pct(v, digits)}`;
const points = (v: number) => {
  const s = Math.abs(v * 100).toFixed(1);
  return s === "0.0" ? "0 pts" : `${v > 0 ? "+" : "−"}${s} pts`;
};
export const dollars = (v: number | null) => (v == null ? "–" : `${v > 0 ? "+" : ""}${usd(v)}`);
export const tone = (v: number | null | undefined, floor = 0) => (v == null || Math.abs(v) <= floor ? "" : v < 0 ? "neg" : "pos");
export const sizeText = (e: Pick<ShockEvent, "unit">, v: number) => (e.unit === "pt" ? `${v > 0 ? "+" : v < 0 ? "−" : ""}${Number(Math.abs(v * 100).toFixed(2))} ${Math.abs(v) === 0.01 ? "pt" : "pts"}` : signed(v, 0));

/** Red for worse, teal for better, from a neutral grey at zero; `top` gets the full colour. */
export function tint(v: number | null, top: number): { fill: string; ink: string } {
  if (v == null) return { fill: "var(--na)", ink: "var(--ink)" };
  const t = Math.min(1, Math.abs(v) / top);
  if (Math.abs(v) < SEEN) return { fill: "var(--sk0)", ink: "var(--ink)" };
  return { fill: `color-mix(in oklab, ${v < 0 ? "#c0352e" : "#00736f"} ${Math.round(22 + 78 * t)}%, var(--sk0))`, ink: t > 0.6 ? "#fff" : "var(--ink)" };
}

export default function Shock() {
  const { chainId = "ai" } = useParams();
  const { rules } = useShell();
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const data = useData(`shock:${chainId}`, () => api.shock(chainId));
  // where companies sell sizes the events about a region; without it (an older snapshot) those are not offered
  const geo = useData(`geography:${chainId}`, () => api.geography(chainId));
  const m = modelFor(chainId, model.data, model.stale as Model | undefined);
  const g = modelFor(chainId, geo.data, geo.stale as Geography | undefined);
  const b = modelFor(chainId, data.data, data.stale as ShockBase | undefined);
  usePageLabel(m ? `${m.name} shocks` : null);
  const err = model.error || data.error;
  if (err)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load the shock simulator</h2>
          <p className="sub">{err}</p>
        </div>
      </div>
    );
  if (!m || !b || (!g && !geo.error)) return <section className="band"><div className="panel skeleton tall" /></section>;
  if (!b.trade.length)
    return (
      <section className="band">
        <div className="panel">
          <h2>No links to spread a shock over</h2>
          <p className="sub">Run vce load to load who supplies whom in this chain.</p>
        </div>
      </section>
    );
  return <Simulator key={chainId} m={m} base={b} geo={g?.companies.some((c) => c.views) ? g : null} />;
}

function Simulator({ m, base, geo }: { m: Model; base: ShockBase; geo: Geography | null }) {
  const where = useMemo(() => (geo ? reach(geo) : null), [geo]);
  const b = useMemo(() => offered(base, where), [base, where]);
  const regions = geo?.views ?? [];
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { setLevelControl } = useShell();
  const ix = useMemo(() => modelIndex(m), [m]);
  const key = params.toString();
  const known = (id: string | null) => (id && ix.byId.has(id) ? id : null);
  const link = known(params.get("link"));
  const level = (link && ix.byId.get(link)!.level) || Number(params.get("level")) || 2;
  const show: Show = SHOW.find(([k]) => k === params.get("show"))?.[0] ?? "profit";
  const steps = params.has("n") ? Math.max(0, Math.min(9, Number(params.get("n")) || 0)) : null;
  const picked = useMemo(() => readPicked(params, b, (id) => ix.byId.has(id), regions.map((v) => v.id)), [key, b, ix]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = useMemo(() => readSettings(params), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  // sliders replace the page in the history, so Back leaves the simulator instead of undoing one notch at a time
  const go = (q: ShockQuery, replace = false) => navigate(shockUrl(m.id, { picked, link, level, steps, set, show, ...q }), { replace });

  const g = useMemo(() => graph(m, level), [m, level]);
  const hits = useMemo(() => hitsOf(b, picked, leavesOf(m.links), where), [b, picked, m, where]);
  const full = useMemo(() => run(b, hits, set), [b, hits, set]);
  const r = useMemo(() => (steps == null ? full : run(b, hits, set, steps)), [b, hits, set, steps, full]);
  const list = useMemo(() => effects(b, r, m.links, level, set), [b, r, m, level, set]);
  const why = useMemo(() => handovers(b, r, m.links, level), [b, r, m, level]);
  const companies = useMemo(() => companyEffects(b, r, set, m.customers?.links, hits, where), [b, r, set, m, hits, where]);

  useEffect(() => {
    setLevelControl({
      level,
      onLevel: (t) => {
        let l = link ? ix.byId.get(link) : undefined;
        while (l && l.level > t && l.parent_id) l = ix.byId.get(l.parent_id);
        while (l && l.level < t) l = ix.kids(l.id)[0];
        go({ link: l?.id ?? null, level: t });
      },
    });
    return () => setLevelControl(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, ix]);

  const name = (id: string) => ix.byId.get(id)!.name;
  const reached = list.filter((e) => Math.max(Math.abs(e.sales), Math.abs(e.weight ?? 0), Math.abs(e.cost)) >= SEEN);
  const byProfit = reached.filter((e) => change(e) != null && Math.abs(e.weight!) >= SEEN).sort((x, y) => change(x)! - change(y)!);
  const worst = byProfit[0] && change(byProfit[0])! < 0 ? byProfit[0] : null;
  const best = byProfit.length && change(byProfit[byProfit.length - 1])! > 0 ? byProfit[byProfit.length - 1] : null;
  const events = picked.events.map((p) => ({ e: b.events.find((x) => x.id === p.id)!, size: p.size, region: p.region }));
  const regionName = (id: string) => regions.find((v) => v.id === id)?.name ?? id;
  const what = [...events.map((x) => `${x.e.pick ? `Sales to ${regionName(x.region ?? x.e.pick)}` : x.e.name} ${sizeText(x.e, x.size)}`), ...picked.own.map((o) => `${name(o.at)}: ${KINDS.find((k) => k.id === o.kind)!.label.toLowerCase()} ${signed(o.size, 0)}`)].join(", ");
  const total = byProfit.reduce((s, e) => s + change(e)!, 0);
  const sel = link ? list.find((e) => e.id === link) : undefined;
  return (
    <section className="band sk">
      <div className="head">
        <h1>{what || `Shocks in the ${chainNoun(m.name)}`}</h1>
        <p>
          {!hits.length
            ? "Add an event, or a change of your own to one segment."
            : !byProfit.length
              ? "No segment's profit moves noticeably."
              : <>
                  {worst && <>Most profit lost: {worst.name} ({dollars(change(worst))} a year). </>}
                  {best && <>Most gained: {best.name} ({dollars(change(best))}{worst ? "" : " a year"}). </>}
                  {reached.length} of {list.length} segments feel it; together their profit changes by {dollars(total)}.
                </>}
        </p>
      </div>
      <Controls regions={regions} b={b} ix={ix} picked={picked} level={level} onChange={(p, replace) => go({ picked: p }, replace)} />
      <div className="sk-bar">
        <div className="seg" role="group" aria-label="How far it has spread">
          {([[0, "Direct hit"], [1, "1 step"], [2, "2 steps"], [3, "3 steps"], [null, "Full effect"]] as const).map(([n, label]) => (
            <button key={label} aria-pressed={steps === n} title={n == null ? `Until it fades out, after ${full.steps} steps` : n ? `After ${n} ${n === 1 ? "handover" : "handovers"} from segment to segment` : "Only where the event lands first"} onClick={() => go({ steps: n })}>
              {label}
            </button>
          ))}
        </div>
        <div className="seg" role="group" aria-label="What to colour by">
          {SHOW.map(([k, label, title]) => (
            <button key={k} aria-pressed={k === show} title={title} onClick={() => go({ show: k })}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <div className="netcols">
        <NetMap g={g} list={list} why={why} show={show} link={link} level={level} direct={new Set(list.filter((e) => e.step === 0).map((e) => e.id))} ix={ix} onLink={(id) => go({ link: id === link ? null : id, level })} />
        <aside className="panel z netside">
          {sel ? (
            <Detail key={sel.id} regionName={regionName} e={sel} m={m} b={b} set={set} hits={hits} why={why.get(sel.id) ?? []} companies={companies} rates={events.find((x) => x.e.id === "rates")?.size} name={name} onLink={(id) => go({ link: id })} onClose={() => go({ link: null, level })} />
          ) : (
            <Guide events={events.map((x) => x.e)} byProfit={byProfit} onLink={(id) => go({ link: id })} />
          )}
        </aside>
      </div>
      <Tables list={reached} companies={companies} link={link} ix={ix} onLink={(id) => go({ link: id })} name={name} />
      {events.filter((x) => x.e.series && x.size).map((x) => <History key={x.e.id} e={x.e} size={x.size} m={m} list={list} />)}
      <Method b={b} hits={hits} set={set} onSet={(s) => go({ set: s }, true)} name={name} />
    </section>
  );
}

// ---- what happens

type Index = ReturnType<typeof modelIndex>;
/** The events picked, with sliders, and the menus to add more; the Portfolio page uses it too. */
export function Controls({ regions, b, ix, picked, level, onChange }: { regions: GeoView[]; b: ShockBase; ix: Index; picked: Picked; level: number; onChange: (p: Picked, replace?: boolean) => void }) {
  const groups = [...new Set(b.events.map((e) => e.group))];
  const left = b.events.filter((e) => !picked.events.some((p) => p.id === e.id));
  const segments = [...ix.byId.values()].filter((l) => l.level === level).sort((x, y) => x.name.localeCompare(y.name));
  return (
    <div className="panel sk-ctl">
      {picked.events.map((p, i) => {
        const e = b.events.find((x) => x.id === p.id)!;
        return (
          <div className="sk-row" key={p.id}>
            <div>
              <b>{e.name}</b>
              {e.pick && (
                <select aria-label="Region" value={p.region ?? e.pick} onChange={(ev) => onChange({ ...picked, events: picked.events.map((q, j) => (j === i ? { ...q, region: ev.target.value } : q)) })}>
                  {regions.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
              )}
              <small>{e.text}</small>
            </div>
            <Slider label={e.name} min={e.min} max={e.max} step={e.step} value={p.size} text={sizeText(e, p.size)}
              onChange={(v) => onChange({ ...picked, events: picked.events.map((q, j) => (j === i ? { ...q, size: v } : q)) }, true)} />
            <button className="lnk2" aria-label={`Remove ${e.name}`} onClick={() => onChange({ ...picked, events: picked.events.filter((_, j) => j !== i) })}>
              Remove
            </button>
          </div>
        );
      })}
      {picked.own.map((o, i) => {
        const k = KINDS.find((x) => x.id === o.kind)!;
        const put = (q: Partial<typeof o>, replace?: boolean) => onChange({ ...picked, own: picked.own.map((x, j) => (j === i ? { ...x, ...q } : x)) }, replace);
        return (
          <div className="sk-row" key={i}>
            <div className="sk-own">
              <select aria-label="Segment" value={o.at} onChange={(e) => put({ at: e.target.value })}>
                {!segments.some((l) => l.id === o.at) && <option value={o.at}>{ix.byId.get(o.at)!.name}</option>}
                {segments.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
              </select>
              <select aria-label="What changes" value={o.kind} onChange={(e) => put({ kind: e.target.value as Kind, size: e.target.value === "cost" ? 0.05 : -0.1 })}>
                {KINDS.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
              </select>
            </div>
            <Slider label={k.label} min={k.min} max={k.max} step={0.01} value={o.size} text={signed(o.size, 0)} onChange={(v) => put({ size: v }, true)} />
            <button className="lnk2" aria-label="Remove your own change" onClick={() => onChange({ ...picked, own: picked.own.filter((_, j) => j !== i) })}>
              Remove
            </button>
          </div>
        );
      })}
      <div className="sk-add">
        {picked.events.length <= 1 && b.events.length > 1 && (
          <label>
            {picked.events.length ? "Change the event" : "Choose an event"}
            <select value={picked.events[0]?.id ?? ""} onChange={(ev) => {
              const e = b.events.find((x) => x.id === ev.target.value);
              if (e) onChange({ ...picked, events: [{ id: e.id, size: e.default }] });
            }}>
              {!picked.events.length && <option value="">Events</option>}
              {groups.map((gr) => (
                <optgroup key={gr} label={gr}>
                  {b.events.filter((e) => e.group === gr).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
                </optgroup>
              ))}
            </select>
          </label>
        )}
        {picked.events.length > 0 && left.length > 0 && (
          <label>
            Combine with
            <select value="" onChange={(ev) => {
              const e = b.events.find((x) => x.id === ev.target.value);
              if (e) onChange({ ...picked, events: [...picked.events, { id: e.id, size: e.default }] });
            }}>
              <option value="">Another event</option>
              {left.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
          </label>
        )}
        <button className="chip" onClick={() => onChange({ ...picked, own: [...picked.own, { at: segments[0].id, kind: "demand", size: -0.1 }] })}>
          Change one segment yourself
        </button>
      </div>
    </div>
  );
}

function Slider(p: { label: string; min: number; max: number; step: number; value: number; text: string; onChange: (v: number) => void }) {
  return (
    <label className="sk-slide">
      <input type="range" aria-label={p.label} aria-valuetext={p.text} min={p.min} max={p.max} step={p.step} value={p.value} onChange={(e) => p.onChange(Number(e.target.value))} />
      <output className="num">{p.text}</output>
    </label>
  );
}

// ---- the network

function NetMap({ g, list, why, show, link, level, direct, ix, onLink }: {
  g: Graph; list: Effect[]; why: ReturnType<typeof handovers>; show: Show; link: string | null; level: number; direct: Set<string>; ix: Index; onLink: (id: string) => void;
}) {
  const [hover, setHover] = useState<string | null>(null);
  const S = level === 3 ? 52 : 58;
  const lay = useMemo(() => networkLayout(g, S, level === 3 ? 7 : 5), [g, S, level]);
  const by = new Map(list.map((e) => [e.id, e]));
  const value = (e: Effect) => (show === "profit" ? e.weight : show === "sales" ? e.sales : e.margin);
  const sizes = list.map((e) => Math.abs(value(e) ?? 0)).filter((v) => v >= SEEN).sort((x, y) => x - y);
  // the strongest few get the full colour, so one extreme segment doesn't wash out the rest
  const top = Math.max(0.01, sizes[Math.floor(sizes.length * 0.85)] ?? 0);
  const focus = link ?? hover;
  // one arrow per handover, in the direction the shock travels
  const sizeOf = new Map(list.map((e) => [e.id, e.pool || 1]));
  const all = [...why].flatMap(([to, rs]) => rs.filter((x) => x.other !== to).map((x) => ({ to, from: x.other, r: x, usd: Math.abs(x.value) * sizeOf.get(to)! })));
  const most = Math.max(...all.map((x) => x.usd), 1);
  const drawn = (focus ? all.filter((x) => x.to === focus || x.from === focus) : all).sort((x, y) => y.usd - x.usd).slice(0, 26);
  const near = new Set(focus ? [focus, ...drawn.flatMap((x) => [x.to, x.from])] : []);
  const bad = (x: Reason) => (x.channel === "inputs" ? x.value > 0 : x.value < 0);
  const width = lay.width + 24;
  const height = lay.height + 2 * PAD;
  const h = hover ? by.get(hover) : null;
  const at = hover ? lay.at.get(hover) : null;
  return (
    <div>
      <div className="netbox">
        <div className="flow-in" style={{ width, height }} onClick={(e) => e.target === e.currentTarget && link && onLink(link)}>
          <svg width={width} height={height} aria-hidden="true">
            <defs>
              {(["neg", "pos"] as const).map((k) => (
                <marker key={k} id={`sk-${k}`} className={`sk-${k}`} viewBox="0 0 8 8" refX="8" refY="4" markerWidth="11" markerHeight="11" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0,0L8,4L0,8z" />
                </marker>
              ))}
            </defs>
            <g transform={`translate(12 ${PAD})`}>
              {drawn.map((x) => {
                const [p, q] = [lay.at.get(x.from), lay.at.get(x.to)];
                if (!p || !q) return null;
                const k = bad(x.r) ? "neg" : "pos";
                // a shock on its way upstream leaves by the left side: draw it mirrored
                const back = q.x < p.x - S;
                const d = back ? curve({ x: -p.x, y: p.y }, { x: -q.x, y: q.y }, S, lay.height, PAD) : curve(p, q, S, lay.height, PAD);
                return (
                  <path key={`${x.from}>${x.to}:${x.r.channel}`} d={d} transform={back ? "scale(-1 1)" : undefined} className={`sk-${k}`}
                    style={{ strokeWidth: 1.2 + 5 * Math.sqrt(x.usd / most), opacity: focus ? 0.9 : 0.55 }} markerEnd={`url(#sk-${k})`} />
                );
              })}
            </g>
          </svg>
          {[...lay.at].map(([id, p]) => {
            const e = by.get(id)!;
            const v = value(e);
            const c = tint(v, top);
            const moved = Math.max(Math.abs(v ?? 0), Math.abs(e.sales)) >= SEEN;
            const text = !moved ? "" : v == null ? `${signed(e.sales)} sales` : show === "profit" ? dollars(change(e)) : show === "sales" ? signed(v) : points(v);
            return (
              <Hex key={id} at={{ x: p.x + 12, y: p.y + PAD }} s={S} fill={c.fill} ink={c.ink} pressed={id === link} name={e.name} dot={ix.color(id)}
                cls={`net${level === 3 ? " sm" : ""}${direct.has(id) ? " hit" : ""}${id === link ? " sel" : ""}${focus && !near.has(id) ? " dim" : ""}`}
                label={`${e.name}: ${text || "no noticeable effect"}${direct.has(id) ? ", hit directly" : ""}`} onHover={(on) => setHover(on ? id : null)} onClick={() => onLink(id)}>
                {text}
              </Hex>
            );
          })}
          {h && at && (
            <div className="tip sk-tip" style={{ left: Math.max(130, Math.min(width - 130, at.x + 12)), top: at.y + PAD + (at.y > 150 ? -S * 0.9 : S * 0.9), transform: at.y > 150 ? undefined : "translate(-50%,0)" }}>
              <b>{h.name}</b>
              <div>Sales {signed(h.sales)}{h.margin != null && `, margin ${points(h.margin)}`}</div>
              <div>{change(h) == null ? "No profit figures" : `Profit ${dollars(change(h))} on ${usd(h.before)}`}</div>
              <div className="muted">{h.step == null ? "Not reached" : h.step === 0 ? "Hit directly" : `Reached after ${h.step} ${h.step === 1 ? "step" : "steps"}`}</div>
            </div>
          )}
        </div>
      </div>
      <div className="mlegend">
        <span>
          {show === "profit" ? "Colour: profit change as a share of sales" : show === "sales" ? "Colour: change in sales" : "Colour: change in margin"}{" "}
          <i className="ramp" style={{ background: `linear-gradient(90deg, ${tint(-top, top).fill}, var(--sk0), ${tint(top, top).fill})` }} /> −{pct(top, 1)} to +{pct(top, 1)} or beyond
          {list.some((e) => value(e) == null) && <><i className="sw na" />no profit figure</>}
        </span>
        <span><i className="sw hitsw" />hit directly</span>
        <span className="lk sk-neg">Passes on a loss</span>
        <span className="lk sk-pos">Passes on a gain</span>
      </div>
    </div>
  );
}

// ---- one segment

const CHANNEL: Record<Reason["channel"], (up: boolean) => string> = {
  buyers: (up) => (up ? "Buyers that order more" : "Buyers that order less"),
  inputs: (up) => (up ? "Dearer inputs" : "Cheaper inputs"),
  shortage: () => "Inputs it can't get",
};

function Detail({ regionName, e, m, b, set, hits, why, companies, rates, name, onLink, onClose }: {
  regionName: (id: string) => string; e: Effect; m: Model; b: ShockBase; set: Settings; hits: ReturnType<typeof hitsOf>; why: Reason[]; companies: CompanyEffect[]; rates?: number; name: (id: string) => string; onLink: (id: string) => void; onClose: () => void;
}) {
  const leaves = new Set(leavesOf(m.links)(e.id));
  const direct = hits.filter((h) => leaves.has(h.at) && h.size);
  const groups = (["shortage", "buyers", "inputs"] as const).flatMap((c) => ([true, false] as const).map((up) => ({ c, up, rows: why.filter((r) => r.channel === c && r.value > 0 === up) }))).filter((x) => x.rows.length);
  // companies with most of their revenue in this chain here, by the size of the effect
  const here = companies.filter((c) => leaves.has(c.parts[0]) && (Math.abs(c.sales) >= SEEN || Math.abs(c.weight ?? 0) >= SEEN)).sort((x, y) => Math.abs(change(y) ?? 0) - Math.abs(change(x) ?? 0)).slice(0, 6);
  const node = leaves.size === 1 ? b.nodes[e.id] : null;
  const part = node?.pass?.part ?? set.pass;
  const scenario = encodeScenario({ growth1: Math.round(e.sales * 1000) / 1000, margin: Math.round((e.margin ?? 0) * 1000) / 1000, rates });
  return (
    <>
      <div className="sk-close"><h2>{e.name}</h2><button className="lnk2" onClick={onClose}>Close</button></div>
      <p className="sub">
        {usd(e.pool)} of revenue{e.step === 0 ? ", hit directly" : e.step ? `, reached after ${e.step} ${e.step === 1 ? "step" : "steps"}` : ""}
      </p>
      <div className="sk-figs">
        <div><span>Sales</span><b className={`num ${tone(e.sales, SEEN)}`}>{signed(e.sales)}</b></div>
        <div><span>Margin</span><b className={`num ${tone(e.margin, SEEN)}`}>{e.margin == null ? "–" : points(e.margin)}</b></div>
        <div><span>Profit</span><b className={`num ${tone(e.weight, SEEN)}`}>{dollars(change(e))}</b></div>
      </div>
      {e.before != null && e.after != null && Math.abs(e.weight!) >= SEEN && (
        <p className="desc">
          Operating profit goes from {usd(e.before)} to {usd(e.after)} a year.
          {Math.abs(e.price) >= SEEN && Math.abs(e.volume) >= SEEN && ` Volume ${signed(e.volume)}, prices ${signed(e.price)}.`}
        </p>
      )}
      {direct.length > 0 && (
        <>
          <h3>What hits it directly</h3>
          <ul className="sk-why">
            {direct.map((h, i) => (
              <li key={i}>
                <span>
                  {h.why || `Its sales to ${regionName(h.reach!.region)} change by ${signed(h.reach!.of, 0)}`}
                  <small>
                    {KINDS.find((k) => k.id === h.kind)!.label}{leaves.size > 1 ? `, ${name(h.at)}` : ""}
                    {h.reach && h.kind === "demand" && <>. <Link to={geographyUrl(m.id, { region: h.reach.region, link: h.at })}>{pct(h.reach.share, 1)} of its sales</Link> are there{h.why ? `, cut by ${pct(Math.abs(h.reach.of))}` : ""}</>}
                  </small>
                </span>
                <span className="num">{signed(h.size)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {groups.map(({ c, up, rows }) => (
        <div key={c + up}>
          <h3>{CHANNEL[c](up)}</h3>
          <ul className="sk-why">
            {rows.slice(0, 6).map((r) => (
              <li key={r.other}>
                <span>
                  {r.other === e.id ? "Within the segment" : <button className="lnk2" onClick={() => onLink(r.other)}>{name(r.other)}</button>}
                  <small>{r.what.slice(0, 2).join(", ") || "Customers named in annual reports"}{r.basis === "filed" && r.what.length > 0 && " (amount backed by annual reports)"}</small>
                </span>
                <span className="num" title={c === "inputs" ? "Change in its costs, as a share of its sales" : "Change in its sales"}>{signed(r.value)}</span>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {groups.some((x) => x.c === "inputs") && (
        <p className="note">
          Input figures are shares of its sales. It passes on {pct(part)} of a cost change{node?.pass ? `: ${node.pass.why[0].toLowerCase()}${node.pass.why.slice(1)}` : " in its prices"}.
        </p>
      )}
      {!direct.length && !groups.length && <p className="note">Nothing noticeable reaches it.</p>}
      {here.length > 0 && (
        <>
          <h3>Its companies</h3>
          <ul className="sk-why">
            {here.map((c) => (
              <li key={c.ticker}>
                <span>
                  <Link to={companyUrl(c.ticker)} title={c.name}>{c.ticker}</Link>
                  <small>{c.named.length ? `${c.named.map((n) => `${pct(n.share)} of sales to ${n.buyer}`).slice(0, 2).join(", ")}` : c.regions.length ? c.regions.map((x) => `${pct(x.share)} of sales in ${regionName(x.region)}`).join(", ") : c.name}</small>
                </span>
                <span className={`num ${tone(c.weight ?? c.sales, SEEN)}`}>{c.weight == null ? `${signed(c.sales)} sales` : dollars(c.after! - c.before!)}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="golinks">
        {scenario && (
          <Link className="cta" to={`/scenarios?in=${encodeURIComponent(e.id)}&s=${scenario}`} title="Opens the Scenarios page with this change in next year's growth and in the long-run margin, as if the shock lasted">
            Value it under this shock
          </Link>
        )}
        <Link to={chainUrl(m.id, { link: e.id })}>Open the segment</Link>
      </div>
    </>
  );
}

function Guide({ events, byProfit, onLink }: { events: ShockEvent[]; byProfit: Effect[]; onLink: (id: string) => void }) {
  const lose = byProfit.filter((e) => change(e)! < 0).sort((x, y) => x.weight! - y.weight!).slice(0, 5);
  const gain = byProfit.filter((e) => change(e)! > 0).sort((x, y) => y.weight! - x.weight!).slice(0, 5);
  const block = (title: string, es: Effect[]) => es.length > 0 && (
    <>
      <h3>{title}</h3>
      <ul className="sk-why">
        {es.map((e) => (
          <li key={e.id}>
            <span>
              <button className="lnk2" onClick={() => onLink(e.id)}>{e.name}</button>
              <small>{e.step === 0 ? "Hit directly" : `After ${e.step} ${e.step === 1 ? "step" : "steps"}`}</small>
            </span>
            <span className={`num ${tone(e.weight)}`}>{signed(e.weight!)}</span>
          </li>
        ))}
      </ul>
    </>
  );
  return (
    <>
      <h2>Hardest hit for their size</h2>
      <p className="sub">Profit change as a share of sales. Pick a segment to see why{events.length ? "" : ", once there is an event"}.</p>
      {block("Lose", lose)}
      {block("Gain", gain)}
      <p className="note">An estimate for one year at today's figures: which way and roughly how much, not a forecast.</p>
    </>
  );
}

// ---- every segment and company

function Tables({ list, companies, link, ix, onLink, name }: { list: Effect[]; companies: CompanyEffect[]; link: string | null; ix: Index; onLink: (id: string) => void; name: (id: string) => string }) {
  const [by, setBy] = useState<"usd" | "share">("usd");
  const [all, setAll] = useState(false);
  const val = (x: { before: number | null; after: number | null; weight: number | null }) => (by === "usd" ? change(x) : x.weight) ?? 0;
  const segs = [...list].sort((x, y) => val(x) - val(y));
  const range = segs.map(val);
  const cos = companies.filter((c) => c.weight != null && Math.abs(c.weight) >= SEEN && (by === "usd" || c.revenue >= 1e9)).sort((x, y) => val(x) - val(y));
  const lose = cos.filter((c) => val(c) < 0).slice(0, 10);
  const gain = cos.filter((c) => val(c) > 0).reverse().slice(0, 10);
  const text = (x: Effect | CompanyEffect) => (change(x) == null ? "–" : by === "usd" ? dollars(change(x)) : signed(x.weight!));
  if (!list.length) return null;
  return (
    <>
      <div className="sk-bar">
        <h2>Who feels it</h2>
        <div className="seg" role="group" aria-label="Rank by">
          <button aria-pressed={by === "usd"} onClick={() => setBy("usd")}>In dollars</button>
          <button aria-pressed={by === "share"} title="Profit change as a share of sales; companies above $1B of revenue" onClick={() => setBy("share")}>For their size</button>
        </div>
      </div>
      <div className="sk-two">
        <div className="panel">
          <h3>Segments</h3>
          <div className="tw">
            <table className="sk-table">
              <thead><tr><th>Segment</th><th>Profit</th><th className="bar" aria-hidden="true" /><th>Sales</th><th>Margin</th><th>Steps</th></tr></thead>
              <tbody>
                {(all || segs.length <= 16 ? segs : [...segs.slice(0, 10), ...segs.slice(-6)]).map((e) => (
                  <tr key={e.id} className={e.id === link ? "foc" : ""} tabIndex={0} onClick={() => onLink(e.id)} onKeyDown={(k) => k.key === "Enter" && onLink(e.id)}>
                    <td className="pfname"><i className="dot8" style={{ background: ix.color(e.id) }} /> {e.name}</td>
                    <td className={tone(e.weight, SEEN)}>{text(e)}</td>
                    <td className="bar" aria-hidden="true">
                      <Bar v={val(e)} of={range} />
                    </td>
                    <td>{signed(e.sales)}</td>
                    <td>{e.margin == null ? "–" : points(e.margin)}</td>
                    <td>{e.step === 0 ? "direct" : (e.step ?? "–")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {segs.length > 16 && <button className="lnk2" onClick={() => setAll(!all)}>{all ? "Show the ends only" : `Show all ${segs.length}`}</button>}
        </div>
        <div className="panel">
          <h3>Companies</h3>
          {([["Lose", lose], ["Gain", gain]] as const).map(([title, cs]) => cs.length > 0 && (
            <div className="tw" key={title}>
              <table className="sk-table">
                <thead><tr><th>{title}</th><th>Profit</th><th>Sales</th></tr></thead>
                <tbody>
                  {cs.map((c) => (
                    <tr key={c.ticker}>
                      <td className="pfname">
                        <Link to={companyUrl(c.ticker)}>{c.ticker}</Link> {c.name}
                        <small>{c.named.length ? `Names ${c.named[0].buyer} as ${pct(c.named[0].share)} of its sales` : name(c.parts[0])}</small>
                      </td>
                      <td className={tone(c.weight, SEEN)}>{text(c)}</td>
                      <td>{signed(c.sales)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <p className="note">Each company takes its segments' changes at its margin there: from the segment profit it reports, else company-wide. Hedges, contracts and its own product mix are not in here.</p>
        </div>
      </div>
    </>
  );
}

/** A bar from zero; the axis takes as much room on each side as the values need. */
function Bar({ v, of }: { v: number; of: number[] }) {
  const lo = Math.min(0, ...of);
  const span = Math.max(0, ...of) - lo || 1;
  const at = (x: number) => `${((x - lo) / span) * 100}%`;
  return (
    <span className="sk-axis">
      <i className={v < 0 ? "n" : ""} style={{ left: at(Math.min(0, v)), width: `${(Math.abs(v) / span) * 100}%` }} />
      <b style={{ left: at(0) }} />
    </span>
  );
}

// ---- what history says

function History({ e, size, m, list }: { e: ShockEvent; size: number; m: Model; list: Effect[] }) {
  const data = useData("aligned:monthly", () => api.macroAligned("monthly"));
  const ev = useMemo(() => (data.data ? evidence(data.data, e, size) : null), [data.data, e, size]);
  if (!ev) return null;
  const model = new Map(list.map((x) => [x.id, x]));
  const range = ev.sectors.map((s) => s.move);
  const compare = m.id === "market" && ev.sectors.some((s) => model.has(s.sector));
  const month = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
  return (
    <div className="panel sk-hist">
      <h2>{e.name}: what history says</h2>
      <p className="desc">
        {ev.label} was {showMacro(ev, ev.now)} at the end of {month(ev.period)}; this shock takes it to {showMacro(ev, ev.then)}.
        {ev.often != null && ` A ${size > 0 ? "rise" : "fall"} at least this large within 12 months happened in ${ev.often > 0 && ev.often < 0.01 ? "under 1%" : pct(ev.often)} of the months since ${ev.since.slice(0, 4)}.`}
      </p>
      {ev.sectors.length > 0 ? (
        <>
          <h3>Sector share prices against the market, for a move this size</h3>
          <div className="sk-sec">
            {ev.sectors.map((s) => (
              <div key={s.sector} title={`Correlation ${s.r.toFixed(2)} over ${s.n} months`}>
                <span>{s.label}</span>
                <Bar v={s.move} of={range} />
                <span className={`num ${tone(s.move)}`}>{signed(s.move)}</span>
                {compare && <span className="muted">{model.get(s.sector)?.weight != null ? `model: profit ${signed(model.get(s.sector)!.weight!)} of sales` : ""}</span>}
              </div>
            ))}
          </div>
          <p className="note">
            The average link over the last ten years of monthly moves, scaled to this size; only sectors with a clear link are shown. Share prices also move with what caused the shock, so this is a check on the direction, not on the amounts.{" "}
            <Link to="/macro?v=corr">See the correlations</Link>
          </p>
        </>
      ) : (
        <p className="note">No sector's share prices have a clear link with it over the last ten years.</p>
      )}
    </div>
  );
}

// ---- assumptions

function Method({ b, hits, set, onSet, name }: { b: ShockBase; hits: ReturnType<typeof hitsOf>; set: Settings; onSet: (s: Settings) => void; name: (id: string) => string }) {
  const n = b.trade.length;
  const count = (k: string) => b.trade.filter((t) => t.basis === k).length;
  const rows: [keyof Settings, string, string][] = [
    ["pass", "Cost changes passed on in prices", "For segments without a figure of their own, such as refiners and utilities (90% and more) or airlines (40%)"],
    ["fixed", "Costs that stay when sales change", "Higher means profit swings more than sales"],
    ["bridge", "Missing inputs covered by stocks and substitutes", "For supply shocks only"],
  ];
  return (
    <details className="panel sk-method" open={rows.some(([k]) => set[k] !== SETTINGS[k])}>
      <summary>Assumptions, and how it works</summary>
      <div className="sk-sets">
        {rows.map(([k, label, about]) => (
          <div key={k}>
            <b>{label}</b>
            <Slider label={label} min={0} max={1} step={0.05} value={set[k]} text={pct(set[k])} onChange={(v) => onSet({ ...set, [k]: v })} />
            <small>{about}</small>
          </div>
        ))}
        {rows.some(([k]) => set[k] !== SETTINGS[k]) && <button className="chip" onClick={() => onSet(SETTINGS)}>Back to the defaults</button>}
      </div>
      <p className="desc">
        A buyer that sells less buys less from its suppliers, a dearer input raises its buyers' costs, and a missing one holds them back. Each is handed on from
        segment to segment along the links of the network until it fades out. Profit is operating profit, on the companies' latest figures.
      </p>
      <p className="desc">
        <b>How much each segment buys from another is an estimate.</b> The links are drawn by hand from how these industries work. Of the {n} amounts,{" "}
        {count("size")} come from the sizes of the two segments and what their companies spend, {count("known")} start from typical shares, and {count("filed")} are
        raised to what companies report selling to customers they name. Not in here: prices reacting to shortages, currency moves, interest bills, and policy responses.
      </p>
      {hits.some((h) => h.reach) && (
        <p className="desc">
          <b>Where companies sell comes from their annual reports.</b> A segment's share of sales in a region is that of its companies that break it out, and only what they
          report there counts, so the effect is at least this large. Segments whose companies don't say are left out. Each company is hit by its own share; one
          whose report has no breakdown gets its segment's average. Sales count where the company books them, which for chips can be a distributor's or a contract maker's country.
        </p>
      )}
      {hits.length > 0 && (
        <>
          <h3>Where the shock lands first</h3>
          <div className="tw">
            <table className="sk-table">
              <thead><tr><th>Segment</th><th>What changes</th><th>By</th><th>Why</th></tr></thead>
              <tbody>
                {hits.map((h, i) => (
                  <tr key={i}>
                    <td className="pfname">{name(h.at)}</td>
                    <td className="l">{KINDS.find((k) => k.id === h.kind)!.label}</td>
                    <td>{signed(h.size)}</td>
                    <td className="l why">{h.why || `${pct(h.reach!.share, 1)} of its sales are there`}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {b.sample && <p className="note warn">Some figures are bundled sample values, not from filings.</p>}
    </details>
  );
}
