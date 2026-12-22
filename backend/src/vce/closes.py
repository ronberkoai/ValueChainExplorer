"""Price history: a close for every trading day of the last two years, and share-price returns against peers.

`vce closes` stores Massive's daily market summary, one request for every US stock on a day. The free plan goes back two
years and allows 5 requests a minute, so the first run takes about 1 hour 45 minutes; later runs fetch only the days
missing. Older days stay in the database, so the history grows past two years. (`vce prices` is separate: it keeps the
month-end closes that market caps and multiples are worked out from.)

Closes are stored as traded (`close_day`). When read they are adjusted for stock splits and for the spin-offs Massive
lists with a price factor. Dividends are not added, so returns are price returns, like the S&P 500 index they are
shown against. `data/listings.yaml` says where a company's closes are under an earlier ticker, and where a ticker
stood for another share. A segment's line is the median return of its companies since the start of the window, under the same rules
as its other medians.
"""

from __future__ import annotations

import json
import math
import sqlite3
import time
from bisect import bisect_right
from collections.abc import Callable
from datetime import date, timedelta
from itertools import pairwise
from typing import Any

from . import market, metrics, queries
from .market import Listing, listings

PAUSE = 12.1  # seconds between requests: the free plan allows 5 a minute
WINDOWS = (3, 6, 12, 24)  # months
NEW_HANDS = 60  # days without a close after which a ticker stands for another share
GAP_DAYS = 10  # a return needs a close this near the start of its window, and this recent
DAILY_UP_TO = 6  # months: longer windows are drawn weekly
MARKET_INDEX = "SP500"  # macro series the returns are shown against


# --------------------------------------------------------------------------- load


def store_day(
    con: sqlite3.Connection, day: date, closes: dict[str, float], changed: dict[str, Listing] | None = None
) -> int:
    """Store one day for the companies the database knows (BRK.B is BRK-B here), and that the day was fetched."""
    known = {r[0] for r in con.execute("SELECT ticker FROM company")}
    changed = listings() if changed is None else changed
    rows = {}
    for t, c in closes.items():
        tk = t if t in known else t.replace(".", "-")
        if tk in known and c > 0 and not (tk in changed and changed[tk].before(day)):
            rows[tk] = c
    for tk, x in changed.items():
        if tk in known and x.was and x.before(day) and closes.get(x.was, 0) > 0:
            rows[tk] = closes[x.was]
    con.executemany(
        "DELETE FROM close_day WHERE ticker=? AND day=?",
        [(t, str(day)) for t in changed if changed[t].before(day) and t not in rows],
    )
    con.executemany("INSERT OR REPLACE INTO close_day VALUES (?,?,?)", [(t, str(day), c) for t, c in rows.items()])
    con.execute("INSERT OR REPLACE INTO close_fetched VALUES (?,?)", (str(day), len(rows)))
    con.commit()
    return len(rows)


def missing_days(con: sqlite3.Connection, today: date, months: int = 24, full: bool = False) -> list[date]:
    """The weekdays of the last `months` months, up to yesterday, that were not fetched yet, oldest first."""
    have = set() if full else {r[0] for r in con.execute("SELECT day FROM close_fetched")}
    start = months_before(today, months) + timedelta(days=1)
    days = (start + timedelta(days=i) for i in range((today - start).days))
    return [d for d in days if d.weekday() < 5 and str(d) not in have]


def load(
    con: sqlite3.Connection,
    api_key: str | None,
    get: Callable[..., Any],
    today: date,
    *,
    months: int = 24,
    full: bool = False,
    pause: float = PAUSE,
    sleep: Callable[[float], None] = time.sleep,
    progress: Callable[[str], None] = print,
) -> int:
    """Fetch the missing days. Each is stored as it arrives, so a run that stops can be started again."""
    n = refused = 0
    changed = listings()
    days = missing_days(con, today, months, full)
    for i, d in enumerate(days):
        if i:
            sleep(pause)
        try:
            closes = market.fetch_day(d, api_key, get, sleep)
        except PermissionError:
            refused += 1
            if refused > 5 and not n:
                raise  # not one day too old for the plan, but no access at all
            progress(f"{d}: not in the plan")
            continue
        got = store_day(con, d, closes, changed)
        n += got
        progress(f"{d}: {got} closes ({len(days) - i - 1} days to go)")
    return n


# --------------------------------------------------------------------------- read


def months_before(d: date, months: int) -> date:
    y, m = divmod(d.year * 12 + d.month - 1 - months, 12)
    for day in range(d.day, 27, -1):
        try:
            return date(y, m + 1, day)
        except ValueError:
            continue
    return date(y, m + 1, min(d.day, 28))


