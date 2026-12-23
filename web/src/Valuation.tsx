// Valuation tab: quickval's FCFF DCF and Monte Carlo for one company, run by the backend through finkit; for a bank,
// an insurer or a property company, the value of its equity from the return on it (backend equity.py).
// Everything the person changes (price, overrides, industry, leases, distributions) lives in the URL.
import { useEffect, useMemo, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api, ApiError, onEquity, type DcfValuation, type EquityValuation, type McSpec, type ValInput, type Valuation as V, type ValuationRequest } from "./api";
import { showDate } from "./macro";
import { pct } from "./format";
import { STATIC_INDUSTRY, toInputs } from "./engine";
import { toEquityInputs } from "./equity";
import { impliedOne, type Implied } from "./scenario";
import { STATIC } from "./static";
import {
  addSaved,
  bridge,
  equityBridge,
  decodeOverrides,
  encodeOverrides,
  fromField,
  loadSaved,
  money,
  perShare,
  shareBelow,
  showInput,
  storeSaved,
  toField,
} from "./valuation";

const GROUPS = ["Growth", "Profitability", "Returns", "Reinvestment", "Cost of capital", "Cost of equity", "Taxes", "Other", "Equity bridge", "Base year"];
const OPEN = new Set(["Growth", "Profitability", "Returns", "Reinvestment", "Cost of capital", "Cost of equity"]);
const RUNS = 10_000;

export function decodeSpecs(s: string | null): Record<string, McSpec> {
  const out: Record<string, McSpec> = {};
  for (const part of (s ?? "").split(";")) {
    const [k, kind, ps] = part.split(":");
    const params = (ps ?? "").split("/").map(Number);
    if (k && kind && params.length && params.every(Number.isFinite)) out[k] = { kind, params };
  }
  return out;
}
export const encodeSpecs = (o: Record<string, McSpec>) =>
  Object.entries(o)
    .map(([k, s]) => `${k}:${s.kind}:${s.params.map((p) => Number(p.toPrecision(6))).join("/")}`)
    .join(";");

