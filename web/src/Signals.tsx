// Signals page of a chain: which stages tend to move before the next, and how much of that is luck.
// /chain/:chainId/signals?level=&sig=&all=1&pick=<from>><to>:<signal>&v=customers ; the tests are in backend signals.py.
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { api, rulesQuery, type Model } from "./api";
import { companyUrl } from "./Company";
import { modelFor, modelIndex } from "./Explorer";
import { chainNoun, pct } from "./format";
import TimeChart from "./MacroChart";
import { networkUrl } from "./Network";
import {
  checks,
  CUSTOMERS,
  followerOf,
  GRADES,
  keyOf,
  KEYS,
  leaderOf,
  PANDEMIC,
  points,
  quarterEnd,
  quarterName,
  quarterOf,
  rates,
  SIGNALS,
  signalsUrl,
  type PageQuery,
  type SignalKey,
  type Signals as Data,
  type SignalTest,
} from "./signals";
import { chainUrl, usePageLabel, useShell } from "./shell";
import { useData } from "./useData";

const PAGE = 60;
const signed = (v: number) => `${v < 0 ? "−" : ""}${Math.abs(v).toFixed(2)}`;
const pts = (v: number) => `${Math.abs(v * 100).toFixed(1)} points`;
const plural = (n: number, one: string, many = one + "s") => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const ahead = (n: number) => plural(n, "quarter");

