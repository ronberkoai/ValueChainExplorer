// Scenarios: a segment, or every segment of a chain, valued under a shift in rates, growth, margins and so on, and the
// growth that today's prices already assume.
//   /scenarios?in=<segment or chain id>&s=<rates:1,margin:-2>&from=model&core=1&level=2
// Without `s` the page opens on rates up one point; `s=base` is no change. Everything is in the URL, so a link shares it.
import { useDeferredValue, useMemo, useState } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { api } from "./api";
import { LEVEL_NAMES, pct } from "./format";
import { showDate } from "./macro";
import {
  Book, companyOverrides, decodeScenario, describe, encodeScenario, impliedBy, isBase, membersOf, PRESETS, REASONS, rowsOf, scenarioCsv, SHIFTS,
  showShift, speaking, total, valueParts, type Implied, type Left, type Members, type Row, type Rules, type Scenario, type ScenarioTable, type SkipReason, type Split, type Start,
} from "./scenario";
import type { Screen, ScreenLink } from "./screen";
import { useScreen } from "./Screener";
import { chainUrl, usePageLabel, useShell } from "./shell";
import { STATIC } from "./static";
import { useData } from "./useData";
import { addSaved, encodeOverrides, loadSaved, money, storeSaved } from "./valuation";

const DEFAULT = PRESETS[0].s;
const books = new WeakMap<ScenarioTable, Book>();
const bookOf = (t: ScenarioTable) => {
  let b = books.get(t);
  if (!b) books.set(t, (b = new Book(t)));
  return b;
};
const signed = (v: number | null | undefined, d = 0) => (v == null ? "–" : (v > 0 && pct(v, d) !== pct(0, d) ? "+" : "") + pct(v, d));
const tone = (v: number | null | undefined) => (v != null && v < 0 && !/^0/.test(pct(v)) ? "bad" : "");

export default function Scenarios() {
  const { screen, error } = useScreen();
  const table = useData("scenarios", api.scenarios);
  const chains = useData("chains", api.chains);
  usePageLabel("Scenarios");
  const err = error || table.error || chains.error;
  if (err)
    return (
      <section className="band">
        <div className="panel error">
          <h2>Scenarios are not available</h2>
          <p className="sub">{err}</p>
        </div>
      </section>
    );
  if (!screen || !table.data || !chains.data) return (
    <section className="band">
      <p className="sub">Preparing every company's inputs. The first time takes about ten seconds.</p>
      <div className="panel z skeleton tall" />
    </section>
  );
  return <Page screen={screen} book={bookOf(table.data)} chains={chains.data} />;
}

