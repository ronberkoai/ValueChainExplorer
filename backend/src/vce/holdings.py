"""The user's portfolios: what they hold, in the user database (tables in `user.py`). `cloudflare/src/holdings.ts` keeps the same
rules in the app on Cloudflare: change both together.

Holdings are private. They travel in request bodies, never in an address, because servers log addresses; nothing here
writes them to the market database, a snapshot or a log. The browser works out everything about them
(`web/src/portfolio.ts`)."""

from __future__ import annotations

import math
import re
import sqlite3
from collections.abc import Iterable
from typing import Any

from .user import Invalid

MAX_NAME = 60
MAX_PORTFOLIOS = 20
MAX_HOLDINGS = 1000
MAX_NUMBER = 1e13
TICKER = re.compile(r"[A-Z0-9][A-Z0-9-]{0,14}")


def portfolios(con: sqlite3.Connection) -> list[dict[str, Any]]:
    out = [{**dict(r), "holdings": []} for r in con.execute("SELECT id, name, cash FROM portfolio ORDER BY id")]
    by_id = {p["id"]: p["holdings"] for p in out}
    for r in con.execute("SELECT portfolio_id, ticker, shares, value, cost FROM holding ORDER BY rowid"):
        by_id[r["portfolio_id"]].append({k: r[k] for k in ("ticker", "shares", "value", "cost")})
    return out


def _name(name: Any) -> str:
    name = " ".join(name.split()) if isinstance(name, str) else ""
    if not name or len(name) > MAX_NAME:
        raise Invalid(f"A portfolio needs a name of up to {MAX_NAME} characters.")
    return name


def _amount(x: Any, what: str, zero: bool = False) -> float | None:
    if x is None:
        return None
    ok = isinstance(x, int | float) and not isinstance(x, bool) and math.isfinite(x)
    if not ok or x > MAX_NUMBER or x < 0 or (x == 0 and not zero):
        raise Invalid(f"{what} must be a number above 0.")
    return float(x)


def _holding(h: Any) -> tuple[str, float | None, float | None, float | None]:
    ticker = h.get("ticker") if isinstance(h, dict) else None
    if not isinstance(ticker, str) or not TICKER.fullmatch(ticker):
        raise Invalid("A holding needs a ticker of up to 15 letters, digits and dashes.")
    shares, value = _amount(h.get("shares"), "The number of shares"), _amount(h.get("value"), "The value")
    if shares is None and value is None:
        raise Invalid(f"{ticker} needs a number of shares or a value.")
    return ticker, shares, value, _amount(h.get("cost"), "The cost per share", zero=True)


def add(con: sqlite3.Connection, name: Any) -> int:
    name = _name(name)
    if con.execute("SELECT COUNT(*) FROM portfolio").fetchone()[0] >= MAX_PORTFOLIOS:
        raise Invalid(f"There can be up to {MAX_PORTFOLIOS} portfolios.")
    try:
        with con:
            return con.execute("INSERT INTO portfolio (name) VALUES (?)", (name,)).lastrowid
    except sqlite3.IntegrityError as e:
        raise Invalid("There is already a portfolio with that name.") from e


def change(con: sqlite3.Connection, pid: int, body: dict[str, Any]) -> bool:
    """One change, all of it or nothing: `name`, `cash`, holdings to `set` (added, or put in place of the one with that
    ticker) and to `remove`; with `replace` the ones in `set` are all there are. False when there is no such portfolio."""
    if not con.execute("SELECT 1 FROM portfolio WHERE id=?", (pid,)).fetchone():
        return False
    rows: Iterable[Any] = body.get("set") or []
    gone = body.get("remove") or []
    if not isinstance(rows, list) or not isinstance(gone, list):
        raise Invalid("Holdings come as a list.")
    rows = [_holding(h) for h in rows]
    try:
        with con:
            if body.get("name") is not None:
                con.execute("UPDATE portfolio SET name=? WHERE id=?", (_name(body["name"]), pid))
            if body.get("cash") is not None:
                con.execute("UPDATE portfolio SET cash=? WHERE id=?", (_amount(body["cash"], "Cash", zero=True), pid))
            if body.get("replace") is True:
                con.execute("DELETE FROM holding WHERE portfolio_id=?", (pid,))
            for t in gone:
                con.execute("DELETE FROM holding WHERE portfolio_id=? AND ticker=?", (pid, str(t)))
            for r in rows:
                con.execute(
                    "INSERT INTO holding VALUES (?,?,?,?,?) ON CONFLICT (portfolio_id, ticker) "
                    "DO UPDATE SET shares=excluded.shares, value=excluded.value, cost=excluded.cost",
                    (pid, *r),
                )
            if con.execute("SELECT COUNT(*) FROM holding WHERE portfolio_id=?", (pid,)).fetchone()[0] > MAX_HOLDINGS:
                raise Invalid(f"A portfolio can have up to {MAX_HOLDINGS} holdings.")
    except sqlite3.IntegrityError as e:
        raise Invalid("There is already a portfolio with that name.") from e
    return True


def delete(con: sqlite3.Connection, pid: int) -> bool:
    with con:
        return con.execute("DELETE FROM portfolio WHERE id=?", (pid,)).rowcount > 0
