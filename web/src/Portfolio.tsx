// Portfolio: what the user holds, and what that exposes them to along the value chain, by customer and by region, and in a shock.
//   /portfolio?p=<id>&v=chain|customers|regions|shock&chain=<id>&level=<n>&e=&x=&pt=&fc=&br=   (e, x and the rest as on the shock page)
// The holdings are never in the address. The maths is in portfolio.ts, reading a broker's file in portfolioimport.ts.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type SearchHit } from "./api";
import { companyUrl } from "./Company";
import { modelIndex } from "./Explorer";
import { NameForm } from "./Follow";
import { LEVEL_NAMES, pct, usd } from "./format";
import { geographyUrl, reach, shareOf, shareText } from "./geography";
import {
  addPortfolio, book, buyers, chainsOf, changePortfolio, customersOf, deletePortfolio, loadPortfolios, portfolioCsv, portfolioShock, regionsOf, runOn, stages, stress,
  type Book, type Change, type Holding, type Part, type Portfolio, type Position, type PortfolioShock, type Stress,
} from "./portfolio";
import { number, parseHoldings, tickerOf, type Parsed } from "./portfolioimport";
import { Screen } from "./screen";
import { chainUrl, DEFAULT_RULES, usePageLabel, useShell } from "./shell";
import { Controls, dollars, signed, sizeText, tone } from "./Shock";
import { offered, readPicked, readSettings, SETTINGS, shockUrl, type Picked } from "./shock";
import { useData } from "./useData";

const VIEWS = [
  ["holdings", "Holdings"],
  ["chain", "Value chain"],
  ["customers", "Customers"],
  ["regions", "Regions"],
  ["shock", "Shocks"],
] as const;
type View = (typeof VIEWS)[number][0];
const EVENT_KEYS = ["e", "x", "pt", "fc", "br"];

const money = (v: number | null) => (v == null ? "–" : v >= 1e6 ? usd(v) : `$${v.toLocaleString("en-US", { maximumFractionDigits: 0 })}`);
const share = (v: number) => (v > 0 && v < 0.0005 ? "<0.1%" : pct(v, 1));
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const list = (names: string[], n = 6) => names.slice(0, n).join(", ") + (names.length > n ? ` and ${names.length - n} more` : "");

export default function PortfolioPage() {
  usePageLabel("Portfolio");
  const [params, setParams] = useSearchParams();
  const table = useData("screener", api.screener);
  const [all, setAll] = useState<Portfolio[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<"new" | "rename" | "delete" | null>(null);
  useEffect(() => {
    loadPortfolios().then((a) => setAll(a.portfolios), (e: Error) => setError(e.message));
  }, []);
  const s = useMemo(() => (table.data ? new Screen(table.data) : null), [table.data]);
  const p = all?.find((x) => String(x.id) === params.get("p")) ?? all?.[0];
  const b = useMemo(() => (p && s ? book(p, s) : null), [p, s]);

  const go = useCallback(
    (q: Record<string, string | null>, replace = false) =>
      setParams(
        (was) => {
          const next = new URLSearchParams(was);
          for (const [k, v] of Object.entries(q)) v ? next.set(k, v) : next.delete(k);
          return next;
        },
        { replace },
      ),
    [setParams],
  );
  const failed = error && !all ? error : table.error;
  if (failed)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load the portfolio</h2>
          <p className="sub">{failed}</p>
        </div>
      </div>
    );
  if (!all || !s) return <section className="band"><div className="panel z skeleton tall" /></section>;

  /** Every change is saved at once; the answer is what is stored. Rejects with the reason when it is refused. */
  const change = async (c: Change) => {
    // the first holding makes the first portfolio
    const id = p?.id ?? (await addPortfolio("My portfolio")).id;
    setAll((await changePortfolio(id, c)).portfolios);
  };
  const run = (x: Promise<unknown>) => {
    setError(null);
    x.catch((e: Error) => setError(e.message));
  };
  const empty = !b || (!b.rows.length && !b.cash);
  const view: View = empty ? "holdings" : (VIEWS.find(([v]) => v === params.get("v"))?.[0] ?? "holdings");
  const top = b?.rows[0];
  return (
    <section className="band wpage pfo">
      <div className="head">
        <h1>{empty ? "Portfolio" : `${money(b.total)} in ${plural(b.rows.length, "holding")}`}</h1>
        <p>
          {empty || !top
            ? "Enter what you hold to see which parts of the value chain, customers and regions it depends on, and what a shock would do to it."
            : <>
                Largest: {top.c?.name ?? top.h.ticker}, {pct(top.weight)}. {b.rows.length > 1 && `As spread as ${b.equal.toFixed(b.equal < 10 ? 1 : 0)} equal holdings. `}
                {b.rows.some((r) => !r.c) && `${pct(b.known / b.total)} is in companies this app covers. `}
                {s.table.as_of && `Prices of ${day(s.table.as_of)}.`}
              </>}
        </p>
      </div>

      <div className="wbar">
        <div className="seg" role="group" aria-label="View">
          {VIEWS.map(([v, label]) => (
            <button key={v} aria-pressed={v === view} disabled={empty && v !== "holdings"} onClick={() => go({ v: v === "holdings" ? null : v })}>
              {label}
            </button>
          ))}
        </div>
        <div className="chips" role="group" aria-label="Portfolio">
          {all.length > 1 && all.map((x) => (
            <button key={x.id} className="chip" aria-pressed={x === p} onClick={() => (setForm(null), go({ p: String(x.id) }))}>
              {x.name}
            </button>
          ))}
          {form === "new" ? (
            <NameForm label="Name of the new portfolio" onCancel={() => setForm(null)} onName={async (n) => {
              const a = await addPortfolio(n);
              setAll(a.portfolios);
              setForm(null);
              go({ p: String(a.id), v: null });
            }} />
          ) : (
            p && <button className="chip" onClick={() => setForm("new")}>New portfolio</button>
          )}
        </div>
      </div>
      {error && <p className="werr" role="alert">{error}</p>}

      {view === "holdings" && (
        <>
          <Entry key={p?.id ?? 0} s={s} p={p} onChange={change} />
          {b && b.rows.length > 0 && <Holdings b={b} s={s} onChange={change} />}
          {p && (
            <div className="wtools pfo-end">
              {form === "rename" ? (
                <NameForm label="Name of this portfolio" value={p.name} onCancel={() => setForm(null)} onName={(name) => change({ name }).then(() => setForm(null))} />
              ) : (
                <button className="chip" onClick={() => setForm("rename")}>Rename {p.name}</button>
              )}
              {b && b.rows.length > 0 && <button className="chip" onClick={() => download(b, p.name)}>Download as CSV</button>}
              {form === "delete" ? (
                <span className="wsure">
                  Delete {p.name}{p.holdings.length > 0 && ` and its ${plural(p.holdings.length, "holding")}`}?
                  <button className="chip" onClick={() => run(deletePortfolio(p.id).then((a) => (setAll(a.portfolios), setForm(null), go({ p: null }))))}>Delete</button>
                  <button className="chip" onClick={() => setForm(null)}>Keep</button>
                </span>
              ) : (
                <button className="chip" onClick={() => setForm("delete")}>Delete portfolio</button>
              )}
            </div>
          )}
          <p className="note">
            Your holdings are stored only in your own copy of this app, next to your watchlists. They are never part of the published data, the refreshes on GitHub or a page's address.
          </p>
        </>
      )}
      {b && !empty && view !== "holdings" && <Exposure b={b} s={s} view={view} params={params} go={go} />}
    </section>
  );
}