function Page({ screen, book, chains }: { screen: Screen; book: Book; chains: { id: string; name: string }[] }) {
  const [params, setParams] = useSearchParams();
  const { rules } = useShell();
  const where = params.get("in") ?? "";
  const segment = screen.links.get(where) ?? null;
  const chain = segment?.chain ?? (chains.some((c) => c.id === where) ? where : (chains[0]?.id ?? "market"));
  const sParam = params.get("s");
  const scenario = useMemo(() => (sParam == null ? DEFAULT : decodeScenario(sParam)), [sParam]);
  const from: Start = params.get("from") === "model" ? "model" : "price";
  const core = params.get("core") === "1";
  const split: Split = params.get("split") === "revenue" ? "revenue" : "profit";
  const set = (patch: Record<string, string | null>) =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        for (const [k, v] of Object.entries(patch)) if (v) next.set(k, v);
          else next.delete(k);
        return next;
      },
      { replace: !("in" in patch) },
    );
  const setScenario = (s: Scenario) => set({ s: isBase(s) ? "base" : encodeScenario(s) });
  usePageLabel(segment ? `Scenarios: ${segment.name}` : "Scenarios");
  // the sliders move at once; the figures follow
  const shown = useDeferredValue(scenario);
  const t = book.table;
  const levels = [...new Set(screen.table.links.filter((l) => l.chain === chain).map((l) => l.level))].sort();
  const level = levels.includes(Number(params.get("level"))) ? Number(params.get("level")) : (levels[1] ?? levels[0]);
  const coreRules = core ? rules : null;
  return (
    <section className="band sn">
      <div className="head">
        <h1>Scenarios</h1>
        <p>What a change in rates, growth or margins would do to the value of a segment, and the growth its prices assume today</p>
      </div>
      <div className="sn-pick">
        <label className="sfield">
          <span>Chain</span>
          <select value={chain} onChange={(e) => set({ in: e.target.value, level: null })}>
            {chains.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="sfield">
          <span>Segment</span>
          <select value={segment?.id ?? ""} onChange={(e) => set({ in: e.target.value || chain })}>
            <option value="">All segments, ranked</option>
            <Options links={screen.table.links.filter((l) => l.chain === chain)} />
          </select>
        </label>
        <div>
          <span className="sn-l">Start from</span>
          <div className="seg" role="group" aria-label="Start from">
            <button aria-pressed={from === "price"} title="Each company's growth is first set so that it is worth exactly its market cap" onClick={() => set({ from: null })}>
              Today's prices
            </button>
            <button aria-pressed={from === "model"} title="The default inputs of each company's Valuation tab" onClick={() => set({ from: "model" })}>
              Model defaults
            </button>
          </div>
        </div>
        <div>
          <span className="sn-l">Companies</span>
          <div className="seg" role="group" aria-label="Companies">
            <button aria-pressed={!core} title="Every company, by the part of it that is in the segment" onClick={() => set({ core: null })}>
              All
            </button>
            <button aria-pressed={core} title={`At least ${pct(rules.pure)} of its revenue is in the segment, or it has at least ${pct(rules.sig)} of the segment's revenue`} onClick={() => set({ core: "1" })}>
              Core only
            </button>
          </div>
        </div>
        <div>
          <span className="sn-l">Split companies by</span>
          <div className="seg" role="group" aria-label="Split companies by">
            <button aria-pressed={split === "profit"} title="A company in several segments is split by the profit it reports for them. Where it reports none that fits, or makes a loss there, by revenue" onClick={() => set({ split: null })}>
              Profit
            </button>
            <button aria-pressed={split === "revenue"} title="A company in several segments is split by its revenue in them" onClick={() => set({ split: "revenue" })}>
              Revenue
            </button>
          </div>
        </div>
      </div>
      <div className="chips" role="group" aria-label="Ready-made scenarios">
        {PRESETS.map((p) => (
          <button key={p.id} className="chip" title={p.about} aria-pressed={encodeScenario(p.s) === encodeScenario(scenario)} onClick={() => setScenario(p.s)}>
            {p.label}
          </button>
        ))}
      </div>
      <div className="vgrid">
        <Controls s={scenario} t={t} onChange={setScenario} />
        <div className="vres">
          {segment ? (
            <Segment key={segment.id} link={segment} screen={screen} book={book} s={shown} from={from} rules={coreRules} split={split} onScenario={setScenario} />
          ) : (
            <Ranking screen={screen} book={book} chain={chain} level={level} levels={levels} s={shown} from={from} rules={coreRules} split={split}
              onLevel={(lv) => set({ level: String(lv) })} href={(id) => { const q = new URLSearchParams(params); q.set("in", id); return `/scenarios?${q}`; }} />
          )}
          <Method t={t} from={from} />
        </div>
      </div>
    </section>
  );
}

/** The chain's segments as a tree of options, indented by level. */
function Options({ links }: { links: ScreenLink[] }) {
  const under = (parent: string | null): ScreenLink[] => links.filter((l) => l.parent === parent).flatMap((l) => [l, ...under(l.id)]);
  return under(null).map((l) => (
    <option key={l.id} value={l.id}>
      {"\u2003".repeat(l.level - 1)}
      {l.name}
    </option>
  ));
}

