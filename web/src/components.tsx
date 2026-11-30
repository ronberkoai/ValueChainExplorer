import { useEffect, useRef, useState } from "react";
import { api, type ChainView, type CompanyView, type LinkRef, type LinkView, type MetricDef, type SearchHit } from "./api";
import { axisPos, barWidth, compact, deltaPts, fiscalYear, fmt } from "./format";
import * as trail from "./trail";

const LEVEL_NAMES: Record<number, string> = { 1: "Coarse", 2: "Standard", 3: "Fine" };

export function TopBar(p: {
  level: number;
  levels: number[];
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onLevel: (lv: number) => void;
  onPick: (hit: SearchHit) => void;
}) {
  return (
    <header className="top">
      <div className="brand">
        <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
          <rect x="1" y="9" width="7" height="10" rx="2" fill="#fff" opacity=".55" />
          <rect x="10.5" y="5" width="7" height="18" rx="2" fill="#fff" />
          <rect x="20" y="9" width="7" height="10" rx="2" fill="#fff" opacity=".55" />
        </svg>
        <span>Value Chain Explorer</span>
      </div>
      <div className="nav">
        <button className="ib" aria-label="Back" disabled={!p.canBack} onClick={p.onBack}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2">
            <path d="M15 5l-7 7 7 7" />
          </svg>
        </button>
        <button className="ib" aria-label="Forward" disabled={!p.canForward} onClick={p.onForward}>
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2">
            <path d="M9 5l7 7-7 7" />
          </svg>
        </button>
      </div>
      <Search onPick={p.onPick} />
      <div className="seg" role="group" aria-label="Chain resolution">
        {p.levels.map((lv) => (
          <button key={lv} aria-pressed={lv === p.level} onClick={() => lv !== p.level && p.onLevel(lv)}>
            {LEVEL_NAMES[lv] ?? `Level ${lv}`}
          </button>
        ))}
      </div>
    </header>
  );
}

function Search({ onPick }: { onPick: (hit: SearchHit) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const [active, setActive] = useState(0);
  useEffect(() => {
    const s = q.trim();
    if (!s) return setHits(null);
    let live = true;
    const t = setTimeout(() => api.search(s).then((h) => live && (setHits(h), setActive(0)), () => live && setHits([])), 120);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);
  const pick = (h: SearchHit) => {
    setQ("");
    setHits(null);
    onPick(h);
  };
  return (
    <div className="search">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-4-4" />
      </svg>
      <input
        id="company-search"
        value={q}
        placeholder="Search a company or ticker"
        autoComplete="off"
        aria-label="Search companies"
        onChange={(e) => setQ(e.target.value)}
        onBlur={() => setTimeout(() => setHits(null), 150)}
        onKeyDown={(e) => {
          if (!hits?.length) return;
          if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, hits.length - 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          else if (e.key === "Enter") pick(hits[active]);
          else if (e.key === "Escape") setHits(null);
          else return;
          e.preventDefault();
        }}
      />
      {hits && (
        <div className="sugg" role="listbox">
          {hits.length ? (
            hits.map((h, i) => (
              <button key={h.ticker + h.link_id} className={i === active ? "on" : ""} onMouseDown={() => pick(h)}>
                <b>{h.ticker}</b>
                <span>
                  {h.name} {"·"} {h.link_name}
                </span>
              </button>
            ))
          ) : (
            <div className="empty">No company matches “{q}” in the loaded chains</div>
          )}
        </div>
      )}
    </div>
  );
}

export function Breadcrumbs({ trail: t, current, onJump }: { trail: trail.Trail; current: number; onJump: (pos: number) => void }) {
  const shown = trail.visible(t);
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.scrollTo({ left: ref.current.scrollWidth });
  }, [t]);
  return (
    <nav className="crumbs" aria-label="Pages visited" ref={ref}>
      {shown.length && shown[0].pos > 0 && t.entries.slice(0, shown[0].pos).some((e) => e.url) ? <span>{"…"}</span> : null}
      {shown.map(({ entry, pos }, i) => (
        <span key={pos} className="crumb">
          {i > 0 && <span aria-hidden="true">{"›"}</span>}
          <button className={pos === current ? "cur" : ""} aria-current={pos === current ? "page" : undefined} onClick={() => pos !== current && onJump(pos)}>
            {entry.label || "Loading…"}
          </button>
        </span>
      ))}
    </nav>
  );
}

