"""Every company's valuation inputs in one table: the data behind the Scenarios page.

The browser values the companies (`web/src/scenario.ts`, with the DCF in `engine.ts`), so moving a slider needs no
request and a static snapshot works like the server. Each row holds the defaults `valuation.run` starts from with
today's market inputs, so a company valued here and on its Valuation tab gives the same answer. What needs the
database is decided here:

- Market cap is the one at the latest close. A company without a close in the last MAX_CLOSE_LAG days (delisted, or
  never priced) can't be compared with a price, so it is left out.
- Banks, insurers, lenders and property companies are valued from their return on equity (equity.py). They have other
  inputs than the DCF's, so they are in a table of their own, `equity`, with the revenue and tax rate that turn a shift in
  margins or taxes into one in the return on equity.
- Companies whose latest figures ended more than 18 months before that close (`queries.STALE_DAYS`) are left out: they
  say little about today's price.
- `skipped` lists every company left out, by reason, so that the page can say what a segment's total misses.

Money is in millions of the reporting currency, market cap in millions of US dollars; `fx` is US dollars per unit.
"""

from __future__ import annotations

import sqlite3
import threading
from contextlib import nullcontext
from datetime import date
from typing import Any

from finkit import damodaran
from finkit import valuation as fv

from . import equity, filings, macro, metrics, queries, valuation

MAX_CLOSE_LAG = 35  # days a company's last close may be older than the newest close on file
FINANCIAL, NO_PRICE, NO_INPUTS, NO_FX, NO_SHARE, STALE = "financial", "price", "inputs", "fx", "security", "stale"
FIELDS = ("cap", "fx", "book")  # before the DCF inputs in every row
EQUITY_FIELDS = ("cap", "fx", "revenue", "tax")  # before the equity model's


def _caps(con: sqlite3.Connection) -> dict[str, tuple[str, float]]:
    """{ticker: (day, market cap in US dollars)} at the latest close, without those that stopped trading."""
    rows = con.execute(
        "SELECT entity_id, period_end, value FROM observation o WHERE entity_type='company' AND metric_key='market_cap' "
        "AND period_end = (SELECT MAX(period_end) FROM observation WHERE entity_type='company' "
        "AND entity_id=o.entity_id AND metric_key='market_cap')"
    ).fetchall()
    newest = con.execute("SELECT MAX(period_end) FROM observation WHERE metric_key=?", (metrics.PRICE,)).fetchone()[0]
    if not newest:
        return {}
    last = date.fromisoformat(newest)
    return {
        r[0]: (r[1], r[2])
        for r in rows
        if r[2] and r[2] > 0 and (last - date.fromisoformat(r[1])).days <= MAX_CLOSE_LAG
    }


def table(
    con: sqlite3.Connection, market: valuation.Market, live: macro.Live | None = None, lock: Any = None
) -> dict[str, Any]:
    """{as_of, market, fields, common, companies, skipped}. `common` holds the inputs that are the same for every
    company; each company's `v` follows `fields`. `lock` is taken per company, so that other requests get a turn."""
    lock = lock or nullcontext()
    with lock:
        caps = _caps(con)
        fx = queries.Fx(con)
        tickers = [r[0] for r in con.execute("SELECT DISTINCT ticker FROM membership ORDER BY ticker")]
    rows: dict[str, tuple[valuation.Start, dict[str, float]]] = {}
    own: dict[str, tuple[valuation.Start, dict[str, float]]] = {}
    skipped: dict[str, str] = {}
    for t in tickers:
        with lock:
            why, row = _row(con, t, market, live, caps.get(t), fx)
        if row is None:
            skipped[t] = why
        else:
            (rows if row[0].method == equity.FCFF else own)[t] = row
    keys = [k for k in next(iter(rows.values()))[1] if k not in FIELDS] if rows else []
    common = {k: v for k in keys if len({r[1][k] for r in rows.values()}) == 1 for v in [_first(rows)[k]]}
    fields = [*FIELDS, *(k for k in keys if k not in common)]
    own_fields = [*next(iter(own.values()))[1]] if own else [*EQUITY_FIELDS]
    every = {**rows, **own}
    used = next((s.live_used for s, _ in every.values() if s.live_used), {})
    return {
        "as_of": max((d for d, _ in caps.values()), default=None),
        "dataset": fv.dataset_label(market.market),
        # where the market-wide inputs come from; the date is null for Damodaran's January figures
        "market": {
            "risk_free": {"value": _market(every, "risk_free"), "date": used.get("risk_free", {}).get("date")},
            "erp": {"value": _market(every, "erp"), "date": used.get("erp", {}).get("date")},
        },
        "fields": fields,
        "common": common,
        "companies": {t: _packed(s, v, fields) for t, (s, v) in rows.items()},
        "equity": {
            "fields": own_fields,
            "companies": {t: {"m": s.method, **_packed(s, v, own_fields)} for t, (s, v) in own.items()},
        },
        "skipped": skipped,
    }


