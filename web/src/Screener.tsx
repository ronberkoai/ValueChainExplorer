// Screener: every company, filtered by where it sits and by its figures, with percentiles among peers.
//   /screener?in=<segment or chain ids>&f=<metric:min:max,...>&sort=-roic&cols=<metrics>&view=rank&peers=industry&pick=<tickers>
// The whole screen is in the URL, so it can be bookmarked and the back button returns to it.
import { useEffect, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type MetricDef } from "./api";
import { companyUrl } from "./Company";
import { fmt, isOutlier, periodLabel, usd } from "./format";
import {
  applyFilters, BASES, COLUMNS, compareUrl, filtersParam, inputUnit, MAX_ITEMS, metricGroups, middleHalf, ordinal, parseFilters, PRESETS, rankText,
  readBound, Screen, screenCsv, sectorKeys, sectorMultiples, showBound, sortRows, type Basis, type Filters, type Range, type ScreenCompany, type ScreenLink, type ScreenTable, type Sort,
} from "./screen";
import { usePageLabel } from "./shell";
import { STATIC } from "./static";
import { useData } from "./useData";

const PAGE = 100;
const built = new WeakMap<ScreenTable, Screen>();
/** The screening table with its lookups, shared by the screener and the comparison page. */
export function useScreen() {
  const { data, error } = useData("screener", api.screener);
  const screen = useMemo(() => {
    if (!data) return null;
    let s = built.get(data);
    if (!s) built.set(data, (s = new Screen(data)));
    return s;
  }, [data]);
  return { screen, error };
}

export const showValue = (d: MetricDef, v: number | null) => (d.unit === "amount" ? usd(v) : fmt(d, v));

/** Shown in red: below zero as displayed (not a rounded "0%"), where lower is worse. */
export const isLoss = (d: MetricDef, v: number | null) => v != null && v < 0 && d.higher_is_better !== false && /^−/.test(showValue(d, v));

export default function Screener() {
  usePageLabel("Screener");
  const { screen, error } = useScreen();
  const defs = useData("metrics", api.metrics);
  const chains = useData("chains", api.chains);
  const err = error || defs.error || chains.error;
  if (err)
    return (
      <section className="band">
        <div className="panel error">
          <h2>The screener could not be loaded</h2>
          <p className="sub">{err}</p>
        </div>
      </section>
    );
  if (!screen || !defs.data || !chains.data) return <section className="band"><div className="panel z skeleton tall" /></section>;
  return <Page s={screen} defs={new Map(defs.data.map((d) => [d.key, d]))} chains={chains.data} />;
}

