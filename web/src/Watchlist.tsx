// Watchlist: what changed in the companies and segments the user follows, since the last look or over some days.
//   /watchlist?list=<id>&since=seen|7|30|90
import { useCallback, useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { api, type MetricDef, type SearchHit } from "./api";
import { AlertCount } from "./Brief";
import { companyUrl } from "./Company";
import { NameForm } from "./Follow";
import RefreshStatus from "./Refresh";
import { chainUrl, usePageLabel } from "./shell";
import { useData } from "./useData";
import {
  addList,
  changesOf,
  dayText,
  deleteList,
  figureLines,
  filingTitle,
  follow,
  hasNews,
  markSeen,
  ordered,
  renameList,
  resultText,
  signed,
  unfollow,
  useWatch,
  when,
  WINDOWS,
  type Changes,
  type CompanyChanges,
  type FigureChange,
  type Item,
  type SegmentChanges,
} from "./watch";

export default function Watchlist() {
  usePageLabel("Watchlist");
  const w = useWatch();
  const defs = useData("metrics", api.metrics);
  const [params, setParams] = useSearchParams();
  const list = w?.lists.find((l) => String(l.id) === params.get("list")) ?? w?.lists[0];
  const since = WINDOWS.find((x) => x.id === params.get("since"))?.id ?? "seen";
  const [got, setGot] = useState<{ key: string; data?: Changes; error?: string }>({ key: "" });
  const [form, setForm] = useState<"new" | "rename" | null>(null);
  const [error, setError] = useState<string | null>(null);

  // asked again whenever the list's items or the last look change
  const key = list ? [list.id, since, w!.seen, ...list.items.map((i) => i.kind + i.id)].join("|") : "";
  const listId = list?.id;
  useEffect(() => {
    if (listId == null) return;
    let live = true;
    changesOf(listId, since).then(
      (data) => live && setGot({ key, data }),
      (e: Error) => live && setGot({ key, error: e.message }),
    );
    return () => {
      live = false;
    };
  }, [key, listId, since]);

  const go = (k: string, v: string | null) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  const run = (p: Promise<unknown>) => {
    setError(null);
    p.catch((e: Error) => setError(e.message));
  };
  if (!w || !list || !defs.data) return <section className="band"><div className="panel z skeleton tall" /></section>;
  const d = got.data?.list_id === list.id ? got.data : undefined;
  // an item just removed goes at once, without waiting for the answer
  const here = new Set(list.items.map((i) => i.kind + i.id));
  const items = d ? ordered(d.items.filter((i) => here.has(i.kind + i.id))) : [];
  const news = items.filter(hasNews);
  const quiet = items.filter((i) => !hasNews(i));
  const remove = (i: Item) => run(unfollow(list.id, i.kind, i.id));

  return (
    <section className="band wpage">
      <div className="head">
        <h1>Watchlist</h1>
        <Link className="chip" to="/portfolio">Your portfolio</Link>
        <RefreshStatus />
      </div>

      <div className="wbar">
        <div className="chips" role="group" aria-label="List">
          {w.lists.map((l) => (
            <button key={l.id} className="chip" aria-pressed={l.id === list.id} onClick={() => (setForm(null), go("list", String(l.id)))}>
              {l.name} {l.items.length}
            </button>
          ))}
          {form === "new" ? (
            <NameForm label="Name of the new list" onCancel={() => setForm(null)} onName={async (n) => (go("list", String(await addList(n))), setForm(null))} />
          ) : (
            <button className="chip" onClick={() => setForm("new")}>
              New list
            </button>
          )}
        </div>
        <div className="seg" role="group" aria-label="Changes since">
          {WINDOWS.map((x) => (
            <button key={x.id} aria-pressed={x.id === since} onClick={() => go("since", x.id === "seen" ? null : x.id)}>
              {x.label}
            </button>
          ))}
        </div>
      </div>

      <div className="wtools">
        <AddItem onPick={(h) => run(follow(list.id, h.type, h.type === "company" ? h.ticker : h.link_id))} />
        {form === "rename" ? (
          <NameForm label="Name of this list" value={list.name} onCancel={() => setForm(null)} onName={(n) => renameList(list.id, n).then(() => setForm(null))} />
        ) : (
          <button className="chip" onClick={() => setForm("rename")}>
            Rename
          </button>
        )}
        {w.lists.length > 1 && <DeleteList key={list.id} name={list.name} n={list.items.length} onDelete={() => run(deleteList(list.id).then(() => go("list", null)))} />}
        {error && (
          <span className="werr" role="alert">
            {error}
          </span>
        )}
      </div>

      {list.items.length === 0 ? (
        <div className="panel z">
          <h2>Nothing on this list yet</h2>
          <p className="sub">Search for a company or segment above, or press Follow on its page. What it files, reports and trades at shows up here.</p>
        </div>
      ) : got.error && got.key === key ? (
        <div className="panel error">
          <h2>The changes could not be loaded</h2>
          <p className="sub">{got.error}</p>
        </div>
      ) : !d ? (
        <div className="panel z skeleton tall" />
      ) : (
        <>
          <div className="wsince">
            <p>
              {d.marked ? `Since you marked everything as seen ${when(d.since)}` : `Since ${dayText(d.since)}`}
              {d.as_of && `. Prices to ${dayText(d.as_of)}`}.{" "}
              {news.length ? `News on ${news.length} of ${items.length}.` : "No news."}
            </p>
            <button className="chip" onClick={() => run(markSeen())}>
              Mark all as seen
            </button>
          </div>
          {news.map((i) => (
            <Row key={i.kind + i.id} i={i} defs={defs.data!} onRemove={() => remove(i)} />
          ))}
          {quiet.length > 0 && (
            <>
              {news.length > 0 && <h2 className="wquiet">No news</h2>}
              {quiet.map((i) => (
                <Row key={i.kind + i.id} i={i} defs={defs.data!} onRemove={() => remove(i)} />
              ))}
            </>
          )}
          <p className="note">
            News is a filing, new results or a price move of 5% or more. Prices are closes, without dividends. A segment's move is the median of its
            companies.
            {d.tracked_since && d.tracked_since > d.since && ` Changes in figures are known from ${dayText(d.tracked_since)} on.`}
          </p>
        </>
      )}
      <p className="note wlinks">
        <Link to="/brief">
          Weekly brief and alerts
          <AlertCount />
        </Link>{" "}
        <Link to="/saved">Saved valuations</Link> <Link to="/health">Data health and refreshes</Link>
      </p>
    </section>
  );
}

function Move({ v, label }: { v: number | null | undefined; label?: string }) {
  if (v == null) return <span className="wmove muted">–</span>;
  return (
    <span className={`wmove num ${v > 0 ? "up" : v < 0 ? "down" : ""}`}>
      {v > 0 ? "▲ " : v < 0 ? "▼ " : ""}
      {signed(v)}
      {label && <small>{label}</small>}
    </span>
  );
}

function Row({ i, defs, onRemove }: { i: Item; defs: MetricDef[]; onRemove: () => void }) {
  const gone = i.name == null;
  return (
    <article className="wlrow">
      <div className="wwho">
        <h3>
          {gone ? i.id : <Link to={i.kind === "company" ? companyUrl(i.id) : chainUrl(i.chain_id, { link: i.id })}>{i.name}</Link>}{" "}
          {i.kind === "company" && !gone && <span className="muted">{i.id}</span>}
        </h3>
        <p className="muted">
          {gone ? "No longer in the app" : i.kind === "company" ? i.price && `$${i.price.close.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : `Segment, ${i.chain}`}
        </p>
        <button className="wdrop" onClick={onRemove}>
          Remove<span className="vh"> {i.name ?? i.id}</span>
        </button>
      </div>
      {!gone && <Move v={i.price?.change} label={i.kind === "segment" && i.price ? `median of ${i.price.n}` : undefined} />}
      {!gone && <div className="wwhat">{i.kind === "company" ? <CompanyNews c={i} defs={defs} /> : <SegmentNews s={i} defs={defs} />}</div>}
    </article>
  );
}

const FIRST = 4;

function CompanyNews({ c, defs }: { c: CompanyChanges; defs: MetricDef[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? c.filings : c.filings.slice(0, FIRST);
  return (
    <>
      {c.results && (
        <p>
          <Link to={companyUrl(c.id, "trends")}>{resultText(c.results)}</Link>
        </p>
      )}
      {c.price?.big && (
        <p>
          Largest day: {signed(c.price.big.change)} on {dayText(c.price.big.day)}.
        </p>
      )}
      {c.filings.length > 0 && (
        <ul className="wfil">
          {shown.map((f) => (
            <li key={f.accession}>
              <span className="muted num">{dayText(f.filed)}</span>
              <a href={f.url} target="_blank" rel="noreferrer">
                {filingTitle(f)}
              </a>{" "}
              <span className="muted">
                {f.form}
                {f.figures === "pending" && ", figures not loaded yet"}
              </span>
            </li>
          ))}
        </ul>
      )}
      {c.filings.length > FIRST && (
        <button className="wmore" onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show ${c.filings.length - FIRST} more filings`}
        </button>
      )}
      {c.filing_count > c.filings.length && all && <p className="muted">And {c.filing_count - c.filings.length} older ones.</p>}
      <Figures rows={c.figures} defs={defs} />
    </>
  );
}