def _packed(s: valuation.Start, v: dict[str, float], fields: list[str]) -> dict[str, Any]:
    return {"cur": s.currency or "USD", "base": s.table.index[-1].date().isoformat(), "v": [v[k] for k in fields]}


def _first(rows: dict[str, tuple[valuation.Start, dict[str, float]]]) -> dict[str, float]:
    return next(iter(rows.values()))[1]


def _market(rows: dict[str, tuple[valuation.Start, dict[str, float]]], key: str) -> float | None:
    return _first(rows)[key] if rows else None


def _row(
    con: sqlite3.Connection,
    ticker: str,
    market: valuation.Market,
    live: macro.Live | None,
    cap: tuple[str, float] | None,
    fx: queries.Fx,
) -> tuple[str, tuple[valuation.Start, dict[str, float]] | None]:
    """(reason, None) for a company left out, else ("", (its start, its values))."""
    try:
        s = valuation.start(con, ticker, market, valuation.Request(), live)
    except valuation.Unavailable:
        if valuation.share_info(con, ticker).get("problem") == filings.NOT_COMMON:
            return NO_SHARE, None
        sic = con.execute("SELECT sic FROM company WHERE ticker = ?", (ticker,)).fetchone()[0]
        industry, _ = valuation.suggested_industry(con, ticker, sic)  # banks report no operating income
        return (FINANCIAL if industry in damodaran.FINANCIAL_INDUSTRIES else NO_INPUTS), None
    if cap is None:
        return NO_PRICE, None
    if (date.fromisoformat(cap[0]) - s.table.index[-1].date()).days > queries.STALE_DAYS:
        return STALE, None
    rate, _ = fx.to_usd(1.0, s.currency, cap[0])
    if not rate:
        return NO_FX, None
    linked = fv.LINKED if s.method == equity.FCFF else equity.LINKED
    values = {k: d.value for k, d in s.defaults.items() if k not in linked}
    if any(v is None or valuation._num(v) is None for v in values.values()):
        return NO_INPUTS, None
    if s.method != equity.FCFF:
        last = s.table.iloc[-1]
        # a REIT pays no tax on what it hands out
        tax = 0.0 if s.method == equity.FFO else fv._clean_rate(last["effective_tax"], fv.MARGINAL_TAX)
        size = {
            "cap": cap[1] / valuation.MILLION,
            "fx": rate,
            "revenue": last["revenue"] / valuation.MILLION,
            "tax": tax,
        }
        return "", (s, {**size, **values})
    return "", (s, {"cap": cap[1] / valuation.MILLION, "fx": rate, "book": s.book_equity_m, **values})


class Cache:
    """The table, rebuilt when the database or Damodaran's data changes (it takes several seconds for the whole market)."""

    def __init__(self) -> None:
        self._stamp: tuple | None = None
        self._table: dict[str, Any] | None = None
        self._building = threading.Lock()

    def get(self, con: sqlite3.Connection, market: valuation.Market, live: macro.Live | None, lock: Any) -> dict:
        with self._building:
            with lock:
                stamp = (con.execute("PRAGMA data_version").fetchone()[0], con.total_changes, id(market))
            if self._table is None or stamp != self._stamp:
                self._table, self._stamp = table(con, market, live, lock), stamp
            return self._table
