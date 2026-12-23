// Data health: what the data check found after the last load (backend health.py), company by company.
//   /health?show=<severity or check>&new=1&q=   the filter lives in the URL like every other page's state
import { Link, useSearchParams } from "react-router-dom";
import { api } from "./api";
import { companyUrl } from "./Company";
import { countBy, filterFindings, SEVERITIES } from "./health";
import RefreshStatus from "./Refresh";
import { usePageLabel } from "./shell";
import { useData } from "./useData";

export default function DataHealth() {
  usePageLabel("Data health");
  const [params, setParams] = useSearchParams();
  const { data: rep, error } = useData("health", api.health);
  if (error) return <Message title="The data check could not be loaded" text={error} />;
  if (!rep) return <Message title="Loading the data check" />;

  const counts = countBy(rep.findings);
  const filter = { show: params.get("show") ?? "all", onlyNew: params.get("new") === "1", q: params.get("q") ?? "" };
  const rows = filterFindings(rep.findings, filter);
  const checks = Object.fromEntries(rep.checks.map((c) => [c.key, c]));
  const fresh = rep.findings.filter((f) => f.new).length;
  const set = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const show = (id: string) => set("show", filter.show === id || id === "all" ? null : id);
  const about = checks[filter.show]?.description ?? SEVERITIES.find((s) => s.id === filter.show)?.about;

  return (
    <section className="band hpage">
      <div className="head">
        <h1>Data health</h1>
        <p>
          Every company is checked after each load. Last check {rep.checked_at.slice(0, 10)}
          {rep.last_price && `, prices to ${rep.last_price}`}.
        </p>
      </div>

      <RefreshStatus detail />
      <div className="hsum">
        {SEVERITIES.map((s) => (
          <button key={s.id} className={`hcount s-${s.id}`} aria-pressed={filter.show === s.id} onClick={() => show(s.id)}>
            <span className="hl">{s.label}</span>
            <span className="num">{counts[s.id].toLocaleString("en-US")}</span>
            <span className="ha">{s.about}</span>
          </button>
        ))}
        <dl>
          <Coverage label="With revenue" n={rep.with_revenue} of={rep.companies} />
          <Coverage label="With a market cap" n={rep.with_market_cap} of={rep.companies} />
          <div>
            <dt>Since the check before</dt>
            <dd>
              {fresh} new, {rep.resolved} gone
            </dd>
          </div>
        </dl>
      </div>

      <div className="chips" role="group" aria-label="Filter by check">
        <button className="chip" aria-pressed={filter.show === "all"} onClick={() => show("all")}>
          All {rep.findings.length}
        </button>
        {rep.checks
          .filter((c) => c.count > 0)
          .map((c) => (
            <button key={c.key} className="chip" title={c.description} aria-pressed={filter.show === c.key} onClick={() => show(c.key)}>
              <i className={`sev s-${c.severity}`} aria-hidden="true" />
              {c.label} {c.count}
            </button>
          ))}
      </div>
      <div className="hfilter">
        <input
          type="search"
          aria-label="Find a company in the list"
          placeholder="Company or ticker"
          value={filter.q}
          onChange={(e) => set("q", e.target.value)}
        />
        {(fresh > 0 || filter.onlyNew) && (
          <label className="scheck">
            <input type="checkbox" checked={filter.onlyNew} onChange={(e) => set("new", e.target.checked ? "1" : null)} />
            New only
          </label>
        )}
        <span className="muted" role="status">
          {rows.length} of {rep.findings.length} findings{about && `. ${about.replace(/\.$/, "")}.`}
        </span>
      </div>

      {rows.length === 0 ? (
        <div className="panel z">
          <h2>{rep.findings.length ? "No finding matches" : "Nothing found"}</h2>
          <p className="sub">{rep.findings.length ? "Clear the search or pick another check." : "Every company passed every check."}</p>
        </div>
      ) : (
        <table className="stack htable">
          <thead>
            <tr>
              <th scope="col">Company</th>
              <th scope="col">Check</th>
              <th scope="col">What was found</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((f, i) => (
              <tr key={`${f.ticker}:${f.check}:${i}`}>
                <td>
                  <Link to={companyUrl(f.ticker, "financials")}>{f.name}</Link> <span className="muted">{f.ticker}</span>
                </td>
                <td>
                  <i className={`sev s-${f.severity}`} aria-hidden="true" />
                  {checks[f.check]?.label ?? f.check}
                  {f.new && <span className="ex">new</span>}
                </td>
                <td>
                  {f.text}
                  {f.source && <span className="muted"> Source: {f.source}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function Coverage({ label, n, of }: { label: string; n: number; of: number }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {n.toLocaleString("en-US")} <span className="muted">of {of.toLocaleString("en-US")}</span>
      </dd>
    </div>
  );
}

function Message({ title, text }: { title: string; text?: string }) {
  return (
    <section className="band">
      <div className={text ? "panel error" : "panel z"}>
        <h2>{title}</h2>
        {text && <p className="sub">{text}</p>}
      </div>
    </section>
  );
}
