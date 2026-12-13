import { useEffect, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { api, type Aggregate, type ChainSummary, type MetricDef, type Rules, type SearchHit, type Value } from "./api";
import { barWidth, exposure, fiscalYear, fmt, isOutlier, LEVEL_NAMES, pct, shareSource } from "./format";
import { STATIC } from "./static";
import * as trail from "./trail";

const Icon = {
  back: <path d="M15 5l-7 7 7 7" />,
  fwd: <path d="M9 5l7 7-7 7" />,
  sliders: (
    <>
      <path d="M4 7h10M18 7h2M4 17h4M12 17h8" />
      <circle cx="16" cy="7" r="2" />
      <circle cx="10" cy="17" r="2" />
    </>
  ),
};
const Svg = ({ children }: { children: React.ReactNode }) => (
  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
    {children}
  </svg>
);

export function TopBar(p: {
  levels: number[];
  level: number | null;
  onLevel?: (lv: number) => void;
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onHome: () => void;
  tree: boolean;
  onTree: () => void;
  rules: Rules;
  onRules: (r: Rules) => void;
  onPick: (hit: SearchHit) => void;
  chains: ChainSummary[];
  chainId: string;
  onChain: (id: string) => void;
}) {
  return (
    <header className="top">
      <button className="brand" onClick={p.onHome} aria-label="Market map (home)">
        <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
          <rect x="1" y="9" width="7" height="10" rx="2" fill="#fff" opacity=".55" />
          <rect x="10.5" y="5" width="7" height="18" rx="2" fill="#fff" />
          <rect x="20" y="9" width="7" height="10" rx="2" fill="#fff" opacity=".55" />
        </svg>
        <span>Value Chain Explorer</span>
      </button>
      {p.chains.length > 1 && (
        <select className="chainpick" aria-label="Chain" value={p.chainId} onChange={(e) => p.onChain(e.target.value)}>
          {p.chains.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      )}
      <nav className="primary" aria-label="Sections">
        <NavLink to={`/map/${p.chainId}`}>Market map</NavLink>
        <NavLink to={`/chain/${p.chainId}`}>Value chain</NavLink>
        <NavLink to="/macro">Macro &amp; markets</NavLink>
        <NavLink to="/saved">Saved valuations</NavLink>
      </nav>
      <div className="nav">
        <button className="ib" aria-label="Back" disabled={!p.canBack} onClick={p.onBack}>
          <Svg>{Icon.back}</Svg>
        </button>
        <button className="ib" aria-label="Forward" disabled={!p.canForward} onClick={p.onForward}>
          <Svg>{Icon.fwd}</Svg>
        </button>
        <button className="ib" aria-pressed={p.tree} onClick={p.onTree}>
          Full tree
        </button>
        {!STATIC && <Settings rules={p.rules} onRules={p.onRules} />}
      </div>
      <Search onPick={p.onPick} />
      {p.level != null && p.onLevel && (
        <div className="seg" role="group" aria-label="Chain resolution">
          {p.levels.map((lv) => (
            <button key={lv} aria-pressed={lv === p.level} onClick={() => lv !== p.level && p.onLevel?.(lv)}>
              {LEVEL_NAMES[lv] ?? `Level ${lv}`}
            </button>
          ))}
        </div>
      )}
    </header>
  );
}

const PURE_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9];
const SIG_STEPS = [0.05, 0.1, 0.15, 0.25, 0.5, 1];

/** Exposure rules: who counts as core in a segment (pure plays, plus major players by segment share). */
export function Settings({ rules, onRules }: { rules: Rules; onRules: (r: Rules) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("mousedown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", close);
    };
  }, [open]);
  const pi = Math.max(0, PURE_STEPS.indexOf(rules.pure));
  const si = Math.max(0, SIG_STEPS.indexOf(rules.sig));
  return (
    <div className="setw" ref={ref}>
      <button className="ib" aria-expanded={open} aria-label="Exposure rules" title="Exposure rules" onClick={() => setOpen(!open)}>
        <Svg>{Icon.sliders}</Svg>
      </button>
      {open && (
        <div className="pop" role="dialog" aria-label="Exposure rules">
          <h3>Which companies set a segment's figures</h3>
          <p className="sub">
            Medians use a segment's core companies when it has at least 5 with figures, otherwise all of them.
          </p>
          <label>
            <span>
              Pure play: segment is at least <b>{pct(PURE_STEPS[pi])}</b> of the company's revenue
            </span>
            <input type="range" min={0} max={PURE_STEPS.length - 1} step={1} value={pi}
              onChange={(e) => onRules({ ...rules, pure: PURE_STEPS[Number(e.target.value)] })} />
          </label>
          <label>
            <span>
              {SIG_STEPS[si] >= 1 ? (
                <>Major player: off (pure plays only)</>
              ) : (
                <>
                  Or major player: company holds at least <b>{pct(SIG_STEPS[si])}</b> of the segment's revenue
                </>
              )}
            </span>
            <input type="range" min={0} max={SIG_STEPS.length - 1} step={1} value={si}
              onChange={(e) => onRules({ ...rules, sig: SIG_STEPS[Number(e.target.value)] })} />
          </label>
          <button className="chip" onClick={() => onRules({ pure: 0.5, sig: 0.15 })}>
            Reset to 50% and 15%
          </button>
          <p className="note">
            Revenue shares come from reported segment revenue where a filing breaks it out; the rest are estimates,
            marked "est.". Figures are always company-wide.
          </p>
        </div>
      )}
    </div>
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
    (document.activeElement as HTMLElement | null)?.blur();
    onPick(h);
  };
  return (
    <div className="search">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-4-4" />
      </svg>
      <input
        id="search"
        value={q}
        placeholder="Search companies, segments or drivers   /"
        autoComplete="off"
        aria-label="Search companies, segments or drivers"
        onChange={(e) => setQ(e.target.value)}
        onBlur={() => setTimeout(() => setHits(null), 150)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            setQ("");
            (e.target as HTMLInputElement).blur();
          }
          if (!hits?.length) return;
          if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, hits.length - 1));
          else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
          else if (e.key === "Enter") pick(hits[active]);
          else return;
          e.preventDefault();
        }}
      />
      {hits && (
        <div className="sugg" role="listbox">
          {hits.length ? (
            hits.map((h, i) => (
              <button key={h.type + (h.type === "company" ? h.ticker : h.link_id)} className={i === active ? "on" : ""} onMouseDown={() => pick(h)}>
                {h.type === "company" ? (
                  <>
                    <b>{h.ticker}</b>
                    <span>{h.name}</span>
                  </>
                ) : (
                  <>
                    <b className="sg">Segment</b>
                    <span>
                      {h.name}
                      {h.detail && (
                        <em>
                          {" · "}
                          {h.match === "driver" ? "driver" : "includes"}: {h.detail}
                        </em>
                      )}
                    </span>
                  </>
                )}
              </button>
            ))
          ) : (
            <div className="empty">Nothing matches “{q}”</div>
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

export function Bar({ def, v }: { def: MetricDef; v: number }) {
  return (
    <i>
      <b className={v < 0 ? "n" : ""} style={{ width: `${barWidth(def, v)}%` }} />
    </i>
  );
}

export function Spark({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const W = 64,
    H = 20,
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

export function ExposureTag({ e }: { e: { pure: boolean; core: boolean; share: number } }) {
  const x = exposure(e);
  return (
    <span className={`ex ${x.tag.replace(" ", "-")}`} title={x.title}>
      {x.tag}
    </span>
  );
}

/** A company's share of revenue in a segment, marked when it is an estimate rather than reported. */
export function ShareValue({ e }: { e: Parameters<typeof shareSource>[0] & { share: number; pure: boolean; core: boolean } }) {
  const src = shareSource(e);
  return (
    <>
      <span title={src.title}>
        {Math.round(e.share * 100)}%{src.mark && <small className="est"> {src.mark}</small>}
      </span>{" "}
      <ExposureTag e={e} />
    </>
  );
}

/** A company's value of a metric as a table cell, with its fiscal year and source on hover. */
export function MetricCell({ def, v }: { def: MetricDef; v?: Value }) {
  const val = v?.value;
  const out = isOutlier(def, val);
  const cls = [val != null && val < 0 && def.higher_is_better !== false ? "neg" : "", out ? "out" : ""].join(" ").trim();
  const title = v ? `${fiscalYear(v.period)} · ${v.source === "sec" ? "SEC filing" : v.source}${out ? " · outlier: far outside the usual range" : ""}` : "Not reported";
  return (
    <td className={cls} title={title}>
      {fmt(def, val)}
    </td>
  );
}

/** One line under a KPI saying what the figure is: median of whom, how many, or why there is none. */
export function aggNote(a: Aggregate | undefined, def: MetricDef, total: number): string {
  if (!a || a.mode === "none") return total ? "No company in it reports this" : "No listed company";
  if (a.mode === "figures") return `${a.n} ${a.n === 1 ? "company" : "companies"} with figures, too few for a median`;
  if (a.mode === "direct") return `Reported (${a.source.replace(/^manual: /, "")})`;
  const who = a.basis === "core" ? "core companies" : "all companies";
  return `Median of ${a.n} ${who} · middle half ${fmt(def, a.p25)} to ${fmt(def, a.p75)}`;
}