def _factors(
    con: sqlite3.Connection, keys: tuple[str, ...] = ("splits", "spin_offs")
) -> dict[str, list[tuple[str, float]]]:
    """{ticker: [(day, new shares per old, or the price factor of a spin-off)]}"""
    out: dict[str, list[tuple[str, float]]] = {}
    for t, v in con.execute(
        f"SELECT entity_id, value FROM attribute WHERE entity_type='company' AND key IN ({','.join('?' * len(keys))})",
        keys,
    ):
        out.setdefault(t, []).extend((d, f) for d, f in json.loads(v))
    return out


Series = tuple[list[str], list[float]]  # days, adjusted closes


def _load(
    con: sqlite3.Connection, tickers: list[str] | None = None, ctx: dict[str, Any] | None = None
) -> dict[str, Series]:
    """{ticker: (days, closes adjusted for later splits and spin-offs)}. With `ctx` (a snapshot), read once."""
    if ctx is not None:
        if "closes" not in ctx:
            ctx["closes"] = _load(con)
        return ctx["closes"] if tickers is None else {t: s for t in tickers if (s := ctx["closes"].get(t))}
    where, args = "", []
    if tickers is not None:
        if not tickers:
            return {}
        where, args = f"WHERE ticker IN ({','.join('?' * len(tickers))})", tickers
    out: dict[str, Series] = {}
    for t, d, c in con.execute(f"SELECT ticker, day, close FROM close_day {where} ORDER BY ticker, day", args):
        days, closes = out.setdefault(t, ([], []))
        days.append(d)
        closes.append(c)
    factors = _factors(con)
    for t, (days, closes) in out.items():
        if cut := _new_hands(days):
            days, closes = out[t] = (days[cut:], closes[cut:])
        for day, f in factors.get(t, []):
            for i in range(bisect_right(days, day) - (day in days)):
                closes[i] /= f
    return out


def _new_hands(days: list[str]) -> int:
    """Where the ticker's current share starts: after the last long time without a close."""
    ds = [date.fromisoformat(d) for d in days]
    return next((i for i in range(len(ds) - 1, 0, -1) if (ds[i] - ds[i - 1]).days > NEW_HANDS), 0)


def newest(con: sqlite3.Connection) -> str | None:
    return con.execute("SELECT MAX(day) FROM close_fetched WHERE companies > 0").fetchone()[0]


def base(s: Series, start: str) -> float | None:
    """The close at the start of a window: the last one up to `start`, or the first just after it."""
    days, closes = s
    i = bisect_right(days, start) - 1
    near = lambda d: abs((date.fromisoformat(d) - date.fromisoformat(start)).days) <= GAP_DAYS  # noqa: E731
    if i >= 0 and near(days[i]):
        return closes[i]
    return closes[i + 1] if i + 1 < len(days) and near(days[i + 1]) else None


def first_day(con: sqlite3.Connection, default: date) -> date:
    r = con.execute("SELECT MIN(day) FROM close_fetched").fetchone()[0]
    return date.fromisoformat(r) if r else default


def _live(s: Series, last: str) -> bool:
    return (date.fromisoformat(last) - date.fromisoformat(s[0][-1])).days <= GAP_DAYS


def returns(s: Series, last: str) -> dict[str, float]:
    """{months: price return to the latest close}, for the windows the history covers; nothing for a share that stopped
    trading."""
    if not _live(s, last):
        return {}
    out = {}
    for m in WINDOWS:
        if b := base(s, str(months_before(date.fromisoformat(last), m))):
            out[str(m)] = s[1][-1] / b - 1
    return out


def latest(con: sqlite3.Connection) -> int:
    """Keep every company's three- and twelve-month return as company metrics, for segments, the screener and
    comparisons. Returns the values written."""
    last = newest(con)
    keys = tuple(metrics.RETURNS)
    con.execute(
        f"DELETE FROM observation WHERE entity_type='company' AND metric_key IN ({','.join('?' * len(keys))})", keys
    )
    rows = []
    for t, s in _load(con).items() if last else ():
        r = returns(s, last)
        for key, m in (("return_3m", "3"), ("return_12m", "12")):
            if m in r:
                rows.append((t, key, last, r[m], market.SOURCE, f"closes to {s[0][-1]}, without dividends"))
    con.executemany(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source, detail) "
        "VALUES ('company',?,?,?,?,NULL,?,?)",
        rows,
    )
    con.commit()
    return len(rows)


