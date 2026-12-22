"""Every company in one table: the data behind the screener and the comparison page.

The browser does the filtering and works out the percentiles among peers (`web/src/screen.ts`), so a static snapshot
screens exactly like the server does. The rules that need the database are here:

- Amounts are in US dollars: revenue at the annual average rate, market cap and EV from US closes.
- A figure is only used while it is current. A metric a company stopped reporting keeps its last value in the
  database (a multiple from a profitable year two years ago, say), which would be wrong next to today's figures. So
  multiples count only at the latest close, and figures from filings only within MAX_LAG_DAYS of the company's
  latest revenue; `older` gives the period of those that are not from the latest one.
- Companies with an error in the stored data check carry it as `issue`; the percentiles leave them out.
"""

from __future__ import annotations

import sqlite3
from datetime import date
from typing import Any

from . import health, queries

SIZE = ("revenue", "market_cap", "enterprise_value")
MULTIPLES = ("ev_revenue", "ev_ebitda", "ev_ebit", "pe", "pb")
MAX_LAG_DAYS = 400  # the last annual report next to a newer LTM period


def metric_keys(defs: list[dict[str, Any]]) -> list[str]:
    """What can be screened: size in dollars, then every metric that segments show a median for."""
    return [*SIZE, *(d["key"] for d in defs if d["aggregation"] == "median" and d["visible"])]


def _days(earlier: str, later: str) -> int:
    return (date.fromisoformat(later) - date.fromisoformat(earlier)).days


def figures(data: queries.Data, ticker: str, keys: list[str]) -> tuple[list[float | None], dict[str, str]]:
    """The company's current value of each key, in the order of `keys`, and {key: period} for the older ones."""
    ms = data.values.get(ticker, {})
    latest = (ms.get("revenue") or {}).get("period")
    close = (ms.get("market_cap") or {}).get("period")
    values: list[float | None] = []
    older: dict[str, str] = {}
    for k in keys:
        v = ms.get(k)
        if k == "revenue":
            values.append(data.revenue_usd.get(ticker))
            continue
        if not v or v["value"] is None:
            values.append(None)
            continue
        if k in SIZE or k in MULTIPLES:
            values.append(v["value"] if v["period"] == close else None)
            continue
        lag = _days(v["period"], latest) if latest else 0
        values.append(v["value"] if lag <= MAX_LAG_DAYS else None)
        if 0 < lag <= MAX_LAG_DAYS:
            older[k] = v["period"]
    return values, older


def table(con: sqlite3.Connection, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """{as_of, metrics, links, companies}: `links` are the segments of every chain (the filter and the peer groups),
    and each company's `at` lists the leaf segments it is in with its share of revenue there."""
    ctx = {} if ctx is None else ctx
    data = queries._data(con, ctx)
    keys = metric_keys(data.defs)
    links: list[dict[str, Any]] = []
    placed: dict[str, list[list[Any]]] = {}
    for (chain_id,) in con.execute("SELECT id FROM chain ORDER BY id").fetchall():
        idx = queries._index(con, chain_id, ctx)
        for link in sorted(idx.links.values(), key=lambda x: (x["level"], x["ord"])):
            links.append(
                {"chain": chain_id, **{k: link[k] for k in ("id", "name", "level")}, "parent": link["parent_id"]}
            )
        for leaf, members in idx.members.items():
            for t, share in members:
                placed.setdefault(t, []).append([leaf, round(share, 4)])
    issues: dict[str, str] = {}
    for f in (health.load(con) or {"findings": []})["findings"]:
        if f["severity"] == health.ERROR:
            issues.setdefault(f["ticker"], f["text"])
    companies = []
    closes = []
    for r in con.execute("SELECT ticker, name, country FROM company ORDER BY ticker").fetchall():
        t = r["ticker"]
        ms = data.values.get(t)
        if not ms:
            continue
        values, older = figures(data, t, keys)
        rev = ms.get("revenue")
        close = (ms.get("market_cap") or {}).get("period")
        if close:
            closes.append(close)
        row = {
            "ticker": t,
            "name": r["name"],
            "country": r["country"],
            "period": rev["period"] if rev else None,
            "ltm": bool(rev) and rev["source"] == "sec-ltm",
            "close": close,
            "stale": data.stale(t),
            "sample": any(v["source"] == "sample" for v in ms.values()),
            "issue": issues.get(t),
            "at": placed.get(t, []),
            "values": values,
            "older": older,
        }
        # the table repeats these about 1,500 times: leave out what is empty
        companies.append({k: v for k, v in row.items() if k in ("at", "values") or v not in (None, False, {})})
    return {"as_of": max(closes, default=None), "metrics": keys, "links": links, "companies": companies}
