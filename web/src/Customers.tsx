// Customer links from annual reports (backend customers.py): the Customers tab of a company page, and the lists of links
// the network and the before/after strip show. Unlike the flows between segments, these name two companies and carry
// the figure the seller filed. A customer the report doesn't name is shown as a concentration figure, never as a link.
import { useState } from "react";
import { Link } from "react-router-dom";
import type { CompanyCustomers, CompanyView, FiledCustomer, FiledLink } from "./api";
import { companyUrl } from "./Company";
import { fiscalYear, pct, usd } from "./format";

/** A share as filers state it: 91%, 4.2%, never 0% for a small one. */
export const share = (v: number) => (v >= 0.1 || Math.abs(v * 100 - Math.round(v * 100)) < 0.005 ? pct(v) : `${(v * 100).toFixed(1)}%`);

const ofWhat = (scope: string) => (scope ? `of ${scope} revenue` : "of revenue");

/** What to call a customer: its name, or a plain statement that the report withholds it. */
export function customerName(c: Pick<FiledCustomer, "kind" | "name">): string {
  return c.kind === "unnamed" ? `Not named ("${c.name}")` : c.name;
}

/** The sentence that sums up a company's dependence on its customers. */
export function headline(name: string, c: CompanyCustomers): string {
  if (!c.filing) return `${name}'s own annual report has not been read for customers.`;
  const single = c.customers.filter((x) => x.kind !== "group" && x.share != null && !x.scope);
  const top = single.find((x) => x.share === c.top);
  if (!top)
    return c.customers.length
      ? `${name}'s report gives no single customer's share of total revenue.`
      : `${name}'s report tags no customer. Companies must disclose customers above 10% of revenue, so there may be none that large.`;
  return `Largest customer: ${top.kind === "unnamed" ? "one the report does not name" : top.name}, ${share(top.share!)} of revenue.`;
}

type Node = { key: string; label: string; to: string; share: number };
const ROW = 46;
const MAX = 7;

/** Suppliers that name this company on the left, customers it names on the right, joined by solid lines. */
function Drawing({ c, data }: { c: CompanyView; data: CompanyCustomers }) {
  const left: Node[] = data.suppliers
    .filter((s) => s.share != null)
    .slice(0, MAX)
    .map((s) => ({ key: s.seller + s.scope, label: s.name, to: companyUrl(s.seller, "customers"), share: s.share! }));
  const right: Node[] = data.customers
    .filter((x) => x.buyer && x.share != null)
    .slice(0, MAX)
    .map((x) => ({ key: x.member + x.scope, label: x.name, to: companyUrl(x.buyer!, "customers"), share: x.share! }));
  if (!left.length && !right.length) return null;
  const h = Math.max(left.length, right.length, 2) * ROW;
  const y = (i: number, n: number) => h / 2 + (i - (n - 1) / 2) * ROW;
  const lines = (nodes: Node[], side: "l" | "r") => (
    <svg className="cust-lines" viewBox={`0 0 100 ${h}`} preserveAspectRatio="none" style={{ height: h }} aria-hidden="true">
      {nodes.map((n, i) => {
        const at = y(i, nodes.length);
        const d = side === "l" ? `M0,${at}C50,${at} 50,${h / 2} 100,${h / 2}` : `M0,${h / 2}C50,${h / 2} 50,${at} 100,${at}`;
        return <path key={n.key} d={d} style={{ strokeWidth: 1.5 + 7 * Math.min(1, n.share) }} />;
      })}
    </svg>
  );
  const col = (nodes: Node[], side: "l" | "r") => (
    <ul className={`cust-col ${side}`} style={{ height: h }}>
      {nodes.map((n, i) => (
        <li key={n.key} style={{ top: y(i, nodes.length) }}>
          <Link to={n.to}>{n.label}</Link>
          <b className="num">{share(n.share)}</b>
        </li>
      ))}
      {!nodes.length && (
        <li className="none" style={{ top: h / 2 }}>
          {side === "l" ? "No company here names it" : "Names no company here"}
        </li>
      )}
    </ul>
  );
  return (
    <div className="cust-draw">
      <div className="cust-h">
        <span>Suppliers, and how much of their sales it is</span>
        <span>Customers, and their part of its sales</span>
      </div>
      <div className="cust-in">
        {col(left, "l")}
        {left.length ? lines(left, "l") : <span />}
        <div className="cust-me">{c.ticker}</div>
        {right.length ? lines(right, "r") : <span />}
        {col(right, "r")}
      </div>
    </div>
  );
}

const ShareBar = ({ v }: { v: number }) => (
  <span className="cust-bar" aria-hidden="true">
    <i style={{ width: `${Math.min(100, v * 100)}%` }} />
  </span>
);