function Bar({ def, v }: { def: MetricDef; v: number }) {
  return (
    <i>
      <b className={v < 0 ? "n" : ""} style={{ width: `${barWidth(def, v)}%` }} />
    </i>
  );
}

export function ChainRail(p: {
  chain: ChainView;
  defs: MetricDef[];
  selected: string | null;
  focusLink?: string;
  co: string | null;
  onSelect: (id: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.querySelector(".lc.sel")?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "smooth" });
  }, [p.selected, p.chain.level]);
  return (
    <div className="rail" ref={ref} key={p.chain.level}>
      {p.chain.links.map((l, i) => (
        <div className="link" key={l.id} style={{ animationDelay: `${i * 30}ms` }}>
          <button className={`lc${l.id === p.selected ? " sel" : ""}`} onClick={() => p.onSelect(l.id)} title={l.description}>
            {l.id === p.focusLink && p.co && <span className="pin">{p.co}</span>}
            <div className="k">
              <span>Link {i + 1}</span>
              <span>{l.company_count} cos</span>
            </div>
            <h3>{l.name}</h3>
            {p.defs.map((d) => {
              const m = l.metrics[d.key];
              return (
                <div className="mrow" key={d.key}>
                  <span>{d.short}</span>
                  {m ? <Bar def={d} v={m.value} /> : <i />}
                  <span className="num">{m ? fmt(d, m.value) : "–"}</span>
                </div>
              );
            })}
          </button>
        </div>
      ))}
    </div>
  );
}