export default function Valuation({ ticker, close }: { ticker: string; close?: { price: number; day: string } | null }) {
  const [params, setParams] = useSearchParams();
  const typed = Number(params.get("price")) || null;
  // without a typed price, compare with the latest close
  const fromClose = !typed && close ? close : null;
  const price = typed ?? fromClose?.price ?? null;
  const overrides = useMemo(() => decodeOverrides(params.get("o")), [params]);
  const specs = useMemo(() => decodeSpecs(params.get("mc")), [params]);
  const industry = params.get("ind");
  const leases = params.get("leases") === "1";
  const jan = params.get("mkt") === "jan";

  const req: ValuationRequest = useMemo(
    () => ({
      price,
      industry,
      include_operating_leases: leases,
      overrides,
      monte_carlo: true,
      runs: RUNS,
      specs,
      ...(jan ? { market_inputs: "damodaran" as const } : {}),
    }),
    [price, industry, leases, overrides, specs, jan],
  );
  const key = JSON.stringify([ticker, req]);
  const [state, setState] = useState<{ key: string; data?: V; error?: ApiError | Error }>({ key: "" });
  const [last, setLast] = useState<V | null>(null);
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api.valuation(ticker, req).then(
        (data) => {
          if (!live) return;
          setState({ key, data });
          setLast(data);
        },
        (error: Error) => live && setState({ key, error }),
      );
    }, 150);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const set = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(changes)) {
      if (v == null || v === "") next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };
  const setOverride = (k: string, v: number | null) => {
    const o: Record<string, number | null> = { ...overrides, [k]: v };
    if (v == null) delete o[k];
    set({ o: encodeOverrides(o) });
  };

  const v = state.key === key ? state.data : last && last.ticker === ticker.toUpperCase() ? last : undefined;
  const err = state.key === key ? state.error : undefined;
  if (err && !v) return <Unavailable error={err} />;
  if (!v) return <div className="vgrid"><div className="panel z skeleton tall" /><div className="panel z skeleton tall" /></div>;
  const busy = state.key !== key;
  return (
    <div className={`vgrid${busy ? " busy" : ""}`}>
      <Story v={v} overrides={overrides} onOverride={setOverride} onIndustry={(i) => set({ ind: i === v.suggested_industry ? null : i })}
        onLeases={(on) => set({ leases: on ? "1" : null })} onReset={() => set({ o: null, ind: null, leases: null, mc: null, mkt: null })} />
      <div className="vres">
        {err && <p className="note warn">{err.message}</p>}
        <Headline v={v} price={price} close={fromClose} onPrice={(p) => set({ price: p ? String(p) : null })} />
        <MarketInputsBar v={v} onMode={(m) => set({ mkt: m === "damodaran" ? "jan" : null })} />
        <div className="vactions">
          <button className="chip jump" onClick={() => document.getElementById("story")?.scrollIntoView({ behavior: "smooth" })}>
            Change the inputs
          </button>
          <SaveButton v={v} />
        </div>
        {v.notes.length > 0 && (
          <ul className="vnotes">
            {v.notes.map((n) => (
              <li key={n}>{n}</li>
            ))}
          </ul>
        )}
        <PriceImplies v={v} />
        <Bridge v={v} />
        {onEquity(v) ? <EquityProjection v={v} /> : <Projection v={v} />}
        <div className="vrow">
          {v.monte_carlo && <Scenarios v={v} price={price} specs={specs} onSpecs={(s) => set({ mc: encodeSpecs(s) || null })} />}
          {v.monte_carlo && <Tornado v={v} />}
          <Sensitivity v={v} />
        </div>
        {!onEquity(v) && <CostOfCapital v={v} />}
        <p className="note">
          {onEquity(v)
            ? "Damodaran's excess return model: the equity today plus, for 10 years, what it earns above its cost, discounted at the cost of equity. The return moves to its long-run level, and after year 10 equals the cost of equity, so growth adds nothing more. What isn't kept to grow is paid out. "
            : "Damodaran-style FCFF DCF from QuickVal, through finkit: 10 explicit years, margin converging to its target, reinvestment from sales-to-capital, terminal return on capital equal to the terminal cost of capital. "}
          Base year {v.base_year} from SEC
          filings; industry data {v.damodaran.dataset}; market-wide inputs{" "}
          {v.market_inputs?.mode === "live" ? "from today's markets (see above)" : `from Damodaran (${v.damodaran.as_of})`}. Figures in millions of {v.currency} unless
          stated.{STATIC && " This snapshot runs the model in your browser; changing the industry needs the app's server."}
        </p>
      </div>
    </div>
  );
}

const longRun = (v: EquityValuation) => (v.method === "ffo" ? "Long-run FFO return on equity" : "Long-run return on equity");

/** The growth, or the margin, that would make this valuation equal the price, all other inputs as they are. */
function PriceImplies({ v }: { v: V }) {
  const read = useMemo(() => {
    if (!v.price || !v.result.valid) return null;
    const values = Object.fromEntries(v.inputs.map((i) => [i.key, i.value]));
    const inputs = onEquity(v) ? toEquityInputs(values) : toInputs(values);
    const cap = v.price * v.result.shares;
    return { growth: impliedOne("growth", inputs, cap), margin: impliedOne("margin", inputs, cap) };
  }, [v]);
  if (!read?.growth || !read.margin) return null;
  const own = onEquity(v);
  const h = own ? { labels: v.equity.history.labels, size: v.equity.history.equity, rate: v.equity.history.roe } : { labels: v.history.labels, size: v.history.revenue, rate: v.history.operating_margin };
  // between fiscal years only: the last twelve months overlap the latest one
  const years = h.size.flatMap((x, i) => {
    const y = own ? Number(/^FY(\d{4})/.exec(h.labels?.[i] ?? "")?.[1]) : v.history.years[i];
    return x != null && x > 0 && y && !h.labels?.[i]?.startsWith("LTM") ? [{ x, y }] : [];
  });
  const [first, last] = [years[0], years[years.length - 1]];
  const past = last && last.y > first.y ? (last.x / first.x) ** (1 / (last.y - first.y)) - 1 : null;
  const rates = h.rate.filter((x) => x != null) as number[];
  const cell = (label: string, i: Implied, model: string, then: string | null) => (
    <div>
      <dt>{label}</dt>
      <dd>{i.kind === "found" ? pct(i.level, 1) : i.kind === "above" ? `over ${pct(i.level)}` : `under ${pct(i.level)}`}</dd>
      <small>
        {model} {pct(i.model, 1)}
        {then}
      </small>
    </div>
  );
  return (
    <section className="panel">
      <h3>What the price implies</h3>
      <p className="sub">The one change to these inputs that would make the value equal {perShare(v.price, v.currency)}: either more or less growth, or another {own ? "return on equity" : "margin"}.</p>
      <dl className="vimp">
        {cell(`${own ? "Equity" : "Revenue"} growth a year, years 1-5`, read.growth, "Here:", past != null ? ` · FY${first.y}-FY${last.y}: ${pct(past, 1)}` : null)}
        {cell(own ? longRun(v) : "Long-run operating margin", read.margin, "Here:", rates.length ? ` · latest: ${pct(rates[rates.length - 1], 1)}` : null)}
      </dl>
    </section>
  );
}

