// The weekly brief: what changed in the companies and segments the user follows, their neighbours in the chain and the early
// signals about them, with the alerts since and the settings of both.
//   /brief?issue=<day it was made>|now   /brief?v=alerts|settings
import { useEffect, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { DAYS, GRADES, issues, KINDS, load, mailText, markSeen, MOVES, saveSettings, span, useUnread, type Alert, type Brief as Data, type Entry, type Issue, type Line, type Settings } from "./brief";
import { pct } from "./format";
import RefreshStatus from "./Refresh";
import { usePageLabel } from "./shell";
import { dayText, signed, useWatch, when } from "./watch";

const VIEWS = ["brief", "alerts", "settings"] as const;
type View = (typeof VIEWS)[number];

export function AlertCount() {
  const n = useUnread();
  if (!n) return null;
  return (
    <span className="wcount">
      {n > 99 ? "99+" : n}
      <span className="vh"> new {n === 1 ? "alert" : "alerts"}</span>
    </span>
  );
}

export default function Brief() {
  usePageLabel("Weekly brief");
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const w = useWatch();
  const view: View = VIEWS.find((v) => v === params.get("v")) ?? "brief";
  useEffect(() => {
    load().then(setData, (e: Error) => setError(e.message));
  }, []);
  // the alerts new to this visit stay marked until the page is left
  const some = !!data?.brief?.alerts.some((a) => a.at > (data.seen ?? ""));
  useEffect(() => {
    if (view === "alerts" && some) markSeen().catch(() => undefined);
  }, [view, some]);

  if (error)
    return (
      <div className="band">
        <div className="panel error">
          <h2>The brief could not be loaded</h2>
          <p className="sub">{error}</p>
        </div>
      </div>
    );
  if (!data) return <section className="band"><div className="panel z skeleton tall" /></section>;
  const go = (q: Record<string, string>) => setParams(q, { replace: true });
  const all = issues(data.brief);
  const shown = all.find((i) => i.id === params.get("issue")) ?? all[0];
  const nothing = w && !w.lists.some((l) => l.items.length);

  return (
    <section className="band wpage bpage">
      <div className="head">
        <h1>Weekly brief</h1>
        <RefreshStatus />
      </div>
      <div className="wbar">
        <div className="seg" role="group" aria-label="Show">
          {VIEWS.map((v) => (
            <button key={v} aria-pressed={v === view} onClick={() => go(v === "brief" ? {} : { v })}>
              {v === "brief" ? "Brief" : v === "alerts" ? <>Alerts<AlertCount /></> : "Settings"}
            </button>
          ))}
        </div>
        {view === "brief" && all.length > 1 && (
          <div className="chips" role="group" aria-label="Which brief">
            {all.map((i) => (
              <button key={i.id} className="chip" aria-pressed={i === shown} onClick={() => go(i === all[0] ? {} : { issue: i.id })}>
                {i.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {view === "settings" ? (
        <SettingsForm data={data} onSaved={setData} />
      ) : nothing ? (
        <div className="panel z">
          <h2>Follow something first</h2>
          <p className="sub">
            The brief covers the companies and segments on your <Link to="/watchlist">watchlist</Link>. Add one there, or press Follow on its page.
          </p>
        </div>
      ) : view === "alerts" ? (
        <Alerts data={data} />
      ) : !shown ? (
        <div className="panel z">
          <h2>The first brief comes with the next refresh</h2>
          <p className="sub">After that there is one every {DAYS[data.settings.day]}.</p>
        </div>
      ) : (
        <IssueView i={shown.issue} current={shown.id === "now"} day={data.settings.day} />
      )}
    </section>
  );
}

/** A link to a page of the app, or to a filing on the SEC's site. */
function To({ url, children }: { url: string; children: ReactNode }) {
  if (url.startsWith("/")) return <Link to={url}>{children}</Link>;
  return (
    <a href={url} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

function News({ x, name, to, children }: { x: Line; name?: string; to?: string; children?: ReactNode }) {
  return (
    <li>
      <span className={x.good === true ? "up" : x.good === false ? "down" : "muted"} aria-hidden="true">
        {x.good === true ? "▲" : x.good === false ? "▼" : "•"}
      </span>
      <p>
        {name && to && (
          <>
            <Link className="bname" to={to}>
              {name}
            </Link>
            {": "}
          </>
        )}
        {x.url ? <To url={x.url}>{x.text}</To> : x.text}
        {children}
      </p>
    </li>
  );
}

function Rows({ entries }: { entries: Entry[] }) {
  return (
    <>
      {entries.map((e) => (
        <article className="wlrow" key={e.kind + e.id}>
          <div className="wwho">
            <h3>
              <Link to={e.url}>{e.name}</Link> {e.kind === "company" && <span className="muted">{e.id}</span>}
            </h3>
            {(e.role || e.chain) && <p className="muted">{e.role ?? `Segment, ${e.chain}`}</p>}
          </div>
          {e.change == null ? (
            <span className="wmove muted">–</span>
          ) : (
            <span className={`wmove num ${e.change > 0 ? "up" : e.change < 0 ? "down" : ""}`}>
              {signed(e.change)}
              <small>{e.kind === "segment" ? "median price" : "share price"}</small>
            </span>
          )}
          <ul className="blines">
            {e.lines.map((x, n) => (
              <News key={n} x={x} />
            ))}
          </ul>
        </article>
      ))}
    </>
  );
}

function IssueView({ i, current, day }: { i: Issue; current: boolean; day: number }) {
  return (
    <>
      <p className="bspan">
        {span(i.from, i.to)}
        {i.close && `. Prices to ${dayText(i.close)}`}
        {i.market != null && `; S&P 500 ${signed(i.market)}`}.{current && ` The next brief is made on ${DAYS[day]}.`}
        {i.emailed && ` Emailed ${when(i.emailed)}.`}
      </p>
      <div className="panel z btop">
        <h2>{i.top.length ? "What matters most" : "A quiet week"}</h2>
        {i.top.length ? (
          <ol className="blines">
            {i.top.map((x, n) => (
              <News key={n} x={{ ...x, url: x.kind === "signals" ? null : x.url }} name={x.name} to={x.to} />
            ))}
          </ol>
        ) : (
          <p className="sub">Nothing you follow had news that stands out.</p>
        )}
      </div>
      {i.items.length > 0 && <h2 className="bhead">What you follow</h2>}
      <Rows entries={i.items} />
      {i.quiet.length > 0 && (
        <p className="note">
          No news:{" "}
          {i.quiet.map((e, n) => (
            <span key={e.kind + e.id}>
              {n > 0 && ", "}
              <Link to={e.url}>{e.name}</Link>
              {e.change != null && ` ${signed(e.change)}`}
            </span>
          ))}
        </p>
      )}
      {i.chain.length > 0 && (
        <>
          <h2 className="bhead">Up and down the chain</h2>
          <p className="sub">Suppliers and customers of what you follow, those with real news only.</p>
          <Rows entries={i.chain} />
        </>
      )}
      {i.signals.length > 0 && (
        <>
          <h2 className="bhead">Early signals</h2>
          <p className="sub">What companies along the chain reported, and what tended to follow it in the past.</p>
          <ul className="blines">
            {i.signals.map((s) => (
              <News key={s.key} x={{ text: s.text, good: s.good, kind: "signals" }}>
                {" "}
                <Grade grade={s.grade} fresh={s.new} /> <Link to={s.url}>See the lead</Link>
              </News>
            ))}
          </ul>
          {i.more_signals > 0 && <p className="note">And {i.more_signals} more that are weaker or were in the brief before.</p>}
        </>
      )}
      <p className="note">
        Results as first reported. Margins cover the last twelve months. Prices are closes, without dividends. An arrow says whether a change is good news for
        the company; a multiple has none.
      </p>
    </>
  );
}

const Grade = ({ grade, fresh }: { grade: "strong" | "possible"; fresh?: boolean }) => (
  <span className={`btag ${grade}`}>
    {fresh && "New. "}
    {GRADES[grade]}
  </span>
);

const FIRST = 30;

function Alerts({ data }: { data: Data }) {
  const [all, setAll] = useState(false);
  const alerts = data.brief?.alerts ?? [];
  if (!alerts.length)
    return (
      <div className="panel z">
        <h2>No alerts yet</h2>
        <p className="sub">
          Results, major filings and large moves of what you follow show up here after each refresh. <Link to="/brief?v=settings">Choose what counts</Link>
        </p>
      </div>
    );
  const days = new Map<string, Alert[]>();
  for (const a of all ? alerts : alerts.slice(0, FIRST)) {
    const d = when(a.at);
    days.set(d, [...(days.get(d) ?? []), a]);
  }
  return (
    <>
      {[...days].map(([d, xs]) => (
        <div key={d}>
          <h2 className="bhead">{d[0].toUpperCase() + d.slice(1)}</h2>
          <ul className="blines">
            {xs.map((a) => (
              <News key={a.id} x={{ ...a, url: a.grade ? null : a.url }} name={a.name} to={a.to}>
                {a.grade && (
                  <>
                    {" "}
                    <Grade grade={a.grade} /> {a.url && <Link to={a.url}>See the lead</Link>}
                  </>
                )}
                {a.at > (data.seen ?? "") && <span className="btag new"> New</span>}
              </News>
            ))}
          </ul>
        </div>
      ))}
      {alerts.length > FIRST && !all && (
        <button className="wmore" onClick={() => setAll(true)}>
          Show {alerts.length - FIRST} older alerts
        </button>
      )}
    </>
  );
}

function SettingsForm({ data, onSaved }: { data: Data; onSaved: (d: Data) => void }) {
  const [s, setS] = useState<Settings>(data.settings); // shown at once; put back when saving fails
  const [error, setError] = useState<string | null>(null);
  const change = (p: Partial<Settings>) => {
    const next = { ...s, ...p };
    setS(next);
    setError(null);
    saveSettings(next).then(onSaved, (e: Error) => (setS(data.settings), setError(e.message)));
  };
  const mail = data.brief?.mail;
  return (
    <div className="bset">
      <fieldset>
        <legend>Weekly brief</legend>
        <label>
          Made every{" "}
          <select value={s.day} onChange={(e) => change({ day: Number(e.target.value) })}>
            {DAYS.map((d, n) => (
              <option key={d} value={n}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <p className="sub">With the first refresh of that day, New York time. On Saturday it covers the whole trading week.</p>
      </fieldset>
      <fieldset>
        <legend>Alert me to</legend>
        {KINDS.map((k) => (
          <label key={k.id}>
            <input type="checkbox" checked={s.kinds.includes(k.id)} onChange={(e) => change({ kinds: KINDS.map((x) => x.id).filter((x) => (x === k.id ? e.target.checked : s.kinds.includes(x))) })} />
            <span>
              {k.label} <small>{k.what}</small>
            </span>
          </label>
        ))}
        <label>
          A share price move counts from{" "}
          <select value={s.move} disabled={!s.kinds.includes("price")} onChange={(e) => change({ move: Number(e.target.value) })}>
            {MOVES.map((m) => (
              <option key={m} value={m}>
                {pct(m)}
              </option>
            ))}
          </select>
        </label>
        <p className="sub">For a segment, half of that counts, on the median of its companies.</p>
      </fieldset>
      <fieldset>
        <legend>Email</legend>
        <label>
          <input type="checkbox" checked={s.weekly} onChange={(e) => change({ weekly: e.target.checked })} />
          <span>Email me the weekly brief</span>
        </label>
        <label>
          <input type="checkbox" checked={s.alerts} onChange={(e) => change({ alerts: e.target.checked })} />
          <span>
            Email me new alerts <small>one email after a refresh that brought any</small>
          </span>
        </label>
        <p className={mail?.failed ? "werr" : "sub"}>{mailText(mail, when)}</p>
      </fieldset>
      {error && (
        <p className="werr" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
