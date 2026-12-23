"""Market values: share prices, then market cap, net debt, enterprise value and valuation multiples per company.

Prices are end-of-day closes stored as `price` observations (period_end = trading day). `vce prices` loads them from
Massive's daily market summary (one request prices every US-listed stock on a day; free Basic plan, 2 years of
history, needs MASSIVE_API_KEY), for the latest trading day and each month-end of the last two years.

`compute` then writes, for every fiscal year-end with a close within PRICE_WINDOW days before it, and for the latest
close (on the latest 10-K's figures), the metrics in MARKET_METRICS. Net debt needs no price, so every fiscal year
has it. Values use the listed shares of that balance sheet (the latest count for the latest close; ADSs for an ADR,
see filings.py) and closes not adjusted for later splits, so price x shares is the market cap of the day. Market
values are in US dollars: a foreign filer's figures are converted at the year's average rate (data/fx.yaml) for its
enterprise value and multiples; net debt at a fiscal year-end stays in the reporting currency.
"""

from __future__ import annotations

import json
import math
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import date, timedelta
from fractions import Fraction
from pathlib import Path
from typing import Any

from . import config, metrics, queries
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


def _get(
    url: str,
    params: dict[str, Any] | None,
    api_key: str | None,
    get: Callable[..., Any],
    sleep: Callable[[float], None],
    tries: int = 6,
) -> Any:
    """One request to Massive, waiting out the free plan's limit of 5 a minute (429)."""
    for _ in range(tries):
        r = get(url, params=params, headers={"Authorization": f"Bearer {api_key}"} if api_key else {}, timeout=60)
        if r.status_code != 429:
            break
        sleep(15)
    if r.status_code in (401, 403):
        raise PermissionError("Massive refused the request: set MASSIVE_API_KEY or store the key for api.massive.com.")
    r.raise_for_status()
    return r


def fetch_day(
    day: date, api_key: str | None, get: Callable[..., Any], sleep: Callable[[float], None] = time.sleep, tries: int = 6
) -> dict[str, float]:
    """{ticker: close} for every US stock that traded on `day` (empty on a market holiday or weekend).

    Without `api_key` no Authorization header is sent: the network proxy adds it when the key is stored as a
    network secret for api.massive.com."""
    r = _get(
        f"{API_BASE}/v2/aggs/grouped/locale/us/market/stocks/{day.isoformat()}",
        {"adjusted": "false"},
        api_key,
        get,
        sleep,
        tries,
    )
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


def prices_from_closes(con: sqlite3.Connection) -> str | None:
    """Bring the prices that market values rest on (each month's last close, and the latest) up to date from the daily
    closes (closes.py), without asking Massive again. Returns the day of the latest close."""
    days = [r[0] for r in con.execute("SELECT MAX(day) FROM close_fetched WHERE companies>0 GROUP BY substr(day,1,7)")]
    con.executemany(
        """INSERT OR IGNORE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source, detail)
           SELECT 'company', ticker, ?, day, close, 'USD', ?, 'close on ' || day || ', not split-adjusted'
           FROM close_day WHERE day=?""",
        [(PRICE, SOURCE, d) for d in days],
    )
    # a day of the running month gives way to a newer one; a share that has stopped trading keeps its last
    con.execute(
        """DELETE FROM observation WHERE entity_type='company' AND metric_key=? AND source=? AND EXISTS (
             SELECT 1 FROM observation n WHERE n.entity_type='company' AND n.entity_id=observation.entity_id
             AND n.metric_key=observation.metric_key AND n.source=observation.source
             AND n.period_end > observation.period_end
             AND substr(n.period_end,1,7) = substr(observation.period_end,1,7))""",
        (PRICE, SOURCE),
    )
    con.commit()
    return max(days, default=None)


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


def _spin_off(x: dict[str, Any]) -> bool:
    """True for a price adjustment after a spin-off, which Massive lists as a forward split of, say, 1,226 for 1,000
    (FedEx in 2026): the number of shares stays the same."""
    ratio = Fraction(str(x["split_to"])) / Fraction(str(x["split_from"]))
    return x.get("adjustment_type") == "forward_split" and ratio.denominator > 10


@dataclass(frozen=True)
class Listing:
    """What data/listings.yaml says about a company's ticker."""

    since: date | None = None  # the first day the ticker stands for this share
    was: str | None = None  # the ticker its closes are under before that day, None for none
    spin_offs: tuple[tuple[str, float], ...] = ()  # those Massive doesn't list: day, price before / price after
    reason: str = ""

    def before(self, day: date) -> bool:
        return self.since is not None and day < self.since


