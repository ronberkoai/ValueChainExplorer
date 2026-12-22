// Saved valuations: kept in this browser only (localStorage), each one a link back to its inputs.
import { useState } from "react";
import { Link } from "react-router-dom";
import { pct } from "./format";
import { usePageLabel } from "./shell";
import { loadSaved, money, perShare, storeSaved } from "./valuation";

const amount = (s: ReturnType<typeof loadSaved>[number], v: number) => (s.kind === "segment" ? money(v) : perShare(v, s.currency));

export default function Saved() {
  usePageLabel("Saved valuations");
  const [list, setList] = useState(loadSaved);
  const remove = (url: string) => {
    const next = list.filter((x) => x.url !== url);
    storeSaved(next);
    setList(next);
  };
  return (
    <section className="band">
      <div className="head">
        <h1>Saved valuations</h1>
        <p>Kept in this browser. Each opens with the inputs it was saved with.</p>
      </div>
      {list.length === 0 ? (
        <div className="panel z">
          <h2>Nothing saved yet</h2>
          <p className="sub">Open a company's Valuation tab and press "Save this valuation", or save a segment on the Scenarios page.</p>
          <Link to="/">Start from the market map</Link>
        </div>
      ) : (
        <div className="scroll">
          <table className="stack">
            <thead>
              <tr>
                <th scope="col">Company or segment</th>
                <th scope="col">Value per share, or segment value</th>
                <th scope="col">Price or market value then</th>
                <th scope="col">Gap</th>
                <th scope="col">Saved</th>
                <th scope="col" />
              </tr>
            </thead>
            <tbody>
              {list.map((s) => (
                <tr key={s.url}>
                  <td>
                    <Link to={s.url}>{s.name}</Link> <span className="muted">{s.ticker}</span>
                  </td>
                  <td className="num">{amount(s, s.value)}</td>
                  <td className="num">{s.price != null ? amount(s, s.price) : "–"}</td>
                  <td className="num">{s.price ? pct(s.value / s.price - 1) : "–"}</td>
                  <td>{new Date(s.saved).toLocaleDateString()}</td>
                  <td>
                    <button className="chip" onClick={() => remove(s.url)}>
                      Remove
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