/** Which market-wide inputs the valuation used: today's markets (FRED, Damodaran's monthly ERP) or his January data. */
function MarketInputsBar({ v, onMode }: { v: V; onMode: (m: "live" | "damodaran") => void }) {
  const m = v.market_inputs;
  if (!m) return null;
  const u = m.used;
  const bits = [
    u.risk_free && `10Y Treasury ${pct(u.risk_free.value, 2)} (${showDate(u.risk_free.date)})`,
    u.erp && `ERP ${pct(u.erp.value, 2)} (${showDate(u.erp.date)})`,
    u.default_spread && `${u.default_spread.bucket} spread ×${u.default_spread.scale?.toFixed(2)} since January`,
  ].filter(Boolean);
  return (
    <div className="mkt-in">
      <span>
        Market inputs:{" "}
        {m.mode === "live" ? (
          <>
            <b>today's markets</b> · {bits.join(" · ")}
          </>
        ) : (
          <b>Damodaran, {v.damodaran.dataset}</b>
        )}
      </span>
      {m.live_available && (
        <span className="seg2" role="group" aria-label="Market inputs">
          <button aria-pressed={m.requested === "live"} onClick={() => onMode("live")}>
            Live
          </button>
          <button aria-pressed={m.requested === "damodaran"} onClick={() => onMode("damodaran")}>
            {v.damodaran.dataset}
          </button>
        </span>
      )}
      <Link to={`/macro?focus=${m.mode === "live" ? "DGS10" : "ERP"}`}>Macro ›</Link>
    </div>
  );
}

function Unavailable({ error }: { error: Error }) {
  return (
    <div className="panel z">
      <h2>No valuation yet</h2>
      <p className="sub">{error.message}</p>
      {error instanceof ApiError && error.status === 409 && !STATIC && (
        <p className="note">
          A valuation needs the company's filed financials (<code>vce ingest TICKER</code>) and Damodaran's industry datasets (
          <code>vce damodaran</code>). Bundled sample values are never valued.
        </p>
      )}
    </div>
  );
}

// ---- the story: every input with its source

function Story(p: {
  v: V;
  overrides: Record<string, number>;
  onOverride: (k: string, v: number | null) => void;
  onIndustry: (i: string) => void;
  onLeases: (on: boolean) => void;
  onReset: () => void;
}) {
  const { v } = p;
  const uncertain = v.monte_carlo?.specs ?? {};
  return (
    <aside className="panel story" id="story" aria-label="Valuation inputs">
      <div className="shead">
        <h2>The story</h2>
        <button className="chip" onClick={p.onReset}>
          Reset to defaults
        </button>
      </div>
      <p className="sub">Every input starts from the 10-K or Damodaran's industry data and says where from. Type to override.</p>
      <label className="sfield">
        <span>Damodaran industry</span>
        <select value={v.industry} disabled={STATIC} title={STATIC ? STATIC_INDUSTRY : undefined} onChange={(e) => p.onIndustry(e.target.value)}>
          {v.industries.map((i) => (
            <option key={i} value={i}>
              {i}
              {i === v.suggested_industry ? ` (from ${v.suggested_from ?? "SIC code"})` : ""}
            </option>
          ))}
        </select>
      </label>
      {!onEquity(v) && (
        <label className="scheck">
          <input type="checkbox" checked={v.include_operating_leases} onChange={(e) => p.onLeases(e.target.checked)} />
          <span>Count operating leases as debt</span>
        </label>
      )}
      {GROUPS.map((g) => {
        const items = v.inputs.filter((i) => i.group === g);
        if (!items.length) return null;
        return (
          <details key={g} open={OPEN.has(g)} className="sgroup">
            <summary>{g}</summary>
            {items.map((i) => (
              <InputRow key={i.key} i={i} currency={v.currency} spec={uncertain[i.key]} onChange={(x) => p.onOverride(i.key, x)} />
            ))}
          </details>
        );
      })}
    </aside>
  );
}

