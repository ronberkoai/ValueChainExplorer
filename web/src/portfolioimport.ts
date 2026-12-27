// Reads holdings pasted as text or exported by a broker, in the browser: a table with a header row (CSV, tabs or semicolons),
// or lines such as "NVDA 100" and "NVDA 100 45.20". What can't be read is given back with the reason, never dropped silently.
import type { Holding } from "./portfolio";

export type Skipped = { line: string; why: string };
export type Parsed = { holdings: Holding[]; cash: number; skipped: Skipped[] };

type Field = "ticker" | "shares" | "cost" | "paid" | "value" | "currency" | "what";
/** Column names of common broker files, most telling first. */
const COLUMNS: [Field, RegExp][] = [
  ["ticker", /^(symbol|ticker|ticker symbol|instrument|symbol\/cusip)$/],
  ["shares", /^(shares|quantity|qty|units|position|no\.? of shares|number of shares|qty \(quantity\)|share count)$/],
  ["cost", /^(average|avg\.?|unit) (cost|price|cost basis)( per share)?$|^cost(_| )?(basis)?( ?\/ ?|_| )(per_|per )?share$|^(purchase|open|cost) price$|^average cost basis$|^average$/],
  ["paid", /^(cost basis|cost basis total|total cost|total cost basis|book value|book cost|cost basis \(total\)|cost)$/],
  ["value", /^(market|current|total|mkt)[ _](value|val)( \(market value\))?$|^value$|^mkt val \(market value\)$|^equity$/],
  ["currency", /^(currency|ccy)$/],
  ["what", /^(description|name|security|security name|security type|asset type|type)$/],
];
const CASH = /\bcash\b|money market|^(SPAXX|FDRXX|FZFXX|FCASH|SWVXX|SNVXX|VMFXX|QACDS|CORE|USD|CUR:USD)$/i;

function cells(line: string, by: string): string[] {
  const out: string[] = [];
  let [s, quoted] = ["", false];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') s += line[++i];
      else quoted = !quoted;
    } else if (ch === by && !quoted) {
      out.push(s.trim());
      s = "";
    } else s += ch;
  }
  return [...out, s.trim()];
}

/** "$1,234.50", "(12)", "1.234,50"; null when it is no number. `comma`: the file separates its columns with something else, so 12,5 is 12.5. */
export function number(text: string | undefined, comma = false): number | null {
  let s = (text ?? "").replace(/[$€£\s+]|USD/g, "");
  const minus = /^\(.*\)$/.test(s) || /^[-−]/.test(s);
  s = s.replace(/[()−-]/g, "");
  if (/^\d{1,3}(\.\d{3})+,\d+$/.test(s) || (comma && /^\d+,\d+$/.test(s) && !/^\d{1,3},\d{3}$/.test(s))) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,(?=\d{3}(\D|$))/g, "");
  if (!/^(\d+\.?\d*|\.\d+)$/.test(s)) return null;
  return minus ? -Number(s) : Number(s);
}

/** "brk.b", "NASDAQ:NVDA", "NVDA US Equity" as the app writes tickers; null when it can't be one. */
export function tickerOf(text: string): string | null {
  const t = text.trim().toUpperCase().replace(/\*+$/, "").replace(/^[A-Z]+:/, "").replace(/ (US|UN|UW|UQ)( EQUITY)?$/, "").replace(/[./ ]/g, "-");
  return /^(?=.*[A-Z])[A-Z0-9][A-Z0-9-]{0,14}$/.test(t) && !/\d{6}[CP]\d+/.test(t) ? t : null;
}

type Raw = { line: string; ticker: string; what?: string; shares: number | null; value: number | null; cost: number | null; foreign?: boolean };