function Controls({ s, t, onChange }: { s: Scenario; t: ScenarioTable; onChange: (s: Scenario) => void }) {
  const now: Partial<Record<string, number | null>> = { rates: t.market.risk_free.value, erp: t.market.erp.value };
  return (
    <aside className="panel story" id="story" aria-label="Scenario">
      <div className="shead">
        <h2>The scenario</h2>
        <button className="chip" disabled={isBase(s)} onClick={() => onChange({})}>
          Clear
        </button>
      </div>
      <p className="sub">Applied to every company, on top of its own figures.</p>
      {SHIFTS.map((d, i) => {
        const v = s[d.key] ?? 0;
        const at = now[d.key];
        return (
          <div key={d.key}>
            {d.group !== SHIFTS[i - 1]?.group && <h3 className="sn-g">{d.group}</h3>}
            <label className={`sn-s${v ? " on" : ""}`}>
              <span>{d.label}</span>
              <b className="num">{v ? showShift(d, v) : "no change"}</b>
              <input type="range" min={d.min} max={d.max} step={d.step} value={v} aria-valuetext={v ? showShift(d, v) : "no change"}
                onChange={(e) => onChange({ ...s, [d.key]: Math.abs(Number(e.target.value)) < d.step / 2 ? undefined : Number(Number(e.target.value).toFixed(6)) })} />
              <small>
                {d.about}
                {at != null && `. ${pct(at, 2)} now${v ? `, ${pct(at + v, 2)} in the scenario` : ""}`}
              </small>
            </label>
            {d.key === "rates" && !!s.rates && (
              <label className="scheck sn-f">
                <input type="checkbox" checked={!!s.follow} onChange={(e) => onChange({ ...s, follow: e.target.checked || undefined })} />
                <span title="Off: a rise is in real rates, so growth after year 10 stays where it is. A fall always lowers it, because long-run growth can't exceed the risk-free rate.">
                  Long-run growth moves with rates (inflation)
                </span>
              </label>
            )}
          </div>
        );
      })}
    </aside>
  );
}

/** A company's or segment's implied figure in a table that mixes growth with the return on equity of financials. */
const mixed = (i: Implied | null) => (i?.of === "roe" ? `${level(i)} ROE` : level(i));
const mixedModel = (i: Implied | null) => pct(i?.model) + (i?.of === "roe" ? " ROE" : "");

/** Growth or margin in words when a shift explains the price, else why none does. */
function level(i: Implied | null, d = 0): string {
  if (!i) return "–";
  return i.kind === "found" ? pct(i.level, d) : i.kind === "above" ? `over ${pct(i.level)}` : `under ${pct(i.level)}`;
}