def volatility(closes: list[float]) -> float | None:
    """Standard deviation of daily log returns over the last year of trading, a year's worth."""
    year = closes[-253:]
    xs = [math.log(b / a) for a, b in pairwise(year)]
    if len(xs) < 60:
        return None
    mean = sum(xs) / len(xs)
    return math.sqrt(sum((x - mean) ** 2 for x in xs) / (len(xs) - 1) * 252)


def company_view(con: sqlite3.Connection, ticker: str, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """One company's daily closes (adjusted), returns, 12-month range and volatility."""
    row = con.execute("SELECT ticker FROM company WHERE ticker=?", (ticker.upper(),)).fetchone()
    if not row:
        raise queries.NotFound(f"company '{ticker}'")
    t = row[0]
    last = newest(con) if ctx is None else ctx.setdefault("newest_close", newest(con))
    days, closes = _load(con, [t], ctx).get(t, ([], []))
    if not days or not last:
        return {"ticker": t, "days": [], "closes": []}
    year = [c for d, c in zip(days, closes, strict=True) if d > str(months_before(date.fromisoformat(days[-1]), 12))]
    return {
        "ticker": t,
        "days": days,
        "closes": closes,
        "stopped": not _live((days, closes), last),
        "returns": returns((days, closes), last),
        "high": max(year),
        "low": min(year),
        "volatility": volatility(closes),
        "adjusted": sorted([d, f] for d, f in _factors(con, ("splits",)).get(t, []) if d > days[0]),
        "spin_offs": sorted(d for d, _ in _factors(con, ("spin_offs",)).get(t, []) if d > days[0]),
    }


def link_view(
    con: sqlite3.Connection, link_id: str, rules: queries.Rules | None = None, ctx: dict[str, Any] | None = None
) -> dict[str, Any]:
    """A segment's median price return (and middle half) through each window, next to the S&P 500's.

    Only companies that traded at the start of a window and still trade are in it, so everyone in the line is in it all
    the way. No line with fewer than `min_median` of them."""
    rules = rules or queries.Rules()
    idx = queries._index(con, queries._chain_of_link(con, link_id), ctx)
    data = queries._data(con, ctx)
    shares = idx.shares(link_id)
    cos = queries.segment(data, shares, rules)["companies"]
    prices = _load(con, list(shares), ctx)
    last = newest(con) if ctx is None else ctx.setdefault("newest_close", newest(con))
    out: dict[str, Any] = {"link_id": link_id, "as_of": last, "windows": {}}
    if not last:
        return out
    trading = [r[0] for r in con.execute("SELECT day FROM close_fetched WHERE companies > 0 ORDER BY day")]
    index = _index_series(con)
    end = date.fromisoformat(last)
    for m in WINDOWS:
        start = str(months_before(end, m))
        bases = {t: b for t, s in prices.items() if _live(s, last) and (b := base(s, start))}
        who = [t for t in bases if cos[t]["core"]]
        if len(who) < rules.min_median:
            who = list(bases)
        if len(who) < rules.min_median:
            continue
        days = [d for d in trading if d >= start]
        if m > DAILY_UP_TO:
            days = days[::-5][::-1]
        maps = {t: _at(prices[t], days) for t in who}
        w: dict[str, Any] = {"n": len(who), "days": days, "median": [], "p25": [], "p75": []}
        for i in range(len(days)):
            xs = [v / bases[t] - 1 for t in who if (v := maps[t][i]) is not None]
            for name, p in (("median", 0.5), ("p25", 0.25), ("p75", 0.75)):
                w[name].append(queries.quantile(xs, p) if len(xs) >= rules.min_median else None)
        if index and (b := base(index, start)):
            w["market"] = [v / b - 1 if v is not None else None for v in _at(index, days)]
        out["windows"][str(m)] = w
    return out


def _at(s: Series, days: list[str]) -> list[float | None]:
    """The close on each day, or the last one before it (None before the first)."""
    out = []
    for d in days:
        i = bisect_right(s[0], d) - 1
        out.append(s[1][i] if i >= 0 else None)
    return out


def _index_series(con: sqlite3.Connection) -> Series | None:
    if not con.execute("SELECT 1 FROM sqlite_master WHERE name='macro_observation'").fetchone():
        return None
    rows = con.execute(
        "SELECT date, value FROM macro_observation WHERE series_id=? AND value IS NOT NULL ORDER BY date",
        (MARKET_INDEX,),
    ).fetchall()
    return ([r[0] for r in rows], [r[1] for r in rows]) if rows else None