function table(lines: string[]): Raw[] | null {
  for (let i = 0; i < Math.min(lines.length, 20); i++) {
    for (const by of ["\t", ";", ","]) {
      const head = cells(lines[i], by).map((c) => c.toLowerCase().replace(/^\ufeff/, "").replace(/\s+/g, " "));
      const at: Partial<Record<Field, number>> = {};
      for (const [f, re] of COLUMNS) {
        const k = head.findIndex((c, j) => re.test(c) && !Object.values(at).includes(j));
        if (k >= 0) at[f] = k;
      }
      if (at.ticker == null || (at.shares == null && at.value == null)) continue;
      return lines.slice(i + 1).map((line) => {
        const c = cells(line, by);
        const n = (f: Field) => (at[f] == null ? null : number(c[at[f]!], by !== ","));
        const [shares, paid] = [n("shares"), n("paid")];
        const currency = at.currency == null ? "" : c[at.currency];
        return {
          line, ticker: c[at.ticker!] ?? "", what: at.what == null ? "" : c[at.what], shares, value: n("value"),
          cost: n("cost") ?? (paid != null && shares ? paid / shares : null), foreign: !!currency && currency.toUpperCase() !== "USD",
        };
      });
    }
  }
  return null;
}

function free(line: string): Raw {
  const spaced = /^[^\s,;]+\s/.test(line);
  const words = spaced ? line.split(/\s+/) : cells(line, line.includes(";") ? ";" : ",").flatMap((c) => c.split(/\s+/));
  const nums: number[] = [];
  let [ticker, value] = ["", null as number | null];
  for (const w of words) {
    const n = number(w.replace(/[,;]$/, ""), line.includes(";"));
    if (n == null) {
      if (!ticker && !/^(shares?|at|of|x|@)$/i.test(w)) ticker = w.replace(/[,;:]$/, "");
    } else if (w.startsWith("$") && !nums.length) value = n;
    else nums.push(n);
  }
  return { line, ticker, shares: nums[0] ?? null, value, cost: nums[1] ?? null };
}

export function parseHoldings(text: string): Parsed {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.replace(/[,;\s"]/g, ""));
  const out: Parsed = { holdings: [], cash: 0, skipped: [] };
  const titled = table(lines);
  const by = new Map<string, Holding>();
  const skip = (r: Raw, why: string) => out.skipped.push({ line: r.line.length > 90 ? r.line.slice(0, 89) + "…" : r.line, why });
  for (const r of titled ?? lines.map(free)) {
    const name = r.ticker.replace(/\*+$/, "");
    // some of these are tickers of a share or fund as well (CASH, USD): those don't cost a dollar apiece
    const each = r.shares ? (r.value != null ? r.value / r.shares : (r.cost ?? 1)) : 1;
    if ((CASH.test(name) && Math.abs(each - 1) < 0.02) || (r.what && /^cash|cash and|money market/i.test(r.what))) {
      const v = r.value ?? r.shares;
      if (v != null && v > 0 && !r.foreign) out.cash += v;
      else skip(r, r.foreign ? "Cash in another currency" : "No amount of cash");
      continue;
    }
    if (titled && (!name || /total/i.test(name)) && !/^[A-Z.]{1,6}$/.test(name)) {
      if (!/total/i.test(r.line) && (r.shares != null || r.value != null)) skip(r, "No ticker");
      continue; // totals and footnotes
    }
    const ticker = tickerOf(name);
    if (!ticker) skip(r, "Not a ticker of a share or fund");
    else if ((r.shares ?? 0) < 0 || (r.value ?? 0) < 0) skip(r, "Short positions are not covered");
    else if (!r.shares && (r.foreign || !r.value)) skip(r, r.foreign ? "No number of shares, and its value is not in dollars" : "No number of shares or value");
    else {
      const h: Holding = { ticker, shares: r.shares || null, value: r.foreign ? null : r.value || null, cost: r.foreign || (r.cost ?? -1) < 0 ? null : r.cost };
      const a = by.get(ticker);
      by.set(ticker, a ? merged(a, h) : h); // the same share in two accounts or bought twice
    }
  }
  out.holdings = [...by.values()];
  return out;
}

function merged(a: Holding, b: Holding): Holding {
  const both = (x: number | null, y: number | null) => (x != null && y != null ? x + y : null);
  const shares = both(a.shares, b.shares);
  const value = both(a.value, b.value);
  if (shares == null && value == null) return a.shares != null ? a : b; // one in shares, one in dollars: they can't be added up
  return { ticker: a.ticker, shares, value, cost: shares != null && a.cost != null && b.cost != null ? (a.cost * a.shares! + b.cost * b.shares!) / shares : null };
}