function InputRow({ i, currency, spec, onChange }: { i: ValInput; currency: string; spec?: McSpec; onChange: (v: number | null) => void }) {
  const [text, setText] = useState(i.overridden ? toField(i.unit, i.value) : "");
  useEffect(() => setText(i.overridden ? toField(i.unit, i.value) : ""), [i.overridden, i.value, i.unit]);
  const commit = () => {
    const x = fromField(i.unit, text);
    if (x === undefined) return setText(i.overridden ? toField(i.unit, i.value) : "");
    if (x === null) return i.overridden && onChange(null);
    if (!i.overridden || Math.abs(x - (i.value ?? NaN)) > 1e-12) onChange(x);
  };
  const id = `in-${i.key}`;
  const suffix = i.unit === "pct" ? "%" : i.unit === "usd_m" ? "m" : i.unit === "shares_m" ? "m" : "";
  return (
    <div className={`irow${i.overridden ? " over" : ""}`}>
      <label htmlFor={id}>{i.label}</label>
      <span className="ibox">
        <input id={id} inputMode="decimal" value={text} placeholder={toField(i.unit, i.overridden ? i.default : i.value)}
          onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />
        {suffix && <i>{suffix}</i>}
      </span>
      <small>
        {i.overridden ? (
          <>
            Default {showInput(i.unit, i.default, currency)}{" "}
            <button className="lnk" onClick={() => onChange(null)}>
              reset
            </button>
          </>
        ) : (
          i.source
        )}
      </small>
      {spec && spec.kind !== "Fixed" && (
        <small className="spec">
          {spec.kind} {spec.params.map((x) => showInput(i.unit, x, currency)).join(" · ")}
        </small>
      )}
    </div>
  );
}

// ---- headline: value, price, range

function Headline(p: { v: V; price: number | null; close: { price: number; day: string } | null; onPrice: (p: number | null) => void }) {
  const { v, price, close, onPrice } = p;
  const r = v.result;
  const mc = v.monte_carlo;
  const typed = close ? null : price;
  const [text, setText] = useState(typed ? String(typed) : "");
  useEffect(() => setText(typed ? String(typed) : ""), [typed]);
  const p10 = mc?.percentiles["10"] ?? null;
  const p50 = mc?.percentiles["50"] ?? null;
  const p90 = mc?.percentiles["90"] ?? null;
  const lo = Math.min(p10 ?? Infinity, price ?? Infinity, r.value_per_share ?? Infinity) * 0.85;
  const hi = Math.max(p90 ?? -Infinity, price ?? -Infinity, r.value_per_share ?? -Infinity) * 1.1;
  const at = (x: number) => `${Math.max(0, Math.min(100, ((x - lo) / (hi - lo)) * 100))}%`;
  const commit = () => {
    const x = Number(text.replace(/[$,\s]/g, ""));
    onPrice(Number.isFinite(x) && x > 0 ? x : null);
  };
  return (
    <div className="vhead">
      <div className="vcard hero">
        <div>Intrinsic value per share</div>
        <div className="big">{r.valid ? perShare(r.value_per_share, v.currency) : "–"}</div>
        <div className="small">
          Equity value {money(r.equity_value, v.currency)} on {money(r.shares, "")} shares
        </div>
      </div>
      <div className="vcard">
        <label htmlFor="vprice">Market price{v.currency !== "USD" ? ` (${v.currency} per share)` : ""}</label>
        <input id="vprice" className="pricein" inputMode="decimal" placeholder={close ? `${close.price.toFixed(2)} (close ${close.day})` : "Type a price"} value={text} onChange={(e) => setText(e.target.value)}
          onBlur={commit} onKeyDown={(e) => e.key === "Enter" && commit()} />
        <div className={`gap${r.upside != null && r.upside < 0 ? " bad" : ""}`}>
          {r.upside == null ? "Type a price to compare" : r.upside >= 0 ? `${pct(r.upside)} above the price` : `${pct(-r.upside)} below the price`}
          {close && r.upside != null && <span className="muted"> · close on {close.day}; type to change</span>}
        </div>
      </div>
      <div className="vcard">
        <div className="lbl">Scenario range, P10 to P90</div>
        {mc && p10 != null && p90 != null ? (
          <>
            <div className="mid">
              {perShare(p10, v.currency)} to {perShare(p90, v.currency)}
            </div>
            <div className="rng" aria-hidden="true">
              <span className="rb" style={{ left: at(p10), width: `calc(${at(p90)} - ${at(p10)})` }} />
              {p50 != null && <span className="med" style={{ left: at(p50) }} />}
              {price != null && <span className="px" style={{ left: at(price) }} />}
            </div>
            <div className="small">
              Median {perShare(p50, v.currency)}
              {mc.p_above_price != null && ` · ${pct(mc.p_above_price)} of ${mc.runs.toLocaleString("en-US")} scenarios beat the price`}
            </div>
          </>
        ) : (
          <div className="small">No valid scenarios</div>
        )}
      </div>
    </div>
  );
}

