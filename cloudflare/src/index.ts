// The app on Cloudflare: the built web app and its data as static files, behind a login, with the user's watchlists and portfolios.
// The figures come from the backend, which runs on GitHub twice a day (README, "On Cloudflare").
import { DurableObject } from "cloudflare:workers";
import { changeSettings, markSeen, noted, unread, view } from "./brief";
import { changeHoldings, MAX_BODY, portfolios, setUpHoldings, type Portfolios } from "./holdings";
import { all, change, get, put, Refused, setUp, type Sql, type Watch } from "./lists";
import { cookieOf, keyFor, page, rightPassword, safeNext, sameSite, setCookie, token, TRIES, valid, WINDOW } from "./login";
import { asked, next, runs, start, type Run } from "./refreshes";

export interface Env {
  ASSETS: Fetcher;
  KV: KVNamespace;
  MINE: DurableObjectNamespace<Mine>;
  REPOSITORY: string;
  VCE_PASSWORD?: string;
  /** optional: a GitHub token that may start the workflow, for the Refresh now button */
  REFRESH_TOKEN?: string;
}

/** What belongs to the user: watchlists, their last look, portfolios, and the wrong passwords tried. One object for the whole app. */
export class Mine extends DurableObject<Env> {
  private sql: Sql;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = (q, ...args) => ctx.storage.sql.exec(q, ...args).toArray() as ReturnType<Sql>;
    setUp(this.sql);
    setUpHoldings(this.sql);
  }

  async lists(origin: string): Promise<Watch> {
    await this.note(origin);
    return all(this.sql);
  }

  /** The brief, the alerts and their settings; `path` is the part of the address after /api/brief. */
  async brief(method: string, path: string, body: Record<string, unknown>, origin: string): Promise<{ status: number; body: string }> {
    try {
      if (method === "PUT" && path === "/settings") changeSettings(this.sql, body);
      else if (method === "POST" && path === "/seen") markSeen(this.sql);
      else if (method !== "GET" || (path !== "" && path !== "/unread")) throw new Refused(404, "Not found");
    } catch (e) {
      if (e instanceof Refused) return { status: e.status, body: JSON.stringify({ detail: e.message }) };
      throw e;
    }
    await this.note(origin);
    const state = await this.env.KV.get<Parameters<typeof view>[1]>("brief", "json");
    return { status: 200, body: JSON.stringify((path === "/unread" || path === "/seen" ? unread : view)(this.sql, state)) };
  }

  /** Leave what is followed, and the brief's settings, where the next refresh finds them; only when they changed. */
  private async note(origin: string) {
    const text = JSON.stringify(noted(this.sql, origin));
    if (get<string>(this.sql, "noted") === text) return;
    try {
      await this.env.KV.put("mine", text);
      put(this.sql, "noted", text);
    } catch (e) {
      console.error("What is followed could not be noted for the refresh", e); // the lists are saved; the next request tries again
    }
  }

  /** The answer to a change (JSON), or why it was refused. */
  async change(method: string, path: string, body: Record<string, unknown>, origin: string): Promise<{ status: number; body: string }> {
    let answer;
    try {
      answer = this.ctx.storage.transactionSync(() => change(this.sql, method, path, body));
    } catch (e) {
      if (e instanceof Refused) return { status: e.status, body: JSON.stringify({ detail: e.message }) };
      throw e;
    }
    await this.note(origin);
    return { status: 200, body: JSON.stringify(answer) };
  }

  portfolios(): Portfolios {
    return portfolios(this.sql);
  }

  /** As change(), for the portfolios. Nothing of them leaves this object but the answer. */
  changeHoldings(method: string, path: string, body: Record<string, unknown>): { status: number; body: string } {
    try {
      return { status: 200, body: JSON.stringify(this.ctx.storage.transactionSync(() => changeHoldings(this.sql, method, path, body))) };
    } catch (e) {
      if (e instanceof Refused) return { status: e.status, body: JSON.stringify({ detail: e.message }) };
      throw e;
    }
  }

  /** The random part of the key that signs cookies. */
  secret(): string {
    let s = get<string>(this.sql, "secret");
    if (!s) put(this.sql, "secret", (s = crypto.randomUUID() + crypto.randomUUID()));
    return s;
  }

  /** Count a try at the password; false when there were too many wrong ones from this address. */
  mayTry(who: string): boolean {
    const at = Math.floor(Date.now() / 1000);
    this.sql("DELETE FROM wrong_password WHERE at < ?", at - WINDOW);
    if (this.sql("SELECT 1 FROM wrong_password WHERE who=?", who).length >= TRIES) return false;
    this.sql("INSERT INTO wrong_password VALUES (?,?)", who, at); // counted before the check, so tries at the same moment count too
    return true;
  }
  wasRight(who: string) {
    this.sql("DELETE FROM wrong_password WHERE who=?", who);
  }
}

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
const go = (to: string, headers: Record<string, string> = {}) => new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store", ...headers } });