const day = (d: string) => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

function download(b: Book, name: string) {
  const url = URL.createObjectURL(new Blob([portfolioCsv(b)], { type: "text/csv" }));
  Object.assign(document.createElement("a"), { href: url, download: `${name}.csv` }).click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---- entering holdings

type Save = (c: Change) => Promise<void>;

function Entry({ s, p, onChange }: { s: Screen; p?: Portfolio; onChange: Save }) {
  const [many, setMany] = useState(false);
  return (
    <div className="panel pfo-entry">
      <div className="seg" role="group" aria-label="How to enter holdings">
        <button aria-pressed={!many} onClick={() => setMany(false)}>One at a time</button>
        <button aria-pressed={many} onClick={() => setMany(true)}>Paste or upload</button>
      </div>
      {many ? <Import s={s} p={p} onChange={onChange} onDone={() => setMany(false)} /> : <One s={s} p={p} onChange={onChange} />}
    </div>
  );
}

function One({ s, p, onChange }: { s: Screen; p?: Portfolio; onChange: Save }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [picked, setPicked] = useState<string | null>(null);
  const [looked, setLooked] = useState(""); // what the hits are for
  const [shares, setShares] = useState("");
  const [cost, setCost] = useState("");
  const [cash, setCash] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!q.trim() || q === picked) return setHits([]);
    let live = true;
    const t = window.setTimeout(() => api.search(q).then((h) => live && (setHits(h.filter((x) => x.type === "company")), setLooked(q)), () => live && setHits([])), 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [q, picked]);
  const ticker = tickerOf(q);
  const c = ticker ? book({ id: 0, name: "", cash: 0, holdings: [{ ticker, shares: 1, value: null, cost: null }] }, s).rows[0] : null;
  const unpriced = !!ticker && c?.price == null && (picked === q || (looked === q && !hits.length)); // a fund, or a company without a price here: entered in dollars
  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const n = number(shares);
    const paid = cost.trim() ? number(cost) : null;
    if (!ticker) return setError("Pick a company, or type the ticker of a fund.");
    if (c?.price == null && !unpriced) return setError(hits.length ? "Pick the one you mean from the list." : "Still looking that up. Try again in a moment.");
    if (!n || n < 0) return setError(unpriced ? "Enter its value in dollars." : "Enter the number of shares.");
    if (cost.trim() && (paid == null || paid < 0)) return setError("The cost per share is not a number.");
    setError(null);
    onChange({ set: [unpriced ? { ticker, value: n } : { ticker, shares: n, cost: paid }] }).then(
      () => (setQ(""), setPicked(null), setShares(""), setCost("")),
      (x: Error) => setError(x.message),
    );
  };
  const had = p?.holdings.some((h) => h.ticker === ticker);
  return (
    <>
      <form className="pfo-one" onSubmit={save}>
        <label className="wadd">
          Company or ticker
          <input type="search" value={q} onChange={(e) => (setQ(e.target.value), setPicked(null))} onKeyDown={(e) => e.key === "Escape" && setHits([])} autoComplete="off" />
          {hits.length > 0 && (
            <span className="wpop" role="group" aria-label="Matches">
              {hits.map((h) => h.type === "company" && (
                <button key={h.ticker} type="button" onClick={() => (setQ(h.ticker), setPicked(h.ticker), setHits([]))}>
                  <b>{h.ticker}</b> {h.name}
                </button>
              ))}
              {ticker && !c?.c && (
                <button type="button" onClick={() => (setPicked(q), setHits([]))}>
                  <b>{ticker}</b> a fund or another holding this app doesn't cover
                </button>
              )}
            </span>
          )}
        </label>
        <label>
          {unpriced ? "Value in dollars" : "Shares"}
          <input inputMode="decimal" value={shares} onChange={(e) => setShares(e.target.value)} />
        </label>
        {!unpriced && (
          <label>
            Cost per share, optional
            <input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} />
          </label>
        )}
        <button className="cta">{had ? "Replace" : "Add"}</button>
        <span className="pfo-cash">
          {cash == null ? (
            <button type="button" className="chip" onClick={() => setCash(p?.cash ? String(p.cash) : "")}>{p?.cash ? `Cash ${money(p.cash)}` : "Add cash"}</button>
          ) : (
            <>
              <label>
                Cash in dollars
                <input inputMode="decimal" value={cash} autoFocus onChange={(e) => setCash(e.target.value)} />
              </label>
              <button type="button" className="chip" onClick={() => {
                const v = cash.trim() ? number(cash) : 0;
                if (v == null || v < 0) return setError("Cash is not a number.");
                setError(null);
                onChange({ cash: v }).then(() => setCash(null), (x: Error) => setError(x.message));
              }}>
                Save
              </button>
            </>
          )}
        </span>
      </form>
      {error && <p className="werr" role="alert">{error}</p>}
      {unpriced && !error && <p className="note">{ticker} has no price in this app, so it is kept at the value you enter. If it is a fund, what it holds is not looked into.</p>}
    </>
  );
}

