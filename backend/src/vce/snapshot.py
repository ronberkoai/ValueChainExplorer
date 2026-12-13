"""A static snapshot of every API answer under the default rules, for sharing the app without a server.

`vce snapshot out.json` writes it; the web app built with VITE_STATIC=1 reads it instead of calling the API.
Exposure settings are fixed at the defaults in a snapshot, and filing provenance text is left out to keep it small.
Valuations are the default case (quickval's inputs, no price, a 5,000-run Monte Carlo) for every company with filed
financials, when Damodaran's datasets are available; a snapshot can't re-run them with other inputs.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from . import queries, valuation


def _internal(key: str) -> bool:
    """Base-year valuation inputs, stored as hidden metrics; not shown on the explorer's pages."""
    return key.startswith("fin_")


def build(con: sqlite3.Connection, market: valuation.Market | None = None) -> dict[str, Any]:
    rules = queries.Rules()
    chains = queries.chains(con)
    ctx: dict[str, Any] = {}  # load the data and each chain's index once for the whole snapshot
    models = {c["id"]: queries.chain_model(con, c["id"], rules, ctx) for c in chains}
    links = {lk["id"]: queries.link_view(con, lk["id"], rules, ctx) for m in models.values() for lk in m["links"]}
    histories = {lid: queries.link_history(con, lid, rules, ctx) for lid in links}
    for lk in links.values():
        for row in lk["companies"]:
            row["metrics"] = {k: v for k, v in row["metrics"].items() if not _internal(k)}
    tickers = [r[0] for r in con.execute("SELECT DISTINCT ticker FROM membership ORDER BY ticker")]
    companies = {}
    for t in tickers:
        c = queries.company_view(con, t, rules, ctx)
        # valuation inputs (fin_*) travel separately, so they are left out of the company pages
        c["history"] = {k: [{**h, "detail": None} for h in hs] for k, hs in c["history"].items() if not _internal(k)}
        c["metrics"] = {k: {**v, "detail": None} for k, v in c["metrics"].items() if not _internal(k)}
        companies[t] = c
    index = [
        {
            "type": "company",
            "ticker": c["ticker"],
            "name": c["name"],
            "link_id": c["placements"][0]["link_id"],
            "chain_id": c["placements"][0]["chain_id"],
        }
        for c in companies.values()
        if c["placements"]
    ]
    valuations = {}
    if market is not None:
        for t in tickers:
            try:
                valuations[t] = valuation.run(con, t, market, valuation.Request(monte_carlo=True, runs=5_000))
            except valuation.Unavailable:
                continue
    return {
        "rules": rules.as_dict(),
        "metrics": queries.metric_defs(con),
        "chains": chains,
        "status": queries.status(con),
        "models": models,
        "links": links,
        "histories": histories,
        "companies": companies,
        "company_index": index,
        "valuations": valuations,
    }