export function LinkPanel(p: { link: LinkView; defs: MetricDef[]; co: string | null; onCompany: (t: string) => void }) {
  const [sortKey, setSortKey] = useState("operating_margin");
  const key = p.defs.some((d) => d.key === sortKey) ? sortKey : p.defs[0]?.key;
  const cos = p.link.companies
    .slice()
    .sort((a, b) => (b.metrics[key]?.value ?? -Infinity) - (a.metrics[key]?.value ?? -Infinity));
  const sortDef = p.defs.find((d) => d.key === key);
  return (
    <div className="panel">
      <h2>{p.link.name}</h2>
      <p className="sub">
        {p.link.description}
        {p.link.children.length > 1 && ` · includes ${p.link.children.map((c) => c.name).join(", ")}`}
      </p>
      <div className="kpis">
        {p.defs.map((d) => {
          const m = p.link.metrics[d.key];
          return (
            <div className="kpi" key={d.key} title={d.description}>
              <div className="l">{d.label}</div>
              <div className="fig-n">{m ? fmt(d, m.value) : "–"}</div>
              <div className="r">
                {m?.direct ? `Reported (${m.source.replace(/^manual: /, "")})` : "Median"}
                {m?.p25 != null && m.p75 != null ? ` · middle half ${fmt(d, m.p25)} to ${fmt(d, m.p75)}` : m ? "" : " · no data yet"}
                {m?.n != null && m.n < p.link.companies.length ? ` · ${m.n} of ${p.link.companies.length}` : ""}
              </div>
            </div>
          );
        })}
      </div>
      <div className="tw">
        <table>
          <thead>
            <tr>
              <th>Key companies</th>
              {p.defs.map((d) => (
                <th key={d.key} aria-sort={d.key === key ? "descending" : undefined}>
                  <button className={`th${d.key === key ? " on" : ""}`} onClick={() => setSortKey(d.key)} title={`Sort by ${d.label.toLowerCase()}`}>
                    {d.short}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {cos.map((c) => (
              <tr
                key={c.ticker}
                className={c.ticker === p.co ? "foc" : ""}
                tabIndex={0}
                onClick={() => p.onCompany(c.ticker)}
                onKeyDown={(e) => e.key === "Enter" && p.onCompany(c.ticker)}
              >
                <td>
                  <span className="t">{c.ticker}</span>
                  <span className="nm">{c.name}</span>
                </td>
                {p.defs.map((d) => {
                  const v = c.metrics[d.key];
                  return (
                    <td key={d.key} className={v?.value != null && v.value < 0 ? "neg" : ""} title={v ? `${fiscalYear(v.period)} · ${v.source}` : "Not reported"}>
                      {fmt(d, v?.value)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="note">
        Sorted by {sortDef?.label.toLowerCase()}; click a column to re-sort. Click a company to make it the focus, or a
        link above to move along the chain.
      </p>
    </div>
  );
}

function Spark({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const W = 72,
    H = 22,
    lo = Math.min(...points),
    hi = Math.max(...points),
    span = hi - lo || 1;
  const d = points.map((v, i) => `${i ? "L" : "M"}${(i / (points.length - 1)) * (W - 4) + 2},${H - 3 - ((v - lo) / span) * (H - 6)}`).join("");
  return (
    <svg className="spark" width={W} height={H} viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" />
    </svg>
  );
}

export function CompanyPanel(p: {
  company: CompanyView;
  link: LinkView;
  defs: MetricDef[];
  chainId: string;
  onLink: (l: LinkRef) => void;
}) {
  const c = p.company;
  const ratio = p.defs.filter((d) => d.visible && d.unit === "ratio");
  const placement = c.placements.find((x) => x.chain_id === p.chainId) ?? c.placements[0];
  const chips = (placement?.path ?? []).filter((l, i, a) => i === 0 || l.name !== a[i - 1].name);
  const rev = c.metrics.revenue;
  const inLink = p.link.companies.some((x) => x.ticker === c.ticker);
  return (
    <div className="panel z">
      <div className="eyebrow">Focus company</div>
      <h2>
        {c.name} <span className="muted">{c.ticker}</span>
      </h2>
      <div className="path">
        {chips.map((l) => (
          <button key={l.id} className="chip" onClick={() => p.onLink(l)} title={`Open ${l.name}`}>
            {l.name}
          </button>
        ))}
      </div>
      <p className="sub">
        {[c.country, c.sic_description, rev?.value != null ? `Revenue ${compact(rev.value, rev.unit)} (${fiscalYear(rev.period)})` : null]
          .filter(Boolean)
          .join(" · ")}
        {inLink ? (
          <>
            <br />
            Against its link, {p.link.name}
          </>
        ) : null}
      </p>
      <div className="legend">
        <span>{c.ticker}</span>
        <span className="m">Link median</span>
        <span className="q">Middle half</span>
      </div>
      <div className="cmp">
        {ratio.map((d) => {
          const v = c.metrics[d.key];
          const agg = p.link.metrics[d.key];
          const hist = (c.history[d.key] ?? []).map((h) => h.value).filter((x): x is number => x != null);
          const worse = v?.value != null && agg && d.higher_is_better != null && (v.value < agg.value) === d.higher_is_better;
          return (
            <div className="cm" key={d.key}>
              <div className="lab">
                <span title={d.description}>{d.label}</span>
                <span>
                  <Spark points={hist} />
                  <b title={v?.detail ?? (v ? `${fiscalYear(v.period)} · ${v.source}` : "")}>{fmt(d, v?.value)}</b>{" "}
                  {v?.value != null && agg && inLink ? (
                    <span className={worse ? "bad" : "muted"}>{deltaPts(v.value, agg.value)} vs median</span>
                  ) : null}
                </span>
              </div>
              <div className="track">
                {agg?.p25 != null && agg.p75 != null && (
                  <span className="band2" style={{ left: `${axisPos(d, agg.p25)}%`, width: `${axisPos(d, agg.p75) - axisPos(d, agg.p25)}%` }} />
                )}
                {agg && <span className="md" style={{ left: `${axisPos(d, agg.value)}%` }} />}
                {v?.value != null && <span className="dt" style={{ left: `${axisPos(d, v.value)}%` }} />}
              </div>
            </div>
          );
        })}
      </div>
      <p className="note">
        {Object.values(c.history).some((h) => h.length > 1)
          ? "Lines show the last fiscal years. Hover a value for the filing it came from."
          : "Five-year trends and filing sources appear once SEC data is ingested."}
      </p>
    </div>
  );
}