function SegmentNews({ s, defs }: { s: SegmentChanges; defs: MetricDef[] }) {
  const movers = (label: string, ms: SegmentChanges["up"]) =>
    ms.length > 0 && (
      <p>
        {label}:{" "}
        {ms.map((m, n) => (
          <span key={m.ticker}>
            {n > 0 && ", "}
            <Link to={companyUrl(m.ticker)}>{m.name}</Link> {signed(m.change, 0)}
          </span>
        ))}
      </p>
    );
  return (
    <>
      {s.reported.length > 0 && (
        <p>
          {s.reported.length} of {s.companies} reported:{" "}
          {s.reported.slice(0, 6).map((r, n) => (
            <span key={r.ticker}>
              {n > 0 && ", "}
              <Link to={companyUrl(r.ticker, "trends")}>{r.name}</Link>
              {r.growth != null && ` (revenue ${signed(r.growth, 0)}${r.growth_before != null ? `, was ${signed(r.growth_before, 0)}` : ""})`}
            </span>
          ))}
          {s.reported.length > 6 && ` and ${s.reported.length - 6} more`}.
        </p>
      )}
      {movers("Up most", s.up)}
      {movers("Down most", s.down)}
      <Figures rows={s.figures} defs={defs} />
    </>
  );
}

function Figures({ rows, defs }: { rows: FigureChange[]; defs: MetricDef[] }) {
  const lines = figureLines(rows, defs);
  if (!lines.length) return null;
  return (
    <details className="wfig">
      <summary>
        {lines.length} {lines.length === 1 ? "figure" : "figures"} changed, most: {lines[0].label} {lines[0].before} to {lines[0].after}
      </summary>
      <table>
        <thead>
          <tr>
            <th scope="col">Figure</th>
            <th scope="col">Before</th>
            <th scope="col">Now</th>
            <th scope="col">Change</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.key}>
              <th scope="row">{l.label}</th>
              <td className="num">{l.before}</td>
              <td className="num">{l.after}</td>
              <td className={`num ${l.good === true ? "up" : l.good === false ? "down" : ""}`}>{l.change}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </details>
  );
}

