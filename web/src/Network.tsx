// Network view: every segment of a chain as a hexagon, placed by how far downstream it sits, with who supplies whom.
// /chain/:chainId/network?link=&to=&level=&show= ; `to` traces the routes from `link` to it; `show` keeps only the links
// drawn by hand (industry) or only the customer links from filings (filed).
import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type Model } from "./api";
import { companyUrl } from "./Company";
import { modelFor, modelIndex } from "./Explorer";
import { customerName, FiledList, share } from "./Customers";
import { ancestorAt, filedEdges, graph, networkLayout, reach, routes } from "./flows";
import { Moves } from "./FlowStrip";
import { aggValue, fmt, heat, heatInk, usd } from "./format";
import { curve, Hex } from "./Hex";
import { judge, profitUrl, putRule, ruleOf, type Rule } from "./profit";
import { chainUrl, usePageLabel, useShell } from "./shell";
import { useData } from "./useData";

const SHOW = [
  ["all", "All links", "Links between segments drawn by hand, and customer links from filings"],
  ["industry", "Industry", "Only links drawn by hand from how these industries work"],
  ["filed", "From filings", "Only customers that companies name in their annual reports"],
] as const;
type Show = (typeof SHOW)[number][0];

const PAD = 40; // room above and below for flows that run back

export const networkUrl = (chainId: string, q: { link?: string | null; to?: string | null; level?: number; show?: Show; bottlenecks?: Rule | null }) => {
  const s = new URLSearchParams();
  if (q.link) s.set("link", q.link);
  if (q.link && q.to) s.set("to", q.to);
  if (q.level && !q.link) s.set("level", String(q.level));
  if (q.show && q.show !== "all") s.set("show", q.show);
  if (q.bottlenecks) {
    s.set("bn", "1");
    putRule(s, q.bottlenecks);
  }
  return `/chain/${chainId}/network${s.size ? "?" + s : ""}`;
};