function Import({ s, p, onChange, onDone }: { s: Screen; p?: Portfolio; onChange: Save; onDone: () => void }) {
  const [text, setText] = useState("");
  const [replace, setReplace] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const got = useMemo<Parsed>(() => parseHoldings(text), [text]);
  const preview = useMemo(() => book({ id: 0, name: "", cash: got.cash, holdings: got.holdings }, s), [got, s]);
  // a share without a price here and without a value can't be weighed
  const blind = preview.rows.filter((r) => r.value == null);
  const funds = preview.rows.filter((r) => !r.c && r.value != null);
  const n = got.holdings.length;
  const file = async (f?: File) => {
    if (!f) return;
    if (f.size > 2e6) return setError("That file is too large to be a list of holdings.");
    setError(/\.xlsx?$/i.test(f.name) ? "Excel files can't be read here. Save it as CSV first, or copy and paste the cells." : null);
    if (!/\.xlsx?$/i.test(f.name)) setText(await f.text());
  };
  const save = () => {
    // a price here makes the value worked out at each close; the one in the file is only for what has none
    const set = preview.rows.map((r) => ({ ...r.h, value: r.entered || r.price == null ? r.h.value : null }));
    onChange({ set, replace, ...(replace || got.cash ? { cash: got.cash } : {}) }).then(onDone, (x: Error) => setError(x.message));
  };
  return (
    <>
      <label className="pfo-paste">
        One holding per line, or a table copied from your broker
        <textarea rows={7} value={text} spellCheck={false} placeholder={"NVDA 100 45.20\nMSFT 25\nSPY $12,000\nCash 5,000"} onChange={(e) => setText(e.target.value)} />
      </label>
      <p className="note">Ticker, number of shares, and cost per share if you like. Files with columns such as Symbol, Quantity and Cost Basis work as they are, and are read on this device.</p>
      <div className="wtools">
        <label className="chip pfo-file">
          Choose a CSV file
          <input type="file" accept=".csv,.tsv,.txt,text/csv,text/plain" className="vh" onChange={(e) => (void file(e.target.files?.[0]), (e.target.value = ""))} />
        </label>
      </div>
      {text.trim() && (
        <div className="pfo-read" aria-live="polite">
          <p>
            <b>{n || got.cash ? `Found ${plural(n, "holding")}${preview.total ? ` worth ${money(preview.total)}` : ""}${got.cash ? `, ${money(got.cash)} of it cash` : ""}.` : "No holdings found yet."}</b>
            {funds.length > 0 && ` Not in this app, kept at the value given: ${list(funds.map((r) => r.h.ticker))}.`}
            {blind.length > 0 && ` No price or value, so left out of every percentage: ${list(blind.map((r) => r.h.ticker))}.`}
          </p>
          {got.skipped.length > 0 && (
            <details>
              <summary>{plural(got.skipped.length, "line")} left out</summary>
              <ul>{got.skipped.slice(0, 40).map((x, i) => <li key={i}><code>{x.line}</code> {x.why}</li>)}</ul>
            </details>
          )}
          {p && p.holdings.length > 0 && (
            <label className="pfo-check">
              <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Remove the holdings that are not in this list
            </label>
          )}
          <button className="cta" disabled={!n && !got.cash} onClick={save}>{replace ? "Replace the portfolio" : "Save these holdings"}</button>
        </div>
      )}
      {error && <p className="werr" role="alert">{error}</p>}
    </>
  );
}