function Segment(p: { link: ScreenLink; screen: Screen; book: Book; s: Scenario; from: Start; rules: Rules | null; split: Split; onScenario: (s: Scenario) => void }) {
  const { link, screen, book, s, from, rules, split } = p;
  const m = useMemo(() => membersOf(book, screen, link.id, from, rules, split), [book, screen, link.id, from, rules, split]);
  const base = useMemo(() => valueParts(m.parts, {}, from), [m, from]);
  const now = useMemo(() => valueParts(m.parts, s, from), [m, s, from]);
  // what the price implies is always measured from the model's defaults
  const read = useMemo(() => {
    const parts = speaking(valueParts(m.parts, {}, "model"));
    return { growth: impliedBy("growth", parts), margin: impliedBy("margin", parts), n: parts.length };
  }, [m]);
  // a segment of banks, insurers or property companies only: its price speaks of the return on equity first
  const own = read.margin?.of === "roe";
  const [lead, other] = own ? [read.margin, read.growth] : [read.growth, read.margin];
  const then = useMemo(
    () => (isBase(s) ? null : impliedBy(own ? "margin" : "growth", speaking(valueParts(m.parts, own ? { ...s, margin: 0, tax: 0 } : { ...s, growth1: 0, growth: 0 }, "model")))),
    [m, s, own],
  );
  const rows = useMemo(() => rowsOf(screen, base, now), [screen, base, now]);
  if (!m.parts.length)
    return (
      <div className="panel z">
        <h2>{link.name} can't be valued</h2>
        <p className="sub">
          <LeftOut m={m} />
        </p>
        <Link to={chainUrl(link.chain, { link: link.id })}>Open the segment</Link>
      </div>
    );
  const a = total(base);
  const b = total(now);
  const change = a.value > 0 ? b.value / a.value - 1 : null;
  const none = isBase(s);
  return (
    <>
      <div className="vhead">
        <div className="vcard hero">
          <div>{none ? (from === "price" ? "Market value today" : "Value at the model's defaults") : `Value: ${describe(s)}`}</div>
          <div className="big">{money(b.value)}</div>
          <div className="small">
            {none ? `${m.parts.length} companies` : `${signed(change, 1)} from ${money(a.value)} ${from === "price" ? "at today's prices" : "at the model's defaults"}`}
          </div>
        </div>
        <div className="vcard">
          <div>{own ? "Return on equity" : "Growth"} today's prices imply</div>
          <div className="mid big2">{level(lead, 1)}</div>
          <div className="small">
            {own
              ? `${lead?.kind === "found" ? "in the long run" : "no return alone explains the price"}, after tax${read.n < m.parts.length ? `, for the ${read.n} of ${m.parts.length} companies valued on it` : ""}`
              : lead?.kind === "found"
                ? "revenue growth a year for five years"
                : "a year: growth alone can't explain the price"}
            , against {pct(lead?.model, 1)} in the model.
            {then && then.kind === "found" && lead?.kind === "found" && Math.abs(then.level - lead.level) > 5e-4 && ` In this scenario the same prices would need ${pct(then.level, 1)}.`}
          </div>
        </div>
        <div className="vcard">
          <div>{from === "price" ? `Or the ${own ? "growth" : "margin"} they imply` : "Value against market value"}</div>
          {from === "price" ? (
            <>
              <div className="mid big2">{level(other, 1)}</div>
              <div className="small">
                {own ? "growth of equity a year for five years at the model's return" : "long-run operating margin at the model's growth"}, against {pct(other?.model, 1)} in the model
              </div>
            </>
          ) : (
            <>
              <div className={`mid big2 ${tone(b.gap)}`}>{signed(b.gap)}</div>
              <div className="small">
                Market value {money(b.cap)}.{b.median != null && ` The median company is ${signed(b.median)}.`} A few companies can dominate the total.
              </div>
            </>
          )}
        </div>
      </div>
      {!own && read.growth && read.growth.kind !== "found" && (
        <p className="note warn">
          {read.growth.kind === "above"
            ? "Even very fast growth does not explain these prices. At the model's margins and capital needs, growing adds little or no value here, which is common for regulated, property and other asset-heavy businesses. Read the scenario's effect, not the level."
            : "These prices are below what the model gives even with falling revenue. Its default margins or latest growth are probably too high for this segment, for example near a cyclical peak."}
        </p>
      )}
      <div className="vactions">
        <button className="chip jump" onClick={() => document.getElementById("story")?.scrollIntoView({ behavior: "smooth" })}>
          Change the scenario
        </button>
        <Share name={`${link.name}: ${describe(s)}`} value={b.value} cap={b.cap} />
        <Link className="chip" to={chainUrl(link.chain, { link: link.id })}>
          Open the segment
        </Link>
      </div>
      <p className="note sn-cov">
        <LeftOut m={m} />
      </p>
      <SideBySide m={m} base={a.value} s={s} from={from} onScenario={p.onScenario} />
      <Grid m={m} base={a.value} s={s} from={from} />
      <Companies rows={rows} m={m} s={s} from={from} book={book} segment={link.name} />
    </>
  );
}