export default function Signals() {
  const { chainId = "ai" } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { rules, setLevelControl } = useShell();
  const view = params.get("v") === "customers" ? "customers" : "links";
  const scope = view === "customers" ? CUSTOMERS : chainId;
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const data = useData(`signals:${scope}`, () => api.signals(scope));
  const m = modelFor(chainId, model.data, model.stale as Model | undefined);
  const d = data.data;
  const ix = useMemo(() => (m ? modelIndex(m) : null), [m]);
  const asked = params.get("pick");
  const picked = d?.tests.find((t) => keyOf(t) === asked);
  const level = (view === "links" && picked && ix?.byId.get(picked.from)?.level) || Number(params.get("level")) || 2;
  const sig = KEYS.find((k) => k === params.get("sig")) ?? null;
  const all = params.get("all") === "1";
  const go = (q: PageQuery) => navigate(signalsUrl(chainId, { view, level, signal: sig, all, pick: asked, ...q }));
  usePageLabel(m ? `${m.name} early signals` : null);

  useEffect(() => {
    if (!ix || view === "customers") return;
    setLevelControl({ level, onLevel: (t) => go({ level: t, pick: null }) });
    return () => setLevelControl(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [level, ix, view, sig, all]);

  const err = model.error || data.error;
  if (err)
    return (
      <div className="band">
        <div className="panel error">
          <h2>Could not load the early signals</h2>
          <p className="sub">{err}</p>
        </div>
      </div>
    );
  if (!m || !ix || !d) return <section className="band"><div className="panel skeleton tall" /></section>;

  const name = (id: string) => (view === "customers" ? (d.names?.[id] ?? id) : (ix.byId.get(id)?.name ?? id));
  const here = (t: { from: string; to: string }) => view === "customers" || (ix.byId.get(t.from)?.level === level && ix.byId.has(t.to));
  const tests = d.tests.filter(here);
  const untested = d.untested.filter(here);
  const strong = tests.filter((t) => t.grade === "strong").length;
  const possible = tests.filter((t) => t.grade === "possible").length;
  const shown = tests.filter((t) => (!sig || t.signal === sig) && (all || t.grade !== "none"));
  const sel = (picked && here(picked) && picked) || shown[0] || tests[0];
  const where = view === "customers" ? "among named customers" : `in the ${chainNoun(m.name)}`;
  const tested = new Set(tests.map((t) => `${t.from}>${t.to}`)).size;
  const tabs = (
    <div className="seg pftabs" role="group" aria-label="Which links">
      <button aria-pressed={view === "links"} title="Links between this chain's segments" onClick={() => view !== "links" && go({ view: "links", pick: null })}>
        Segments
      </button>
      <button aria-pressed={view === "customers"} title="Links between two companies, from annual reports, in every chain" onClick={() => view !== "customers" && go({ view: "customers", pick: null })}>
        Named customers
      </button>
    </div>
  );
  if (!sel)
    return (
      <section className="band">
        <div className="head"><h1>{d.made ? `Not enough history ${where}` : "Early signals have not been computed yet"}</h1>{tabs}</div>
        <div className="panel">
          <p className="sub">
            {d.made
              ? `None of the ${plural(untested.length, "link")} at this resolution can be tested: that takes 5 companies with quarterly figures on each side and 8 years in common. Try a coarser resolution, or the whole market.`
              : "Run vce signals after loading the quarters."}
          </p>
          {d.made && <Untested list={untested} name={name} />}
        </div>
      </section>
    );
  return (
    <section className="band">
      <div className="head">
        <h1>
          {strong ? `${plural(strong, "early signal")} ${strong === 1 ? "holds" : "hold"} up ${where}` : possible ? `No early signal clearly holds up ${where}` : `No early signals ${where}`}
        </h1>
        {tabs}
        <p>
          {plural(tested, "link")} tested for one side moving before the other
          {possible > 0 && `, with ${possible}${strong ? " more" : ""} ${possible === 1 ? "lead" : "leads"} that could be luck`}
          {untested.length > 0 && `. ${plural(untested.length, "link")} ${untested.length === 1 ? "has" : "have"} too little history`}.
        </p>
      </div>
      {d.stale && <p className="note warn">The quarterly figures changed after these tests were run. Run vce signals to update them.</p>}
      <Chance d={d} chain={view === "customers" ? null : chainNoun(m.name)} />
      <div className="netcols sgcols">
        <div className="panel">
          <div className="pfrule sgrule">
            <label>
              Signal
              <select value={sig ?? ""} onChange={(e) => go({ signal: (e.target.value || null) as SignalKey | null, pick: null })}>
                <option value="">All four</option>
                {KEYS.map((k) => <option key={k} value={k}>{SIGNALS[k].label}</option>)}
              </select>
            </label>
            <label>
              <input type="checkbox" checked={all} onChange={(e) => go({ all: e.target.checked })} />
              Show tests without a lead
            </label>
          </div>
          {shown.length ? (
            <List key={`${scope}:${level}:${sig}:${all}`} tests={shown} sel={keyOf(sel)} name={name} onPick={(t) => go({ pick: keyOf(t) })} />
          ) : (
            <p className="sub">No test here passed. Turn on “Show tests without a lead” to see them all.</p>
          )}
          <Untested list={untested} name={name} />
        </div>
        <Detail key={keyOf(sel)} t={sel} total={KEYS.reduce((s, k) => s + d.family.linked[k].tests, 0)} name={name} chainId={chainId} customers={view === "customers"} />
      </div>
      <p className="note">
        Growth is on a year earlier, as first reported; a segment's is the median of at least 5 companies, without those on both sides of
        the link. A signal counts only for what the follower's own past growth and the whole market's don't already say. Quarters
        from {quarterName(PANDEMIC[0])} to {quarterName(PANDEMIC[1])} are left out of the tests, because the pandemic hit every segment at once. Only today's companies are
        in it. A lead is a pattern in past results, not proof that one causes the other.
      </p>
    </section>
  );
}

/** Do linked pairs lead more often than pairs with nothing between them? */
function Chance({ d, chain }: { d: Data; chain: string | null }) {
  const customers = !chain;
  const own = d.tests.filter((t) => t.grade !== "none").length;
  const r = rates(d.family);
  const rows = KEYS.map((k) => ({ k, ...rates(d.family, [k]) }));
  const top = Math.max(...rows.flatMap((x) => [x.linked, x.unlinked]), 0.05) * 1.1;
  if (!r.blank) return null;
  const [who, blank] = customers ? ["Named customers", "the same companies paired at random"] : ["Supply links", "segments with no link between them"];
  const verdict = {
    same: `${who} lead no more often than ${blank}. The leads there are most likely come from the wider economy, not from the link.`,
    maybe: `${who} lead a little more often than ${blank}, but the gap could still be luck.`,
    more: `${who} lead more often than ${blank}, so the link itself carries a signal.`,
  }[r.verdict];
  const bar = (v: number, cls: string) => (
    <span className="sgbar">
      <i className={cls} style={{ width: `${(v / top) * 100}%` }} />
      <b>{pct(v, 1)}</b>
    </span>
  );
  return (
    <div className="panel sgchance">
      <div>
        <h2>Is it more than luck?</h2>
        <p>{verdict}</p>
        <p className="note">
          {pct(r.linked, 1)} of {r.tests.toLocaleString("en-US")} tests on links{customers ? "" : " in all chains and resolutions"} passed, against {pct(r.unlinked, 1)} of{" "}
          {r.blank.toLocaleString("en-US")} on pairs without one.
          {chain && d.tests.length >= 20 && ` In the ${chain}, ${own} of ${d.tests.length.toLocaleString("en-US")} passed. Its links share companies and cycles, so these are not separate finds.`}
        </p>
      </div>
      <figure>
        <figcaption>
          <b>Tests passed</b>
          <span className="muted"> · leads that beat chance, show in both halves and improve forecasts</span>
        </figcaption>
        {rows.map((x) => (
          <div key={x.k} className="sgrow" title={`${SIGNALS[x.k].label}: ${plural(x.tests, "test")} on links, ${x.blank} on unlinked pairs`}>
            <span>{SIGNALS[x.k].label}</span>
            <div>
              {bar(x.linked, "on")}
              {bar(x.unlinked, "off")}
            </div>
          </div>
        ))}
        <div className="mlegend">
          <span><i className="sw sgon" />linked</span>
          <span><i className="sw sgoff" />not linked</span>
        </div>
      </figure>
    </div>
  );
}

function List({ tests, sel, name, onPick }: { tests: SignalTest[]; sel: string; name: (id: string) => string; onPick: (t: SignalTest) => void }) {
  const at = tests.findIndex((t) => keyOf(t) === sel);
  const [n, setN] = useState(Math.max(PAGE, at + 1));
  return (
    <>
      <div className="tw">
        <table className="sgtable">
          <thead>
            <tr>
              <th>Moves first</th>
              <th>Follows</th>
              <th title="Quarters between the signal and the follower's growth">Lead</th>
              <th title="Days between the leader's report and the follower's">Head start</th>
              <th title="Correlation left after the follower's own past and the market's growth, -1 to 1">Strength</th>
              <th>Verdict</th>
            </tr>
          </thead>
          <tbody>
            {tests.slice(0, n).map((t) => (
              <tr key={keyOf(t)} className={keyOf(t) === sel ? "foc" : ""} tabIndex={0} onClick={() => onPick(t)} onKeyDown={(e) => e.key === "Enter" && onPick(t)}>
                <td>
                  {name(leaderOf(t))}
                  <small>{SIGNALS[t.signal].what}</small>
                </td>
                <td>
                  {name(followerOf(t))}
                  <small>revenue growth</small>
                </td>
                <td>{t.quarters}Q</td>
                <td>{t.notice == null ? "–" : `${Math.round(t.notice)}d`}</td>
                <td>{signed(t.r)}</td>
                <td><span className={`sgv ${t.grade}`}>{GRADES[t.grade]}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {tests.length > n && (
        <button className="chip sgmore" onClick={() => setN(n + 200)}>
          Show more of {tests.length.toLocaleString("en-US")}
        </button>
      )}
    </>
  );
}

function Untested({ list, name }: { list: Data["untested"]; name: (id: string) => string }) {
  if (!list.length) return null;
  return (
    <details className="subs">
      <summary>{plural(list.length, "link")} not tested</summary>
      <ul>
        {list.map((u) => (
          <li key={`${u.from}>${u.to}`}>
            {name(u.from)} to {name(u.to)} <span className="muted">({u.why})</span>
          </li>
        ))}
      </ul>
    </details>
  );
}

/** One test: both series with the leader moved later by its lead, the checks, and what the latest reading says. */
function Detail({ t, total, name, chainId, customers }: { t: SignalTest; total: number; name: (id: string) => string; chainId: string; customers: boolean }) {
  const [a, b] = [name(leaderOf(t)), name(followerOf(t))];
  const s = SIGNALS[t.signal];
  const shade: [string, string][] = [[quarterEnd(PANDEMIC[0], -1), quarterEnd(PANDEMIC[1])]];
  const lead = { id: "x", label: `${a}, moved ${ahead(t.quarters)} later`, points: points(t.start, t.x, t.quarters) };
  const follow = { id: "y", label: b, points: points(t.start, t.y) };
  const same = s.what === "revenue growth";
  const span: [string, string] = [follow.points[0][0], lead.points[lead.points.length - 1][0]];
  const chart = (lines: (typeof lead)[]) => (
    <TimeChart lines={lines} x={span} show={(v) => pct(v)} recessions={shade} shadeLabel="Left out: the pandemic and the year after" when={quarterOf} fluid />
  );
  const up = (t.effect ?? 0) >= 0;
  const open = (id: string) => (customers ? companyUrl(id) : chainUrl(chainId, { link: id }));
  return (
    <aside className="panel z sgside">
      <h2>
        {a} <span className="muted">before</span> {b}
      </h2>
      <p className="sub">
        {t.grade === "none"
          ? `No reliable lead. The best fit is ${ahead(t.quarters)} ahead.`
          : `When ${a} ${s.when}, ${b} tends to grow ${t.r < 0 ? "more slowly" : "faster"} ${ahead(t.quarters)} later.`}
      </p>
      {same ? (
        chart([lead, follow])
      ) : (
        <>
          <h3>{a}: {s.what}, moved {ahead(t.quarters)} later</h3>
          {chart([lead])}
          <h3>{b}: revenue growth</h3>
          {chart([follow])}
        </>
      )}
      <h3>The checks</h3>
      <ul className="sgchecks">
        {checks(t, total).map((c) => (
          <li key={c.text}>
            <span className={c.ok ? "ok" : "no"} aria-label={c.ok ? "Passed" : "Not passed"}>{c.ok ? "✓" : "✗"}</span>
            {c.text}
          </li>
        ))}
      </ul>
      <h3>Strength by lead</h3>
      <div className="sglags">
        {t.lags.map((r, i) => (
          <div key={i} className={i + 1 === t.quarters ? "on" : ""}>
            <span>{ahead(i + 1)}</span>
            <span className="sn-b"><i className={r < 0 ? "n" : ""} style={r < 0 ? { right: "50%", width: `${-r * 50}%` } : { left: "50%", width: `${r * 50}%` }} /></span>
            <span className="num">{signed(r)}</span>
          </div>
        ))}
      </div>
      <p className="note">Correlation with what the follower's own past and the market leave unexplained, over {t.n} quarters.</p>
      {t.grade !== "none" && (
        <>
          <h3>What it says now</h3>
          <p className="desc">
            {t.effect == null
              ? `Nothing current: the shared figures end in ${quarterName(t.latest)}.`
              : `The ${quarterName(t.latest)} reading goes with growth at ${b} about ${pts(t.effect)} ${up ? "higher" : "lower"} in ${quarterName(t.due)} than an average reading would.`}
            {t.effect != null && t.beyond && " It is outside the range seen before, so the size is a stretch."}
            {t.effect != null && t.grade === "possible" && " This lead could be luck, so don't lean on it."}
            {t.notice != null && ` ${a} usually reports about ${Math.round(t.notice)} days before ${b} reports that quarter.`}
          </p>
        </>
      )}
      <div className="golinks">
        <Link to={open(leaderOf(t))}>{a}</Link>
        <Link to={open(followerOf(t))}>{b}</Link>
        {!customers && <Link to={networkUrl(chainId, { link: t.from, to: t.to })}>On the network</Link>}
      </div>
    </aside>
  );
}