export default function CustomersTab({ c }: { c: CompanyView }) {
  const data = c.customers;
  const [all, setAll] = useState(false);
  if (!data)
    return (
      <div className="panel">
        <h2>No customer data yet</h2>
        <p className="sub">
          Run <code>vce customers {c.ticker}</code> to read them from the latest annual report.
        </p>
      </div>
    );
  const f = data.filing;
  const suppliers = all ? data.suppliers : data.suppliers.slice(0, 15);
  const earlier = data.customers.some((x) => x.prior1 != null);
  const owed = data.customers.some((x) => x.receivables != null);
  return (
    <div className="panel">
      <h2>Customers and suppliers named in annual reports</h2>
      <p className="sub">
        {headline(c.name, data)}{" "}
        {f && (
          <a className="lnk2" href={f.url} target="_blank" rel="noreferrer">
            {f.form}, {fiscalYear(f.period)}
          </a>
        )}
      </p>
      <Drawing c={c} data={data} />
      {data.customers.length > 0 && (
        <>
          <h3>Who {c.name} sells to</h3>
          <div className="scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th scope="col">Customer</th>
                  <th scope="col">Share of revenue</th>
                  {earlier && <th scope="col">A year earlier</th>}
                  {owed && <th scope="col">Share of receivables</th>}
                </tr>
              </thead>
              <tbody>
                {data.customers.map((x) => (
                  <tr key={x.member + x.scope}>
                    <td>
                      {x.buyer ? <Link to={companyUrl(x.buyer, "customers")}>{x.name}</Link> : <span className={x.kind === "unnamed" || x.kind === "group" ? "muted" : ""}>{customerName(x)}</span>}
                      {x.in_text === 1 && <span className="muted" title={`Tagged as "${x.member.split(":").pop()}"; the report's text gives the name`}> named in the text</span>}
                      {x.kind === "group" && <span className="muted"> together</span>}
                    </td>
                    <td className="num" data-l="Of revenue">
                      {x.share == null ? (
                        "–"
                      ) : (
                        <>
                          <ShareBar v={x.share} /> {share(x.share)}
                          {x.scope && <span className="muted"> {ofWhat(x.scope)}</span>}
                        </>
                      )}
                    </td>
                    {earlier && <td className="num" data-l="Year earlier">{x.prior1 == null ? "–" : share(x.prior1)}</td>}
                    {owed && <td className="num" data-l="Receivables">{x.receivables == null ? "–" : share(x.receivables)}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
      {data.suppliers.length > 0 && (
        <>
          <h3>Who names {c.name} as a customer</h3>
          <div className="scroll">
            <table className="stack">
              <thead>
                <tr>
                  <th scope="col">Supplier</th>
                  <th scope="col">Share of its revenue</th>
                  <th scope="col">A year earlier</th>
                  <th scope="col">Sales to {c.ticker}</th>
                  <th scope="col">Fiscal year</th>
                </tr>
              </thead>
              <tbody>
                {suppliers.map((s) => (
                  <tr key={s.seller + s.scope}>
                    <td>
                      <Link to={companyUrl(s.seller, "customers")}>{s.name}</Link> <span className="muted">{s.seller}</span>
                    </td>
                    <td className="num" data-l="Of its revenue">
                      {s.share == null ? (
                        <span className="muted">receivables only: {share(s.receivables ?? 0)}</span>
                      ) : (
                        <>
                          <ShareBar v={s.share} /> {share(s.share)}
                          {s.scope && <span className="muted"> {ofWhat(s.scope)}</span>}
                        </>
                      )}
                    </td>
                    <td className="num" data-l="Year earlier">{s.prior1 == null ? "–" : share(s.prior1)}</td>
                    <td className="num" data-l="Sales">{usd(s.sales_usd)}</td>
                    <td className="num" data-l="Year">{fiscalYear(s.period)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.suppliers.length > suppliers.length && (
            <button className="lnk2" onClick={() => setAll(true)}>
              Show all {data.suppliers.length}
            </button>
          )}
        </>
      )}
      <p className="note">
        Companies must disclose any customer above 10% of revenue but need not name it, so a missing link does not mean
        two companies don't trade. Figures are as filed; sales are that share times the supplier's revenue for the year.
      </p>
    </div>
  );
}

/** Links between two named companies, each as "Cirrus Logic → Apple 91%". */
export function FiledList({ links, max = 6 }: { links: FiledLink[]; max?: number }) {
  const [open, setOpen] = useState(false);
  const shown = open ? links : links.slice(0, max);
  return (
    <>
      <ul className="filed">
        {shown.map((l) => (
          <li key={`${l.seller}>${l.buyer}:${l.scope}`}>
            <span>
              <Link to={companyUrl(l.seller, "customers")} title={l.seller_name}>
                {l.seller}
              </Link>{" "}
              → <Link to={companyUrl(l.buyer, "customers")} title={l.buyer_name}>{l.buyer}</Link>
            </span>
            <span className="num" title={`${share(l.share)} ${ofWhat(l.scope)} at ${l.seller_name}, ${fiscalYear(l.period)}`}>
              {share(l.share)}
              {l.scope && "*"}
            </span>
          </li>
        ))}
      </ul>
      {links.length > shown.length && (
        <button className="lnk2" onClick={() => setOpen(true)}>
          Show all {links.length}
        </button>
      )}
      {shown.some((l) => l.scope) && <p className="note">* of one part of the seller's business</p>}
    </>
  );
}
