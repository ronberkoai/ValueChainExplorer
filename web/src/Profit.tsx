// Profit page of a chain: who earns the profit, how that moved, and where pricing power sits.
// /chain/:chainId/profit?link=&level=&v=bottlenecks&n=&gap= ; the maths is in profit.ts, the figures in backend profit.py.
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type Model } from "./api";
import { companyUrl } from "./Company";
import { modelFor, modelIndex } from "./Explorer";
import { graph } from "./flows";
import { chainNoun, marginSource, pct, usd } from "./format";
import { networkUrl } from "./Network";
import { bars, COVERED, FLOOR, judge, last, lasting, MIN_LISTED, profitUrl, rows, ruleOf, unlisted, type Judged, type Pools, type Row, type Rule, type Stage, type StageCompany } from "./profit";
import { chainUrl, usePageLabel, useShell } from "./shell";
import { useData } from "./useData";

type Index = ReturnType<typeof modelIndex>;
const pts = (v: number) => {
  const n = Math.round(v * 100);
  return `${n > 0 ? "+" : n < 0 ? "−" : ""}${Math.abs(n)} pts`;
};
/** A share, with "<1%" for a sliver instead of a zero. */
const part = (v: number) => (v > 0 && v < 0.005 ? "<1%" : pct(v));
const oneDecimal = (v: number) => v.toFixed(1);

export default function Profit() {
  const { chainId = "ai" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { rules, setLevelControl } = useShell();
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const data = useData(`profit:${chainId}`, () => api.profit(chainId));
  const m = modelFor(chainId, model.data, model.stale as Model | undefined);
  const p = modelFor(chainId, data.data, data.stale as Pools | undefined);
  const ix = useMemo(() => (m ? modelIndex(m) : null), [m]);
  const asked = params.get("link");
  const link = asked && ix?.byId.has(asked) ? asked : null; // a segment from another chain is ignored
  const level = (link && ix!.byId.get(link)!.level) || Number(params.get("level")) || 2;
  const view = params.get("v") === "bottlenecks" ? "bottlenecks" : "pool";
  const rule = ruleOf(params);
  const go = (q: Partial<Parameters<typeof profitUrl>[1]>) => navigate(profitUrl(chainId, { view, link, level, rule, ...q }));

  useEffect(() => {
    if (!ix) return;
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
  }, [level, link, ix, view, rule.suppliers, rule.gap]);

  const links = useMemo(() => m?.links.filter((l) => l.level === level) ?? [], [m, level]);
  const list = useMemo(() => (p ? rows(p, links) : []), [p, links]);
  usePageLabel(m ? `${m.name} ${view === "pool" ? "profit pool" : "bottlenecks"}` : null);

  const err = model.error || data.error;
  if (err)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load the profit pool</h2>
          <p className="sub">{err}</p>
        </div>
      </div>
    );
  if (!m || !p || !ix) return <section className="band"><div className="panel skeleton tall" /></section>;
  const tabs = (
    <div className="seg pftabs" role="group" aria-label="What to show">
      <button aria-pressed={view === "pool"} onClick={() => view !== "pool" && go({ view: "pool" })}>
        Profit pool
      </button>
      <button aria-pressed={view === "bottlenecks"} onClick={() => view !== "bottlenecks" && go({ view: "bottlenecks" })}>
        Bottlenecks
      </button>
    </div>
  );
  if (!list.some((r) => r.profit != null))
    return (
      <section className="band">
        <div className="head"><h1>{m.name}</h1>{tabs}</div>
        <div className="panel">
          <h2>No profit figures yet</h2>
          <p className="sub">None of this chain's companies has an operating profit on file. Run vce ingest to load their filings.</p>
        </div>
      </section>
    );
  const shared = { m, ix, p, list, chainId, link, onLink: (id: string) => go({ link: id }), tabs };
  return view === "pool" ? <Pool {...shared} /> : <Bottlenecks {...shared} level={level} rule={rule} onRule={(r) => go({ rule: r })} />;
}

