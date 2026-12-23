"""The login of the app's one user: a password (VCE_PASSWORD) and a signed cookie. Without a password the app is open,
which `vce serve` and `vce live` allow on this computer only."""

from __future__ import annotations

import hashlib
import hmac
import html
import secrets
import sqlite3
import time
from collections.abc import Callable
from typing import Any
from urllib.parse import parse_qs, quote, urlsplit

from fastapi import FastAPI, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse, Response

from . import user

COOKIE = "vce_session"
DAYS = 90
TRIES, WINDOW = 8, 900  # wrong passwords from one address, and the seconds after which they are forgotten
OPEN = {"/login", "/healthz"}
MAX_BODY = 4096

PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Value Chain Explorer</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<style>:root{{color-scheme:light dark}}body{{margin:0;min-height:100vh;display:grid;place-items:center;
font:16px/1.5 Inter,system-ui,sans-serif;background:light-dark(#f3f6f6,#0b0e0e);color:light-dark(#0d1111,#e9eeee)}}
form{{box-sizing:border-box;width:min(360px,calc(100vw - 32px));padding:28px;border-radius:16px;
background:light-dark(#fff,#101616);border:1px solid light-dark(#dfe5e5,#243030)}}
h1{{font-size:22px;margin:0 0 16px}}label{{display:block;font-weight:500}}
input{{box-sizing:border-box;width:100%;height:44px;margin:6px 0 14px;padding:0 12px;font:inherit;border-radius:9px;
border:1px solid light-dark(#b4bdbd,#4a5555);background:transparent;color:inherit}}
button{{width:100%;height:44px;border:0;border-radius:9px;background:#00736f;color:#fff;font:inherit;font-weight:600;
cursor:pointer}}p{{color:light-dark(#cf3f37,#ff7a6e);margin:0 0 14px}}</style></head><body>
<form method="post"><h1>Value Chain Explorer</h1>{error}<label for="p">Password</label>
<input id="p" name="password" type="password" autocomplete="current-password" required autofocus>
<button>Log in</button></form></body></html>"""


def safe_next(path: str) -> str:
    """Where to go after the login: a page of this app, never another site."""
    ok = path.startswith("/") and not path.startswith(("//", "/\\")) and path.isprintable()
    return path if ok and not path.startswith("/login") else "/"


class Login:
    def __init__(self, password: str, mine: sqlite3.Connection, clock: Callable[[], float] = time.time):
        self.password, self.clock = password, clock
        secret = user.get(mine, "secret")
        if not secret:
            secret = secrets.token_hex(32)
            user.put(mine, "secret", secret)
        # the password is part of the key, so changing it logs every device out
        self.key = hashlib.sha256(f"{secret}:{password}".encode()).digest()
        self.wrong: dict[str, list[float]] = {}

    def _sign(self, expires: str) -> str:
        return hmac.new(self.key, expires.encode(), hashlib.sha256).hexdigest()

    def token(self) -> str:
        expires = str(int(self.clock()) + DAYS * 86400)
        return f"{expires}.{self._sign(expires)}"

    def valid(self, token: str | None) -> bool:
        expires, _, sig = (token or "").partition(".")
        if not (expires.isascii() and expires.isdigit() and sig.isascii()):
            return False
        return hmac.compare_digest(sig, self._sign(expires)) and int(expires) > self.clock()

    def blocked(self, who: str) -> bool:
        now = self.clock()
        self.wrong = {w: kept for w, ts in self.wrong.items() if (kept := [t for t in ts if now - t < WINDOW])}
        return len(self.wrong.get(who, ())) >= TRIES

    def check(self, who: str, password: str) -> bool:
        if hmac.compare_digest(password.encode(), self.password.encode()):
            self.wrong.pop(who, None)
            return True
        self.wrong.setdefault(who, []).append(self.clock())
        return False


def same_site(request: Request) -> bool:
    """False for a change another web page asks for: browsers send the page's address along."""
    origin = request.headers.get("origin")
    return not origin or urlsplit(origin).netloc == request.headers.get("host")


def install(app: FastAPI, login: Login | None) -> None:
    @app.middleware("http")
    async def gate(request: Request, call_next: Any) -> Response:
        if request.method not in ("GET", "HEAD", "OPTIONS") and not same_site(request):
            return JSONResponse({"detail": "Refused: the request came from another site."}, 403)
        path = request.url.path
        if login and path not in OPEN and not login.valid(request.cookies.get(COOKIE)):
            if path.startswith("/api/") or request.method != "GET":
                return JSONResponse({"detail": "Log in first."}, 401)
            to = path + (f"?{request.url.query}" if request.url.query else "")
            return RedirectResponse(f"/login?next={quote(to, safe='')}", 303)
        return await call_next(request)

    @app.get("/healthz", include_in_schema=False)
    def alive():
        return {"ok": True}

    def page(error: str = "", status: int = 200) -> HTMLResponse:
        text = f'<p role="alert">{html.escape(error)}</p>' if error else ""
        return HTMLResponse(PAGE.format(error=text), status, {"Cache-Control": "no-store"})

    @app.get("/login", include_in_schema=False)
    def form(request: Request):
        if login is None or login.valid(request.cookies.get(COOKIE)):
            return RedirectResponse(safe_next(request.query_params.get("next", "/")), 303)
        return page()

    @app.post("/login", include_in_schema=False)
    async def enter(request: Request):
        if login is None:
            return RedirectResponse("/", 303)
        who = request.client.host if request.client else "?"
        if login.blocked(who):
            return page("Too many wrong passwords. Try again in 15 minutes.", 429)
        body = b""
        async for part in request.stream():
            body += part
            if len(body) > MAX_BODY:
                return page("That password is too long.", 413)
        given = parse_qs(body.decode("utf-8", "replace"), keep_blank_values=True).get("password", [""])[0]
        if not login.check(who, given):
            return page("That password is not right.", 401)
        r = RedirectResponse(safe_next(request.query_params.get("next", "/")), 303)
        secure = request.url.scheme == "https"
        r.set_cookie(COOKIE, login.token(), max_age=DAYS * 86400, httponly=True, samesite="lax", secure=secure)
        return r

    @app.post("/logout", include_in_schema=False)
    def leave():
        r = RedirectResponse("/login", 303)
        r.delete_cookie(COOKIE)
        return r
