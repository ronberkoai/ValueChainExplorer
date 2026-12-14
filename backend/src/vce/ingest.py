"""Fill `observation` rows: from SEC filings through finkit, or from the bundled sample file."""

from __future__ import annotations

import csv
import logging
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Callable
from pathlib import Path

from finkit import xbrl
from finkit.edgar import EdgarClient, EdgarError

from . import market, metrics, valuation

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


def ingest_sec(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str] | None = None,
    *,
    years: int = 5,
    progress: Callable[[str], None] = print,
) -> dict[str, str]:
    """Fetch company facts for each ticker (all companies by default) and store the registry metrics.

    Returns {ticker: error} for the companies that failed; the rest are stored.
    """
    if tickers is None:
        tickers = [r[0] for r in con.execute("SELECT ticker FROM company ORDER BY ticker")]
    flows = xbrl.FLOW_CONCEPTS | metrics.EXTRA_FLOWS
    instants = xbrl.INSTANT_CONCEPTS | metrics.EXTRA_INSTANTS
    failed: dict[str, str] = {}
    for t in tickers:
        try:
            cik, _ = client.lookup_cik(t)
            profile = client.company_profile(cik)
            # one extra year so the first year in the window still gets a growth rate
            facts = client.company_facts(cik)
            items = xbrl.annual_items(facts, years=years + 1, flows=flows, instants=instants)
            financial = metrics.is_financial(profile.get("sic"))
            results = metrics.compute(items, years, financial=financial)
            if not results:
                raise EdgarError("no annual figures found")
            # the last twelve months, when a 10-Q is newer than the latest 10-K: each company's latest period
            lt = xbrl.ltm_items(facts, flows=flows, instants=instants)
            ltm = None
            if lt:
                merged = {k: {**items.get(k, {}), **lt.get(k, {})} for k in items.keys() | lt.keys()}
                ltm = metrics.compute_at(merged, max(lt["revenue"]), financial=financial)
            n = store_company(con, t, profile, results, ltm)
            # base-year financials for the valuation (quickval's annual table)
            unit = next(iter(results.get("revenue", {}).values()), None)
            n += valuation.store_base(con, t, facts, years, unit.unit if unit else None, financial=financial)
            n += market.compute(con, t)  # net debt, and market values from any stored closes
            progress(f"{t}: {n} values")
        except EdgarError as e:
            failed[t] = str(e)
            progress(f"{t}: failed ({e})")
    return failed


def ingest_segments(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str],
    *,
    progress: Callable[[str], None] = print,
) -> dict[str, str]:
    """Store revenue by reported segment and product from each company's latest annual XBRL filing.

    Kept as the company attribute 'reported_revenue'. Returns {ticker: error} for those that failed."""
    import json

    from . import segments

    failed: dict[str, str] = {}
    for t in tickers:
        try:
            cik, _ = client.lookup_cik(t)
            filing = segments.latest_annual(client.submissions(cik))
            if not filing:
                raise EdgarError("no annual report listed")
            folder = f"https://www.sec.gov/Archives/edgar/data/{cik}/{filing['accession'].replace('-', '')}/"
            index = client.get_json(folder + "index.json", cache_name=f"index_{filing['accession']}.json")
            name = segments.instance_name([x["name"] for x in index["directory"]["item"]], filing["primary"])
            if not name:
                raise EdgarError("no XBRL instance in the filing")
            xml = client.get_bytes(folder + name, cache_name=f"instance_{filing['accession']}.xml")
            data = segments.parse(xml, filing["period"])
            if not data:
                raise EdgarError("no revenue total for the fiscal year")
            value = {**filing, **data, "url": folder + filing["primary"]}
            con.execute(
                "INSERT OR REPLACE INTO attribute VALUES ('company', ?, 'reported_revenue', ?)", (t, json.dumps(value))
            )
            con.commit()
            progress(f"{t}: {len(data['items'])} revenue items ({filing['form']} {filing['period']})")
        except (EdgarError, ET.ParseError, KeyError, ValueError) as e:
            failed[t] = str(e)
            progress(f"{t}: failed ({e})")
    return failed