// ---- charts

const split = ({ result: r }: DcfValuation) => {
  const tv = r.pv_terminal! / r.value_of_operations!;
  return tv >= 0.5 ? `${pct(tv)} of the value sits beyond year 10` : `${pct(1 - tv)} of the value comes from the next 10 years`;
};
const worth = ({ result: r, equity: e }: EquityValuation) =>
  Math.abs(r.equity_value! / e.book - 1) < 0.05
    ? "Worth about its equity, because it earns about what the equity costs"
    : `Worth ${(r.equity_value! / e.book).toFixed(2)}x its equity, because it earns ${r.equity_value! >= e.book ? "more" : "less"} than the equity costs`;

function Bridge({ v }: { v: V }) {
  const own = onEquity(v);
  const steps = own ? equityBridge(v) : bridge(v.result);
  if (!steps.length) return null;
  const max = Math.max(...steps.map((s) => Math.max(s.from, s.to)));
  const min = Math.min(0, ...steps.map((s) => Math.min(s.from, s.to)));
  const x = (n: number) => ((n - min) / (max - min)) * 100;
  return (
    <section className="panel">
      <h2>{own ? worth(v) : split(v)}</h2>
      <p className="sub">{own ? "From the equity today to its value" : "From operating cash flows to equity value"}, millions of {v.currency}</p>
      {steps.map((s) => (
        <div className={`wrow ${s.kind}`} key={s.label}>
          <span>{s.label}</span>
          <span className="wtrack">
            <i style={{ left: `${x(Math.min(s.from, s.to))}%`, width: `${Math.max(0.4, Math.abs(x(s.to) - x(s.from)))}%` }} />
          </span>
          <span className="num">{money(s.value, v.currency)}</span>
        </div>
      ))}
      <p className="note">
        Equity value ÷ {money(v.result.shares, "")} shares = <b>{perShare(v.result.value_per_share, v.currency)}</b> per share
      </p>
    </section>
  );
}

