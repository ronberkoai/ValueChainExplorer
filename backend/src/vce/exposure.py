"""Revenue exposure to countries and regions, by company and segment (`vce geography`).

geography.py reads the places from an annual report. This stores them as the company attribute 'geography', writes the shares that
are known as the metrics `geo_*` (so the screener, medians and history treat them like any other figure), and gives each company's
share in every region of `data/regions.yaml` (`views`) for the pages and the shock simulator.

A share is a number when the company breaks the region out, and [at least, at most] when it reports only something wider: "Asia 30%"
is between 0 and 30% in China. A segment is rolled up in the browser (web/src/geography.ts) from its companies: each one's revenue
there times its share. Where a filing crosses places with segments, a placement that has reported segments (`members`) uses theirs.
"""

from __future__ import annotations

import json
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from finkit.edgar import EdgarClient, EdgarError

from . import filings, geography, metrics, queries, segments
from .geography import Place, atlas

KEY = "geography"  # the company attribute
FAILED = "geography_failed"  # how often `fill` could not read a company's report
TRIES = 5  # times `fill` asks for one before it leaves it alone, until the company files its next annual report
SOURCE = "sec-geo"  # of the observations: `vce ingest` leaves them alone
METRICS = {"geo_us": "us", "geo_emea": "emea", "geo_asia": "asia", "geo_china": "china"}
Share = float | list[float]  # known, or [at least, at most]


def _places(items: Iterable[dict[str, Any]]) -> list[tuple[Place, float]]:
    return [(Place(tuple(i["in"]), tuple(i.get("not", ()))), i["share"]) for i in items]


def views_of(items: Iterable[dict[str, Any]]) -> list[Share]:
    """The share of every view, in the order of regions.yaml."""
    places = _places(items)
    out: list[Share] = []
    for view in atlas().views.values():
        low, high, known = geography.within(places, view)
        out.append(round(low, 4) if known else [round(low, 4), round(high, 4)])
    return out


# ---------------------------------------------------------------- store


def fetch(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str] | None = None,
    *,
    progress: Callable[[str], None] = print,
    predecessors: dict[str, list[int]] | None = None,
    workers: int = 6,
) -> dict[str, str]:
    """Store revenue by place from each company's latest annual report, then its metrics.

    Returns {ticker: error} for reports that could not be read; what an earlier run stored for those is kept."""
    from . import ingest  # imported here: queries reads this module, and ingest's modules read queries

    if predecessors is None:
        predecessors = ingest.load_predecessors()
    if tickers is None:
        tickers = [r[0] for r in con.execute("SELECT ticker FROM company ORDER BY ticker")]
    ciks: dict[str, int] = {}
    failed: dict[str, str] = {}
    for t in tickers:
        try:
            ciks[t] = ingest.find_cik(con, client, t)
        except EdgarError as e:
            failed[t] = str(e)

    def read(t: str) -> dict[str, Any]:
        for cik in [ciks[t], *predecessors.get(t, [])]:
            if filing := segments.latest_annual(client.submissions(cik)):
                got = geography.read(filings.read_instance(client, cik, filing), filing["period"], filing["form"])
                url = filings.folder(cik, filing["accession"]) + filing["primary"]
                return {**filing, "url": url, **(got or {"basis": None, "years": []})}
        raise EdgarError("no annual report listed")

    def attempt(t: str) -> tuple[str, dict[str, Any] | str]:
        try:
            return t, read(t)
        except (EdgarError, ET.ParseError, KeyError, ValueError) as e:
            return t, str(e)

    with ThreadPoolExecutor(workers) as pool:
        for t, got in pool.map(attempt, ciks):
            if isinstance(got, str):
                failed[t] = got
                progress(f"{t}: failed ({got})")
                continue
            ingest.set_attribute(con, t, KEY, got)
            con.commit()
            if got["years"]:
                progress(f"{t}: {len(got['years'][0]['items'])} places ({got['form']} {got['period']}, {got['basis']})")
    derive(con, list(ciks))
    return failed


def missing(con: sqlite3.Connection) -> list[str]:
    """Companies with filed figures whose annual report has not been read for places, as in a database from before this."""
    return [
        r[0]
        for r in con.execute(
            """SELECT ticker FROM company c WHERE EXISTS (SELECT 1 FROM observation o WHERE
                 o.entity_type='company' AND o.entity_id=c.ticker AND o.source IN ('sec','sec-ltm'))
               AND NOT EXISTS (SELECT 1 FROM attribute a WHERE a.entity_type='company' AND a.entity_id=c.ticker
                 AND (a.key=? OR (a.key=? AND CAST(a.value AS INTEGER) >= ?))) ORDER BY 1""",
            (KEY, FAILED, TRIES),
        )
    ]


def fill(con: sqlite3.Connection, client: EdgarClient, tickers: list[str], **kw: Any) -> dict[str, str]:
    """`fetch` for the companies `missing` names, counting the failures. Returns {ticker: error}."""
    from . import ingest

    failed = fetch(con, client, tickers, **kw)
    con.executemany(
        "DELETE FROM attribute WHERE entity_type='company' AND entity_id=? AND key=?",
        [(t, FAILED) for t in tickers if t not in failed],
    )
    for t in failed:
        q = "SELECT value FROM attribute WHERE entity_type='company' AND entity_id=? AND key=?"
        before = con.execute(q, (t, FAILED)).fetchone()
        ingest.set_attribute(con, t, FAILED, (json.loads(before[0]) if before else 0) + 1)
    con.commit()
    return failed


