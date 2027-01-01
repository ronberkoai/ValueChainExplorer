import { useEffect, useRef, useState } from "react";
import { NavLink } from "react-router-dom";
import { api, type Aggregate, type ChainSummary, type MetricDef, type Rules, type SearchHit, type Value } from "./api";
import { aggValue, AVGS, barWidth, exposure, fmt, isOutlier, LEVEL_NAMES, pct, periodLabel, shareSource, type Avg } from "./format";
import { AlertCount } from "./Brief";
import { NewCount } from "./Follow";
import { OWN, STATIC } from "./static";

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

const Logo = () => (
  <svg width="26" height="26" viewBox="0 0 28 28" aria-hidden="true">
    <rect x="1" y="9" width="7" height="10" rx="2" fill="var(--co)" opacity=".6" />
    <rect x="10.5" y="5" width="7" height="18" rx="2" fill="var(--co)" />
    <rect x="20" y="9" width="7" height="10" rx="2" fill="var(--co)" opacity=".6" />
  </svg>
);

export type Recent = { label: string; pos: number };

/** The global header: brand, sections, back/forward and search. Chain controls live in ContextBar. */
export function TopBar(p: {
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  onHome: () => void;
  chainId: string;
  onPick: (hit: SearchHit) => void;
  recent: Recent[];
  onJump: (pos: number) => void;
}) {
  return (
    <header className="top">
      <button className="brand" onClick={p.onHome} aria-label="Market map (home)">
        <Logo />
        <span>Value Chain Explorer</span>
      </button>
      <nav className="primary" aria-label="Sections">
        <NavLink to={`/map/${p.chainId}`}>Map</NavLink>
        <NavLink to={`/chain/${p.chainId}`}>Chains</NavLink>
        <NavLink to="/screener">Screener</NavLink>
        <NavLink to="/scenarios">Scenarios</NavLink>
        <NavLink to="/macro">Macro</NavLink>
        {OWN && (
          <NavLink to="/watchlist">
            Watchlist
            <NewCount />
          </NavLink>
        )}
        {OWN && <NavLink to="/portfolio">Portfolio</NavLink>}
        {OWN && (
          <NavLink to="/brief">
            Brief
            <AlertCount />
          </NavLink>
        )}
        <NavLink to="/saved">Saved</NavLink>
        <NavLink to="/health">Data health</NavLink>
      </nav>
      <div className="nav">
        <button className="ib" aria-label="Back" title="Back" disabled={!p.canBack} onClick={p.onBack}>
          <Svg>{Icon.back}</Svg>
        </button>
        <button className="ib" aria-label="Forward" title="Forward" disabled={!p.canForward} onClick={p.onForward}>
          <Svg>{Icon.fwd}</Svg>
        </button>
      </div>
      <Search onPick={p.onPick} recent={p.recent} onJump={p.onJump} />
    </header>
  );
}

export type View = "map" | "chain" | "network" | "profit" | "geography" | "shock" | "signals" | "tree";
const VIEWS: { id: View; label: string; title: string }[] = [
  { id: "map", label: "Map", title: "Market map: segments sized by revenue pool" },
  { id: "chain", label: "Chain", title: "Value chain: segments in business order" },
  { id: "network", label: "Network", title: "Who supplies whom, with branches and optional steps" },
  { id: "profit", label: "Profit", title: "Who earns the profit, and where the bottlenecks are" },
  { id: "geography", label: "Regions", title: "How much of the revenue comes from China, the United States and other regions" },
  { id: "shock", label: "Shocks", title: "What an event does to every segment up and down the chain" },
  { id: "signals", label: "Signals", title: "Which segments tend to move before the next, and how much of that is luck" },
  { id: "tree", label: "Tree", title: "Full tree of every segment" },
];

