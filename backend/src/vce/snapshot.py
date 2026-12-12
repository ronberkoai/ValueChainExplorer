"""A static snapshot of every API answer under the default rules, for sharing the app without a server.

`vce snapshot out.json` writes it; the web app built with VITE_STATIC=1 reads it instead of calling the API.
Exposure settings are fixed at the defaults in a snapshot, and filing provenance text is left out to keep it small.
"""

from __future__ import annotations

import sqlite3
from typing import Any

from . import queries


def build(con: sqlite3.Connection) -> dict[str, Any]:
    rules = queries.Rules()
    chains = queries.chains(con)
    models = {c["id"]: queries.chain_model(con, c["id"], rules) for c in chains}
    links = {lk["id"]: queries.link_view(con, lk["id"], rules) for m in models.values() for lk in m["links"]}
    tickers = [r[0] for r in con.execute("SELECT DISTINCT ticker FROM membership ORDER BY ticker")]
    companies = {}
    for t in tickers:
        c = queries.company_view(con, t, rules)
        c["history"] = {k: [{**h, "detail": None} for h in hs] for k, hs in c["history"].items()}
        c["metrics"] = {k: {**v, "detail": None} for k, v in c["metrics"].items()}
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
    return {
        "rules": rules.as_dict(),
        "metrics": queries.metric_defs(con),
        "chains": chains,
        "status": queries.status(con),
        "models": models,
        "links": links,
        "companies": companies,
        "company_index": index,
    }
