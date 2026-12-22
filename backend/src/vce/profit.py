"""Profit pools: who earns the profit along a chain, how that moved over the years, and how concentrated each stage is.

Rules (see README):
- A company's profit in a segment is its revenue in the segment (revenue in USD x share) x its operating margin there. That
  margin comes from the segment profit the company reports (segprofit.py), less its part of the costs it leaves out of them.
  Where a company split over segments reports none that fits, its company-wide margin is used, which spreads its profit by
  revenue. `reported_usd`, `wider_usd` and `split_usd` say how much of a pool rests on each.
- Banks, insurers and others that report no operating income count with pre-tax profit instead (basis "pretax"). The
  basis is chosen once per company, from its latest period, so its series never mixes the two.
- Every year uses today's companies and shares, like `queries.link_history`. All stages share the chain's periods: the
  fiscal years most companies have filed, then each company's latest figures (last twelve months where there is a 10-Q).
- Concentration is measured on segment revenue among the companies listed here: the Herfindahl index (HHI, 0 to 1) and
  1/HHI, the number of equal-sized suppliers it amounts to. Leaders without SEC filings are not in it (`others`).
"""

from __future__ import annotations

import sqlite3
from datetime import date
from typing import Any

from . import queries, segprofit

PRETAX = "fin_pretax_income"
FIRST_YEAR = 0.9  # see _periods
TOP = 10  # companies listed per stage


def _recent(margins: dict[str, float], last: str | None) -> float | None:
    """The latest margin by period, unless it is too old next to `last`, the company's latest revenue."""
    p = max(margins, default=None)
    if p is None or last is None or (date.fromisoformat(last) - date.fromisoformat(p)).days > queries.MAX_LAG_DAYS:
        return None
    return margins[p]


def _series(con: sqlite3.Connection, data: queries.Data, tickers: list[str]) -> dict[str, dict[str, Any]]:
    """{ticker: {basis, years: {fiscal year: (revenue USD, margin)}, latest: (revenue USD, margin) | None, ends}}, with
    company-wide margins; `ends` gives the period end of every year and of "latest"."""
    raw: dict[str, dict[str, dict[str, sqlite3.Row]]] = {}  # ticker -> metric -> period -> row
    marks = ",".join("?" * len(tickers))
    for r in con.execute(
        f"SELECT entity_id, metric_key, period_end, value, unit, source FROM observation WHERE entity_type = 'company' "
        f"AND metric_key IN ('revenue', 'operating_margin', '{PRETAX}') AND value IS NOT NULL "
        f"AND entity_id IN ({marks})",
        tickers,
    ):
        raw.setdefault(r["entity_id"], {}).setdefault(r["metric_key"], {})[r["period_end"]] = r
    fx = queries.Fx(con)
    out: dict[str, dict[str, Any]] = {}
    for t, ms in raw.items():
        revenue = ms.get("revenue", {})
        operating = {p: r["value"] for p, r in ms.get("operating_margin", {}).items()}
        pretax = {
            p: r["value"] / revenue[p]["value"]
            for p, r in ms.get(PRETAX, {}).items()
            if p in revenue and revenue[p]["value"] > 0 and revenue[p]["unit"] == r["unit"]
        }
        last = max(revenue, default=None)
        basis, margins, now = "operating", operating, _recent(operating, last)
        if now is None and (alt := _recent(pretax, last)) is not None:
            basis, margins, now = "pretax", pretax, alt
        years, ends = {}, {"latest": last}
        for p in sorted(revenue):
            r = revenue[p]
            if r["source"] in ("sample", "sec-ltm"):
                continue
            usd, _ = fx.to_usd(r["value"], r["unit"], p)
            if usd is not None:
                years[queries.fiscal_year(p)] = (usd, margins.get(p))
                ends[queries.fiscal_year(p)] = p
        latest = (data.revenue_usd[t], now) if t in data.revenue_usd else None
        out[t] = {"basis": basis, "years": years, "latest": latest, "ends": ends}
    return out


