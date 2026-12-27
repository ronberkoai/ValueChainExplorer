"""Every company in one table: the data behind the screener and the comparison page.

The browser does the filtering and works out the percentiles among peers (`web/src/screen.ts`), so a static snapshot
screens exactly like the server does. The rules that need the database are here:

- Amounts are in US dollars: revenue at the annual average rate, market cap and EV from US closes.
- Only current figures count (`queries.current`); `older` gives the period of those from the last annual report when
  the company has a newer last-twelve-months period.
- Companies with an error in the stored data check carry it as `issue`; the percentiles leave them out.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from . import health, profit, queries, segprofit

SIZE = ("revenue", "market_cap", "enterprise_value")


def metric_keys(defs: list[dict[str, Any]]) -> list[str]:
    """What can be screened: size in dollars, then every metric that segments show a median for."""
    return [*SIZE, *(d["key"] for d in defs if d["aggregation"] == "median" and d["visible"])]


def figures(data: queries.Data, ticker: str, keys: list[str]) -> tuple[list[float | None], dict[str, str]]:
    """The company's current value of each key, in the order of `keys`, and {key: period} for the older ones."""
    ms = data.values.get(ticker, {})
    latest = (ms.get("revenue") or {}).get("period")
    values: list[float | None] = []
    older: dict[str, str] = {}
    for k in keys:
        v = ms.get(k)
        values.append(data.revenue_usd.get(ticker) if k == "revenue" else v["value"] if v else None)
        if v and latest and k not in SIZE and k not in queries.AT_CLOSE and v["period"] < latest:
            older[k] = v["period"]
    return values, older


def table(con: sqlite3.Connection, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """{as_of, metrics, links, companies}: `links` are the segments of every chain (the filter and the peer groups),
    and each company's `at` lists the leaf segments it is in with its share of revenue there. `worth` has its share of the
    company's profit in those it reports a profit for: what the Scenarios page splits its market value by."""
    ctx = {} if ctx is None else ctx
    data = queries._data(con, ctx)
    keys = metric_keys(data.defs)
    links: list[dict[str, Any]] = []
    placed: dict[str, list[list[Any]]] = {}
    worth: dict[str, dict[str, float]] = {}
    for (chain_id,) in con.execute("SELECT id FROM chain ORDER BY id").fetchall():
        idx = queries._index(con, chain_id, ctx)
        for link in sorted(idx.links.values(), key=lambda x: (x["level"], x["ord"])):
            links.append(
                {"chain": chain_id, **{k: link[k] for k in ("id", "name", "level")}, "parent": link["parent_id"]}
            )
        for leaf, members in idx.members.items():
            for t, share in members:
                placed.setdefault(t, []).append([leaf, round(share, 4)])
        margins = queries._margins(con, idx, ctx)
        series = profit._series(con, data, sorted({t for _, t in margins.gaps})) if margins.gaps else {}
        own = {t: (s["latest"][1] if s["latest"] else None, s["ends"]["latest"]) for t, s in series.items()}
        for t, parts in segprofit.worth(margins, own).items():
            worth.setdefault(t, {}).update({leaf: round(w, 4) for leaf, w in parts.items()})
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
            "price": ms["price"]["value"] if close and "price" in ms and ms["price"]["period"] == close else None,
            "stale": data.stale(t),
            "sample": any(v["source"] == "sample" for v in ms.values()),
            "issue": issues.get(t),
            "at": placed.get(t, []),
            "worth": worth.get(t),
            "values": values,
            "older": older,
        }
        # the table repeats these about 1,500 times: leave out what is empty
        companies.append({k: v for k, v in row.items() if k in ("at", "values") or v not in (None, False, {})})
    return {"as_of": max(closes, default=None), "metrics": keys, "links": links, "companies": companies}