function Page({ s, defs, chains }: { s: Screen; defs: Map<string, MetricDef>; chains: { id: string; name: string }[] }) {
  const [params, setParams] = useSearchParams();
  const keys = s.table.metrics.filter((k) => defs.has(k));
  const list = (name: string) => (params.get(name) ?? "").split(",").filter(Boolean);
  const inParam = params.get("in") ?? "";
  const fParam = params.get("f") ?? "";
  const where = useMemo(() => inParam.split(",").filter((x) => s.links.has(x) || chains.some((c) => c.id === x)), [inParam, s, chains]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const filters = useMemo(() => parseFilters(fParam, keys), [fParam, s]);
  const rank = params.get("view") === "rank";
  const basis = BASES.find((b) => b.id === params.get("peers"))?.id ?? "industry";
  const sortParam = params.get("sort") ?? "-revenue";
  const sortKey = sortParam.replace(/^-/, "");
  const sort: Sort = { key: sortKey === "name" || keys.includes(sortKey) ? sortKey : "revenue", desc: sortParam.startsWith("-") };
  const picked = list("pick").filter((t) => s.byTicker.has(t)).slice(0, MAX_ITEMS);
  const universe = useMemo(() => s.within(where), [s, where]);
  const { rows, missing } = useMemo(() => applyFilters(s, universe, filters), [s, universe, filters]);
  // a screen of banks or property companies opens with their own figures
  const usual = useMemo(() => {
    const of = where.length ? universe : rows;
    const own = of.length < s.table.companies.length ? sectorKeys((k) => of.filter((c) => s.value(c, k) != null).length) : null;
    return own ? ["revenue", "market_cap", ...own, ...sectorMultiples(own)] : COLUMNS;
  }, [s, universe, where, rows]);
  const chosen = (params.has("cols") ? list("cols") : usual).filter((k) => keys.includes(k));
  // a metric that is filtered or sorted on is always shown
  const cols = [...chosen, ...[...Object.keys(filters), sort.key].filter((k) => k !== "name" && !chosen.includes(k))].filter((k, i, a) => a.indexOf(k) === i);

  const [shown, setShown] = useState(PAGE);
  useEffect(() => setShown(PAGE), [inParam, fParam, sortParam]);

  const set = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) if (v) next.set(k, v);
          else next.delete(k);
        return next;
      },
      { replace: true },
    );
  const setFilter = (key: string, r: Range) => set({ f: filtersParam({ ...filters, [key]: r }) });

  const sorted = useMemo(
    () => sortRows(rows, { key: sort.key, desc: sort.desc }, (c) => (rank ? (s.rank(c, sort.key, basis)?.pct ?? null) : s.value(c, sort.key))),
    [rows, sort.key, sort.desc, rank, basis, s],
  );
  const active = Object.keys(filters).length;
  const togglePick = (t: string) => set({ pick: (picked.includes(t) ? picked.filter((x) => x !== t) : [...picked, t]).join(",") });
  const isPreset = (f: Filters) => filtersParam(f) === fParam;
  const download = () => {
    const url = URL.createObjectURL(new Blob([screenCsv(s, sorted, cols, basis)], { type: "text/csv" }));
    Object.assign(document.createElement("a"), { href: url, download: "screen.csv" }).click();
    URL.revokeObjectURL(url);
  };
  const th = (key: string, label: string, title: string) => (
    <th scope="col" key={key} aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button className={`th${sort.key === key ? (sort.desc ? " on" : " on up") : ""}`} title={title}
        onClick={() => set({ sort: sort.key === key ? (sort.desc ? key : `-${key}`) : key === "name" ? key : `-${key}` })}>
        {label}
      </button>
    </th>
  );

  return (
    <section className="band sc">
      <div className="head">
        <h1>Screener</h1>
        <p>
          {s.table.companies.length.toLocaleString("en-US")} companies on their latest filings
          {s.table.as_of && ` and the ${s.table.as_of} close`}
        </p>
      </div>
      <div className="chips" role="group" aria-label="Ready-made screens">
        {PRESETS.filter((p) => Object.keys(p.f).every((k) => keys.includes(k))).map((p) => (
          <button key={p.id} className="chip" title={p.about} aria-pressed={isPreset(p.f)}
            onClick={() => (isPreset(p.f) ? set({ f: null, sort: null }) : set({ f: filtersParam(p.f), sort: `${p.sort.desc ? "-" : ""}${p.sort.key}` }))}>
            {p.label}
          </button>
        ))}
      </div>
      <Where s={s} chains={chains} where={where} onWhere={(ids) => set({ in: ids.join(",") })} />

      <div className="sc-grid">
        <FilterPanel s={s} defs={defs} keys={keys} filters={filters} universe={universe} onFilter={setFilter} onClear={() => set({ f: null })} />
        <div className="sc-res">
          <div className="sc-bar">
            <p role="status">
              <b className="num">{rows.length.toLocaleString("en-US")}</b> of {universe.length.toLocaleString("en-US")} match
              {missing > 0 && (
                <span className="muted" title="They pass the other filters but don't report a figure you filter on, or have no meaningful one (no P/E in a loss year)">
                  {" · "}
                  {missing} more left out for a missing figure
                </span>
              )}
            </p>
            <div className="seg" role="group" aria-label="Show">
              <button aria-pressed={!rank} onClick={() => set({ view: null })}>Figures</button>
              <button aria-pressed={rank} title="Each company's place among its peers, 0 lowest to 100 highest" onClick={() => set({ view: "rank" })}>
                Percentiles
              </button>
            </div>
            {rank && <PeerPicker basis={basis} onBasis={(b) => set({ peers: b === "industry" ? null : b })} />}
            <ColumnPicker keys={keys} defs={defs} cols={chosen} onCols={(c) => set({ cols: c.join(",") || "name" })} />
            {!STATIC && (
              <button className="chip" onClick={download} disabled={!rows.length}>
                Download CSV
              </button>
            )}
          </div>
          {rows.length === 0 ? (
            <div className="panel z">
              <h2>No company matches</h2>
              <p className="sub">Widen a range, or clear the filters to start again.</p>
              {active > 0 && (
                <button className="chip" onClick={() => set({ f: null })}>
                  Clear filters
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="scroll">
                <table className="stack sc-table">
                  <thead>
                    <tr>
                      <th scope="col">
                        <span className="vh">Compare</span>
                      </th>
                      {th("name", "Company", "Sort by name")}
                      {cols.map((k) => th(k, defs.get(k)!.short, `${defs.get(k)!.label}: ${defs.get(k)!.description}. Sort by it`))}
                    </tr>
                  </thead>
                  <tbody>
                    {sorted.slice(0, shown).map((c) => (
                      <Row key={c.ticker} c={c} s={s} defs={defs} cols={cols} rank={rank} basis={basis} on={picked.includes(c.ticker)}
                        full={picked.length >= MAX_ITEMS} onPick={() => togglePick(c.ticker)} />
                    ))}
                  </tbody>
                </table>
              </div>
              {sorted.length > shown && (
                <button className="chip sc-more" onClick={() => setShown(shown + PAGE)}>
                  Show {Math.min(PAGE, sorted.length - shown)} more
                </button>
              )}
              <p className="note">
                Figures are company-wide: the last twelve months where a 10-Q is newer than the annual report, otherwise the last fiscal year.
                Hover one for its period and its place among peers. Dotted underline: outlier.
              </p>
            </>
          )}
        </div>
      </div>
      {picked.length > 0 && (
        <div className="sc-tray" role="region" aria-label="Picked to compare">
          {picked.map((t) => (
            <button key={t} className="chip" title={`Remove ${s.byTicker.get(t)!.name}`} onClick={() => togglePick(t)}>
              {t} <span aria-hidden="true">×</span>
            </button>
          ))}
          <Link className="cta" to={compareUrl(picked.map((id) => ({ kind: "company", id })))}>
            {picked.length === 1 ? "Compare with peers" : `Compare ${picked.length}`}
          </Link>
        </div>
      )}
    </section>
  );
}

function Row(p: {
  c: ScreenCompany; s: Screen; defs: Map<string, MetricDef>; cols: string[]; rank: boolean; basis: Basis; on: boolean; full: boolean; onPick: () => void;
}) {
  const { c, s } = p;
  const home = s.home(c);
  return (
    <tr className={p.on ? "foc" : ""}>
      <td>
        <input type="checkbox" checked={p.on} disabled={!p.on && p.full} aria-label={`Compare ${c.name}`}
          title={!p.on && p.full ? `Up to ${MAX_ITEMS} at a time` : "Pick to compare"} onChange={p.onPick} />
      </td>
      <td>
        <Link to={companyUrl(c.ticker)}>{c.name}</Link> <span className="muted">{c.ticker}</span>
        <Marks c={c} />
        <span className="sc-seg">{home.slice(-2).map((l) => l.name).join(" › ")}</span>
      </td>
      {p.cols.map((k) => {
        const d = p.defs.get(k)!;
        const v = s.value(c, k);
        const r = s.rank(c, k, p.basis);
        const out = isOutlier(d, v);
        const title = v == null ? "Not reported, or not meaningful" : `${d.label} ${showValue(d, v)}, ${figurePeriod(c, k)}. ${rankText(r)}`;
        if (p.rank)
          return (
            <td key={k} title={title} style={r ? { background: `color-mix(in srgb, var(--co) ${Math.round(r.pct * 34)}%, transparent)` } : undefined}>
              {r ? ordinal(r.pct) : "–"}
            </td>
          );
        return (
          <td key={k} className={`${isLoss(d, v) ? "neg" : ""}${out ? " out" : ""}`} title={title}>
            {showValue(d, v)}
          </td>
        );
      })}
    </tr>
  );
}

const AT_CLOSE = new Set(["market_cap", "enterprise_value", "ev_revenue", "ev_ebitda", "ev_ebit", "pe", "pb", "p_ffo"]);
/** When a figure is from: the close for market values, else the filing period (older for a few). */
export function figurePeriod(c: ScreenCompany, key: string): string {
  if (AT_CLOSE.has(key)) return c.close ? `${c.close} close` : "";
  return c.older?.[key] ? periodLabel(c.older[key], false) : periodLabel(c.period, c.ltm);
}

export function Marks({ c }: { c: ScreenCompany }) {
  return (
    <>
      {c.issue && (
        <span className="stale" title={`The data check found an error: ${c.issue} Left out of the percentiles.`}>
          check data
        </span>
      )}
      {c.stale && (
        <span className="stale" title="The latest filing is more than 18 months old">
          {periodLabel(c.period, c.ltm)}
        </span>
      )}
      {c.sample && <span className="stale" title="Bundled sample values, not from filings">sample</span>}
    </>
  );
}

export function PeerPicker({ basis, onBasis }: { basis: Basis; onBasis: (b: Basis) => void }) {
  return (
    <label className="sc-sel">
      Among
      <select value={basis} onChange={(e) => onBasis(e.target.value as Basis)}>
        {BASES.map((b) => (
          <option key={b.id} value={b.id}>
            {b.id === "all" ? "all companies" : `${b.label.toLowerCase()} peers`}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Which part of the economy: whole chains, sectors as chips, and any industry or segment from a list. */
function Where({ s, chains, where, onWhere }: { s: Screen; chains: { id: string; name: string }[]; where: string[]; onWhere: (ids: string[]) => void }) {
  const first = where[0];
  const fromUrl = first ? (s.links.get(first)?.chain ?? first) : null;
  const chain = fromUrl ?? (chains.some((c) => c.id === "market") ? "market" : chains[0]?.id);
  const links = s.table.links.filter((l) => l.chain === chain);
  const tops = links.filter((l) => l.level === 1);
  const kids = (id: string) => links.filter((l) => l.parent === id);
  const under = (l: ScreenLink, depth: number): { l: ScreenLink; depth: number }[] => kids(l.id).flatMap((k) => [{ l: k, depth }, ...under(k, depth + 1)]);
  // the whole market is the starting point: it filters nothing until a sector is picked
  const whole = (id: string) => (id === "market" ? [] : [id]);
  const toggle = (id: string) => {
    const next = where.includes(id) ? where.filter((x) => x !== id) : [...where.filter((x) => s.links.has(x)), id];
    onWhere(next.length ? next : whole(chain));
  };
  const extra = where.filter((id) => (s.links.get(id)?.level ?? 1) > 1);
  const name = chains.find((c) => c.id === chain)?.name ?? chain;
  return (
    <div className="sc-where">
      <label className="sc-sel">
        In
        <select value={chain}
          onChange={(e) => onWhere(whole(e.target.value))}>
          {chains.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <div className="chips" role="group" aria-label={`Parts of ${name}`}>
        {tops.map((l) => (
          <button key={l.id} className="chip" aria-pressed={where.includes(l.id)} onClick={() => toggle(l.id)}>
            {l.name}
          </button>
        ))}
        {extra.map((id) => (
          <button key={id} className="chip" aria-pressed title="Remove" onClick={() => toggle(id)}>
            {s.links.get(id)!.name} <span aria-hidden="true">×</span>
          </button>
        ))}
        <select className="mx-add" value="" aria-label="Add an industry or segment" onChange={(e) => e.target.value && toggle(e.target.value)}>
          <option value="">Industry or segment…</option>
          {tops.map((t) => (
            <optgroup key={t.id} label={t.name}>
              {under(t, 0)
                .filter((x) => !where.includes(x.l.id))
                .map(({ l, depth }) => (
                  <option key={l.id} value={l.id}>
                    {"\u00a0\u00a0\u00a0".repeat(depth)}
                    {l.name}
                  </option>
                ))}
            </optgroup>
          ))}
        </select>
      </div>
    </div>
  );
}

function FilterPanel(p: {
  s: Screen; defs: Map<string, MetricDef>; keys: string[]; filters: Filters; universe: ScreenCompany[]; onFilter: (k: string, r: Range) => void; onClear: () => void;
}) {
  const active = Object.keys(p.filters).length;
  const [open, setOpen] = useState(() => window.matchMedia("(min-width: 901px)").matches);
  return (
    <details className="panel sc-filters" open={open} onToggle={(e) => e.target === e.currentTarget && setOpen(e.currentTarget.open)}>
      <summary>
        Filters{active > 0 && <span className="badge">{active} on</span>}
      </summary>
      {active > 0 && (
        <button className="lnk" onClick={p.onClear}>
          Clear all
        </button>
      )}
      {metricGroups(p.keys).map((g) => (
        <fieldset key={g.label}>
          <legend>{g.label}</legend>
          {g.keys.map((k) => (
            <FilterRow key={k} d={p.defs.get(k)!} r={p.filters[k]} mid={middleHalf(p.s, p.universe, k)} onRange={(r) => p.onFilter(k, r)} />
          ))}
        </fieldset>
      ))}
    </details>
  );
}

function FilterRow({ d, r, mid, onRange }: { d: MetricDef; r?: Range; mid: [number, number] | null; onRange: (r: Range) => void }) {
  const range = r ?? { min: null, max: null };
  return (
    <div className={`sc-f${r ? " on" : ""}`}>
      <span className="l" title={d.description}>
        {d.label} <span className="muted">{inputUnit(d)}</span>
      </span>
      <Bound d={d} v={range.min} label="at least" onValue={(min) => onRange({ ...range, min })} />
      <Bound d={d} v={range.max} label="at most" onValue={(max) => onRange({ ...range, max })} />
      {mid && (
        <small>
          middle half {showValue(d, mid[0])} to {showValue(d, mid[1])}
        </small>
      )}
    </div>
  );
}

/** A number box that keeps what is typed ("-", "1.") while the filter follows each valid number. */
function Bound({ d, v, label, onValue }: { d: MetricDef; v: number | null; label: string; onValue: (v: number | null) => void }) {
  const [text, setText] = useState(() => showBound(v, d));
  useEffect(() => {
    // changed from outside (a preset, Clear, back button)
    setText((t) => (readBound(t, d) === v ? t : showBound(v, d)));
  }, [v, d]);
  const bad = readBound(text, d) === undefined;
  return (
    <input inputMode="decimal" placeholder={label === "at least" ? "min" : "max"} aria-label={`${d.label} ${label}, in ${inputUnit(d)}`} aria-invalid={bad || undefined}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const x = readBound(e.target.value, d);
        if (x !== undefined && x !== v) onValue(x);
      }}
      onBlur={() => bad && setText(showBound(v, d))}
    />
  );
}

function ColumnPicker({ keys, defs, cols, onCols }: { keys: string[]; defs: Map<string, MetricDef>; cols: string[]; onCols: (c: string[]) => void }) {
  return (
    <details className="sc-cols" onKeyDown={(e) => e.key === "Escape" && e.currentTarget.removeAttribute("open")}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget && e.currentTarget.removeAttribute("open")}>
      <summary className="chip">Columns</summary>
      <div className="pop">
        {metricGroups(keys).map((g) => (
          <fieldset key={g.label}>
            <legend>{g.label}</legend>
            {g.keys.map((k) => (
              <label key={k} className="scheck">
                <input type="checkbox" checked={cols.includes(k)} onChange={(e) => onCols(e.target.checked ? keys.filter((x) => x === k || cols.includes(x)) : cols.filter((x) => x !== k))} />
                {defs.get(k)!.label}
              </label>
            ))}
          </fieldset>
        ))}
      </div>
    </details>
  );
}