let key: { password: string; key: CryptoKey } | null = null; // kept while this copy of the Worker lives

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!env.VCE_PASSWORD) return new Response("This app has no password yet, so it stays closed: set VCE_PASSWORD.", { status: 503 });
    const read = request.method === "GET" || request.method === "HEAD";
    if (!read && !sameSite(request)) return json({ detail: "Refused: the request came from another site." }, 403);
    const mine = env.MINE.get(env.MINE.idFromName("mine"));
    if (key?.password !== env.VCE_PASSWORD) key = { password: env.VCE_PASSWORD, key: await keyFor(await mine.secret(), env.VCE_PASSWORD) };
    const inside = await valid(key.key, cookieOf(request));
    const secure = url.protocol === "https:";

    if (path === "/login") {
      const to = safeNext(url.searchParams.get("next"));
      if (inside) return go(to);
      if (read) return page();
      const who = request.headers.get("cf-connecting-ip") ?? "?";
      if (Number(request.headers.get("content-length") ?? Infinity) > 4096) return page("That password is too long.", 413);
      if (!(await mine.mayTry(who))) return page("Too many wrong passwords. Try again in 15 minutes.", 429);
      const given = new URLSearchParams(await request.text()).get("password") ?? "";
      if (!(await rightPassword(given, env.VCE_PASSWORD))) return page("That password is not right.", 401);
      await mine.wasRight(who);
      return go(to, { "Set-Cookie": setCookie(await token(key.key), secure) });
    }
    if (!inside) {
      if (path.startsWith("/api/") || !read) return json({ detail: "Log in first." }, 401);
      return go(`/login?next=${encodeURIComponent(path.startsWith("/data/") ? "/" : path + url.search)}`);
    }
    if (path === "/logout" && request.method === "POST") return go("/login", { "Set-Cookie": setCookie("", secure) });

    if (path === "/api/watch" && read) return json(await mine.lists(url.origin));
    if (path === "/api/portfolio" && read) return json(await mine.portfolios());
    const ofHoldings = /^\/api\/portfolio(\/|$)/.test(path);
    const ofBrief = path === "/api/brief" || path.startsWith("/api/brief/");
    if (((ofHoldings || path.startsWith("/api/watch/")) && !read) || ofBrief) {
      let body: unknown = {};
      const text = await request.text();
      if (text.length > MAX_BODY) return json({ detail: "That is too much at once." }, 413);
      try {
        body = text ? JSON.parse(text) : {};
      } catch {
        return json({ detail: "Not JSON" }, 422);
      }
      const given = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
      const a = await (ofBrief
        ? mine.brief(request.method, path.slice("/api/brief".length), given, url.origin)
        : ofHoldings
          ? mine.changeHoldings(request.method, path, given)
          : mine.change(request.method, path, given, url.origin));
      return new Response(a.body, { status: a.status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
    }
    if (path === "/api/refresh") {
      const page = env.REPOSITORY && `https://github.com/${env.REPOSITORY}/actions/workflows/publish.yml`;
      const at = new Date();
      const past = runs(await env.KV.get<{ runs: Run[] }>("refresh", "json"), at);
      if (read) return json({ runs: past, next: next(at), on: true, login: true, start: env.REFRESH_TOKEN ? null : page || null });
      if (past[0]?.status === "running") return json({ detail: "A refresh is already running." }, 409);
      if (!env.REFRESH_TOKEN || !(await start(env.REPOSITORY, env.REFRESH_TOKEN, fetch))) return json({ detail: `GitHub did not start the refresh. Start it at ${page}` }, 502);
      await env.KV.put("refresh", JSON.stringify({ runs: [asked(past, at), ...past] })); // shown at once; the workflow notes the rest
      return json({ started: true }, 202);
    }
    if (path.startsWith("/api/") || !read) return json({ detail: "Not found" }, 404);
    return file(request, url, env);
  },
} satisfies ExportedHandler<Env>;

/** A file of the app; every other address is a page of it, which index.html shows. */
async function file(request: Request, url: URL, env: Env): Promise<Response> {
  let r = await env.ASSETS.fetch(request);
  if (r.status === 404 && !/^\/(assets|data)\//.test(url.pathname)) r = await env.ASSETS.fetch(new Request(new URL("/index.html", url), request));
  const out = new Response(r.body, r);
  // the names of files in assets/ change with their content; all else is asked for again, and answered 304 when unchanged
  out.headers.set("Cache-Control", r.ok && url.pathname.startsWith("/assets/") ? "private, max-age=31536000, immutable" : "private, no-cache");
  out.headers.set("X-Robots-Tag", "noindex");
  out.headers.set("X-Frame-Options", "DENY");
  out.headers.set("X-Content-Type-Options", "nosniff");
  return out;
}