/** How much of the segment the figures cover, and who is missing for which reason. */
function LeftOut({ m }: { m: Members }) {
  const by = new Map<SkipReason, Left[]>();
  for (const l of m.left) by.set(l.reason, [...(by.get(l.reason) ?? []), l]);
  const cap = m.parts.reduce((t, x) => t + x.weight * x.c.cap, 0);
  const missing = m.left.reduce((t, x) => t + (x.weight * (x.cap ?? 0)) / 1e6, 0);
  const n = m.parts.length + m.left.length;
  if (!n) return <>No listed company is in this segment under these rules.</>;
  if (!m.left.length) return <>All {n} companies are included, each by the part of it in this segment.</>;
  return (
    <>
      {m.parts.length} of {n} companies are included ({pct(cap / (cap + missing || 1))} of the market value), each by the part of it in this segment. Left out:{" "}
      {[...by].map(([r, ls], i) => (
        <span key={r} title={ls.map((l) => l.name).join(", ")}>
          {i > 0 && "; "}
          {ls.length} ({REASONS[r]}
          {ls.length <= 3 && `: ${ls.map((l) => l.ticker).join(", ")}`})
        </span>
      ))}
      .
    </>
  );
}

function Share({ name, value, cap }: { name: string; value: number; cap: number }) {
  const loc = useLocation();
  const key = loc.pathname + loc.search;
  const [done, setDone] = useState<{ copied?: string; saved?: string }>({});
  return (
    <>
      {!STATIC && ( // a shared snapshot runs in a frame, whose own address opens nothing
        <button className="chip" onClick={() => navigator.clipboard?.writeText(window.location.href).then(() => setDone((d) => ({ ...d, copied: key })), () => undefined)}>
          {done.copied === key ? "Link copied" : "Copy link"}
        </button>
      )}
      <button className="chip" onClick={() => {
        storeSaved(addSaved(loadSaved(), { kind: "segment", ticker: "", name, value, price: cap, currency: "USD", url: key, saved: new Date().toISOString() }));
        setDone((d) => ({ ...d, saved: key }));
      }}>
        {done.saved === key ? "Saved" : "Save"}
      </button>
    </>
  );
}

/** A change drawn from zero: losses to the left in red, gains to the right in teal. */
function Bar({ v, max }: { v: number | null; max: number }) {
  const w = v == null ? 0 : Math.min(50, (Math.abs(v) / (max || 1)) * 50);
  return (
    <span className="sn-b" aria-hidden="true">
      <i className={v != null && v < 0 ? "n" : ""} style={v != null && v < 0 ? { right: "50%", width: `${w}%` } : { left: "50%", width: `${w}%` }} />
    </span>
  );
}

/** Every ready-made scenario on this segment, next to the one on screen. */
function SideBySide({ m, base, s, from, onScenario }: { m: Members; base: number; s: Scenario; from: Start; onScenario: (s: Scenario) => void }) {
  const all = useMemo(() => PRESETS.map((x) => ({ ...x, v: base > 0 ? total(valueParts(m.parts, x.s, from)).value / base - 1 : null })), [m, base, from]);
  const here = encodeScenario(s);
  const max = Math.max(...all.map((x) => Math.abs(x.v ?? 0)));
  return (
    <section className="panel">
      <h3>Scenarios side by side</h3>
      <p className="sub">Change in the segment's value; pick one to open it</p>
      {all.map((x) => (
        <button key={x.id} className="sn-r" title={x.about} aria-pressed={encodeScenario(x.s) === here} onClick={() => onScenario(x.s)}>
          <span>{x.label}</span>
          <Bar v={x.v} max={max} />
          <b className={`num ${tone(x.v)}`}>{signed(x.v)}</b>
        </button>
      ))}
    </section>
  );
}