/** Under the header on chain pages: which chain, which view of it, how fine, and who counts as core. */
export function ContextBar(p: {
  chains: ChainSummary[];
  chainId: string;
  onChain: (id: string) => void;
  view: View;
  onView: (v: View) => void;
  levels: number[];
  level: number | null;
  onLevel?: (lv: number) => void;
  rules: Rules;
  onRules: (r: Rules) => void;
}) {
  const pills = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // the chain in use stays in sight when the row is too narrow for all of them
    const [row, on] = [pills.current, pills.current?.querySelector<HTMLElement>("[aria-pressed=true]")];
    if (row && on) row.scrollLeft = on.offsetLeft - row.offsetLeft - 12;
  }, [p.chainId, p.chains.length]);
  return (
    <div className="ctx">
      {p.chains.length > 1 && (
        <div className="pills" ref={pills} role="group" aria-label="Chain">
          {p.chains.map((c) => (
            <button key={c.id} className="pill" aria-pressed={c.id === p.chainId} title={c.description} onClick={() => c.id !== p.chainId && p.onChain(c.id)}>
              {c.name}
            </button>
          ))}
        </div>
      )}
      <div className="seg" role="group" aria-label="View">
        {VIEWS.map((v) => (
          <button key={v.id} aria-pressed={v.id === p.view} title={v.title} onClick={() => v.id !== p.view && p.onView(v.id)}>
            {v.label}
          </button>
        ))}
      </div>
      {p.level != null && p.onLevel && (
        <div className="seg" role="group" aria-label="Chain resolution">
          {p.levels.map((lv) => (
            <button key={lv} aria-pressed={lv === p.level} onClick={() => lv !== p.level && p.onLevel?.(lv)}>
              {LEVEL_NAMES[lv] ?? `Level ${lv}`}
            </button>
          ))}
        </div>
      )}
      {!STATIC && <Settings rules={p.rules} onRules={p.onRules} />}
    </div>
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

function Search({ onPick, recent, onJump }: { onPick: (hit: SearchHit) => void; recent: Recent[]; onJump: (pos: number) => void }) {
  const [q, setQ] = useState("");
  const [focus, setFocus] = useState(false);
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
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" aria-hidden="true">
        <circle cx="11" cy="11" r="7" />
        <path d="M20 20l-4-4" />
      </svg>
      <input
        id="search"
        value={q}
        placeholder="Search companies, segments or drivers"
        autoComplete="off"
        aria-label="Search companies, segments or drivers"
        onChange={(e) => setQ(e.target.value)}
        onFocus={() => setFocus(true)}
        onBlur={() => setTimeout(() => (setHits(null), setFocus(false)), 150)}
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
      <kbd className="kbd" aria-hidden="true">/</kbd>
      {focus && !q.trim() && recent.length > 0 && (
        <div className="sugg" aria-label="Recent pages">
          <div className="sh">Recent</div>
          {recent.map((r) => (
            <button key={r.pos} onMouseDown={() => ((document.activeElement as HTMLElement | null)?.blur(), onJump(r.pos))}>
              <span>{r.label}</span>
            </button>
          ))}
        </div>
      )}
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
  const title = v ? `${periodLabel(v.period, v.source)} · ${v.source === "sec" ? "SEC filing" : v.source === "sec-ltm" ? "SEC filings, last twelve months" : v.source === "sec-quarter" ? "SEC filings, latest quarter" : v.source === "massive" ? "daily closes" : v.source}${out ? " · outlier: far outside the usual range" : ""}` : "Not reported";
  return (
    <td className={cls} title={title}>
      {fmt(def, val)}
    </td>
  );
}

/** One line under a KPI saying what the figure is: which average of whom, how many, or why there is none. */
export function aggNote(a: Aggregate | undefined, def: MetricDef, total: number, avg: Avg = "median"): string {
  if (!a || a.mode === "none") return total ? "No company in it reports this" : "No listed company";
  if (a.mode === "figures") return `${a.n} ${a.n === 1 ? "company" : "companies"} with figures, too few for a median`;
  if (a.mode === "direct") return `Reported (${a.source.replace(/^manual: /, "")})`;
  const who = a.basis === "core" ? "core companies" : "all companies";
  const range = `middle half ${fmt(def, a.p25)} to ${fmt(def, a.p75)}`;
  if (avg === "median") return `Median of ${a.n} ${who} · ${range}`;
  if (avg === "mean") return `Simple average of ${a.n} ${who} · ${range}`;
  const [w, k] = avg === "revenue" ? ["segment revenue", a.rev_n] : ["enterprise value", a.ev_n];
  if (aggValue(a, avg) == null) return `Too few of the ${a.n} ${who} have ${w === "segment revenue" ? "revenue" : "an EV"} to weight by`;
  return `Weighted by ${w}, ${k} of ${a.n} ${who} · ${range}`;
}

/** Median, simple average, revenue- or EV-weighted average: one setting for every segment figure. */
export function AvgPicker({ avg, onAvg, compact }: { avg: Avg; onAvg: (a: Avg) => void; compact?: boolean }) {
  return (
    <div className={`seg avg${compact ? " sm" : ""}`} role="group" aria-label="Average across companies">
      {AVGS.map((o) => (
        <button key={o.id} aria-pressed={avg === o.id} title={o.long} onClick={() => onAvg(o.id)}>
          {compact && o.id === "revenue" ? "Rev-wtd" : compact && o.id === "ev" ? "EV-wtd" : o.label}
        </button>
      ))}
    </div>
  );
}
