"""Fill `observation` rows: from SEC filings through finkit, or from the bundled sample file."""

from __future__ import annotations

import csv
import json
import logging
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Callable
from datetime import date
from pathlib import Path

from finkit import xbrl
from finkit.edgar import EdgarClient, EdgarError, NotFound

from . import config, corrections, filings, health, market, metrics, quarters, valuation

log = logging.getLogger(__name__)
SAMPLE_SOURCE = "sample"


def load_sample(con: sqlite3.Connection, path: str | Path, *, overwrite: bool = False) -> int:
    """Load sample observations for companies that have no SEC values yet. Returns rows written."""
    have_sec = {r[0] for r in con.execute("SELECT DISTINCT entity_id FROM observation WHERE source = 'sec'")}
    n = 0
    with open(path, newline="", encoding="utf-8") as f:
        for row in csv.DictReader(line for line in f if not line.startswith("#")):
            if row["ticker"] in have_sec and not overwrite:
                continue
            con.execute(
                """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, source,
                   detail) VALUES ('company',?,?,?,?,?,?)""",
                (
                    row["ticker"],
                    row["metric"],
                    row["period_end"],
                    float(row["value"]),
                    SAMPLE_SOURCE,
                    "Approximate sample value for layout, not from a filing",
                ),
            )
            n += 1
    con.commit()
    return n


def store_company(con: sqlite3.Connection, ticker: str, profile: dict, results: dict, ltm: dict | None = None) -> int:
    """Write one company's SEC profile and computed metrics, replacing any sample values.

    `ltm` holds the metrics for the last twelve months (from 10-Qs), stored with source 'sec-ltm' at that period end.
    """
    con.execute(
        """UPDATE company SET cik=?, sic=?, sic_description=?, country=?, fiscal_year_end=? WHERE ticker=?""",
        (
            profile.get("cik"),
            profile.get("sic"),
            profile.get("sic_description"),
            profile.get("country"),
            profile.get("fiscal_year_end"),
            ticker,
        ),
    )
    con.execute(
        "DELETE FROM observation WHERE entity_type='company' AND entity_id=? AND source IN ('sample','sec','sec-ltm')",
        (ticker,),
    )
    n = 0
    for source, res in ((metrics.SEC, results), (metrics.SEC_LTM, ltm or {})):
        for key, by_end in res.items():
            for end, r in by_end.items():
                con.execute(
                    """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit,
                       source, detail) VALUES ('company',?,?,?,?,?,?,?)""",
                    (
                        ticker,
                        key,
                        end.isoformat(),
                        float(r.value),
                        r.unit,
                        source,
                        "\n".join(f.quote() for f in r.facts),
                    ),
                )
                n += 1
    con.commit()
    return n


def load_predecessors(path: str | Path | None = None) -> dict[str, list[int]]:
    """{ticker: [predecessor CIK, ...]} for companies that moved to a new CIK (data/predecessors.yaml)."""
    import yaml

    p = Path(path) if path is not None else config.predecessors_file()
    if not p.exists():
        return {}
    data = yaml.safe_load(p.read_text()) or {}
    return {str(t): [int(c) for c in ciks] for t, ciks in data.items()}


def load_ciks(path: str | Path | None = None) -> dict[str, int]:
    """{ticker: CIK} for companies the SEC's ticker list has dropped (data/ciks.yaml)."""
    import yaml

    p = Path(path) if path is not None else config.ciks_file()
    data = (yaml.safe_load(p.read_text()) if p.exists() else None) or {}
    return {str(t): int(cik) for t, cik in data.items()}


def company_facts(client: EdgarClient, cik: int, predecessors: list[int] = ()) -> dict:
    """A company's XBRL facts, pooled with its predecessor registrants' (see data/predecessors.yaml)."""
    try:
        facts = client.company_facts(cik)
    except NotFound:  # nothing in the API (ICICI Bank): its latest annual report may still have figures
        facts = {"facts": {}}
    if predecessors:
        facts = xbrl.merge_facts(facts, *(client.company_facts(p) for p in predecessors))
    return facts


def set_attribute(con: sqlite3.Connection, ticker: str, key: str, value: object) -> None:
    """Store one company attribute as JSON; None removes it."""
    if value is None:
        con.execute("DELETE FROM attribute WHERE entity_type='company' AND entity_id=? AND key=?", (ticker, key))
    else:
        con.execute("INSERT OR REPLACE INTO attribute VALUES ('company', ?, ?, ?)", (ticker, key, json.dumps(value)))


def find_cik(con: sqlite3.Connection, client: EdgarClient, ticker: str) -> int:
    """A ticker's CIK from the SEC's list; when the list has dropped the ticker, the one stored earlier or in data/ciks.yaml."""
    try:
        return client.lookup_cik(ticker)[0]
    except NotFound:
        r = con.execute("SELECT cik FROM company WHERE ticker=?", (ticker,)).fetchone()
        if r and r[0]:
            return r[0]
        if cik := load_ciks().get(ticker):
            return cik
        raise