const RATES = [-0.01, 0, 0.01, 0.02, 0.03];
const GROWTH = [-0.04, -0.02, 0, 0.02, 0.04];
/** Rates against growth, everything else in the scenario held. */
function Grid({ m, base, s, from }: { m: Members; base: number; s: Scenario; from: Start }) {
  const cells = useMemo(
    () => RATES.map((r) => GROWTH.map((g) => (base > 0 ? total(valueParts(m.parts, { ...s, rates: r, growth1: g, growth: g }, from)).value / base - 1 : null))),
    [m, base, s, from],
  );
  const pts = (x: number) => (x ? `${x > 0 ? "+" : "−"}${Math.abs(x * 100)}` : "0");
  const other = describe({ ...s, rates: 0, growth1: 0, growth: 0, follow: undefined });
  return (
    <section className="panel">
      <h3>Rates against growth</h3>
      <p className="sub">
        Change in value as rates (down) and growth in years 1-5 (across) move, in points{other !== "No change" && `, with ${other}`}
      </p>
      <div className="scroll">
        <table className="sens">
          <thead>
            <tr>
              <th scope="col">Rates \ growth</th>
              {GROWTH.map((g) => (
                <th scope="col" key={g}>
                  {pts(g)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {RATES.map((r, i) => (
              <tr key={r}>
                <th scope="row">{pts(r)}</th>
                {cells[i].map((x, j) => (
                  <td key={j} className={r === (s.rates ?? 0) && GROWTH[j] === (s.growth ?? 0) && (s.growth1 ?? 0) === (s.growth ?? 0) ? "base" : tone(x)}>
                    {signed(x)}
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

type SortKey = "name" | "cap" | "value" | "change" | "gap" | "implied" | "model";
const rank = (i: Implied | null) => (!i ? null : i.level);
const pick: Record<SortKey, (r: Row) => number | string | null> = {
  name: (r) => r.name, cap: (r) => r.cap * r.weight, value: (r) => r.value * r.weight, change: (r) => r.change, gap: (r) => r.gap,
  implied: (r) => rank(r.implied), model: (r) => r.implied?.model ?? null,
};

function useSort<K extends string>(first: K, desc = true) {
  const [sort, setSort] = useState<{ key: K; desc: boolean }>({ key: first, desc });
  const th = (key: K, label: string, title: string) => (
    <th scope="col" key={key} aria-sort={sort.key === key ? (sort.desc ? "descending" : "ascending") : undefined}>
      <button className={`th${sort.key === key ? (sort.desc ? " on" : " on up") : ""}`} title={title} onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : key !== "name" })}>
        {label}
      </button>
    </th>
  );
  const order = <T,>(rows: T[], get: (r: T, k: K) => number | string | null) =>
    [...rows].sort((a, b) => {
      const [x, y] = [get(a, sort.key), get(b, sort.key)];
      if (x == null || y == null) return Number(x == null) - Number(y == null);
      return (sort.desc ? -1 : 1) * (typeof x === "string" ? x.localeCompare(String(y)) : x - (y as number));
    });
  return { th, order };
}

const FIRST = 25;
function Companies({ rows, m, s, from, book, segment }: { rows: Row[]; m: Members; s: Scenario; from: Start; book: Book; segment: string }) {
  const { th, order } = useSort<SortKey>("cap");
  const [all, setAll] = useState(false);
  const sorted = order(rows, (r, k) => pick[k](r));
  const max = Math.min(1, Math.max(...rows.map((r) => Math.abs(r.change ?? 0))));
  const url = (t: string) => {
    const c = book.companies.get(t)!;
    // a dollar filer opens at the latest close by itself; another needs the price in the currency it reports in
    const price = c.cur === "USD" ? "" : `&price=${Number(c.price.toPrecision(8))}`;
    const o = encodeOverrides(companyOverrides(c, s, from));
    return `/company/${encodeURIComponent(t)}?tab=valuation${price}${o ? `&o=${o}` : ""}`;
  };
  const download = () => {
    const href = URL.createObjectURL(new Blob([scenarioCsv(sorted, s, from)], { type: "text/csv" }));
    Object.assign(document.createElement("a"), { href, download: `scenario ${segment}.csv` }).click();
    URL.revokeObjectURL(href);
  };
  return (
    <section className="panel">
      <div className="shead">
        <h3>Companies</h3>
        {!STATIC && (
          <button className="chip" onClick={download}>
            Download CSV
          </button>
        )}
      </div>
      <p className="sub">Amounts are each company's part in the segment. A name opens its valuation with this scenario's inputs.</p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {th("name", "Company", "Sort by name")}
              {th("change", "Change", from === "price" ? "Against today's market cap" : "Against its value at the model's defaults")}
              {th("cap", "Market value", "Market cap x the part of the company in the segment")}
              {th("value", "In the scenario", "Value under the scenario x the part of the company in the segment")}
              {from === "model" && th("gap", "Against price", "Value under the scenario against the market cap")}
              {th("implied", "Prices imply", "Revenue growth a year for five years that makes the model's value equal today's price; for banks, insurers and property companies, the long-run return on equity that does")}
              {th("model", "In the model", "The same figure at the model's default inputs")}
            </tr>
          </thead>
          <tbody>
            {(all ? sorted : sorted.slice(0, FIRST)).map((r) => (
              <tr key={r.ticker} className={r.share < 0.5 ? "part" : ""}>
                <td>
                  <Link className="t" to={url(r.ticker)}>
                    {r.ticker}
                  </Link>
                  <span className="nm">{r.name}</span>
                  {r.weight < 0.995 && (
                    <small className="est" title={r.weight === r.share ? "Of the company, by revenue" : `By the profit it reports for its segments; ${pct(r.share)} of its revenue`}>
                      {" "}{pct(r.weight)}
                    </small>
                  )}
                </td>
                <td className={tone(r.change)}>
                  <Bar v={r.change} max={max} /> <span className="sn-v">{signed(r.change)}</span>
                </td>
                <td>{money(r.cap * r.weight)}</td>
                <td>{money(r.value * r.weight)}</td>
                {from === "model" && <td className={tone(r.gap)}>{r.gap > 9.99 ? "over 10x" : signed(r.gap)}</td>}
                <td>{mixed(r.implied)}</td>
                <td>{mixedModel(r.implied)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!all && m.parts.length > FIRST && (
        <button className="chip sn-more" onClick={() => setAll(true)}>
          Show all {m.parts.length}
        </button>
      )}
    </section>
  );
}

type SegRow = { l: ScreenLink; path: string; n: number; left: number; cap: number; change: number | null; gap: number | null; growth: Implied | null };
type SegKey = "name" | "cap" | "change" | "implied" | "model" | "gap";

/** Every segment of the chain at one resolution: which ones the scenario hits, and what each one's prices assume. */
function Ranking(p: { screen: Screen; book: Book; chain: string; level: number; levels: number[]; s: Scenario; from: Start; rules: Rules | null; split: Split; onLevel: (lv: number) => void; href: (id: string) => string }) {
  const { screen, book, chain, s, from, rules, split } = p;
  const segs = useMemo(
    () =>
      screen.table.links
        .filter((l) => l.chain === chain && l.level === p.level)
        .map((l) => {
          const m = membersOf(book, screen, l.id, from, rules, split);
          const plain = valueParts(m.parts, {}, "model");
          const model = total(plain);
          const say = speaking(plain);
          return {
            l, m, path: screen.path(l.id).slice(0, -1).map((x) => x.name).join(" › "), base: total(valueParts(m.parts, {}, from)).value, cap: model.cap, gap: model.median,
            growth: impliedBy(say.every((x) => x.c.size) ? "margin" : "growth", say),
          };
        }),
    [screen, book, chain, p.level, from, rules, split],
  );
  const rows: SegRow[] = useMemo(
    () => segs.map(({ m, base, ...x }) => ({ ...x, n: m.parts.length, left: m.left.length, change: base > 0 ? total(valueParts(m.parts, s, from)).value / base - 1 : null })),
    [segs, s, from],
  );
  const { th, order } = useSort<SegKey>("change", false);
  const get = (r: SegRow, k: SegKey) => (k === "name" ? r.l.name : k === "cap" ? r.cap || null : k === "change" ? r.change : k === "gap" ? r.gap : k === "implied" ? rank(r.growth) : (r.growth?.model ?? null));
  const valued = rows.filter((r) => r.n > 0);
  const empty = rows.filter((r) => !r.n);
  const max = Math.max(...valued.map((r) => Math.abs(r.change ?? 0)), 0.01);
  const sorted = order(valued, get);
  return (
    <section className="panel">
      <div className="shead">
        <h2>{isBase(s) ? "What each segment's prices assume" : `Who feels it: ${describe(s)}`}</h2>
        {p.levels.length > 1 && (
          <div className="seg" role="group" aria-label="Resolution">
            {p.levels.map((lv) => (
              <button key={lv} aria-pressed={lv === p.level} onClick={() => p.onLevel(lv)}>
                {LEVEL_NAMES[lv] ?? `Level ${lv}`}
              </button>
            ))}
          </div>
        )}
      </div>
      <p className="sub">Open a segment for its companies and a full set of scenarios.</p>
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {th("name", "Segment", "Sort by name")}
              {th("change", "Change in value", from === "price" ? "Against today's market value" : "Against the value at the model's defaults")}
              {th("cap", "Market value", "Each company's market cap x the part of it in the segment")}
              {th("implied", "Prices imply", "Revenue growth a year for five years that makes the model's value equal today's prices; where nearly all the value is in banks, insurers or property companies, the long-run return on equity that does")}
              {th("model", "In the model", "The same figure at the model's default inputs")}
              {th("gap", "Model gap", "The median company's value at the model's defaults against its market cap, with at least 5 companies")}
            </tr>
          </thead>
          <tbody>
            {sorted.map((r) => (
              <tr key={r.l.id}>
                <td title={r.path}>
                  <Link className="t" to={p.href(r.l.id)}>
                    {r.l.name}
                  </Link>{" "}
                  <small className="muted" title={r.left ? `${r.left} more can't be valued` : undefined}>
                    {r.n}
                    {r.left > 0 && ` of ${r.n + r.left}`}
                  </small>
                </td>
                <td className={tone(r.change)}>
                  <Bar v={r.change} max={max} /> <span className="sn-v">{signed(r.change)}</span>
                </td>
                <td>{money(r.cap)}</td>
                <td>{mixed(r.growth)}</td>
                <td>{mixedModel(r.growth)}</td>
                <td className={tone(r.gap)}>{signed(r.gap)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {valued.some((r) => r.growth && r.growth.kind !== "found") && (
        <p className="note">
          Where implied growth reads "over" or "under", growth alone can't explain the prices, so the model fits that segment poorly and its change is less reliable.
        </p>
      )}
      {empty.length > 0 && (
        <p className="note">
          Not valued, because their companies lack the figures or a price: {empty.map((r) => r.l.name).join(", ")}.
        </p>
      )}
    </section>
  );
}

function Method({ t, from }: { t: ScenarioTable; from: Start }) {
  const { risk_free: rf, erp } = t.market;
  return (
    <p className="note">
      {from === "price"
        ? "Each company starts at today's market cap: its growth in years 1-5 (or its margin, or both, where growth alone can't) is set so that the model agrees with the price, and the scenario is applied to that."
        : "Each company starts from the default inputs of its Valuation tab. These are mechanical, so read a single company's level with care."}{" "}
      The model is the app's 10-year cash-flow valuation; banks, insurers and property companies are valued from their return on equity (ROE) instead, property companies with funds from operations as the income. What rates do to a bank's own lending margin is not guessed. Prices as of {t.as_of ?? "the latest close"}; 10-year Treasury {pct(rf.value, 2)}
      {rf.date ? ` (${showDate(rf.date)})` : ` (${t.dataset})`}, equity risk premium {pct(erp.value, 2)}
      {erp.date ? ` (${showDate(erp.date)})` : ` (${t.dataset})`}. The implied growth is an even rate over five years, with the same number of points added to every company's growth. An equity value below zero counts as zero.
      {STATIC && " This snapshot runs the model in your browser."}
    </p>
  );
}