function DeleteList({ name, n, onDelete }: { name: string; n: number; onDelete: () => void }) {
  const [sure, setSure] = useState(false);
  if (!sure)
    return (
      <button className="chip" onClick={() => setSure(true)}>
        Delete list
      </button>
    );
  return (
    <span className="wsure">
      Delete {name}
      {n > 0 && ` and its ${n} ${n === 1 ? "item" : "items"}`}?
      <button className="chip" onClick={onDelete}>
        Delete
      </button>
      <button className="chip" onClick={() => setSure(false)}>
        Keep
      </button>
    </span>
  );
}

/** Search box that adds what is picked to the list. */
function AddItem({ onPick }: { onPick: (h: SearchHit) => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  useEffect(() => {
    if (!q.trim()) return setHits([]);
    let live = true;
    const t = window.setTimeout(() => api.search(q).then((h) => live && setHits(h), () => live && setHits([])), 150);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [q]);
  const pick = useCallback(
    (h: SearchHit) => {
      onPick(h);
      setQ("");
    },
    [onPick],
  );
  return (
    <form
      className="wadd"
      onSubmit={(e) => {
        e.preventDefault();
        if (hits[0]) pick(hits[0]);
      }}
    >
      <input type="search" aria-label="Add a company or segment" placeholder="Add a company or segment" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQ("")} />
      {hits.length > 0 && (
        <div className="wpop" role="group" aria-label="Matches">
          {hits.map((h) => (
            <button key={h.type === "company" ? h.ticker : h.link_id} type="button" onClick={() => pick(h)}>
              <b>{h.type === "company" ? h.ticker : "Segment"}</b> {h.name}
            </button>
          ))}
        </div>
      )}
    </form>
  );
}
