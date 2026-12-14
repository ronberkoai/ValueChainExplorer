"""Market values: share prices, then market cap, net debt, enterprise value and valuation multiples per company.

Prices are end-of-day closes stored as `price` observations (period_end = trading day). `vce prices` loads them from
Massive's daily market summary (one request prices every US-listed stock on a day; free Basic plan, 2 years of
history, needs MASSIVE_API_KEY), for the latest trading day and each month-end of the last two years.

`compute` then writes, for every fiscal year-end with a close within PRICE_WINDOW days before it, and for the latest
close (on the latest 10-K's figures), the metrics in MARKET_METRICS. Net debt needs no price, so every fiscal year
has it. Values use the share count of that balance sheet (the latest cover page for the latest close) and closes not
adjusted for later splits, so price x shares is the market cap of the day. Only companies filing in US dollars get
price-based values: an ADR's price and its filer's per-share figures don't match.
"""

from __future__ import annotations

import math
import sqlite3
import time
from collections.abc import Callable
from datetime import date, timedelta
from typing import Any

from . import metrics
from . import valuation as val

PRICE = metrics.PRICE
MARKET_METRICS = metrics.MARKET
PRICE_WINDOW = 35  # days: a month-end close stands in for a fiscal year-end up to this far after it
SOURCE = "massive"
API_BASE = "https://api.massive.com"


# --------------------------------------------------------------------------- prices


def month_ends(today: date, months: int = 24) -> list[date]:
    """The last calendar day of each of the `months` months before today's month, newest first."""
    out, d = [], today.replace(day=1) - timedelta(days=1)
    for _ in range(months):
        out.append(d)
        d = d.replace(day=1) - timedelta(days=1)
    return out


def fetch_day(
    day: date, api_key: str | None, get: Callable[..., Any], sleep: Callable[[float], None] = time.sleep, tries: int = 6
) -> dict[str, float]:
    """{ticker: close} for every US stock that traded on `day` (empty on a market holiday or weekend).

    Without `api_key` no Authorization header is sent: the network proxy adds it when the key is stored as a
    network secret for api.massive.com."""
    for _ in range(tries):  # the free plan allows 5 requests a minute: wait out 429s
        r = get(
            f"{API_BASE}/v2/aggs/grouped/locale/us/market/stocks/{day.isoformat()}",
            params={"adjusted": "false"},
            headers={"Authorization": f"Bearer {api_key}"} if api_key else {},
            timeout=60,
        )
        if r.status_code != 429:
            break
        sleep(15)
    if r.status_code in (401, 403):
        raise PermissionError("Massive refused the request: set MASSIVE_API_KEY or store the key for api.massive.com.")
    r.raise_for_status()
    return {x["T"]: float(x["c"]) for x in r.json().get("results") or [] if x.get("T") and x.get("c")}


def last_trading_close(
    day: date, api_key: str, get: Callable[..., Any], back: int = 6
) -> tuple[date, dict[str, float]]:
    """The closes of `day`, or of the nearest earlier day the market was open (weekends, holidays)."""
    for i in range(back + 1):
        d = day - timedelta(days=i)
        closes = fetch_day(d, api_key, get)
        if closes:
            return d, closes
    return day, {}


def store_prices(con: sqlite3.Connection, day: date, closes: dict[str, float], source: str = SOURCE) -> int:
    """Store closes for the companies the database knows. Tickers like BRK-B match BRK.B."""
    known = {r[0] for r in con.execute("SELECT ticker FROM company")}
    n = 0
    for t, c in closes.items():
        tk = t if t in known else t.replace(".", "-")
        if tk not in known:
            continue
        con.execute(
            """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source,
               detail) VALUES ('company',?,?,?,?,'USD',?,?)""",
            (tk, PRICE, day.isoformat(), c, source, f"close on {day.isoformat()}, not split-adjusted"),
        )
        n += 1
    con.commit()
    return n


def load_prices(
    con: sqlite3.Connection,
    api_key: str | None,
    get: Callable[..., Any],
    today: date,
    months: int = 24,
    progress: Callable[[str], None] = print,
) -> int:
    """Latest close plus month-end closes for `months` months: months + 1 requests or a few more around holidays."""
    n = 0
    days = [today - timedelta(days=1), *month_ends(today, months)]
    for d in days:
        got, closes = last_trading_close(d, api_key, get)
        n += store_prices(con, got, closes)
        progress(f"{got}: {len(closes)} closes")
    return n


# --------------------------------------------------------------------------- market values


def _ok(x: Any) -> bool:
    return x is not None and isinstance(x, float | int) and math.isfinite(x)