type Shared = {
  m: Model;
  ix: Index;
  p: Pools;
  list: Row[];
  chainId: string;
  link: string | null;
  onLink: (id: string) => void;
  tabs: React.ReactNode;
};

// ---- profit pool

type SortKey = "chain" | "profit" | "change" | "margin" | "suppliers";

function Pool({ m, ix, p, list, chainId, link, onLink, tabs }: Shared) {
  const [sort, setSort] = useState<SortKey>("profit");
  const now = last(p.periods)!;
  const byProfit = [...list].sort((a, b) => (b.profit ?? -Infinity) - (a.profit ?? -Infinity));
  const lead = byProfit[0];
  const sel = list.find((r) => r.id === link) ?? lead;
  const total = list.reduce((s, r) => s + (r.profit ?? 0), 0);
  const revenue = list.reduce((s, r) => s + (last(r.stage.revenue) ?? 0), 0);
  const moved = [...list].filter((r) => r.change != null).sort((a, b) => Math.abs(b.change!) - Math.abs(a.change!))[0];
  const val = (r: Row): number =>
    ({ chain: 0, profit: r.profit, change: r.change, margin: last(r.stage.margin), suppliers: -(1 / (last(r.stage.hhi) || 1e-9)) })[sort] ?? -Infinity;
  const sorted = sort === "chain" ? list : [...list].sort((a, b) => val(b) - val(a));
  const top = Math.max(...list.flatMap((r) => [r.share ?? 0, r.was ?? 0]), 0.01);
  const th = (key: SortKey, label: string, title: string) => (
    <th aria-sort={key === sort ? "descending" : undefined}>
      <button className={`th${key === sort ? " on" : ""}`} title={title} onClick={() => setSort(key)}>
        {label}
      </button>
    </th>
  );
  return (
    <section className="band">
      <div className="head">
        <h1>
          {lead.share != null ? `${pct(lead.share)} of the ${chainNoun(m.name)}'s profit sits in ${lead.name}` : `The ${chainNoun(m.name)} makes no profit`}
        </h1>
        {tabs}
        <p>
          {usd(total)} of operating profit on {usd(revenue)} of revenue, {now}.
          {moved && Math.abs(moved.change!) >= 0.01 &&
            ` Largest shift: ${moved.name}, from ${pct(moved.was ?? 0)} of the profit in ${p.periods[moved.from]} to ${pct(moved.share ?? 0)}.`}
        </p>
      </div>
      <Mekko list={list} ix={ix} selected={sel.id} onLink={onLink} />
      <div className="netcols pfcols">
        <div className="panel">
          <h2>How the profit moved</h2>
          <p className="sub">Each segment's share of the profit, from {p.periods[0]} (hollow) to {now} (filled)</p>
          <div className="tw">
            <table className="pftable">
              <thead>
                <tr>
                  <th aria-sort={sort === "chain" ? "other" : undefined}>
                    <button className={`th${sort === "chain" ? " cur" : ""}`} title="Order along the chain" onClick={() => setSort("chain")}>
                      Segment
                    </button>
                  </th>
                  {th("profit", "Profit", "Operating profit; pre-tax profit for banks and insurers")}
                  <th className="pfper">{p.periods[0]} to now</th>
                  <th className="pfsh">Share of profit</th>
                  {th("change", "Change", "Change in the share of the chain's profit, in percentage points")}
                  {th("margin", "Margin", "The segment's operating profit over its revenue")}
                  {th("suppliers", "Suppliers", "How many equal-sized suppliers its concentration amounts to (1 / HHI of segment revenue, listed companies only)")}
                </tr>
              </thead>
              <tbody>
                {sorted.map((r) => (
                  <tr key={r.id} className={r.id === sel.id ? "foc" : ""} tabIndex={0} onClick={() => onLink(r.id)} onKeyDown={(e) => e.key === "Enter" && onLink(r.id)}>
                    <td className="pfname">
                      <i className="dot8" style={{ background: ix.color(r.id) }} /> {r.name}
                    </td>
                    <td className={(r.profit ?? 0) < 0 ? "neg" : ""}>{usd(r.profit)}</td>
                    <td className="pfper"><MiniBars s={r.stage} periods={p.periods} /></td>
                    <td className="pfsh"><Shift r={r} top={top} p={p} /></td>
                    <td title={r.from >= 0 ? `Since ${p.periods[r.from]}` : "Too few of its companies have earlier figures"}>
                      {r.change == null ? "–" : pts(r.change)}
                      {r.from > 0 && <small className="muted"> since {p.periods[r.from]}</small>}
                    </td>
                    <td className={(last(r.stage.margin) ?? 0) < 0 ? "neg" : ""}>{pct(last(r.stage.margin))}</td>
                    <td>{last(r.stage.hhi) ? oneDecimal(1 / last(r.stage.hhi)!) : "–"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            Shares are of the profitable segments' profit. Pale bars cover less than {pct(COVERED)} of today's segment. Every year uses today's
            companies and revenue shares, and companies without SEC filings are not in it. Suppliers is the number of equal-sized ones the
            segment's concentration amounts to.
          </p>
          {p.sample && <p className="note warn">Some figures are bundled sample values, not from filings.</p>}
        </div>
        <StagePanel key={sel.id} r={sel} p={p} ix={ix} chainId={chainId} />
      </div>
    </section>
  );
}

/** Width is revenue, height is margin, so the area is the profit. Segments run along the chain. */
function Mekko({ list, ix, selected, onLink }: { list: Row[]; ix: Index; selected: string; onLink: (id: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const cols = list
    .map((r) => {
      const margin = last(r.stage.margin);
      // the revenue behind the profit, so that the area is exact where some companies have no profit figure
      const w = margin ? (r.profit ?? 0) / margin : (last(r.stage.revenue) ?? 0);
      return { r, margin, w };
    })
    .filter((c): c is typeof c & { margin: number } => c.margin != null && c.w > 0);
  const width = cols.reduce((s, c) => s + c.w, 0);
  // the axis fits the segments that matter; a sliver with a wild margin is cut off at the edge
  const main = cols.filter((c) => c.w / width > 0.01).map((c) => c.margin);
  const hi = Math.min(1, Math.ceil((Math.max(...main, 0.1) + 0.02) * 10) / 10);
  const lo = Math.max(-0.5, Math.floor(Math.min(...main, 0) * 10) / 10);
  const y = (v: number) => ((hi - Math.max(lo, Math.min(hi, v))) / (hi - lo)) * 100;
  const step = hi - lo > 0.5 ? 0.2 : 0.1;
  const ticks = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => Math.round((Math.ceil(lo / step) + i) * step * 100) / 100).filter((t) => t <= hi + 1e-9);
  let x = 0;
  const placed = cols.map((c) => {
    const left = x;
    x += (c.w / width) * 100;
    return { ...c, left, pc: (c.w / width) * 100 };
  });
  const h = placed.find((c) => c.r.id === hover);
  return (
    <figure className="mekko">
      <figcaption>
        <b>Where the profit sits</b>
        <span className="muted"> · width is revenue, height is operating margin, so the area is the profit</span>
      </figcaption>
      <div className="mk">
        {ticks.map((t) => (
          <div key={t} className={`mkt${t === 0 ? " zero" : ""}`} style={{ top: `${y(t)}%` }}>
            <span>{pct(t)}</span>
          </div>
        ))}
        <div className="mkin">
          {placed.map(({ r, margin, left, pc }) => {
            const [a, b] = [y(Math.max(0, margin)), y(Math.min(0, margin))];
            const room = pc > 7;
            return (
              <button key={r.id} className={`mkc${r.id === selected ? " on" : ""}${pc > 20 ? " wide" : ""}`} style={{ left: `${left}%`, width: `${pc}%` }}
                aria-pressed={r.id === selected} aria-label={`${r.name}: ${usd(r.profit)} profit, ${pct(margin)} margin`}
                onClick={() => onLink(r.id)} onMouseEnter={() => setHover(r.id)} onMouseLeave={() => setHover(null)} onFocus={() => setHover(r.id)} onBlur={() => setHover(null)}>
                <i className={margin < 0 ? "n" : ""} style={{ top: `${a}%`, height: `${Math.max(0.4, b - a)}%` }} />
                <em style={{ background: ix.color(r.id) }} />
                {room && (
                  <span style={{ bottom: `${100 - a}%` }}>
                    <b>{r.name}</b>
                    {usd(r.profit)}
                  </span>
                )}
              </button>
            );
          })}
        </div>
        {h && (
          <div className={`tip mktip${h.left + h.pc / 2 > 75 ? " r" : h.left + h.pc / 2 < 25 ? " l" : ""}`} style={{ left: `calc(44px + (100% - 44px) * ${(h.left + h.pc / 2) / 100})`, top: `${y(Math.max(0, h.margin))}%` }}>
            <b>{h.r.name}</b>
            <div>
              {usd(h.r.profit)} profit on {usd(h.w)} revenue
            </div>
            <div className="muted">
              {pct(h.margin)} margin{h.r.share != null && ` · ${part(h.r.share)} of the profit`}
            </div>
          </div>
        )}
      </div>
      <div className="mlegend">
        {ix.pillars.filter((x) => list.some((r) => ix.pillarOf(r.id)?.id === x.id)).map((x) => (
          <span key={x.id}>
            <i className="dot8" style={{ background: ix.color(x.id) }} /> {x.name}
          </span>
        ))}
        {placed.some((c) => c.margin < 0) && <span><i className="sw neg" />loss</span>}
      </div>
    </figure>
  );
}

/** Profit by period as small columns, all from the same zero line. */
function MiniBars({ s, periods }: { s: Stage; periods: string[] }) {
  const v = s.profit.map((x) => x ?? 0);
  const hi = Math.max(...v, 0);
  const lo = Math.min(...v, 0);
  const span = hi - lo || 1;
  const H = 24;
  return (
    <svg className="minib" width={periods.length * 10} height={H} role="img" aria-label={periods.map((q, i) => `${q}: ${usd(s.profit[i])}`).join(", ")}>
      <title>{periods.map((q, i) => `${q}: ${usd(s.profit[i])}`).join("\n")}</title>
      {v.map((x, i) => (
        <rect key={i} x={i * 10 + 1} width={8} y={((hi - Math.max(x, 0)) / span) * H} height={s.profit[i] == null ? 0 : Math.max(1, (Math.abs(x) / span) * H)}
          className={`${x < 0 ? "n" : ""}${s.coverage[i] < COVERED ? " part" : ""}`} />
      ))}
    </svg>
  );
}

/** Share of profit then (hollow) and now (filled) on one line. */
function Shift({ r, top, p }: { r: Row; top: number; p: Pools }) {
  const x = (v: number) => (v / top) * 100;
  const a = r.from < 0 ? null : (r.was ?? 0);
  const b = r.share ?? 0;
  return (
    <span className="shift" title={`${a != null ? `${p.periods[r.from]}: ${pct(a, 1)}, ` : ""}now ${pct(b, 1)}`}>
      <span className="shl">
        {a != null && <i className="ln" style={{ left: `${x(Math.min(a, b))}%`, width: `${x(Math.abs(b - a))}%` }} />}
        {a != null && <i className="was" style={{ left: `${x(a)}%` }} />}
        <i className="now" style={{ left: `${x(b)}%` }} />
      </span>
      <span className="num">{r.share == null ? "–" : part(b)}</span>
    </span>
  );
}

/** What a company's margin in the segment rests on, for the hover. */
function basisOf(c: StageCompany): string {
  const filed = (c.filed ?? []).map((d) => marginSource(d).title).join("; ");
  if (filed) return `. ${filed}. Company-wide ${pct(c.company_margin, 1)}`;
  return c.source === "company" ? ". Company-wide margin: it reports no profit that fits this segment" : "";
}

/** How much of the segment's profit rests on reported segment profits. Whole companies need no split and are not in it. */
function Basis({ s }: { s: Stage }) {
  const rows = ([
    ["Reported for these segments", s.reported_usd ?? 0, "The companies report a profit for exactly this part of their business"],
    ["Reported for a larger segment", s.wider_usd ?? 0, "The companies report a profit for a larger segment that this is a part of; its margin is used"],
    ["Estimated at the company-wide margin", s.split_usd, "The companies report no profit that fits. A segment that earns more or less than the rest of its company is off by the difference"],
  ] as const).filter(([, v]) => v > 0);
  if (!rows.length) return null;
  return (
    <>
      <h3>Profit of companies split over segments</h3>
      <dl className="pfbasis">
        {rows.map(([label, v, about]) => (
          <div key={label} title={about}>
            <dt>{label}</dt>
            <dd className="num">{usd(v)}</dd>
          </div>
        ))}
      </dl>
    </>
  );
}

/** One segment: its profit by period, who earns it, and what the figures rest on. */
function StagePanel({ r, p, ix, chainId }: { r: Row; p: Pools; ix: Index; chainId: string }) {
  const s = r.stage;
  const n = p.periods.length - 1;
  const others = unlisted([...ix.byId.values()], r.id);
  const most = Math.max(...s.top.map((c) => Math.abs(c.profit[n] ?? 0)), 1);
  const max = Math.max(...s.profit.map((v) => Math.abs(v ?? 0)), 1);
  const whole = s.top.filter((c) => c.elsewhere && c.elsewhere.parts[0][1] < 0.75 && (c.profit[n] ?? 0) > 0.1 * Math.abs(r.profit ?? 0)).slice(0, 3);
  const rest = s.with_profit - s.top.length;
  return (
    <aside className="panel z netside">
      <h2>{r.name}</h2>
      <p className="sub">
        {usd(r.profit)} profit, {pct(s.margin[n])} margin, {s.companies} listed {s.companies === 1 ? "company" : "companies"}
      </p>
      <h3>Profit by year</h3>
      <div className="pfyears">
        {p.periods.map((q, i) => (
          <div key={q} className={s.coverage[i] < COVERED ? "part" : ""} title={`Covers ${pct(s.coverage[i])} of today's segment`}>
            <span>{q}</span>
            <span className="rb"><i className={(s.profit[i] ?? 0) < 0 ? "n" : ""} style={{ width: `${(Math.abs(s.profit[i] ?? 0) / max) * 100}%` }} /></span>
            <span className="num">{usd(s.profit[i])}</span>
            <span className="muted">{pct(s.margin[i])}</span>
          </div>
        ))}
      </div>
      <h3>Who earns it</h3>
      <div className="pfcos">
        {s.top.map((c) => (
          <Link key={c.ticker} to={companyUrl(c.ticker)} title={`${c.name}: ${pct(c.margin)} margin on ${usd(c.revenue)} of revenue here${basisOf(c)}`}>
            <span>{c.ticker}</span>
            <span className="rb"><i className={(c.profit[n] ?? 0) < 0 ? "n" : ""} style={{ width: `${(Math.abs(c.profit[n] ?? 0) / most) * 100}%` }} /></span>
            <span className="num">{usd(c.profit[n])}</span>
            <span className="muted">
              {c.basis === "pretax" ? "pre-tax" : pct(c.margin)}
              {(c.source === "company" || c.source === "mixed") && <small className="est">*</small>}
            </span>
          </Link>
        ))}
      </div>
      {s.top.some((c) => c.source === "company" || c.source === "mixed") && (
        <p className="note">* At its company-wide margin, at least in part: only some of the company is here, and it reports no profit that fits.</p>
      )}
      {rest > 0 && <p className="note">And {rest} more.</p>}
      {s.top_share[n] != null && (
        <p className="desc">
          The largest supplier has {pct(s.top_share[n])} of the segment's listed revenue
          {r.from >= 0 && Math.abs(s.top_share[n]! - (s.top_share[r.from] ?? s.top_share[n]!)) >= 0.03 && `, against ${pct(s.top_share[r.from])} in ${p.periods[r.from]}`}.
          {others.length > 0 && ` Not counted, because they don't file with the SEC: ${others.join(", ")}.`}
        </p>
      )}
      {whole.map((c) => (
        <p className="note" key={c.ticker}>
          {c.name} counts wholly here. The {chainNoun(c.elsewhere!.chain)} puts {c.elsewhere!.parts.filter(([, v]) => v >= 0.01).slice(0, 3).map(([name, v, w]) => `${pct(v)} of its revenue${w != null && Math.abs(w - v) >= 0.02 ? ` and ${pct(w)} of its profit` : ""} in ${name}`).join(", ")}.
        </p>
      ))}
      <Basis s={s} />
      {s.pretax_usd !== 0 && <p className="note">{usd(s.pretax_usd)} is pre-tax profit, of companies that report no operating income.</p>}
      <div className="golinks">
        <Link className="cta" to={chainUrl(chainId, { link: r.id })}>
          Open the segment
        </Link>
      </div>
    </aside>
  );
}

// ---- bottlenecks

function Bottlenecks({ m, ix, p, list, chainId, link, onLink, tabs, level, rule, onRule }: Shared & { level: number; rule: Rule; onRule: (r: Rule) => void }) {
  const g = useMemo(() => graph(m, level), [m, level]);
  const judged = useMemo(() => judge(p, list, g, rule), [p, list, g, rule.suppliers, rule.gap]); // eslint-disable-line react-hooks/exhaustive-deps
  const bar = last(bars(list.map((r) => r.stage), p.periods.length, rule))!;
  const found = judged.filter((j) => j.verdict === "bottleneck");
  const few = judged.filter((j) => j.verdict === "few");
  const picked = judged.find((j) => j.id === link && j.verdict !== "bottleneck");
  const share = found.reduce((s, j) => s + (list.find((r) => r.id === j.id)?.share ?? 0), 0);
  return (
    <section className="band">
      <div className="head">
        <h1>
          {found.length ? `${found.length} ${found.length === 1 ? "bottleneck" : "bottlenecks"} in the ${chainNoun(m.name)}` : `No bottleneck in the ${chainNoun(m.name)}`}
        </h1>
        {tabs}
        <p>
          {found.length ? `Segments with few suppliers and high margins. They earn ${pct(share)} of the profit.` : "No segment has both few suppliers and high margins under this rule."}
        </p>
      </div>
      <div className="pfrule">
        <label>
          Few suppliers
          <select value={rule.suppliers} onChange={(e) => onRule({ ...rule, suppliers: Number(e.target.value) })}>
            {[...new Set([2, 3, 4, 5, 6, rule.suppliers])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{n} equal-sized or fewer</option>)}
          </select>
        </label>
        <label>
          High margin
          <select value={Math.round(rule.gap * 100)} onChange={(e) => onRule({ ...rule, gap: Number(e.target.value) / 100 })}>
            {[...new Set([0, 5, 10, 15, Math.round(rule.gap * 100)])].sort((a, b) => a - b).map((n) => (
              <option key={n} value={n}>{n ? `${n} points above the typical segment` : "above the typical segment"}</option>
            ))}
          </select>
        </label>
        <Link className="chip" to={networkUrl(chainId, { level, bottlenecks: rule })}>
          Show on the network
        </Link>
      </div>
      <PowerMap judged={judged} rule={rule} bar={bar} link={link} onLink={onLink} />
      <div className="bns">
        {[...(picked ? [picked] : []), ...found].map((j) => (
          <Card key={j.id} j={j} p={p} ix={ix} chainId={chainId} on={j.id === link}
            why={j.verdict === "few" ? `fewer than ${MIN_LISTED} listed suppliers to judge by` : j.verdict === "bottleneck" ? null : [
              j.suppliers > rule.suppliers && `its suppliers amount to ${oneDecimal(j.suppliers)} equal-sized ones`,
              j.margin < bar && `its margin is under ${pct(bar)}`,
            ].filter(Boolean).join(" and ")} />
        ))}
      </div>
      <p className="note">
        Suppliers is the number of equal-sized ones a segment's concentration amounts to (1 / HHI of revenue). A high margin is at least{" "}
        {pct(bar)} here: the median segment's plus the points above, and never under {pct(FLOOR)}.
        {few.length > 0 && ` Not judged, with fewer than ${MIN_LISTED} listed suppliers: ${few.map((j) => j.name).join(", ")}.`} Only
        companies that file with the SEC are counted, so a segment with large foreign or private suppliers looks more concentrated than it is.
      </p>
    </section>
  );
}

const W = 1300;
const H = 440;
const M = { l: 48, r: 20, t: 16, b: 40 };

/** Suppliers (x, few on the left) against margin (y), sized by profit; the shaded corner is where pricing power sits. */
function PowerMap({ judged, rule, bar, link, onLink }: { judged: Judged[]; rule: Rule; bar: number; link: string | null; onLink: (id: string) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const far = Math.max(8, ...judged.map((j) => j.suppliers));
  const X = (v: number) => M.l + (Math.log(v / 0.9) / Math.log((far * 1.15) / 0.9)) * (W - M.l - M.r);
  const hi = Math.min(1, Math.ceil((Math.max(bar, ...judged.map((j) => j.margin)) + 0.04) * 10) / 10);
  const lo = Math.max(-0.4, Math.floor(Math.min(0, ...judged.map((j) => j.margin)) * 10) / 10);
  const clamp = (v: number) => Math.max(lo, Math.min(hi, v));
  const Y = (v: number) => M.t + ((hi - clamp(v)) / (hi - lo)) * (H - M.t - M.b);
  const profit = (j: Judged) => Math.max(0, last(j.stage.profit) ?? 0);
  const most = Math.max(...judged.map(profit), 1);
  const r = (j: Judged) => 6 + 30 * Math.sqrt(profit(j) / most);
  const step = hi - lo > 0.6 ? 0.2 : 0.1;
  const yt = Array.from({ length: Math.round((hi - lo) / step) + 1 }, (_, i) => Math.round((Math.ceil(lo / step) + i) * step * 100) / 100).filter((v) => v <= hi + 1e-9);
  const xt = [1, 2, 3, 4, 5, 6, 8, 10, 15, 20, 30, 50].filter((v) => v <= far * 1.15);
  const h = judged.find((j) => j.id === hover);
  // name the bottlenecks and the picked one, each beside its dot unless another name is already there
  const taken: { x: number; y: number; w: number }[] = [];
  const names = judged.filter((j, i) => (j.verdict === "bottleneck" && i < 10) || j.id === link).flatMap((j) => {
    const w = j.name.length * 7.2;
    const right = X(j.suppliers) + r(j) + 5;
    const spots = [
      { x: right, y: Y(j.margin) + 4 },
      { x: X(j.suppliers) - r(j) - 5 - w, y: Y(j.margin) + 4 },
      { x: X(j.suppliers) - w / 2, y: Y(j.margin) - r(j) - 6 },
      { x: X(j.suppliers) - w / 2, y: Y(j.margin) + r(j) + 15 },
    ];
    const at = spots.find((s) => s.x > M.l && s.x + w < W && s.y > 10 && !taken.some((t) => Math.abs(t.y - s.y) < 15 && s.x < t.x + t.w && t.x < s.x + w));
    if (!at) return []; // no room: the card below and the hover name it
    taken.push({ ...at, w });
    return [{ id: j.id, name: j.name, ...at }];
  });
  return (
    <figure className="scat power">
      <figcaption>
        <b>Where pricing power sits</b>
        <span className="muted"> · size is profit · </span>
        <span className="lg core">bottleneck</span> <span className="lg part">other segments</span>
      </figcaption>
      <div className="scroll">
        <div className="scatw" ref={box}>
          <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Segments by number of suppliers and operating margin">
            <rect x={M.l} y={M.t} width={X(rule.suppliers) - M.l} height={Math.max(0, Y(bar) - M.t)} className="zone" />
            {yt.map((v) => (
              <g key={v}>
                <line x1={M.l} x2={W - M.r} y1={Y(v)} y2={Y(v)} className={v === 0 ? "ax0" : "grid"} />
                <text x={M.l - 6} y={Y(v) + 4} textAnchor="end">{pct(v)}</text>
              </g>
            ))}
            {xt.map((v) => (
              <text key={v} x={X(v)} y={H - M.b + 18} textAnchor="middle">{v}</text>
            ))}
            <text x={W - M.r} y={H - 4} textAnchor="end" className="atitle">Equal-sized suppliers →</text>
            <text x={M.l + 6} y={M.t + 14} className="atitle">↑ Operating margin</text>
            {[...judged].sort((a, b) => r(b) - r(a)).map((j) => (
              <circle key={j.id} cx={X(j.suppliers)} cy={Y(j.margin)} r={r(j)} className={`pt${j.verdict === "bottleneck" ? " core" : ""}${j.id === link ? " foc" : ""}${j.id === hover ? " hov" : ""}`}
                onMouseEnter={() => setHover(j.id)} onMouseLeave={() => setHover(null)} onClick={() => onLink(j.id)} />
            ))}
            {names.map((t) => <text key={t.id} x={t.x} y={t.y} className="plab2">{t.name}</text>)}
          </svg>
          {h && (
            <div className="tip" style={{ left: `${Math.max(14, Math.min(86, (X(h.suppliers) / W) * 100))}%`, top: `${((Y(h.margin) - r(h)) / H) * 100}%`, transform: Y(h.margin) - r(h) < 90 ? "translate(-50%,24px)" : undefined }}>
              <b>{h.name}</b>
              <div>
                {pct(h.margin)} margin, {usd(last(h.stage.profit))} profit
              </div>
              <div className="muted">
                {h.stage.with_revenue} listed, like {oneDecimal(h.suppliers)} equal-sized
              </div>
            </div>
          )}
        </div>
      </div>
    </figure>
  );
}

function Card({ j, p, ix, chainId, on, why }: { j: Judged; p: Pools; ix: Index; chainId: string; on: boolean; why: string | null }) {
  const others = unlisted([...ix.byId.values()], j.id);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    if (on) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [on]);
  const kind = why ? null : lasting(j);
  const by = [...j.stage.top].sort((a, b) => b.revenue - a.revenue).slice(0, 3);
  const rev = last(j.stage.revenue) || 1;
  return (
    <article className={`panel bn${on ? " on" : ""}`} ref={ref}>
      <h2>
        <span className="dot" style={{ background: ix.color(j.id) }} aria-hidden="true" />
        {j.name}
      </h2>
      <p className="sub">
        {pct(j.margin)} margin, {usd(last(j.stage.profit))} profit
      </p>
      <p>
        {by.map((c, i) => (
          <span key={c.ticker}>
            {i > 0 && ", "}
            <Link to={companyUrl(c.ticker)} title={c.name}>{c.ticker}</Link> {pct(c.revenue / rev)}
          </span>
        ))}{" "}
        <span className="muted">of its listed revenue</span>
      </p>
      {why && <p>Not a bottleneck: {why}.</p>}
      <p>
        {kind === "lasting" && `Lasting: margins were high in ${j.held} of ${j.of} periods.`}
        {kind === "recent" && `Recent or cyclical: margins were high in only ${j.held} of ${j.of} periods, from ${pct(j.stage.margin[Math.max(0, p.periods.length - j.of)])} in ${p.periods[Math.max(0, p.periods.length - j.of)]}.`}
        {kind === "unknown" && "Too few years on file to say whether it lasts."}
      </p>
      {j.buyers > 0 && (
        <p>
          {j.buyers} {j.buyers === 1 ? "segment buys" : "segments buy"} from it directly{j.downstream > j.buyers && `, ${j.downstream} depend on it further down`}.
          {j.optional && " Its buyers can also deal around it."}
        </p>
      )}
      {others.length > 0 && <p className="muted">Suppliers not counted, with no SEC filings: {others.join(", ")}.</p>}
      <div className="golinks">
        <Link to={chainUrl(chainId, { link: j.id })}>Open the segment</Link>
        <Link to={networkUrl(chainId, { link: j.id })}>Suppliers and buyers</Link>
      </div>
    </article>
  );
}