function Projection({ v }: { v: DcfValuation }) {
  const p = v.projection;
  const rev = p.revenue.map((x) => x ?? 0);
  const top = Math.max(...rev, ...v.history.revenue.map((x) => x ?? 0)) || 1;
  const growth = rev[9] / (v.inputs.find((i) => i.key === "revenue")?.value || rev[0]);
  return (
    <section className="panel">
      <h2>
        Revenue grows {growth >= 1 ? `${growth.toFixed(1)}x` : `to ${pct(growth)}`} in 10 years as margin moves to {pct(p.margin[9], 1)}
      </h2>
      <p className="sub">Revenue (pale bars) and free cash flow to the firm (dark), millions of {v.currency}; past years from 10-Ks (LTM adds the latest 10-Q)</p>
      <div className="pchart">
        {v.history.years.map((y, i) => (
          <div className="pcol past" key={`h${i}`} title={v.history.labels?.[i] ?? `FY${y}`}>
            <span className="pv">{money(v.history.revenue[i], "")}</span>
            <span className="pbar" style={{ height: `${((v.history.revenue[i] ?? 0) / top) * 100}%` }}>
              <span className="pf" style={{ height: `${Math.max(0, ((v.history.fcff[i] ?? 0) / (v.history.revenue[i] || 1)) * 100)}%` }} />
            </span>
            <span className="py">{v.history.labels?.[i]?.startsWith("LTM") ? "LTM" : `FY${String(y).slice(2)}`}</span>
          </div>
        ))}
        {rev.map((r, i) => (
          <div className="pcol" key={i}>
            <span className="pv">{money(r, "")}</span>
            <span className="pbar" style={{ height: `${(r / top) * 100}%` }}>
              <span className="pf" style={{ height: `${Math.max(0, ((p.fcff[i] ?? 0) / (r || 1)) * 100)}%` }} />
            </span>
            <span className="py">
              Y{i + 1}
              <br />
              {pct(p.margin[i])}
            </span>
          </div>
        ))}
      </div>
      <Yearly
        years={p.years}
        rows={[
          ["Revenue growth", p.growth, "pct"],
          ["Revenue", p.revenue, "m"],
          ["Operating margin", p.margin, "pct"],
          ["EBIT", p.ebit, "m"],
          ["Tax rate", p.tax_rate, "pct"],
          ["NOPAT", p.nopat, "m"],
          ["Reinvestment", p.reinvestment, "m"],
          ["FCFF", p.fcff, "m"],
          ["Cost of capital", p.wacc, "pct"],
          ["PV of FCFF", p.pv_fcff, "m"],
        ]}
      />
    </section>
  );
}