def load(con: sqlite3.Connection, tickers: list[str] | None = None) -> dict[str, dict[str, Any]]:
    """{ticker: what its annual report says}, with `basis` None for a report without a breakdown."""
    q = "SELECT entity_id, value FROM attribute WHERE entity_type = 'company' AND key = ?"
    if tickers is not None:
        q += f" AND entity_id IN ({','.join('?' * len(tickers))})"
    return {r[0]: json.loads(r[1]) for r in con.execute(q, (KEY, *(tickers or [])))}


def derive(con: sqlite3.Connection, tickers: list[str] | None = None) -> int:
    """Write the metrics again from what is stored: known shares only, by fiscal year. Returns the companies with one."""
    order = list(atlas().views)
    metrics.sync_registry(con)  # a database from before these metrics
    found = load(con, tickers)
    con.executemany(
        "DELETE FROM observation WHERE entity_type = 'company' AND source = ? AND entity_id = ?",
        [(SOURCE, t) for t in (found if tickers is None else tickers)],
    )
    rows = []
    for t, geo in found.items():
        for year in geo["years"]:
            shares = views_of(year["items"])
            for metric, view in METRICS.items():
                if not isinstance(share := shares[order.index(view)], list):
                    detail = f"{geography.BASES[geo['basis']]} ({geo['form']}, {geo['period']})"
                    rows.append((t, metric, year["period"], share, SOURCE, detail))
    con.executemany(
        "INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source, detail) "
        "VALUES ('company', ?, ?, ?, ?, NULL, ?, ?)",
        rows,
    )
    con.commit()
    return len({r[0] for r in rows})


# ---------------------------------------------------------------- read side


def bucket(place: Place) -> str:
    """Which part of the world a place is drawn as."""
    a, here = atlas(), place.countries
    us, china = a.codes["US"], a.codes["greater_china"]
    if here == us:
        return "us"
    if here <= a.codes["americas"]:
        return "north_america" if us <= here else "americas"
    if here <= a.codes["emea"]:
        return "emea"
    if here <= china and "CN" in here:
        return "china"
    if here <= a.codes["asia_pacific"]:
        return "asia"
    return "open" if us <= here else "abroad"


def _shown(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [
        {"label": i["label"], "share": i["share"], "area": bucket(place)}
        for i, (place, _) in zip(items, _places(items), strict=True)
    ]


def of_company(con: sqlite3.Connection, ticker: str) -> dict[str, Any] | None:
    """Revenue by place for the company page, up to three years; None when its report has not been read."""
    geo = load(con, [ticker]).get(ticker)
    if geo is None:
        return None
    years = [{"period": y["period"], "items": _shown(y["items"]), "views": views_of(y["items"])} for y in geo["years"]]
    parts = [
        {"label": segments.label(member), "items": _shown(items), "views": views_of(items)}
        for member, items in geo.get("parts", {}).items()
    ]
    return {
        "filing": {k: geo[k] for k in ("form", "period", "filed", "url")},
        "basis": geo["basis"],
        "basis_text": geography.BASES.get(geo["basis"]),
        "quote": geo.get("quote"),
        "views": [{"id": k, "name": v["name"]} for k, v in atlas().views.items()],
        "years": years,
        "parts": parts if len(parts) > 1 else [],
    }


def _of_segments(geo: dict[str, Any], members: list[str], reported: dict[str, Any] | None) -> list[Share] | None:
    """The views of a placement's reported segments, when the filing gives every one of them by place."""
    parts = geo.get("parts", {})
    size = {i["member"]: i["value"] for i in (reported or {}).get("items", [])}
    if not members or any(m not in parts or size.get(m, 0) <= 0 for m in members):
        return None
    total = sum(size[m] for m in members)
    mixed = [{**i, "share": i["share"] * size[m] / total} for m in members for i in parts[m]]
    return views_of(mixed)


def of_chain(con: sqlite3.Connection, chain_id: str, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """Every company of a chain with its revenue, its leaf segments and its share in every view."""
    ctx = {} if ctx is None else ctx
    idx = queries._index(con, chain_id, ctx)
    data = queries._data(con, ctx)
    if "geography" not in ctx:
        ctx["geography"] = load(con)
    at: dict[str, dict[str, float]] = {}
    for leaf, ms in idx.members.items():
        for t, share in ms:
            at.setdefault(t, {})[leaf] = share
    split = sorted({t for (_, t), ms in idx.revenue_members.items() if ms and ctx["geography"].get(t, {}).get("parts")})
    reported = queries.reported_revenue(con, split)
    companies = []
    for t, leaves in sorted(at.items()):
        revenue = data.revenue_usd.get(t)
        if not revenue or revenue <= 0:
            continue
        row: dict[str, Any] = {"ticker": t, "name": data.names.get(t, t), "revenue": revenue, "at": leaves}
        geo = ctx["geography"].get(t)
        if geo and geo["years"]:
            row |= {
                "period": geo["years"][0]["period"],
                "basis": geo["basis"],
                "views": views_of(geo["years"][0]["items"]),
            }
            if len(geo["years"]) > 1:
                row["before"] = views_of(geo["years"][1]["items"])
            own = {
                leaf: v
                for leaf in leaves
                if (v := _of_segments(geo, idx.revenue_members[leaf, t], reported.get(t))) is not None
            }
            if own:
                row["own"] = own
        companies.append(row)
    return {
        "id": chain_id,
        "views": [{"id": k, "name": v["name"]} for k, v in atlas().views.items()],
        "read": sum(t in ctx["geography"] for t in at),
        "companies": companies,
    }