def ingest_sec(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str] | None = None,
    *,
    years: int = 5,
    progress: Callable[[str], None] = print,
    predecessors: dict[str, list[int]] | None = None,
    fixes: dict[str, corrections.Correction] | None = None,
) -> dict[str, str]:
    """Fetch company facts for each ticker (all companies by default) and store the registry metrics.

    `predecessors` ({ticker: [CIK, ...]}, default data/predecessors.yaml) adds the facts of a company's earlier
    registrants; `fixes` (default data/corrections.yaml) corrects what filings tag wrongly. Returns {ticker: error}
    for the companies that failed, also kept as the company attribute 'ingest_error'; the rest are stored.
    """
    if fixes is None:
        fixes = corrections.load()
    if predecessors is None:
        predecessors = load_predecessors()
    if tickers is None:
        tickers = [r[0] for r in con.execute("SELECT ticker FROM company ORDER BY ticker")]
    flows = xbrl.FLOW_CONCEPTS | metrics.EXTRA_FLOWS
    instants = xbrl.INSTANT_CONCEPTS | metrics.EXTRA_INSTANTS
    metrics.sync_registry(con)  # metrics added since the database was loaded
    failed: dict[str, str] = {}
    for t in tickers:
        try:
            cik = find_cik(con, client, t)
            profile = client.company_profile(cik)
            fix = fixes.get(t, corrections.Correction())
            facts = company_facts(client, cik, predecessors.get(t, []))
            filed = filings.read(client, cik, facts, profile.get("country"), fix)
            facts = filed.facts
            own = flows | fix.flows()
            # every year: metrics.compute picks the last `years` after normalize() has added total revenues (a
            # window cut on finkit's revenue alone dropped later years tagged only as total revenue), and earlier
            # years give the first one its growth rate
            items = xbrl.annual_items(facts, flows=own, instants=instants)
            financial = metrics.is_financial(profile.get("sic"))
            kind = {"sic": profile.get("sic"), "without": fix.without}
            results = metrics.compute(items, years, **kind)
            if not results:
                set_attribute(con, t, "shares", filed.shares)
                valuation.store_shares(con, t, filed)  # a new listing has a market cap before its first 10-K
                market.compute(con, t)
                raise EdgarError("no annual figures found")
            # the last twelve months, when a 10-Q is newer than the latest 10-K: each company's latest period
            lt = xbrl.ltm_items(facts, flows=own, instants=instants)
            ltm, merged = None, items
            if lt:
                merged = {k: {**items.get(k, {}), **lt.get(k, {})} for k in items.keys() | lt.keys()}
                ltm = metrics.compute_at(merged, max(lt["revenue"]), **kind)
            n = store_company(con, t, profile, results, ltm)
            set_attribute(con, t, "shares", filed.shares)
            used = {c for concepts in (*own.values(), *instants.values()) for c in concepts}
            scale = [
                {"form": x.form, "filed": x.filed, "concept": x.concept, "factor": float(x.factor)}
                for x in filed.fixes
                if (x.concept is None or x.concept in used) and x.filed >= f"{date.today().year - years}"
            ]
            set_attribute(con, t, "scale_fixes", scale or None)
            set_attribute(con, t, "ingest_error", None)
            # base-year financials for the valuation (quickval's annual table)
            unit = next(iter(results.get("revenue", {}).values()), None)
            ends = sorted({e for v in (results, ltm or {}) for by_end in v.values() for e in by_end})
            extra = metrics.sector_base(merged, ends, **kind)
            n += valuation.store_base(
                con, t, filed, years, unit.unit if unit else None, financial=financial, fix=fix, extra=extra
            )
            n += quarters.from_facts(con, t, facts, fix, financial=financial)
            n += market.compute(con, t)  # net debt, and market values from any stored closes
            progress(f"{t}: {n} values")
        except EdgarError as e:
            failed[t] = str(e)
            set_attribute(con, t, "ingest_error", str(e))
            con.commit()
            progress(f"{t}: failed ({e})")
    health.store(con, fixes=fixes)
    return failed


def split_tickers(con: sqlite3.Connection) -> list[str]:
    """Companies whose reported segments matter: in several segments, or only partly in one."""
    return [
        r[0]
        for r in con.execute(
            "SELECT ticker FROM membership GROUP BY ticker HAVING COUNT(*) > 1 OR MIN(COALESCE(share, 1)) < 1 "
            "ORDER BY ticker"
        )
    ]


def ingest_segments(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str],
    *,
    progress: Callable[[str], None] = print,
    predecessors: dict[str, list[int]] | None = None,
) -> dict[str, str]:
    """Store revenue by reported segment and product from each company's latest annual XBRL filing.

    A company with no annual report under its own CIK yet uses its newest predecessor's (data/predecessors.yaml).
    Kept as the company attribute 'reported_revenue'; the segments' profit, with older years and the last twelve months,
    as 'segment_profit' (segprofit.py). Returns {ticker: error} for those that failed."""
    from . import segments, segprofit

    if predecessors is None:
        predecessors = load_predecessors()
    failed: dict[str, str] = {}
    for t in tickers:
        try:
            cik = find_cik(con, client, t)
            filing = None
            for c in [cik, *predecessors.get(t, [])]:
                if filing := segments.latest_annual(client.submissions(c)):
                    cik = c
                    break
            if not filing:
                raise EdgarError("no annual report listed")
            xml = filings.read_instance(client, cik, filing)
            data = segments.parse(xml, filing["period"])
            if not data:
                raise EdgarError("no revenue total for the fiscal year")
            value = {**filing, **data, "url": filings.folder(cik, filing["accession"]) + filing["primary"]}
            con.execute(
                "INSERT OR REPLACE INTO attribute VALUES ('company', ?, 'reported_revenue', ?)", (t, json.dumps(value))
            )
            profits = segprofit.fetch(client, cik, filing)
            segprofit.store(con, t, profits)
            con.commit()
            progress(
                f"{t}: {len(data['items'])} revenue items ({filing['form']} {filing['period']}), "
                + (f"{profits[0]['measure']} by segment for {len(profits)} periods" if profits else "no segment profit")
            )
        except (EdgarError, ET.ParseError, KeyError, ValueError) as e:
            failed[t] = str(e)
            progress(f"{t}: failed ({e})")
    return failed