def listings(path: str | Path | None = None) -> dict[str, Listing]:
    import yaml

    p = Path(path) if path is not None else config.listings_file()
    out = {}
    for ticker, x in (yaml.safe_load(p.read_text(encoding="utf-8")) or {}).items() if p.exists() else ():
        if not isinstance(ticker, str) or not isinstance(x.get("was", ""), str):
            raise ValueError(f"Quote the tickers of {ticker!r}: YAML reads one as something else")
        if unknown := set(x) - {*Listing.__dataclass_fields__}:
            raise ValueError(f"{ticker}: unknown {', '.join(sorted(unknown))}")
        if not (x.get("since") or x.get("spin_offs")) or not (x.get("was") or x.get("reason")):
            raise ValueError(f"{ticker}: needs a day (since) or spin-offs, and an earlier ticker (was) or a reason")
        spun = tuple((str(s["day"]), float(s["factor"])) for s in x.get("spin_offs", ()))
        out[ticker] = Listing(x.get("since"), x.get("was"), spun, x.get("reason", ""))
    return out


def load_splits(
    con: sqlite3.Connection,
    api_key: str | None,
    get: Callable[..., Any],
    since: date,
    today: date,
    sleep: Callable[[float], None] = time.sleep,
    changed: dict[str, Listing] | None = None,
) -> int:
    """Store the stock splits executed from `since` to `today` as the company attribute 'splits' ([[day, new shares per
    old]]). A share count in a filing is from before a later split, the close from after it. Spin-offs go to 'spin_offs' as
    [[day, price before / price after]]: they matter to past prices (closes.py) and not to share counts.
    An event under a company's earlier ticker is its own; one under its ticker before it took it is not (listings.yaml)."""
    known = {r[0] for r in con.execute("SELECT ticker FROM company")}
    changed = listings() if changed is None else changed
    earlier = {x.was: (t, x) for t, x in changed.items() if x.was and t in known}
    found: dict[str, dict[str, dict[str, float]]] = {"splits": {}, "spin_offs": {}}
    for t, x in changed.items():
        if t in known and x.spin_offs:
            found["spin_offs"][t] = dict(x.spin_offs)
    url = f"{API_BASE}/stocks/v1/splits"
    params: dict[str, Any] | None = {
        "execution_date.gte": since.isoformat(),
        "execution_date.lte": today.isoformat(),
        "limit": 1000,
    }
    while url:
        r = _get(url, params, api_key, get, sleep)
        body = r.json()
        for x in body.get("results") or []:
            tk = x["ticker"] if x["ticker"] in known else x["ticker"].replace(".", "-")
            if not (x.get("split_from") and x.get("split_to")):
                continue
            key, day = "spin_offs" if _spin_off(x) else "splits", date.fromisoformat(x["execution_date"])
            if tk in known and not (tk in changed and changed[tk].before(day)):
                found[key].setdefault(tk, {})[str(day)] = x["split_to"] / x["split_from"]
            now, listing = earlier.get(x["ticker"], (None, None))
            if now and listing and day <= listing.since:  # a split on the day of the new name can be under the old one
                found[key].setdefault(now, {})[str(day)] = x["split_to"] / x["split_from"]
        url, params = body.get("next_url"), None
        if url and not url.startswith(API_BASE + "/"):
            break  # the key goes to the API only
    for key, by_ticker in found.items():
        con.execute("DELETE FROM attribute WHERE entity_type='company' AND key=?", (key,))
        con.executemany(
            "INSERT INTO attribute VALUES ('company', ?, ?, ?)",
            [(t, key, json.dumps(sorted(d.items()))) for t, d in by_ticker.items()],
        )
    con.execute("INSERT OR REPLACE INTO attribute VALUES ('dataset', 'all', 'splits', ?)", (json.dumps(str(today)),))
    con.commit()
    return sum(len(d) for d in found["splits"].values())


# --------------------------------------------------------------------------- market values


def _ok(x: Any) -> bool:
    return x is not None and isinstance(x, float | int) and math.isfinite(x)


def _row_values(fin: dict[str, float], price: float, shares: float, own: float = 1.0) -> dict[str, float]:
    """Market cap, enterprise value and multiples from one year's figures, a close and a share count.

    `own` is the part of the shares that net income and book equity belong to: less than 1 when the count includes
    units of outside owners (an Up-C)."""
    out: dict[str, float] = {}
    mcap = price * shares
    out["market_cap"] = mcap
    ni, book = fin.get("common_income", fin.get("net_income")), fin.get("common_equity", fin.get("book_equity"))
    ffo = fin.get("ffo_common")
    if _ok(ni) and ni > 0:
        out["pe"] = mcap * own / ni
    if _ok(book) and book > 0:
        out["pb"] = mcap * own / book
    if _ok(ffo) and ffo > 0:
        out["p_ffo"] = mcap * own / ffo
    nd = net_debt(fin)  # what follows needs it; many banks and insurers report no debt total
    if nd is None:
        return out
    minority = fin.get("minority_interests")
    ev = mcap + nd + (minority if _ok(minority) else 0.0)
    out["enterprise_value"] = ev
    rev, ebit, da = fin.get("revenue"), fin.get("operating_income"), fin.get("depreciation_amortization")
    if _ok(rev) and rev > 0:
        out["ev_revenue"] = ev / rev
    if _ok(ebit) and ebit > 0:
        out["ev_ebit"] = ev / ebit
    if _ok(ebit) and _ok(da) and ebit + da > 0:
        out["ev_ebitda"] = ev / (ebit + da)
    return out