function Holdings({ b, s, onChange }: { b: Book; s: Screen; onChange: Save }) {
  const [edit, setEdit] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const top = Math.max(...b.rows.map((r) => r.weight), 0.01);
  const costs = b.rows.some((r) => r.gain != null);
  const act = (c: Change) => {
    setError(null);
    onChange(c).then(() => setEdit(null), (x: Error) => setError(x.message));
  };
  return (
    <div className="panel">
      <div className="tw">
        <table className="sk-table stack pfo-table">
          <thead>
            <tr><th>Holding</th><th>Weight</th><th className="bar" aria-hidden="true" /><th>Value</th><th>Shares</th><th>Price</th>{costs && <th>Gain</th>}<th aria-label="Change" /></tr>
          </thead>
          <tbody>
            {b.rows.map((r) => {
              const home = r.c ? s.home(r.c).pop() : undefined;
              return edit === r.h.ticker ? (
                <tr key={r.h.ticker}>
                  <td colSpan={costs ? 8 : 7}><EditRow r={r} onSave={(h) => act({ set: [h] })} onCancel={() => setEdit(null)} /></td>
                </tr>
              ) : (
                <tr key={r.h.ticker}>
                  <td className="pfname">
                    {r.c ? <Link to={companyUrl(r.c.ticker)}>{r.h.ticker}</Link> : <b>{r.h.ticker}</b>} {r.c?.name}
                    <small>
                      {!r.c ? "Not in this app" : r.class ? `At the price of ${r.class}` : home?.name}
                      {r.c?.issue && ", figures under review"}
                    </small>
                  </td>
                  <td>{r.value == null ? "–" : share(r.weight)}</td>
                  <td className="bar" aria-hidden="true"><Meter v={r.weight} top={top} /></td>
                  <td>{money(r.value)}{r.entered && <small>as entered</small>}</td>
                  <td>{r.h.shares?.toLocaleString("en-US", { maximumFractionDigits: 4 }) ?? "–"}</td>
                  <td>{r.price == null ? "–" : `$${r.price.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}</td>
                  {costs && <td className={tone(r.gain)}>{r.gain == null ? "–" : signed(r.gain, 0)}</td>}
                  <td className="pfo-acts">
                    <button className="lnk2" onClick={() => setEdit(r.h.ticker)}>Edit<span className="vh"> {r.h.ticker}</span></button>
                    <button className="lnk2" onClick={() => act({ remove: [r.h.ticker] })}>Remove<span className="vh"> {r.h.ticker}</span></button>
                  </td>
                </tr>
              );
            })}
            {b.cash > 0 && (
              <tr>
                <td className="pfname"><b>Cash</b></td>
                <td>{share(b.cash / b.total)}</td>
                <td className="bar" aria-hidden="true"><Meter v={b.cash / b.total} top={top} /></td>
                <td>{money(b.cash)}</td><td /><td />{costs && <td />}<td />
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {error && <p className="werr" role="alert">{error}</p>}
    </div>
  );
}

function EditRow({ r, onSave, onCancel }: { r: Position; onSave: (h: Holding) => void; onCancel: () => void }) {
  const inUsd = r.price == null && r.h.shares == null;
  const [n, setN] = useState(String((inUsd ? r.h.value : r.h.shares) ?? ""));
  const [value, setValue] = useState(String(r.h.value ?? ""));
  const [cost, setCost] = useState(r.h.cost == null ? "" : String(r.h.cost));
  const byValue = r.price == null;
  const [v, w, k] = [number(n), value.trim() ? number(value) : null, cost.trim() ? number(cost) : null];
  const ok = !!v && v > 0 && (!cost.trim() || (k != null && k >= 0)) && (!value.trim() || (w != null && w > 0));
  return (
    <form className="pfo-one" onSubmit={(e) => {
      e.preventDefault();
      if (ok) onSave({ ticker: r.h.ticker, shares: inUsd ? null : v, value: inUsd ? v : byValue ? w : null, cost: k });
    }}>
      <b>{r.h.ticker}</b>
      <label>{inUsd ? "Value in dollars" : "Shares"}<input inputMode="decimal" autoFocus value={n} onChange={(e) => setN(e.target.value)} /></label>
      {byValue && !inUsd && <label>Value in dollars<input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} /></label>}
      {!inUsd && <label>Cost per share<input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} /></label>}
      <button className="chip" disabled={!ok}>Save</button>
      <button type="button" className="chip" onClick={onCancel}>Cancel</button>
    </form>
  );
}

// ---- pieces the views share

/** A bar from zero, with a mark where the whole market stands. */
function Meter({ v, hi = v, top, mark }: { v: number; hi?: number; top: number; mark?: number }) {
  const at = (x: number) => `${Math.min(100, (x / top) * 100)}%`;
  return (
    <span className="pfo-bar">
      <i style={{ width: at(v) }} />
      {hi - v > 0.004 && <i className="may" style={{ left: at(v), width: `${Math.min(100 - (v / top) * 100, ((hi - v) / top) * 100)}%` }} />}
      {mark != null && <b style={{ left: at(mark) }} />}
    </span>
  );
}

/** "NVDA 21%, TSM 4%": which holdings a row comes from, as parts of the portfolio. */
function From({ parts, total }: { parts: Part[]; total: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? parts : parts.slice(0, 4);
  return (
    <span className="pfo-from">
      {shown.map((x, i) => (
        <span key={x.ticker}>
          {i > 0 && ", "}
          <Link to={companyUrl(x.ticker)} title={x.name}>{x.ticker}</Link> {share(x.usd / total)}
        </span>
      ))}
      {parts.length > shown.length && <>, <button className="lnk2" onClick={() => setAll(true)}>{parts.length - shown.length} more</button></>}
    </span>
  );
}

// ---- what it depends on

type Go = (q: Record<string, string | null>, replace?: boolean) => void;

function Exposure({ b, s, view, params, go }: { b: Book; s: Screen; view: Exclude<View, "holdings">; params: URLSearchParams; go: Go }) {
  const chains = useData("chains", api.chains);
  // the AI chain covers part of the market; shocks, customers and regions start from all of it
  const chain = chains.data?.find((c) => c.id === params.get("chain")) ?? chains.data?.find((c) => c.id === "market") ?? chains.data?.[0];
  if (!chains.data || !chain) return <div className="panel z skeleton tall" />;
  const level = chain.levels.includes(Number(params.get("level"))) ? Number(params.get("level")) : Math.min(2, Math.max(...chain.levels));
  const pick = (levels: boolean) => (
    <div className="pfo-pick">
      {chains.data!.length > 1 && (
        <div className="pills" role="group" aria-label="Chain">
          {chains.data!.map((c) => (
            // events and segments belong to one chain
            <button key={c.id} className="pill" aria-pressed={c === chain} title={c.description} onClick={() => go({ chain: c.id, level: null, ...Object.fromEntries(EVENT_KEYS.map((k) => [k, null])) })}>
              {c.name}
            </button>
          ))}
        </div>
      )}
      {levels && (
        <div className="seg" role="group" aria-label="Chain resolution">
          {chain.levels.map((lv) => (
            <button key={lv} aria-pressed={lv === level} onClick={() => go({ level: String(lv) })}>{LEVEL_NAMES[lv] ?? `Level ${lv}`}</button>
          ))}
        </div>
      )}
    </div>
  );
  if (view === "chain") return <ChainView b={b} s={s} chain={chain.id} name={chain.name} level={level} pick={pick(true)} />;
  if (view === "customers") return <CustomerView b={b} s={s} chain={chain.id} level={level} pick={pick(true)} />;
  if (view === "regions") return <RegionView b={b} s={s} />;
  return <ShockView key={chain.id} b={b} chain={chain.id} level={level} pick={pick(false)} params={params} go={go} />;
}

function ChainView({ b, s, chain, name, level, pick }: { b: Book; s: Screen; chain: string; name: string; level: number; pick: ReactNode }) {
  const x = useMemo(() => stages(b, s, chain, level), [b, s, chain, level]);
  const top = Math.max(...x.rows.map((r) => Math.max(r.usd / b.total, r.market)), 0.01);
  const lead = x.rows[0];
  const over = [...x.rows].sort((p, q) => q.usd / b.total - q.market - (p.usd / b.total - p.market))[0];
  const rest = [
    { name: "Not placed in this chain", usd: x.outside, parts: x.elsewhere },
    { name: "Funds and other holdings not in this app", usd: b.total - b.cash - b.known, parts: [] },
    { name: "Cash", usd: b.cash, parts: [] },
  ].filter((r) => r.usd / b.total > 0.0005);
  return (
    <>
      {pick}
      <div className="panel">
        <h2>{lead ? `${lead.name} is your largest stage, at ${pct(lead.usd / b.total)}` : `None of your holdings is in ${name}`}</h2>
        {lead && (
          <p className="sub">
            {over.usd / b.total > over.market * 1.2 && over.usd / b.total - over.market > 0.01 && `Furthest above the market: ${over.name}, ${pct(over.usd / b.total)} of the portfolio against ${share(over.market)} of all listed companies.`}
          </p>
        )}
        <div className="tw">
          <table className="sk-table stack pfo-table">
            <thead><tr><th>Stage</th><th>Portfolio</th><th className="bar" aria-hidden="true" /><th title="Part of the market value of every company in this app">Market</th><th>Value</th><th className="l">From</th></tr></thead>
            <tbody>
              {x.rows.map((r) => (
                <tr key={r.id}>
                  <td className="pfname"><Link to={chainUrl(chain, { link: r.id })}>{r.name}</Link></td>
                  <td>{share(r.usd / b.total)}</td>
                  <td className="bar" aria-hidden="true"><Meter v={r.usd / b.total} top={top} mark={r.market} /></td>
                  <td>{share(r.market)}</td>
                  <td>{money(r.usd)}</td>
                  <td className="l"><From parts={r.parts} total={b.total} /></td>
                </tr>
              ))}
              {rest.map((r) => (
                <tr key={r.name} className="part">
                  <td className="pfname">{r.name}</td><td>{share(r.usd / b.total)}</td><td className="bar" /><td /><td>{money(r.usd)}</td><td className="l">{r.parts.length > 0 && <From parts={r.parts} total={b.total} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="mlegend"><span><i className="sw geosure" />your portfolio</span><span><i className="sw pfo-ref" />every company in this app, by market value</span></div>
        <p className="note">Each holding is split over the stages by its revenue there. Some of those splits are reported and others are estimates; the company's page says which.</p>
      </div>
    </>
  );
}

function CustomerView({ b, s, chain, level, pick }: { b: Book; s: Screen; chain: string; level: number; pick: ReactNode }) {
  const { rules } = useShell();
  const ids = chainsOf(b, s);
  const market = useData(`models:${ids.join()}:${rulesQuery(rules)}`, () => Promise.all(ids.map((c) => api.model(c, rules))));
  const model = useData(`model:${chain}:${rulesQuery(rules)}`, () => api.model(chain, rules));
  const base = useData(`shock:${chain}`, () => api.shock(chain));
  const x = useMemo(() => (market.data ? customersOf(b, market.data) : null), [b, market.data]);
  const y = useMemo(() => (model.data && base.data ? buyers(b, base.data, model.data.links, level) : null), [b, model.data, base.data, level]);
  if (market.error) return <Failed what="customers" why={market.error} />;
  if (!x) return <div className="panel z skeleton tall" />;
  const lead = x.shared[0];
  const invested = b.total - b.cash;
  const top = Math.max(...x.shared.map((r) => r.usd / b.total), 0.01);
  const topBuyer = Math.max(...(y?.rows ?? []).map((r) => r.usd / b.total), 0.01);
  return (
    <>
      <div className="panel">
        <h2>
          {lead ? `${lead.name} is behind at least ${share(lead.usd / b.total)} of your portfolio's sales` : "No annual report of your holdings names a large customer"}
        </h2>
        <p className="sub">
          {pct(invested ? x.told / invested : 0)} of what you hold is in companies whose report gives a large customer's share.
        </p>
        {x.shared.length > 0 && (
          <div className="tw">
            <table className="sk-table stack pfo-table">
              <thead><tr><th>Customer</th><th>Portfolio</th><th className="bar" aria-hidden="true" /><th className="l">Through</th></tr></thead>
              <tbody>
                {x.shared.slice(0, 25).map((r) => (
                  <tr key={r.key}>
                    <td className="pfname">
                      {r.buyer ? <Link to={companyUrl(r.buyer)}>{r.name}</Link> : r.name}
                      {r.held > 0 && <small>You also hold it, {share(r.held / b.total)}</small>}
                    </td>
                    <td>{share(r.usd / b.total)}</td>
                    <td className="bar" aria-hidden="true"><Meter v={r.usd / b.total} top={top} /></td>
                    <td className="l pfo-from">
                      {r.parts.map((q, i) => <span key={q.ticker}>{i > 0 && ", "}<Link to={companyUrl(q.ticker, "customers")} title={q.name}>{q.ticker}</Link> ({pct(q.share)} of its sales)</span>)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="note">A company must report customers above about 10% of its sales, and often without a name, so the true dependence can be larger. Weight times share of sales: it measures reliance on a buyer, not what you would lose.</p>
      </div>
      {x.each.length > 0 && (
        <div className="panel">
          <h2>Holdings that rely on few customers</h2>
          <div className="tw">
            <table className="sk-table stack pfo-table">
              <thead><tr><th>Holding</th><th>Weight</th><th>Largest customer</th><th className="l">Customers named here, or the largest</th></tr></thead>
              <tbody>
                {x.each.map(({ r, customers, top: t }) => (
                  <tr key={r.h.ticker}>
                    <td className="pfname"><Link to={companyUrl(r.c!.ticker, "customers")}>{r.h.ticker}</Link> {r.c!.name}</td>
                    <td>{share(r.weight)}</td>
                    <td>{t ? pct(t) : "–"}</td>
                    <td className="l">{list(customers.map((c) => `${c.name} ${pct(c.share)}${c.scope ? ` of ${c.scope}` : ""}`), 5)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <h2 className="pfo-h">Which stages buy from your holdings</h2>
      {pick}
      {base.error || model.error ? <Failed what="this chain" why={(base.error || model.error)!} /> : !y ? <div className="panel z skeleton tall" /> : (
        <div className="panel">
          <div className="tw">
            <table className="sk-table stack pfo-table">
              <thead><tr><th>Buying stage</th><th>Portfolio</th><th className="bar" aria-hidden="true" /><th className="l">From</th></tr></thead>
              <tbody>
                {y.rows.filter((r) => r.usd / b.total >= 0.001).slice(0, 20).map((r) => (
                  <tr key={r.id}>
                    <td className="pfname"><Link to={chainUrl(chain, { link: r.id })}>{r.name}</Link></td>
                    <td>{share(r.usd / b.total)}</td>
                    <td className="bar" aria-hidden="true"><Meter v={r.usd / b.total} top={topBuyer} /></td>
                    <td className="l"><From parts={r.parts} total={b.total} /></td>
                  </tr>
                ))}
                <tr className="part"><td className="pfname">Households, governments and buyers outside this chain</td><td>{share(y.end / b.total)}</td><td className="bar" /><td /></tr>
              </tbody>
            </table>
          </div>
          <p className="note">An estimate: how much one stage buys from another comes from the shock simulator, which works it out from the sizes of the stages, typical shares and the customers named in filings.</p>
        </div>
      )}
    </>
  );
}

const Failed = ({ what, why }: { what: string; why: string }) => (
  <div className="panel error">
    <h2>Could not load {what}</h2>
    <p className="sub">{why}</p>
  </div>
);

function RegionView({ b, s }: { b: Book; s: Screen }) {
  const ids = chainsOf(b, s);
  const geo = useData(`geographies:${ids.join()}`, () => Promise.all(ids.map(api.geography)));
  const x = useMemo(() => (geo.data ? regionsOf(b, s, geo.data) : null), [b, s, geo.data]);
  if (geo.error) return <Failed what="revenue by region" why={geo.error} />;
  if (!x) return <div className="panel z skeleton tall" />;
  if (!x.told)
    return (
      <div className="panel">
        <h2>No revenue by region for these holdings</h2>
        <p className="sub">{geo.data!.some((g) => g.companies.some((c) => c.views)) ? "None of their annual reports breaks sales down by place." : "The app's data has no revenue by region yet: it comes with a refresh."}</p>
      </div>
    );
  const rows = x.rows.filter((r) => r.high >= 0.0005);
  const top = Math.max(...rows.map((r) => Math.max(r.high, r.market?.low ?? 0)));
  const lead = rows.find((r) => r.id !== "us" && r.id !== "asia" && r.id !== "emea");
  const invested = b.total - b.cash;
  return (
    <div className="panel">
      <h2>{rows[0].name}: {shareText(rows[0].low, rows[0].high)} of your portfolio's sales{lead && lead !== rows[0] && `. ${lead.name}: ${shareText(lead.low, lead.high)}`}</h2>
      <p className="sub">Weighted by what you hold, over the {pct(x.told / invested)} of it in companies whose annual report says where they sell.</p>
      <div className="tw">
        <table className="sk-table stack pfo-table">
          <thead><tr><th>Region</th><th>Portfolio</th><th className="bar" aria-hidden="true" /><th title="Every company in this app that breaks its sales down, by market value">Market</th><th className="l">Most through</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td className="pfname"><Link to={geographyUrl("market", { region: r.id })}>{r.name}</Link></td>
                <td>{shareText(r.low, r.high)}</td>
                <td className="bar" aria-hidden="true"><Meter v={r.low} hi={r.high} top={top} mark={r.market && r.market.low >= 0.0005 ? r.market.low : undefined} /></td>
                <td>{r.market ? shareText(r.market.low, r.market.high) : "–"}</td>
                <td className="l pfo-from">
                  {r.parts.slice(0, 4).map((q, i) => <span key={q.ticker}>{i > 0 && ", "}<Link to={companyUrl(q.ticker, "geography")} title={q.name}>{q.ticker}</Link> ({shareOf(q.high > q.low ? [q.low, q.high] : q.low)} of its sales)</span>)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mlegend"><span><i className="sw geosure" />reported there</span><span><i className="sw geomay" />possible: inside a wider region a company reports</span><span><i className="sw pfo-ref" />market, at least</span></div>
      <p className="note">Regions overlap: Asia-Pacific includes China, and Europe, Middle East and Africa includes Germany. Sales count where each company books them, which for chips can be a distributor's or contract maker's country.</p>
    </div>
  );
}

// ---- a shock

function ShockView({ b, chain, level, pick, params, go }: { b: Book; chain: string; level: number; pick: ReactNode; params: URLSearchParams; go: Go }) {
  const model = useData(`model:${chain}:${rulesQuery(DEFAULT_RULES)}`, () => api.model(chain, DEFAULT_RULES));
  const data = useData(`shock:${chain}`, () => api.shock(chain));
  const geo = useData(`geography:${chain}`, () => api.geography(chain));
  const m = model.data;
  const g = geo.data?.companies.some((c) => c.views) ? geo.data : null;
  const where = useMemo(() => (g ? reach(g) : null), [g]);
  const ready = !!m && !!data.data && (!!geo.data || !!geo.error);
  const base = useMemo(() => (ready ? offered(data.data!, where) : null), [ready, data.data, where]);
  const ix = useMemo(() => (m ? modelIndex(m) : null), [m]);
  const set = useMemo(() => readSettings(params), [params]);
  const picked = useMemo<Picked>(
    () => (base && ix && (params.has("e") || params.has("x")) ? readPicked(params, base, (id) => ix.byId.has(id), g?.views.map((v) => v.id)) : { events: [], own: [] }),
    [params, base, ix, g],
  );
  const some = picked.events.length + picked.own.length > 0;
  const one = useMemo(() => (base && m && some ? portfolioShock(b, base, runOn(base, m, picked, set, where).companies) : null), [b, base, m, picked, set, where, some]);
  const all = useMemo(() => (base && m ? stress(b, base, m, set, where) : null), [b, base, m, set, where]);
  if (model.error || data.error) return <Failed what="the shock simulator" why={(model.error || data.error)!} />;
  if (!base || !ix || !all) return <div className="panel z skeleton tall" />;
  const put = (q: Picked, replace?: boolean) => {
    const s = new URLSearchParams(q.events.length + q.own.length ? shockUrl(chain, { picked: q }).split("?")[1] : "");
    go({ e: s.get("e"), x: s.get("x") }, replace);
  };
  const name = (id: string) => ix.byId.get(id)?.name ?? id;
  return (
    <>
      {pick}
      <Controls regions={g?.views ?? []} b={base} ix={ix} picked={picked} level={level} onChange={put} />
      {one && <Result p={one} name={name} full={shockUrl(chain, { picked, set, level })} />}
      <StressTable rows={all} on={picked.events.map((e) => e.id)} base={base} onPick={(x) => put({ events: [{ id: x.id, size: x.size }], own: [] })} />
      <p className="note">
        Your part of each company's yearly operating profit, by how much of the company you own, before and after the shock at today's figures. It is an estimate of which way and roughly how
        much profits move, not a forecast of share prices, which often move more and sooner.
        {Object.entries(set).some(([k, v]) => v !== SETTINGS[k as keyof typeof SETTINGS]) && " The assumptions differ from the defaults."}
      </p>
    </>
  );
}

function Result({ p, name, full }: { p: PortfolioShock; name: (id: string) => string; full: string }) {
  const felt = p.rows.filter((r) => Math.abs(r.part ?? 0) >= 0.0005 || Math.abs(r.e.sales) >= 0.0005);
  const top = Math.max(...felt.map((r) => Math.abs(r.change ?? 0)), 0.01);
  const calm = p.rows.length - felt.length;
  return (
    <div className="panel">
      <h2>
        {!p.rows.length
          ? "None of your holdings is in this chain"
          : p.part == null
            ? `Your holdings' yearly profit changes by ${dollars(p.change)}`
            : `Your holdings' profit ${Math.abs(p.part) < 0.0005 ? "barely moves" : p.part < 0 ? `falls ${pct(-p.part, 1)}` : `rises ${pct(p.part, 1)}`}`}
      </h2>
      <p className="sub">
        {p.counted > 0 && <>Your part of their operating profit goes from {money2(p.before)} to {money2(p.before + p.change)} a year. </>}
        {p.market != null && <>All companies in this chain together: {signed(p.market)}. </>}
        <Link to={full}>See it along the whole chain</Link>
      </p>
      {felt.length > 0 && (
        <div className="tw">
          <table className="sk-table stack pfo-table">
            <thead><tr><th>Holding</th><th>Weight</th><th>Its sales</th><th>Its profit</th><th>Your part</th><th className="bar" aria-hidden="true" /></tr></thead>
            <tbody>
              {felt.map(({ r, e, change, part }) => (
                <tr key={r.h.ticker}>
                  <td className="pfname">
                    <Link to={companyUrl(e.ticker)}>{r.h.ticker}</Link> {e.name}
                    <small>{e.named.length ? `Names ${e.named[0].buyer} as ${pct(e.named[0].share)} of its sales` : name(e.parts[0])}</small>
                  </td>
                  <td>{share(r.weight)}</td>
                  <td className={tone(e.sales, 0.0005)}>{signed(e.sales)}</td>
                  <td className={tone(part, 0.0005)}>{part == null ? (change == null ? "no figure" : "loss-making") : signed(part)}</td>
                  <td className={tone(change, 0.005)}>{change == null ? "–" : `${change > 0 ? "+" : ""}${money2(change)}`}</td>
                  <td className="bar" aria-hidden="true"><Both v={change ?? 0} top={top} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p className="note">
        {calm > 0 && `${plural(calm, "holding feels", "holdings feel")} nothing noticeable. `}
        {p.absent.length > 0 && `Not in this chain: ${list(p.absent.map((r) => r.h.ticker))}. `}
        {p.blank.length > 0 && `Left out of the total, without an operating profit figure (as most banks and insurers): ${list(p.blank.map((r) => r.h.ticker))}. `}
        Funds and cash are not counted.
      </p>
    </div>
  );
}

/** Dollars and cents for small amounts: a part of a company's profit can be a few dollars. */
const money2 = (v: number) => {
  const a = Math.abs(v);
  return (v < 0 && a >= 0.005 ? "−" : "") + (a >= 1e6 ? usd(a) : `$${a.toLocaleString("en-US", { minimumFractionDigits: a < 100 ? 2 : 0, maximumFractionDigits: a < 100 ? 2 : 0 })}`);
};

function Both({ v, top }: { v: number; top: number }) {
  const w = (Math.min(1, Math.abs(v) / top) * 50).toFixed(2);
  return (
    <span className="sk-axis">
      <i className={v < 0 ? "n" : ""} style={{ left: v < 0 ? `${50 - Number(w)}%` : "50%", width: `${w}%` }} />
      <b style={{ left: "50%" }} />
    </span>
  );
}

function StressTable({ rows, on, base, onPick }: { rows: Stress[]; on: string[]; base: { events: { id: string; unit: "pct" | "pt"; text: string }[] }; onPick: (x: Stress) => void }) {
  const val = (x: Stress) => x.p.part ?? 0;
  const felt = rows.filter((x) => Math.abs(val(x)) >= 0.0005);
  const top = Math.max(...felt.map((x) => Math.abs(val(x))), 0.001);
  if (!rows.some((x) => x.p.counted)) return null;
  return (
    <div className="panel">
      <h2>Every event, one at a time</h2>
      <p className="sub">Each at its usual size. Pick one to see it by holding and change its size.</p>
      <div className="tw">
        <table className="sk-table stack pfo-table">
          <thead><tr><th>Event</th><th>Size</th><th>Your holdings' profit</th><th className="bar" aria-hidden="true" /><th title="All companies in this chain together">Market</th><th className="l">Hit most</th></tr></thead>
          <tbody>
            {felt.map((x) => {
              const e = base.events.find((q) => q.id === x.id)!;
              const worst = x.p.rows.filter((r) => r.change && Math.sign(r.change) === Math.sign(x.p.change)).sort((p, q) => Math.abs(q.change!) - Math.abs(p.change!)).slice(0, 3);
              return (
                <tr key={x.id} className={on.includes(x.id) ? "foc" : ""}>
                  <td className="pfname"><button className="lnk2" title={e.text} onClick={() => onPick(x)}>{x.name}</button></td>
                  <td>{sizeText(e, x.size)}</td>
                  <td className={tone(val(x))}>{signed(val(x))}</td>
                  <td className="bar" aria-hidden="true"><Both v={val(x)} top={top} /></td>
                  <td>{x.p.market == null ? "–" : signed(x.p.market)}</td>
                  <td className="l">{worst.map((r) => r.r.h.ticker).join(", ")}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {felt.length < rows.length && <p className="note">No noticeable effect: {rows.filter((x) => !felt.includes(x)).map((x) => x.name).join(", ")}.</p>}
    </div>
  );
}