export default function Network() {
  const { chainId = "ai" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { rules, avg, setLevelControl } = useShell();
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const defs = useData("metrics", api.metrics);
  const m = modelFor(chainId, model.data, model.stale as Model | undefined);
  const ix = useMemo(() => (m ? modelIndex(m) : null), [m]);
  // a segment from another chain or an old bookmark is ignored
  const known = (id: string | null) => (id && ix?.byId.has(id) ? id : null);
  const link = known(params.get("link"));
  const level = (link && ix!.byId.get(link)!.level) || Number(params.get("level")) || 2;
  const to = [known(params.get("to"))].find((x) => x && x !== link && ix!.byId.get(x)!.level === level) ?? null;
  const show: Show = SHOW.find(([k]) => k === params.get("show"))?.[0] ?? "all";
  const [hover, setHover] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);

  const g = useMemo(() => (m ? graph(m, level) : null), [m, level]);
  const filed = useMemo(() => (m ? filedEdges(m, level) : null), [m, level]);
  const S = level === 3 ? 52 : 58;
  const lay = useMemo(() => (g ? networkLayout(g, S, level === 3 ? 7 : 5) : null), [g, S, level]);
  // bn=1 marks the segments with few suppliers and high margins (profit.ts)
  const marked = params.get("bn") === "1";
  const rule = ruleOf(params);
  const pools = useData(marked ? `profit:${chainId}` : null, () => api.profit(chainId));
  const bn = useMemo(
    () => new Set(marked && g && pools.data ? judge(pools.data, [...g.nodes.values()], g, rule).filter((j) => j.verdict === "bottleneck").map((j) => j.id) : []),
    [marked, g, pools.data, rule.suppliers, rule.gap], // eslint-disable-line react-hooks/exhaustive-deps
  );
  const go = (q: { link?: string | null; to?: string | null; show?: Show; bottlenecks?: Rule | null }) => navigate(networkUrl(chainId, { level, show, bottlenecks: marked ? rule : null, ...q }));

  useEffect(() => {
    if (!ix) return;
    setLevelControl({
      level,
      onLevel: (t) => {
        let l = link ? ix.byId.get(link) : undefined;
        while (l && l.level > t && l.parent_id) l = ix.byId.get(l.parent_id);
        while (l && l.level < t) l = ix.kids(l.id)[0];
        navigate(networkUrl(chainId, { link: l?.id, level: t, show, bottlenecks: marked ? rule : null }));
      },
    });
    return () => setLevelControl(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, link, ix, chainId, show, marked, rule.suppliers, rule.gap]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement;
      if (e.key === "Escape" && link && !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el.closest?.("[role=dialog]"))) go({ link: to ? link : null });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link, to, chainId, level, show, marked, rule.suppliers, rule.gap]);
  // bring the selected segment into view when it comes from the URL or the side panel
  useEffect(() => {
    const p = link && lay?.at.get(link);
    const el = box.current;
    if (!p || !el) return;
    const seen = p.x - S > el.scrollLeft && p.x + S < el.scrollLeft + el.clientWidth && p.y - S > el.scrollTop && p.y + S < el.scrollTop + el.clientHeight;
    if (!seen) el.scrollTo({ left: p.x - el.clientWidth / 2, top: p.y - el.clientHeight / 2 });
  }, [link, lay, S, !!defs.data]); // eslint-disable-line react-hooks/exhaustive-deps

  usePageLabel(m ? (link ? `${ix!.byId.get(link)!.name} · network` : `${m.name} network`) : null);
  const err = model.error || defs.error;
  if (err)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load the network</h2>
          <p className="sub">{err}</p>
        </div>
      </div>
    );
  if (!m || !ix || !g || !filed || !lay || !defs.data) return <section className="band"><div className="panel skeleton tall" /></section>;
  if (!g.edges.length)
    return (
      <section className="band">
        <div className="panel">
          <h2>No links between these segments</h2>
          <p className="sub">
            {m.flows?.length ? "At this resolution every flow stays inside one segment. Choose a finer one above." : "Run vce load to load who supplies whom, or rebuild the snapshot."}
          </p>
        </div>
      </section>
    );

  const margin = defs.data.find((d) => d.key === "operating_margin");
  const value = (id: string) => (margin ? aggValue(g.nodes.get(id)?.metrics[margin.key], avg) : null);
  const name = (id: string) => g.nodes.get(id)!.name;
  const paths = link && to ? routes(g, link, to, 4) : [];
  const back = link && to && !paths.length ? routes(g, to, link, 4) : [];
  const traced = paths.length ? paths : back;
  const onRoute = new Set(traced.flat());
  const legs = new Set(traced.flatMap((p) => p.slice(1).map((b, i) => `${p[i]}>${b}`)));
  const focus = link ?? hover;
  const hand = show !== "filed";
  // customer links between two segments; those within one segment are listed at the side
  const links = show === "industry" ? [] : [...filed.values()];
  const drawn = links.filter((e) => e.from !== e.to);
  const at = links.filter((e) => e.from === link || e.to === link);
  const near = new Set(
    focus
      ? [
          focus,
          ...(hand ? [...g.up.get(focus)!.map((e) => e.from), ...g.down.get(focus)!.map((e) => e.to)] : []),
          ...drawn.flatMap((e) => (e.to === focus ? [e.from] : e.from === focus ? [e.to] : [])),
        ]
      : [],
  );
  // in a network with loops nearly everything is upstream of everything, so only two steps are worth showing
  const near2 = new Set(link && hand ? (["up", "down"] as const).flatMap((d) => [...reach(g, link, d)].filter(([, n]) => n <= 2).map(([id]) => id)) : []);
  const count = (es: { kind: string }[], one: string) => {
    const n = es.filter((e) => e.kind === "supply").length;
    return `${n || "no"} ${one}${n === 1 ? "" : "s"}`;
  };
  const tone = (id: string) => (to ? (onRoute.has(id) ? "" : " dim") : focus ? (near.has(id) ? "" : near2.has(id) ? " far" : " dim") : "");
  const optional = new Set([...g.nodes.keys()].filter((id) => {
    const es = [...g.up.get(id)!, ...g.down.get(id)!];
    return es.length > 0 && es.every((e) => e.optional);
  }));
  const hubs = [...g.nodes.keys()].map((id) => ({ id, n: new Set([...g.up.get(id)!.map((e) => e.from), ...g.down.get(id)!.map((e) => e.to)]).size })).sort((a, b) => b.n - a.n).slice(0, 6);
  const sel = link ? g.nodes.get(link)! : null;
  const top = links.flatMap((e) => e.links).sort((a, b) => b.share - a.share);
  const named = new Map<string, { name: string; n: number }>();
  for (const l of top) named.set(l.buyer, { name: l.buyer_name, n: (named.get(l.buyer)?.n ?? 0) + 1 });
  const buyers = [...named].sort((a, b) => b[1].n - a[1].n).slice(0, 6);
  // the biggest customer of this segment's companies when it isn't a company in this chain, or isn't named
  const rollUp = ancestorAt(m, level);
  const others = link && show !== "industry" ? (m.customers?.others ?? []).filter((o) => rollUp(o.from) === link) : [];
  return (
    <section className="band">
      <div className="head">
        <h1>{m.name} network</h1>
        <p>
          {g.nodes.size} segments, sellers on the left and buyers on the right
        </p>
        {m.customers && m.customers.links.length > 0 && (
          <div className="seg" role="group" aria-label="Links shown">
            {SHOW.map(([k, label, title]) => (
              <button key={k} aria-pressed={k === show} title={title} onClick={() => k !== show && go({ link, to, show: k })}>
                {label}
              </button>
            ))}
          </div>
        )}
        <label className="tog" title="Segments with few suppliers and high margins">
          <input type="checkbox" checked={marked} onChange={(e) => go({ link, to, bottlenecks: e.target.checked ? rule : null })} /> Mark bottlenecks
        </label>
      </div>
      <div className="netcols">
        <div>
          <div className="netbox" ref={box}>
            <div className="flow-in" style={{ width: lay.width + 24, height: lay.height + 2 * PAD }} onClick={(e) => e.target === e.currentTarget && link && go({})}>
              <svg width={lay.width + 24} height={lay.height + 2 * PAD} aria-hidden="true">
                <defs>
                  <marker id="net-arrow" className="hot" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                    <path d="M0,0L8,4L0,8z" />
                  </marker>
                  <marker id="net-filed" className="fd" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="12" markerHeight="12" markerUnits="userSpaceOnUse" orient="auto">
                    <path d="M0,0L8,4L0,8z" />
                  </marker>
                </defs>
                <g transform={`translate(12 ${PAD})`}>
                  {(hand ? g.edges : []).map((e) => {
                    const key = `${e.from}>${e.to}`;
                    const hot = to ? legs.has(key) : focus === e.from || focus === e.to;
                    if ((focus || to) && !hot) return null;
                    return (
                      <path key={key} d={curve(lay.at.get(e.from)!, lay.at.get(e.to)!, S, lay.height, PAD)} markerEnd={hot ? "url(#net-arrow)" : undefined}
                        className={`${e.kind === "enable" ? "en" : e.optional ? "op" : ""}${hot ? " hot" : " faint"}`} />
                    );
                  })}
                  {drawn.map((e) => {
                    const key = `${e.from}>${e.to}`;
                    const hot = to ? legs.has(key) : focus === e.from || focus === e.to;
                    if ((focus || to) && !hot) return null;
                    const v = e.links[0].share;
                    return (
                      <path key={`f:${key}`} d={curve(lay.at.get(e.from)!, lay.at.get(e.to)!, S, lay.height, PAD)} className={`fd${hot ? "" : " rest"}`}
                        style={{ strokeWidth: (hot ? 2.5 : 1) + (hot ? 5 : 2.5) * v }} markerEnd={hot ? "url(#net-filed)" : undefined} />
                    );
                  })}
                </g>
              </svg>
              {[...lay.at].map(([id, at]) => (
                <Hex key={id} at={{ x: at.x + 12, y: at.y + PAD }} s={S} fill={heat(value(id))} ink={heatInk(value(id))} pressed={id === link}
                  cls={`net${level === 3 ? " sm" : ""}${optional.has(id) ? " med" : ""}${id === link || id === to ? " sel" : ""}${bn.has(id) ? " bn" : ""}${tone(id)}`}
                  label={`${name(id)}${value(id) != null ? `, operating margin ${fmt(margin!, value(id))}` : ""}${bn.has(id) ? ", bottleneck" : ""}`}
                  name={name(id)} dot={ix.color(id)} onHover={(on) => setHover(on ? id : null)} onClick={() => go({ link: id === link ? null : id })}>
                  {value(id) != null ? fmt(margin!, value(id)) : ""}
                </Hex>
              ))}
              {/* the largest share on each customer link of the segment in focus, beside the other segment */}
              {!to && focus &&
                drawn.filter((e) => e.from === focus || e.to === focus).map((e) => {
                  const other = lay.at.get(e.from === focus ? e.to : e.from)!;
                  return (
                    <span key={`${e.from}>${e.to}`} className="fd-tag num" style={{ left: other.x + 12, top: other.y + PAD + S * 0.84 }}>
                      {share(e.links[0].share)}
                      {e.links.length > 1 && ` +${e.links.length - 1}`}
                    </span>
                  );
                })}
            </div>
          </div>
          <div className="mlegend">
            <span>
              Colour: operating margin <i className="ramp" style={{ background: `linear-gradient(90deg, ${heat(0)}, ${heat(0.22)}, ${heat(0.45)})` }} /> 0% to 45%
              <i className="sw neg" />
              loss <i className="sw na" />
              no figure
            </span>
            {marked && (
              <span>
                <i className="sw bn" title="Judged on the segment's total profit over its revenue, which can differ from the median shown" />
                <Link to={profitUrl(chainId, { view: "bottlenecks", level, rule })}>{pools.error ? "bottlenecks unavailable" : `bottleneck (${bn.size})`}</Link>, by the segment's total margin
              </span>
            )}
            {hand && (
              <>
                <span className="lk">Supplies</span>
                <span className="lk op">Optional route</span>
                <span className="lk en">Supports</span>
              </>
            )}
            {drawn.length > 0 && <span className="lk fd">Customer named in filings, with the largest share of a seller's revenue</span>}
          </div>
          <div className="mlegend">
            {ix.pillars.map((x) => (
              <span key={x.id}>
                <i className="dot8" style={{ background: ix.color(x.id) }} /> {x.name}
              </span>
            ))}
          </div>
        </div>
        <aside className="panel z netside">
          {sel ? (
            <>
              <div className="eyebrow">{ix.pillarOf(sel.id)!.id !== sel.id && ix.pillarOf(sel.id)!.name}</div>
              <h2>{sel.name}</h2>
              <p className="sub">
                {[sel.pool_usd > 0 ? `${usd(sel.pool_usd)} revenue pool` : null, count(g.up.get(sel.id)!, "supplier"), count(g.down.get(sel.id)!, "buyer")].filter(Boolean).join(" · ")}
              </p>
              {optional.has(sel.id) && <p className="desc">An optional step: the sellers it serves can also deal with their buyers direct.</p>}
              {sel.end_markets && sel.end_markets.length > 0 && <p className="desc">End customers: {sel.end_markets.join(", ").toLowerCase()}.</p>}
              <label className="sfield">
                Trace a route to
                <select value={to ?? ""} onChange={(e) => go({ link, to: e.target.value || null })}>
                  <option value="">Choose a segment</option>
                  {[...g.nodes.values()].filter((l) => l.id !== link).sort((a, b) => a.name.localeCompare(b.name)).map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.name}
                    </option>
                  ))}
                </select>
              </label>
              {to &&
                (traced.length ? (
                  <>
                    {back.length > 0 && <p className="note">Nothing flows that way. These run from {name(to)} to {sel.name}.</p>}
                    <ol className="rts">
                      {traced.map((r) => (
                        <li key={r.join()}>
                          {r.length > 2 ? `Through ${r.slice(1, -1).map(name).join(" → ")}` : "Direct"}
                        </li>
                      ))}
                    </ol>
                  </>
                ) : (
                  <p className="note">No route connects these two in either direction.</p>
                ))}
              {at.length > 0 && (
                <>
                  <h3>Customers named in filings</h3>
                  <FiledList key={sel.id} links={at.flatMap((e) => e.links).sort((a, b) => b.share - a.share)} max={8} />
                </>
              )}
              {others.length > 0 && (
                <>
                  <h3>Largest customer, not in this chain or not named</h3>
                  <ul className="filed">
                    {others.slice(0, 8).map((o) => (
                      <li key={o.seller}>
                        <span>
                          <Link to={companyUrl(o.seller, "customers")} title={o.seller_name}>
                            {o.seller}
                          </Link>{" "}
                          <span className="muted">{o.kind === "unnamed" ? "not named" : customerName(o)}</span>
                        </span>
                        <span className="num">{share(o.share)}</span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <Moves key={`m:${sel.id}`} g={g} id={sel.id} onCenter={(id) => go({ link: id })} />
              {sel.companies.length > 0 && (
                <p className="flow-cos">
                  <span className="muted">Key companies</span>
                  {sel.companies.slice(0, 10).map((t) => (
                    <Link key={t} to={companyUrl(t)}>
                      {t}
                    </Link>
                  ))}
                </p>
              )}
              <Link className="cta" to={chainUrl(chainId, { link: sel.id })}>
                Open the segment
              </Link>
            </>
          ) : (
            <>
              <h2>Pick a segment</h2>
              <p className="sub">Its suppliers and buyers light up, and you can trace the routes from it to any other segment.</p>
              <h3>Most connected</h3>
              <ul className="plist">
                {hubs.map((x) => (
                  <li key={x.id}>
                    <button className="lnk2" onClick={() => go({ link: x.id })}>
                      {name(x.id)}
                    </button>
                    <span className="muted">{x.n} links</span>
                  </li>
                ))}
              </ul>
              {top.length > 0 && (
                <>
                  <h3>Most dependent on one customer</h3>
                  <FiledList links={top} max={6} />
                  <h3>Named most often as a customer</h3>
                  <ul className="filed">
                    {buyers.map(([t, b]) => (
                      <li key={t}>
                        <Link to={companyUrl(t, "customers")}>{b.name}</Link>
                        <span className="muted">
                          by {b.n} {b.n === 1 ? "company" : "companies"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              <p className="note">
                Grey links are drawn by hand from how these industries work.
                {top.length > 0 && " Violet links are customers that companies name in their annual reports, drawn between each company's main segments; many large customers are not named."}
              </p>
            </>
          )}
        </aside>
      </div>
    </section>
  );
}