def net_debt(fin: dict[str, float]) -> float | None:
    debt, cash = fin.get("total_debt"), fin.get("cash_and_securities")
    return debt - cash if _ok(debt) and _ok(cash) else None


def _own_closes(
    prices: list[tuple[date, float, str]], factor: Callable[[str, str], float]
) -> list[tuple[date, float, str]]:
    """The closes since the ticker last changed hands: months without one, then a price 3 times off, splits aside
    (BNY was a BlackRock fund until Bank of New York Mellon took the ticker in 2026)."""
    start = 0
    for i, ((d0, a, _), (d1, b, _)) in enumerate(zip(prices, prices[1:], strict=False)):
        if (d1 - d0).days > 70 and a > 0 and not 1 / 3 < b * factor(d0.isoformat(), d1.isoformat()) / a < 3:
            start = i + 1
    return prices[start:]


def compute(con: sqlite3.Connection, ticker: str) -> int:
    """Rewrite one company's market values from its stored financials and closes. Returns rows written."""
    con.execute(
        f"DELETE FROM observation WHERE entity_type='company' AND entity_id=? "
        f"AND metric_key IN ({','.join('?' * len(MARKET_METRICS))})",
        (ticker, *MARKET_METRICS),
    )
    table, shares_latest, currency = val.load_table(con, ticker)
    if table.empty and not shares_latest:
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
    prices = _own_closes(prices, lambda a, b: val.split_factor(con, ticker, a, b))
    currency = currency or "USD"
    fx = queries.Fx(con)
    info = val.share_info(con, ticker)
    own = info["listed"] / info["total"] if info.get("units") else 1.0
    each = f" ADSs of {info['ads']:g} shares" if info.get("ads", 1) != 1 else " shares"
    rows: list[tuple[str, str, float, str | None, str, str]] = []  # key, period, value, unit, source, detail

    def add(end: date, vals: dict[str, float], source: str, detail: str, unit: str = "USD") -> None:
        for k, v in vals.items():
            rows.append((k, end.isoformat(), v, unit if MARKET_METRICS[k][1] == "amount" else None, source, detail))

    def usd(fin: dict[str, float], day: date) -> tuple[dict[str, float], str]:
        """A year's figures in US dollars, and the rate used; nothing without a rate (then only the market cap)."""
        rate, note = fx.to_usd(1.0, currency, day.isoformat())
        if rate is None:
            return {}, f"; {note}"
        return {k: v * rate for k, v in fin.items()}, f"; {note}" if note else ""

    last = max(years, default=None)
    ltm = val.ltm_end(con, ticker)
    basis = (
        "no annual report yet"
        if last is None
        else f"the last twelve months to {last} (10-K + 10-Qs)"
        if ltm == last
        else f"10-K FY ending {last}"
    )
    for end, fin in years.items():
        nd = net_debt(fin)
        if nd is not None:
            if end == ltm:
                add(
                    end,
                    {"net_debt": nd},
                    val.SEC_LTM,
                    "total debt - cash and marketable securities, latest 10-Q",
                    currency,
                )
            else:
                add(end, {"net_debt": nd}, val.SEC, "total debt - cash and marketable securities, 10-K", currency)
        if end == ltm:  # past market values sit at fiscal year-ends; the latest close uses the LTM
            continue
        near = [p for p in prices if end - timedelta(days=PRICE_WINDOW) <= p[0] <= end]
        sh = fin.get("shares_outstanding") or shares_latest
        if near and sh:
            day, close, src = near[-1]
            detail = f"close {close:,.2f} on {day} x {sh / 1e6:,.1f}M{each}; 10-K FY ending {end}"
            figures, note = usd(fin, end)
            add(end, _row_values(figures, close, sh, own), src, detail + note)
    if prices and (last is None or prices[-1][0] > last):
        day, close, src = prices[-1]
        fin = years.get(last, {})
        sh = shares_latest or fin.get("shares_outstanding")
        if sh:
            figures, note = usd(fin, day)
            vals = _row_values(figures, close, sh, own)
            if (nd := net_debt(figures)) is not None:
                vals["net_debt"] = nd
            add(
                day,
                vals,
                src,
                f"close {close:,.2f} on {day} x {sh / 1e6:,.1f}M{each}; figures from {basis}{note}",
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
            "SELECT DISTINCT entity_id FROM observation WHERE entity_type='company' AND metric_key IN (?,?)",
            (metrics.FIN_PREFIX + "revenue", metrics.SHARES_LATEST),
        )
    ]
    return sum(compute(con, t) for t in tickers)
