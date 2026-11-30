// The main view. All page state lives in the URL: /chain/:chainId?level=&link=&co=
// so back/forward, bookmarks and the breadcrumb trail work like ordinary browser pages.
import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from "react-router-dom";
import { api, type MetricDef } from "./api";
import { Breadcrumbs, ChainRail, CompanyPanel, LinkPanel, TopBar } from "./components";
import * as trail from "./trail";
import { useData } from "./useData";

const TRAIL_KEY = "vce.trail";

function loadTrail(): trail.Trail {
  try {
    return JSON.parse(sessionStorage.getItem(TRAIL_KEY) || "") as trail.Trail;
  } catch {
    return trail.empty;
  }
}

export type Go = (p: { level?: number; link?: string | null; co?: string | null }, replace?: boolean) => void;

export default function Explorer() {
  const { chainId = "semis" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();
  const co = params.get("co")?.toUpperCase() || null;
  const linkId = params.get("link");
  const levelParam = Number(params.get("level")) || undefined;

  const metrics = useData("metrics", api.metrics);
  const chain = useData(`chain:${chainId}:${levelParam ?? ""}`, () => api.chain(chainId, levelParam));
  const link = useData(linkId ? `link:${linkId}` : null, () => api.link(linkId!));
  const company = useData(co ? `co:${co}` : null, () => api.company(co!));
  const level = chain.data?.level ?? levelParam ?? 2;

  const go: Go = (p, replace = false) => {
    const next = new URLSearchParams();
    const lv = p.level ?? level;
    next.set("level", String(lv));
    const l = p.link === undefined ? linkId : p.link;
    const c = p.co === undefined ? co : p.co;
    if (l) next.set("link", l);
    if (c) next.set("co", c);
    navigate(`/chain/${chainId}?${next}`, { replace });
  };

  // Fill in what the URL leaves out, without adding a history entry:
  // the link at this level that holds the focus company, or the focus company of a link.
  useEffect(() => {
    const cv = chain.data;
    if (!cv) return;
    const comp = company.data;
    if (!linkId) {
      const placed = comp?.placements.find((p) => p.chain_id === chainId)?.path.find((x) => x.level === cv.level);
      if (co && !comp && !company.error) return; // wait for the company
      go({ level: cv.level, link: placed?.id ?? cv.links[0]?.id }, true);
      return;
    }
    const lv = link.data;
    if (lv && lv.level !== cv.level && !levelParam) go({ level: lv.level }, true);
    if (lv && (!co || !lv.companies.some((x) => x.ticker === co))) {
      const best = pickDefault(lv.companies, metrics.data);
      if (best && best !== co) go({ co: best }, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain.data, link.data, company.data, company.error, linkId, co]);

  // Breadcrumb trail, mirrored onto the browser history stack.
  const [t, setT] = useState<trail.Trail>(loadTrail);
  const idx = (window.history.state?.idx as number | undefined) ?? 0;
  useEffect(() => {
    setT((prev) => trail.record(prev, navType, idx, location.pathname + location.search));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);
  // e.g. "Foundry · TSM", with the resolution added when it is not the standard one
  const lv = link.data?.level;
  const lvTag = lv && lv !== 2 ? ` (${lv === 1 ? "coarse" : lv === 3 ? "fine" : `level ${lv}`})` : "";
  const pageLabel = link.data && (co ? `${link.data.name} · ${co}${lvTag}` : link.data.name + lvTag);
  useEffect(() => {
    if (pageLabel && link.data?.id === linkId) setT((prev) => trail.label(prev, idx, pageLabel));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageLabel, location.key]);
  useEffect(() => {
    try {
      sessionStorage.setItem(TRAIL_KEY, JSON.stringify(t));
    } catch {
      /* private mode: the trail still works for this tab */
    }
  }, [t]);

  const ratioDefs = useMemo(() => (metrics.data ?? []).filter((m) => m.visible && m.unit === "ratio"), [metrics.data]);
  const err = metrics.error || chain.error || link.error;
  const shownChain = chain.data ?? (chain.stale as typeof chain.data);
  const shownLink = link.data ?? (link.stale as typeof link.data);
  const sample = shownChain?.links.some((l) => Object.values(l.metrics).some((m) => m.source === "sample"));

  return (
    <>
      <TopBar
        level={level}
        levels={shownChain?.levels ?? [1, 2, 3]}
        canBack={idx > 0}
        canForward={idx < t.entries.length - 1}
        onBack={() => navigate(-1)}
        onForward={() => navigate(1)}
        onLevel={(lv) => go({ level: lv, link: null })}
        onPick={(hit) => go({ link: null, co: hit.ticker })}
      />
      <Breadcrumbs trail={t} current={idx} onJump={(pos) => navigate(pos - idx)} />
      {err ? (
        <div className="band">
          <div className="panel error">
            <h2>Could not load this page</h2>
            <p className="sub">{err}. Check that the API is running (`vce serve`) and the chain is loaded (`vce load`).</p>
          </div>
        </div>
      ) : (
        <>
          <section className="band">
            <div className="head">
              <h1>{shownChain?.name ?? " "}</h1>
              {shownChain && (
                <p>
                  {shownChain.links.length} links {"·"}{" "}
                  {shownChain.links.reduce((s, l) => s + l.company_count, 0)} key companies {"·"} upstream to end
                  customers
                </p>
              )}
            </div>
            {shownChain && metrics.data ? (
              <ChainRail
                chain={shownChain}
                defs={ratioDefs}
                selected={linkId}
                focusLink={company.data?.placements
                  .find((p) => p.chain_id === chainId)
                  ?.path.find((x) => x.level === shownChain.level)?.id}
                co={co}
                onSelect={(id) => go({ link: id, co: shownLink?.id === id ? co : co })}
              />
            ) : (
              <div className="rail skeleton" />
            )}
            <p className="note">
              Each card shows the median of its key companies.{" "}
              {ratioDefs.map((d) => `${d.short}: ${d.label.toLowerCase()}`).join("; ")}.
            </p>
          </section>
          <section className="band tight">
            <div className="cols">
              {shownLink && metrics.data ? (
                <LinkPanel link={shownLink} defs={ratioDefs} co={co} onCompany={(t) => go({ co: t })} />
              ) : (
                <div className="panel skeleton tall" />
              )}
              {company.data && shownLink && metrics.data ? (
                <CompanyPanel
                  company={company.data}
                  link={shownLink}
                  defs={metrics.data}
                  chainId={chainId}
                  onLink={(l) => go({ level: l.level, link: l.id })}
                />
              ) : (
                <div className="panel z skeleton tall" />
              )}
            </div>
            {sample && (
              <p className="note warn">
                Some figures are bundled sample values (rough approximations, not from filings). Run{" "}
                <code>vce ingest</code> with your SEC User-Agent to replace them with figures computed from 10-K and
                20-F filings.
              </p>
            )}
          </section>
        </>
      )}
    </>
  );
}

function pickDefault(cos: { ticker: string; metrics: Record<string, { value: number | null }> }[], defs?: MetricDef[]) {
  // Default focus: the company with the highest operating margin (first ratio metric if that is missing)
  const key = defs?.some((d) => d.key === "operating_margin") ? "operating_margin" : defs?.[0]?.key;
  const score = (c: (typeof cos)[number]) => (key ? (c.metrics[key]?.value ?? -Infinity) : 0);
  return cos.slice().sort((a, b) => score(b) - score(a))[0]?.ticker;
}