def _periods(data: queries.Data, series: dict[str, dict[str, Any]]) -> tuple[list[int], str]:
    """The fiscal years to show, and the label of the latest column.

    Shares of a chain's profit only compare between years with the same companies in them, so the first year is the
    first to have companies with FIRST_YEAR of today's revenue (a filer's oldest stored year depends on when its year
    ends). A last year that fewer than 80% have filed is left out, as in `queries.link_history`."""
    have = {t: s for t, s in series.items() if s["years"]}
    now = {t: s["latest"][0] if s["latest"] else 0 for t, s in have.items()}
    total = sum(now.values())
    years = sorted({y for s in have.values() for y in s["years"]})
    while len(years) > 1 and sum(now[t] for t, s in have.items() if years[0] in s["years"]) < FIRST_YEAR * total:
        years.pop(0)
    while len(years) > 1 and sum(years[-1] in s["years"] for s in have.values()) < 0.8 * len(have):
        years.pop()
    ends = [
        date.fromisoformat(v["period"])
        for t in series
        if (v := data.values.get(t, {}).get("revenue")) and v["source"] == "sec-ltm"
    ]
    return years, queries.ltm_label(max(sorted(set(ends)), key=ends.count)) if ends else "Latest"


def _stage(
    shares: dict[str, float],
    series: dict[str, dict[str, Any]],
    years: list[int],
    margins: segprofit.Margins,
    split: dict[str, list[tuple[str, float]]],
) -> dict[str, Any]:
    """One segment's pool in every period, and its companies' part of it. `split`: each company's leaves in it."""

    def at(t: str, i: int) -> tuple[float, float | None] | None:
        s = series.get(t)
        got = s and (s["years"].get(years[i]) if i < len(years) else s["latest"])
        if not got or got[0] <= 0:
            return None
        end = s["ends"].get(years[i] if i < len(years) else "latest")
        placed = sum(share for _, share in split[t])
        parts = [(share, margins.margin(leaf, t, got[1], end)) for leaf, share in split[t]]
        margin = None if got[1] is None else sum(share * m for share, m in parts) / placed
        return got[0] * shares[t], margin

    def by_source(t: str) -> dict[str, float]:
        """The company's latest profit here in USD, by what its margin rests on."""
        rev, own = series[t]["latest"]
        out: dict[str, float] = {}
        for leaf, share in split[t]:
            src = margins.info[leaf, t]["source"]
            m = margins.margin(leaf, t, own, series[t]["ends"]["latest"])
            out[src] = out.get(src, 0.0) + abs(rev * share * m)
        if set(out) == {"company"} and shares[t] >= 0.995:
            return {"whole": out["company"]}  # all of it is here, so its own margin is the right one
        return out

    n = len(years) + 1
    cols = [{t: v for t in shares if (v := at(t, i))} for i in range(n)]
    now = {t: rev for t, (rev, _) in cols[-1].items()}
    pool = sum(now.values())
    out: dict[str, list[Any]] = {k: [] for k in ("revenue", "profit", "margin", "coverage", "hhi", "top_share")}
    for col in cols:
        total = sum(rev for rev, _ in col.values())
        counted = {t: (rev, m) for t, (rev, m) in col.items() if m is not None}
        base = sum(rev for rev, _ in counted.values())
        profit = sum(rev * m for rev, m in counted.values())
        out["revenue"].append(total if col else None)
        out["profit"].append(profit if counted else None)
        out["margin"].append(profit / base if counted else None)
        # how much of today's stage this column's profit covers, by today's revenue
        out["coverage"].append(sum(now.get(t, 0) for t in counted) / pool if pool else 0)
        out["hhi"].append(sum((rev / total) ** 2 for rev, _ in col.values()) if col else None)
        out["top_share"].append(max(rev for rev, _ in col.values()) / total if col else None)
    latest = {t: rev * m for t, (rev, m) in cols[-1].items() if m is not None}
    rests = {t: by_source(t) for t in latest}
    top = sorted(now, key=lambda t: (-abs(latest.get(t, 0)), -now[t]))[:TOP]
    return {
        **out,
        "companies": len(shares),
        "with_revenue": len(now),
        "with_profit": len(latest),
        "pretax_usd": sum(p for t, p in latest.items() if series[t]["basis"] == "pretax"),
        # profit by the margin it rests on: the reported segments themselves, a larger one, the company's (split by revenue)
        "reported_usd": sum(r.get("reported", 0.0) for r in rests.values()),
        "wider_usd": sum(r.get("wider", 0.0) for r in rests.values()),
        "split_usd": sum(r.get("company", 0.0) for r in rests.values()),
        "top": [
            {
                "ticker": t,
                "share": shares[t],
                "basis": series[t]["basis"],
                "revenue": now[t],
                "margin": cols[-1][t][1],
                "company_margin": series[t]["latest"][1],
                "source": _source(rests.get(t, {})),
                "filed": [margins.info[leaf, t] for leaf, _ in split[t] if (leaf, t) in margins.gaps],
                "profit": [c[t][0] * c[t][1] if t in c and c[t][1] is not None else None for c in cols],
            }
            for t in top
        ],
    }


