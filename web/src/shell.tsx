// App shell: top bar, breadcrumb trail of visited pages, exposure settings, and the page outlet.
// Every page is a URL, so back/forward, bookmarks and the trail work like ordinary browser pages:
//   /                         market map
//   /chain/:chainId?link=&co= chain view (the link sets the resolution; level= when only a company is given)
//   /chain/:chainId/network?link=&to=&show=&bn= who supplies whom, the routes between two segments, bottlenecks marked (bn=1)
//   /chain/:chainId/profit?link=&v=   profit pool by segment; v=bottlenecks&n=&gap= for the bottleneck map
//   /chain/:chainId/geography?region=&link= revenue by region: segments and companies most exposed to one
//   /chain/:chainId/shock?e=&x=&link=&n= what an event does along the chain (shock.ts has the other settings)
//   /chain/:chainId/signals?level=&pick=   which segments move first; v=customers for customers named in filings
//   /chain/:chainId/tree      full tree
//   /company/:ticker?tab=     company page; tab=valuation&price=&o=&ind=&leases=&mc= for a valuation
//   /screener?in=&f=&sort=    every company filtered by segment and figures
//   /compare?c=NVDA,s:<link>  2 to 5 companies or segments side by side
//   /scenarios?in=&s=&from=   a segment, or every segment of a chain, valued under a scenario
//   /macro?r=&focus=          macro & markets (window in months, highlighted series)
//   /watchlist?list=&since=   what changed in the companies and segments you follow (live app only)
//   /portfolio?p=&v=&chain=&level=&e=   what you hold and what that exposes you to (live app only); never holdings in the URL
//   /brief?issue=&v=          the weekly brief on them, and the alerts (live app only)
//   /saved                    valuations saved in this browser
//   /health?show=&new=&q=     data check: missing, out-of-date or implausible figures
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from "react";
import { NavLink, Outlet, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { api, type Rules } from "./api";
import { ContextBar, TopBar, type View } from "./components";
import { NewCount, STAR } from "./Follow";
import { OWN } from "./static";
import * as trail from "./trail";
import { AVGS, type Avg } from "./format";
import { useData } from "./useData";

export const DEFAULT_RULES: Rules = { pure: 0.5, sig: 0.15 };
const TRAIL_KEY = "vce.trail";
const RULES_KEY = "vce.rules";
const AVG_KEY = "vce.avg";

function load<T>(store: Storage, key: string, fallback: T): T {
  try {
    return { ...fallback, ...(JSON.parse(store.getItem(key) || "") as T) };
  } catch {
    return fallback;
  }
}

type Shell = {
  chainId: string;
  rules: Rules;
  setRules: (r: Rules) => void;
  /** how segment figures are summarised: median, simple average, revenue- or EV-weighted */
  avg: Avg;
  setAvg: (a: Avg) => void;
  setLabel: (label: string) => void;
  /** resolution shown in the top bar and changed from it; pages register a handler */
  level: number | null;
  setLevelControl: (c: { level: number; onLevel: (lv: number) => void } | null) => void;
};
const Ctx = createContext<Shell | null>(null);
export function useShell(): Shell {
  const s = useContext(Ctx);
  if (!s) throw new Error("useShell outside the shell");
  return s;
}

/** Name this page in the breadcrumb trail. */
export function usePageLabel(label: string | null | undefined) {
  const { setLabel } = useShell();
  useEffect(() => {
    if (label) setLabel(label);
  }, [label, setLabel]);
}

export const chainUrl = (chainId: string, p: { link?: string | null; co?: string | null; level?: number }) => {
  const q = new URLSearchParams();
  if (p.link) q.set("link", p.link);
  if (p.co) q.set("co", p.co);
  if (p.level && !p.link) q.set("level", String(p.level));
  const s = q.toString();
  return `/chain/${chainId}${s ? "?" + s : ""}`;
};

export default function ShellLayout() {
  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();
  const chains = useData("chains", api.chains);
  const chainId = location.pathname.match(/^\/(?:chain|map)\/([^/]+)/)?.[1] ?? chains.data?.[0]?.id ?? "market";

  const [rules, setRulesState] = useState<Rules>(() => load(localStorage, RULES_KEY, DEFAULT_RULES));
  const setRules = useCallback((r: Rules) => {
    setRulesState(r);
    try {
      localStorage.setItem(RULES_KEY, JSON.stringify(r));
    } catch {
      /* private mode: the setting lasts for this page */
    }
  }, []);

  const [avg, setAvgState] = useState<Avg>(() => {
    const v = localStorage.getItem(AVG_KEY);
    return AVGS.some((o) => o.id === v) ? (v as Avg) : "median";
  });
  const setAvg = useCallback((a: Avg) => {
    setAvgState(a);
    try {
      localStorage.setItem(AVG_KEY, a);
    } catch {
      /* private mode */
    }
  }, []);

  // Breadcrumb trail, mirrored onto the browser history stack.
  const [t, setT] = useState<trail.Trail>(() => load(sessionStorage, TRAIL_KEY, trail.empty));
  const idx = (window.history.state?.idx as number | undefined) ?? 0;
  // a layout effect, so the entry exists before the page's own (passive) effect names it
  useLayoutEffect(() => {
    setT((prev) => trail.record(prev, navType, idx, location.pathname + location.search));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);
  const setLabel = useCallback(
    (label: string) => setT((prev) => trail.label(prev, (window.history.state?.idx as number | undefined) ?? 0, label)),
    [],
  );
  useEffect(() => {
    try {
      sessionStorage.setItem(TRAIL_KEY, JSON.stringify(t));
    } catch {
      /* the trail still works for this tab */
    }
  }, [t]);

  const [levelControl, setLevelControl] = useState<{ level: number; onLevel: (lv: number) => void } | null>(null);
  const shell = useMemo<Shell>(
    () => ({ chainId, rules, setRules, avg, setAvg, setLabel, level: levelControl?.level ?? null, setLevelControl }),
    [chainId, rules, setRules, avg, setAvg, setLabel, levelControl],
  );

  // "/" focuses search from anywhere
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
      if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        document.getElementById("search")?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const levels = chains.data?.find((c) => c.id === chainId)?.levels ?? [1, 2, 3];
  const path = location.pathname;
  const view: View | null = path === "/" || path.startsWith("/map/") ? "map" : path.endsWith("/tree") ? "tree" : path.endsWith("/network") ? "network" : path.endsWith("/profit") ? "profit" : path.endsWith("/geography") ? "geography" : path.endsWith("/shock") ? "shock" : path.endsWith("/signals") ? "signals" : path.startsWith("/chain/") ? "chain" : null;
  const viewUrl = (v: View, id: string) => (v === "map" ? `/map/${id}` : v === "chain" ? `/chain/${id}` : `/chain/${id}/${v}`);
  // recent pages, newest first, shown in the search box before typing; the current page is left out
  const recent = trail
    .visible(t, 9)
    .filter((e) => e.pos !== idx && e.entry.label)
    .reverse()
    .map((e) => ({ label: e.entry.label, pos: e.pos }));
  return (
    <Ctx.Provider value={shell}>
      <TopBar
        canBack={idx > 0}
        canForward={idx < t.entries.length - 1}
        onBack={() => navigate(-1)}
        onForward={() => navigate(1)}
        onHome={() => navigate(`/map/${chainId}`)}
        chainId={chainId}
        onPick={(hit) => navigate(hit.type === "company" ? `/company/${hit.ticker}` : chainUrl(hit.chain_id, { link: hit.link_id }))}
        recent={recent}
        onJump={(pos) => navigate(pos - idx)}
      />
      {view && (
        <ContextBar
          chains={chains.data ?? []}
          chainId={chainId}
          onChain={(id) => navigate(viewUrl(view, id))}
          view={view}
          onView={(v) => navigate(viewUrl(v, chainId))}
          levels={levels}
          level={view === "chain" || view === "network" || view === "profit" || view === "geography" || view === "shock" || view === "signals" ? (levelControl?.level ?? null) : null}
          onLevel={levelControl?.onLevel}
          rules={rules}
          onRules={setRules}
        />
      )}
      <main>
        <Outlet />
      </main>
      <nav className="tabbar" aria-label="Sections">
        <NavLink to={`/map/${chainId}`}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <rect x="3" y="3" width="10" height="10" />
            <rect x="15" y="3" width="6" height="10" />
            <rect x="3" y="15" width="18" height="6" />
          </svg>
          Map
        </NavLink>
        <NavLink to={`/chain/${chainId}`}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="5" cy="12" r="2.5" />
            <circle cx="12" cy="12" r="2.5" />
            <circle cx="19" cy="12" r="2.5" />
            <path d="M7.5 12h2M14.5 12h2" />
          </svg>
          Chain
        </NavLink>
        <NavLink to="/screener">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M3 5h18l-7 8v6l-4 2v-8z" />
          </svg>
          Screener
        </NavLink>
        <NavLink to="/macro">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <path d="M3 20h18" />
            <path d="M4 16l5-6 4 3 7-8" />
          </svg>
          Macro
        </NavLink>
        <button onClick={() => document.getElementById("search")?.focus()}>
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="M20 20l-4-4" />
          </svg>
          Search
        </button>
        {!OWN ? (
          <NavLink to="/saved">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
              <path d="M6 3h12v18l-6-4-6 4z" />
            </svg>
            Saved
          </NavLink>
        ) : (
          <NavLink to="/watchlist">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden="true">
              <path d={STAR} />
            </svg>
            <span>
              Watchlist
              <NewCount />
            </span>
          </NavLink>
        )}
      </nav>
    </Ctx.Provider>
  );
}
