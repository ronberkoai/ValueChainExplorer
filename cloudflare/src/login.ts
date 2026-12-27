// The login of the app's one user: a password (the Worker's secret VCE_PASSWORD) and a signed cookie, like the backend's auth.py.
export const COOKIE = "vce_session";
const DAYS = 90;
export const TRIES = 8; // wrong passwords from one address,
export const WINDOW = 900; // forgotten after this many seconds

const text = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const digest = (s: string) => crypto.subtle.digest("SHA-256", text.encode(s));

/** The key that signs cookies. The password is part of it, so changing it logs every device out. */
export const keyFor = async (secret: string, password: string) =>
  crypto.subtle.importKey("raw", await digest(`${secret}:${password}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

const sign = async (key: CryptoKey, expires: string) => hex(await crypto.subtle.sign("HMAC", key, text.encode(expires)));

/** Whether two texts are the same, in a time that says nothing about where they differ. */
async function same(a: string, b: string): Promise<boolean> {
  const [x, y] = (await Promise.all([digest(a), digest(b)])).map((d) => new Uint8Array(d));
  return x.reduce((diff, v, i) => diff | (v ^ y[i]), 0) === 0;
}
export const rightPassword = same;

export async function token(key: CryptoKey, at = Date.now()): Promise<string> {
  const expires = String(Math.floor(at / 1000) + DAYS * 86400);
  return `${expires}.${await sign(key, expires)}`;
}
export async function valid(key: CryptoKey, value: string | null, at = Date.now()): Promise<boolean> {
  const m = /^(\d{1,12})\.([0-9a-f]{64})$/.exec(value ?? "");
  return !!m && Number(m[1]) > at / 1000 && (await same(m[2], await sign(key, m[1])));
}

export function cookieOf(request: Request): string | null {
  for (const c of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = c.trim().split("=");
    if (k === COOKIE) return v.join("=");
  }
  return null;
}
export const setCookie = (value: string, secure: boolean) => `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${value ? DAYS * 86400 : 0}${secure ? "; Secure" : ""}`;

/** Where to go after the login: a page of this app, never another site. */
export function safeNext(path: string | null): string {
  // eslint-disable-next-line no-control-regex
  const ok = path != null && /^\/(?![/\\])[^\x00-\x1f\x7f]*$/.test(path);
  return ok && !path.startsWith("/login") ? path : "/";
}

/** False for a change another web page asks for: browsers send the page's address along. */
export function sameSite(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return true;
  try {
    return new URL(origin).host === new URL(request.url).host;
  } catch {
    return false; // "null", from a sandboxed page
  }
}

export const page = (error = "", status = 200) =>
  new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Value Chain Explorer</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<style>:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;
font:16px/1.5 Inter,system-ui,sans-serif;background:light-dark(#f3f6f6,#0b0e0e);color:light-dark(#0d1111,#e9eeee)}
form{box-sizing:border-box;width:min(360px,calc(100vw - 32px));padding:28px;border-radius:16px;
background:light-dark(#fff,#101616);border:1px solid light-dark(#dfe5e5,#243030)}
h1{font-size:22px;margin:0 0 16px}label{display:block;font-weight:500}
input{box-sizing:border-box;width:100%;height:44px;margin:6px 0 14px;padding:0 12px;font:inherit;border-radius:9px;
border:1px solid light-dark(#b4bdbd,#4a5555);background:transparent;color:inherit}
button{width:100%;height:44px;border:0;border-radius:9px;background:#00736f;color:#fff;font:inherit;font-weight:600;
cursor:pointer}p{color:light-dark(#cf3f37,#ff7a6e);margin:0 0 14px}</style></head><body>
<form method="post"><h1>Value Chain Explorer</h1>${error && `<p role="alert">${error}</p>`}<label for="p">Password</label>
<input id="p" name="password" type="password" autocomplete="current-password" required autofocus>
<button>Log in</button></form></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  );
