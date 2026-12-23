// Full tree: every pillar, segment and fine segment with its pool and median operating margin,
// plus the descriptive sub-segments below them.
import { useState } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { api, rulesQuery, type Model, type ModelLink, type SubName } from "./api";
import { modelIndex } from "./Explorer";
import { earns, chainNoun, heat, heatInk, pct, usd } from "./format";
import { chainUrl, useShell, usePageLabel } from "./shell";
import { useData } from "./useData";

export default function Tree() {
  const { chainId = "ai" } = useParams();
  const { rules, avg } = useShell();
  const navigate = useNavigate();
  const model = useData(`model:${chainId}:${rulesQuery(rules)}`, () => api.model(chainId, rules));
  const m = model.data ?? (model.stale as Model | undefined);
  const [subs, setSubs] = useState(false);
  usePageLabel("Full tree");
  if (model.error) return <div className="band"><div className="panel error"><h2>Could not load the tree</h2><p className="sub">{model.error}</p></div></div>;
  if (!m) return <section className="band"><div className="panel skeleton tall" /></section>;
  const ix = modelIndex(m);
  const open = (id: string) => navigate(chainUrl(chainId, { link: id }));
  const count = m.links.reduce((s, l) => s + l.subsegment_count, 0);
  const Row = ({ l, cls }: { l: ModelLink; cls: string }) => {
    const { roe, value } = earns(l.metrics, avg);
    return (
      <button className={cls} onClick={() => open(l.id)} title={l.description}>
        <span className="tn">{l.name}</span>
        <span className="tm">
          <span className="muted">
            {l.company_count} {"·"} {l.pool_usd > 0 ? usd(l.pool_usd) : "–"}
          </span>
          <span className="hm" style={{ background: heat(value), color: heatInk(value) }} title={roe ? "Median return on equity" : "Median operating margin"}>
            {value == null ? "n/a" : `${roe ? "ROE " : ""}${pct(value)}`}
          </span>
        </span>
      </button>
    );
  };
  return (
    <section className="band">
      <div className="head">
        <h1>The full {chainNoun(m.name)}</h1>
        <p>
          {m.links.length} segments with figures {"·"} {count} descriptive sub-segments {"·"} companies {"·"} revenue pool {"·"} median
          operating margin
        </p>
        <label className="tog">
          <input type="checkbox" checked={subs} onChange={(e) => setSubs(e.target.checked)} /> Show sub-segments
        </label>
      </div>
      <div className="tree">
        {ix.pillars.map((p) => (
          <div className="p" key={p.id}>
            <h3>
              <button className="l1" onClick={() => open(p.id)}>
                <i style={{ background: ix.color(p.id) }} />
                {p.name}
              </button>
            </h3>
            {ix.kids(p.id).map((s) => (
              <div key={s.id}>
                <Row l={s} cls="l2" />
                {ix.kids(s.id).map((f) => (
                  <div key={f.id}>
                    <Row l={f} cls="l3" />
                    {subs && <Subs items={f.subsegment_names} depth={4} />}
                  </div>
                ))}
              </div>
            ))}
          </div>
        ))}
      </div>
    </section>
  );
}

function Subs({ items, depth }: { items: SubName[]; depth: number }) {
  return (
    <>
      {items.map((s) => (
        <div key={s.name}>
          <div className={`l${depth}`}>{s.name}</div>
          {s.children.length > 0 && <Subs items={s.children} depth={depth + 1} />}
        </div>
      ))}
    </>
  );
}