def _source(rests: dict[str, float]) -> str | None:
    return None if not rests else next(iter(rests)) if len(rests) == 1 else "mixed"


def _elsewhere(
    con: sqlite3.Connection, chain_id: str, ctx: dict[str, Any], series: dict[str, dict[str, Any]]
) -> dict[str, dict[str, Any]]:
    """{ticker: {chain, parts}} for companies another chain splits over segments: its most detailed split, largest first.

    The whole-market map counts each company in one segment. Where another chain knows better (18% of Amazon is cloud),
    the page says so next to the profit it affects. Each part is [segment, share of revenue, share of operating profit], the
    last one None unless the company reports a profit for that segment."""
    out: dict[str, dict[str, Any]] = {}
    for (cid,) in con.execute("SELECT id FROM chain WHERE id != ? ORDER BY id", (chain_id,)).fetchall():
        idx = queries._index(con, cid, ctx)
        margins = queries._margins(con, idx, ctx)
        placed: dict[str, list[list[Any]]] = {}
        for leaf, members in idx.members.items():
            for t, share in members:
                own = (series.get(t) or {}).get("latest")
                earned = None
                if (leaf, t) in margins.gaps and own and own[1] and own[1] >= segprofit.THIN:
                    earned = round(share * margins.margin(leaf, t, own[1], series[t]["ends"]["latest"]) / own[1], 4)
                placed.setdefault(t, []).append([idx.links[leaf]["name"], round(share, 4), earned])
        for t, parts in placed.items():
            if all(p[1] >= 0.995 for p in parts):
                continue
            if t not in out or len(parts) > len(out[t]["parts"]):
                out[t] = {"chain": idx.chain["name"], "parts": sorted(parts, key=lambda p: -p[1])}
    return out


def pools(con: sqlite3.Connection, chain_id: str, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """Every segment of a chain, at every level, with its profit pool by period."""
    ctx = {} if ctx is None else ctx
    idx = queries._index(con, chain_id, ctx)
    data = queries._data(con, ctx)
    tickers = sorted({t for ms in idx.members.values() for t, _ in ms})
    series = _series(con, data, tickers) if tickers else {}
    years, label = _periods(data, series)
    margins = queries._margins(con, idx, ctx)
    stages = {lid: _stage(idx.shares(lid), series, years, margins, margins.split(lid)) for lid in idx.links}
    elsewhere = _elsewhere(con, chain_id, ctx, series)
    for st in stages.values():
        for c in st["top"]:
            c["name"] = data.names.get(c["ticker"], c["ticker"])
            if c["share"] >= 0.995 and c["ticker"] in elsewhere:
                c["elsewhere"] = elsewhere[c["ticker"]]
    return {
        "id": chain_id,
        # fiscal years, then each company's latest figures
        "periods": [*(str(y) for y in years), label],
        "sample": any(data.values.get(t, {}).get("revenue", {}).get("source") == "sample" for t in tickers),
        "stages": stages,
    }
