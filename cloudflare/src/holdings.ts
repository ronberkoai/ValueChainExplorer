// The user's portfolios, kept in the storage of the Worker's one Durable Object. The same rules as the backend's
// holdings.py: change both together. Holdings are private: they come in request bodies and never in an address (Cloudflare
// logs those), and they are never written to KV, which the workflow on GitHub reads.
import { Refused, type Row, type Sql } from "./lists";

export type Holding = { ticker: string; shares: number | null; value: number | null; cost: number | null };
export type Portfolio = { id: number; name: string; cash: number; holdings: Holding[] };
export type Portfolios = { portfolios: Portfolio[] };

const MAX_NAME = 60;
const MAX_PORTFOLIOS = 20;
const MAX_HOLDINGS = 1000;
const MAX_NUMBER = 1e13;
export const MAX_BODY = 262_144;

export function setUpHoldings(sql: Sql) {
  sql("CREATE TABLE IF NOT EXISTS portfolio (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, cash REAL NOT NULL DEFAULT 0)");
  sql("CREATE TABLE IF NOT EXISTS holding (portfolio_id INTEGER NOT NULL, ticker TEXT NOT NULL, shares REAL, value REAL, cost REAL, PRIMARY KEY (portfolio_id, ticker))");
}

export function portfolios(sql: Sql): Portfolios {
  const out = sql("SELECT id, name, cash FROM portfolio ORDER BY id").map((r) => ({ ...r, holdings: [] as Holding[] }) as unknown as Portfolio);
  const byId = new Map(out.map((p) => [p.id, p.holdings]));
  for (const { portfolio_id, ...h } of sql("SELECT portfolio_id, ticker, shares, value, cost FROM holding ORDER BY rowid")) byId.get(portfolio_id as number)?.push(h as unknown as Holding);
  return { portfolios: out };
}

const count = (rows: Row[]) => rows[0].n as number;

function nameFor(sql: Sql, name: unknown, id = 0): string {
  const n = typeof name === "string" ? name.split(/\s+/).filter(Boolean).join(" ") : "";
  if (!n || n.length > MAX_NAME) throw new Refused(422, `A portfolio needs a name of up to ${MAX_NAME} characters.`);
  if (sql("SELECT 1 FROM portfolio WHERE name=? AND id<>?", n, id).length) throw new Refused(422, "There is already a portfolio with that name.");
  return n;
}

function amount(x: unknown, what: string, zero = false): number | null {
  if (x == null) return null;
  if (typeof x !== "number" || !Number.isFinite(x) || x > MAX_NUMBER || x < 0 || (x === 0 && !zero)) throw new Refused(422, `${what} must be a number above 0.`);
  return x;
}

function holding(h: unknown): Holding {
  const x = (h && typeof h === "object" ? h : {}) as Record<string, unknown>;
  if (typeof x.ticker !== "string" || !/^[A-Z0-9][A-Z0-9-]{0,14}$/.test(x.ticker)) throw new Refused(422, "A holding needs a ticker of up to 15 letters, digits and dashes.");
  const out = { ticker: x.ticker, shares: amount(x.shares, "The number of shares"), value: amount(x.value, "The value"), cost: amount(x.cost, "The cost per share", true) };
  if (out.shares == null && out.value == null) throw new Refused(422, `${x.ticker} needs a number of shares or a value.`);
  return out;
}

function edit(sql: Sql, id: number, body: Record<string, unknown>) {
  const [set, remove] = [body.set ?? [], body.remove ?? []];
  if (!Array.isArray(set) || !Array.isArray(remove)) throw new Refused(422, "Holdings come as a list.");
  const rows = set.map(holding);
  if (body.name != null) sql("UPDATE portfolio SET name=? WHERE id=?", nameFor(sql, body.name, id), id);
  if (body.cash != null) sql("UPDATE portfolio SET cash=? WHERE id=?", amount(body.cash, "Cash", true)!, id);
  if (body.replace === true) sql("DELETE FROM holding WHERE portfolio_id=?", id);
  for (const t of remove) sql("DELETE FROM holding WHERE portfolio_id=? AND ticker=?", id, String(t));
  for (const h of rows)
    sql("INSERT INTO holding VALUES (?,?,?,?,?) ON CONFLICT (portfolio_id, ticker) DO UPDATE SET shares=excluded.shares, value=excluded.value, cost=excluded.cost", id, h.ticker, h.shares, h.value, h.cost);
  if (count(sql("SELECT COUNT(*) AS n FROM holding WHERE portfolio_id=?", id)) > MAX_HOLDINGS) throw new Refused(422, `A portfolio can have up to ${MAX_HOLDINGS} holdings.`);
}

/** One change, as the API's paths name it; gives the answer to send. The caller runs it in a transaction: all of it or nothing. */
export function changeHoldings(sql: Sql, method: string, path: string, body: Record<string, unknown>): Portfolios & { id?: number } {
  if (method === "POST" && path === "/api/portfolio") {
    const name = nameFor(sql, body.name);
    if (count(sql("SELECT COUNT(*) AS n FROM portfolio")) >= MAX_PORTFOLIOS) throw new Refused(422, `There can be up to ${MAX_PORTFOLIOS} portfolios.`);
    const id = sql("INSERT INTO portfolio (name) VALUES (?) RETURNING id", name)[0].id as number;
    return { id, ...portfolios(sql) };
  }
  const m = /^\/api\/portfolio\/(\d{1,9})$/.exec(path);
  if (!m || (method !== "PATCH" && method !== "DELETE")) throw new Refused(404, "Not found");
  const id = Number(m[1]);
  if (!sql("SELECT 1 FROM portfolio WHERE id=?", id).length) throw new Refused(404, "Not found: that portfolio");
  if (method === "PATCH") edit(sql, id, body);
  else {
    sql("DELETE FROM holding WHERE portfolio_id=?", id);
    sql("DELETE FROM portfolio WHERE id=?", id);
  }
  return portfolios(sql);
}