function Yearly({ years, rows }: { years: (number | null)[]; rows: [string, (number | null)[], "pct" | "m"][] }) {
  return (
    <details className="ptable">
      <summary>Year-by-year table</summary>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th scope="col" />
              {years.map((y) => (
                <th scope="col" key={y}>
                  Y{y}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, row, u]) => (
              <tr key={label}>
                <th scope="row">{label}</th>
                {row.map((x, i) => (
                  <td key={i}>{u === "pct" ? pct(x, 1) : Math.round(x ?? 0).toLocaleString("en-US")}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Equity and the income it earns, past years and the model's ten. */
function EquityProjection({ v }: { v: EquityValuation }) {
  const { projection: p, history: h } = v.equity;
  const ffo = v.method === "ffo";
  const top = Math.max(...p.opening.map((x) => x ?? 0), ...h.equity.map((x) => x ?? 0)) || 1;
  const col = (key: string, equity: number | null, income: number | null, title: string, foot: string, under: string, past: boolean) => (
    <div className={`pcol${past ? " past" : ""}`} key={key} title={title}>
      <span className="pv">{money(equity, "")}</span>
      <span className="pbar" style={{ height: `${(Math.max(0, equity ?? 0) / top) * 100}%` }}>
        <span className="pf" style={{ height: `${Math.min(100, Math.max(0, ((income ?? 0) / (equity || 1)) * 100))}%` }} />
      </span>
      <span className="py">
        {foot}
        <br />
        {under}
      </span>
    </div>
  );
  return (
    <section className="panel">
      <h2>
        {ffo ? "FFO return on equity" : "Return on equity"} goes from {pct(p.roe[0], 1)} next year to {pct(p.roe[9], 1)} in year 10, against a cost of {pct(p.cost[9], 1)}
      </h2>
      <p className="sub">
        {ffo ? "Equity before property depreciation (pale bars) and FFO (dark)" : "Common equity (pale bars) and net income to common shareholders (dark)"}, millions of {v.currency}; the return on
        equity is below each year. Past years from the filings
      </p>
      <div className="pchart">
        {h.labels.map((l, i) => col(`h${i}`, h.equity[i], h.income[i], l, l.startsWith("LTM") ? "LTM" : l.replace(/^FY\d\d/, "FY"), pct(h.roe[i]), true))}
        {p.years.map((y, i) => col(`p${y}`, p.opening[i], p.income[i], `Year ${y}`, `Y${y}`, pct(p.roe[i]), false))}
      </div>
      <Yearly
        years={p.years}
        rows={[
          ["Growth of equity", p.growth, "pct"],
          ["Equity at the start", p.opening, "m"],
          [ffo ? "FFO return on equity" : "Return on equity", p.roe, "pct"],
          [ffo ? "FFO" : "Net income to common", p.income, "m"],
          ["Paid out (new shares if negative)", p.paid_out, "m"],
          ["Cost of equity", p.cost, "pct"],
          ["Return above its cost", p.excess, "m"],
          ["Present value of that", p.pv_excess, "m"],
        ]}
      />
    </section>
  );
}

function Scenarios({ v, price, specs, onSpecs }: { v: V; price: number | null; specs: Record<string, McSpec>; onSpecs: (s: Record<string, McSpec>) => void }) {
  const mc = v.monte_carlo!;
  const h = mc.histogram;
  const max = Math.max(...h.counts, 1);
  const label = (k: string) => v.inputs.find((i) => i.key === k)?.label ?? k;
  const unit = (k: string) => v.inputs.find((i) => i.key === k)?.unit ?? "x";
  return (
    <section className="panel">
      <h3>{mc.runs.toLocaleString("en-US")} scenarios</h3>
      <p className="sub">Value per share{price != null ? `; pale bars are above your price (${pct(1 - shareBelow(h, price))})` : ""}</p>
      <div className="hist" aria-hidden="true">
        {h.counts.map((c, i) => (
          <i key={i} className={price != null && h.edges[i] >= price ? "above" : ""} style={{ height: `${Math.max(1, (c / max) * 100)}%` }} />
        ))}
      </div>
      <div className="haxis">
        <span>{perShare(h.edges[0], v.currency)}</span>
        <span>{perShare(h.edges[h.edges.length - 1], v.currency)}</span>
      </div>
      <details className="specs">
        <summary>Change what is uncertain</summary>
        {Object.entries(mc.specs).map(([k, s]) => (
          <SpecRow key={k} label={label(k)} unit={unit(k)} spec={specs[k] ?? s} kinds={mc.kinds}
            onChange={(ns) => onSpecs({ ...specs, [k]: ns })} />
        ))}
        {Object.keys(specs).length > 0 && (
          <button className="chip" onClick={() => onSpecs({})}>
            Back to the default spreads
          </button>
        )}
      </details>
    </section>
  );
}

function SpecRow(p: { label: string; unit: ValInput["unit"]; spec: McSpec; kinds: Record<string, string[]>; onChange: (s: McSpec) => void }) {
  const names = p.kinds[p.spec.kind] ?? [];
  return (
    <div className="specrow">
      <span>{p.label}</span>
      <select aria-label={`${p.label} distribution`} value={p.spec.kind}
        onChange={(e) => {
          const kind = e.target.value;
          const base = p.spec.kind === "Triangular" ? p.spec.params[1] : p.spec.params[0];
          const d = Math.abs(base) * 0.15 || 0.01;
          const params = kind === "Fixed" ? [base] : kind === "Triangular" ? [base - d, base, base + d] : kind === "Uniform" ? [base - d, base + d] : [base, d];
          p.onChange({ kind, params });
        }}>
        {Object.keys(p.kinds).map((k) => (
          <option key={k}>{k}</option>
        ))}
      </select>
      <span className="sparams">
        {names.map((n, i) => (
          <label key={n}>
            <span>{n}</span>
            <input inputMode="decimal" defaultValue={toField(p.unit, p.spec.params[i])} key={`${p.spec.kind}${p.spec.params[i]}`}
              onBlur={(e) => {
                const x = fromField(p.unit, e.target.value);
                if (x == null) return;
                const params = [...p.spec.params];
                params[i] = x;
                p.onChange({ kind: p.spec.kind, params });
              }} />
          </label>
        ))}
      </span>
    </div>
  );
}

function Tornado({ v }: { v: V }) {
  const rows = v.monte_carlo!.tornado;
  if (!rows.length) return null;
  const all = rows.flatMap((r) => [r.low_value, r.high_value]);
  const lo = Math.min(...all);
  const hi = Math.max(...all);
  const x = (n: number) => ((n - lo) / (hi - lo || 1)) * 100;
  const label = (k: string) => v.inputs.find((i) => i.key === k)?.label ?? k;
  return (
    <section className="panel">
      <h3>{label(rows[0].input)} moves value most</h3>
      <p className="sub">Each uncertain input at its P10 and P90, the others at the base case</p>
      {rows.map((r) => (
        <div className="trow" key={r.input}>
          <span>{label(r.input)}</span>
          <span className="ttrack">
            <i style={{ left: `${x(Math.min(r.low_value, r.high_value))}%`, width: `${Math.max(1, Math.abs(x(r.high_value) - x(r.low_value)))}%` }} />
            {v.result.value_per_share != null && <b style={{ left: `${x(v.result.value_per_share)}%` }} />}
          </span>
          <span className="tval">
            {perShare(Math.min(r.low_value, r.high_value), v.currency)} – {perShare(Math.max(r.low_value, r.high_value), v.currency)}
          </span>
        </div>
      ))}
    </section>
  );
}

function Sensitivity({ v }: { v: V }) {
  const s = onEquity(v)
    ? v.equity.sensitivity && { side: v.equity.sensitivity.cost, top: v.equity.sensitivity.roe, values: v.equity.sensitivity.values }
    : v.sensitivity && { side: v.sensitivity.wacc, top: v.sensitivity.growth, values: v.sensitivity.values };
  if (!s) return null;
  return (
    <section className="panel">
      <h3>{onEquity(v) ? "Cost of equity against long-run return" : "Cost of capital against terminal growth"}</h3>
      <p className="sub">Value per share; both costs of {onEquity(v) ? "equity" : "capital"} move together</p>
      <div className="scroll">
        <table className="sens">
          <thead>
            <tr>
              <th scope="col">{onEquity(v) ? "Cost \\ return" : "WACC"}</th>
              {s.top.map((g) => (
                <th scope="col" key={g}>
                  {pct(g, 1)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {s.side.map((w, i) => (
              <tr key={w}>
                <th scope="row">{pct(w, 1)}</th>
                {s.values[i].map((x, j) => (
                  <td key={j} className={i === 2 && j === 2 ? "base" : ""}>
                    {x == null ? "–" : Math.round(x).toLocaleString("en-US")}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function CostOfCapital({ v }: { v: DcfValuation }) {
  const c = v.cost_of_capital;
  const rows: [string, string, string][] = [
    ["Debt / equity", pct(c.debt_to_equity, 1), c.equity_basis === "market" ? "Debt ÷ market value of equity (price × shares)" : "Debt ÷ book equity (no price typed)"],
    ["Levered beta", c.levered_beta.toFixed(2), "Unlevered beta × (1 + (1 − marginal tax) × D/E)"],
    ["Cost of equity", pct(c.cost_of_equity, 2), "Risk-free + levered beta × equity risk premium"],
    ["Pre-tax cost of debt", pct(c.pre_tax_cost_of_debt, 2), "Risk-free + default spread from the synthetic rating"],
    ["After-tax cost of debt", pct(c.after_tax_cost_of_debt, 2), "Pre-tax cost of debt × (1 − marginal tax)"],
    ["Weight of equity", pct(c.equity_weight, 1), "Equity ÷ (equity + debt)"],
    ["Cost of capital", pct(c.wacc, 2), "Weighted average of the two"],
  ];
  return (
    <details className="panel coc">
      <summary>How the cost of capital is built ({pct(c.wacc, 2)})</summary>
      <div className="scroll">
        <table>
          <tbody>
            {rows.map(([a, b, h]) => (
              <tr key={a}>
                <th scope="row">{a}</th>
                <td className="num">{b}</td>
                <td className="muted">{h}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Save the current valuation (its URL) in this browser. */
export function SaveButton({ v }: { v: V | null }) {
  const [done, setDone] = useState(false);
  const loc = useLocation();
  if (!v || !v.result.valid || v.result.value_per_share == null) return null;
  return (
    <button className="chip save" onClick={() => {
      storeSaved(addSaved(loadSaved(), {
        ticker: v.ticker, name: v.name, value: v.result.value_per_share!, price: v.price, currency: v.currency,
        url: loc.pathname + loc.search, saved: new Date().toISOString(),
      }));
      setDone(true);
    }}>
      {done ? "Saved" : "Save this valuation"}
    </button>
  );
}