def _row_values(fin: dict[str, float], price: float, shares: float) -> dict[str, float]:
    """Market cap, enterprise value and multiples from one year's figures, a close and a share count."""
    out: dict[str, float] = {}
    mcap = price * shares
    out["market_cap"] = mcap
    nd = net_debt(fin)
    if nd is None:
        return out
    minority = fin.get("minority_interests")
    ev = mcap + nd + (minority if _ok(minority) else 0.0)
    out["enterprise_value"] = ev
    rev, ebit, da = fin.get("revenue"), fin.get("operating_income"), fin.get("depreciation_amortization")
    ni, book = fin.get("net_income"), fin.get("book_equity")
    if _ok(rev) and rev > 0:
        out["ev_revenue"] = ev / rev
    if _ok(ebit) and ebit > 0:
        out["ev_ebit"] = ev / ebit
    if _ok(ebit) and _ok(da) and ebit + da > 0:
        out["ev_ebitda"] = ev / (ebit + da)
    if _ok(ni) and ni > 0:
        out["pe"] = mcap / ni
    if _ok(book) and book > 0:
        out["pb"] = mcap / book
    return out


def net_debt(fin: dict[str, float]) -> float | None:
    debt, cash = fin.get("total_debt"), fin.get("cash_and_securities")
    return debt - cash if _ok(debt) and _ok(cash) else None


def compute(con: sqlite3.Connection, ticker: str) -> int:
    """Rewrite one company's market values from its stored financials and closes. Returns rows written."""
    con.execute(
        f"DELETE FROM observation WHERE entity_type='company' AND entity_id=? "
        f"AND metric_key IN ({','.join('?' * len(MARKET_METRICS))})",
        (ticker, *MARKET_METRICS),
    )
    table, shares_latest, currency = val.load_table(con, ticker)
    if table.empty:
        con.commit()
        return 0
    years = {end.date(): {k: v for k, v in row.items() if _ok(v)} for end, row in table.iterrows()}
    prices = [
        (date.fromisoformat(r[0]), r[1], r[2])
        for r in con.execute(
            "SELECT period_end, value, source FROM observation WHERE entity_type='company' AND entity_id=? "
            "AND metric_key=? ORDER BY period_end",
            (ticker, PRICE),
        )
    ]
    usd = (currency or "USD") == "USD"
    rows: list[tuple[str, str, float, str | None, str, str]] = []  # key, period, value, unit, source, detail

    def add(end: date, vals: dict[str, float], source: str, detail: str) -> None:
        for k, v in vals.items():
            rows.append((k, end.isoformat(), v, "USD" if MARKET_METRICS[k][1] == "amount" else None, source, detail))

    last = max(years)
    ltm = val.ltm_end(con, ticker)
    basis = f"the last twelve months to {last} (10-K + 10-Qs)" if ltm == last else f"10-K FY ending {last}"
    for end, fin in years.items():
        nd = net_debt(fin)
        if nd is not None:
            if end == ltm:
                add(end, {"net_debt": nd}, val.SEC_LTM, "total debt - cash and marketable securities, latest 10-Q")
            else:
                add(end, {"net_debt": nd}, val.SEC, "total debt - cash and marketable securities, 10-K")
        if not usd or end == ltm:  # past market values sit at fiscal year-ends; the latest close uses the LTM
            continue
        near = [p for p in prices if end - timedelta(days=PRICE_WINDOW) <= p[0] <= end]
        # balance-sheet shares of that year; else the latest cover page's (many filers tag only the cover page)
        sh = fin.get("shares_outstanding") or shares_latest
        which = "shares" if fin.get("shares_outstanding") else "shares (latest cover page)"
        if near and sh:
            day, close, src = near[-1]
            detail = f"close {close:,.2f} on {day} x {sh / 1e6:,.1f}M {which}; 10-K FY ending {end}"
            add(end, _row_values(fin, close, sh), src, detail)
    if usd and prices and prices[-1][0] > last:
        day, close, src = prices[-1]
        fin = years[last]
        sh = shares_latest or fin.get("shares_outstanding")
        if sh:
            vals = _row_values(fin, close, sh)
            if (nd := net_debt(fin)) is not None:
                vals["net_debt"] = nd
            add(
                day,
                vals,
                src,
                f"close {close:,.2f} on {day} x {sh / 1e6:,.1f}M shares; figures from {basis}",
            )
    con.executemany(
        """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source, detail)
           VALUES ('company',?,?,?,?,?,?,?)""",
        [(ticker, *r) for r in rows],
    )
    con.commit()
    return len(rows)


def compute_all(con: sqlite3.Connection) -> int:
    tickers = [
        r[0]
        for r in con.execute(
            "SELECT DISTINCT entity_id FROM observation WHERE entity_type='company' AND metric_key=?",
            (metrics.FIN_PREFIX + "revenue",),
        )
    ]
    return sum(compute(con, t) for t in tickers)
