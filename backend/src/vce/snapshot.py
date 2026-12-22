"""A static snapshot of every API answer under the default rules, for sharing the app without a server.

`vce snapshot out.json` writes it; the web app built with VITE_STATIC=1 reads it instead of calling the API.
Exposure settings are fixed at the defaults in a snapshot, and filing provenance text is left out to keep it small.
Valuations are the default case (quickval's inputs, no price, a 5,000-run Monte Carlo) for every company with filed
financials, when Damodaran's datasets are available; a snapshot can't re-run them with other inputs.
"""

from __future__ import annotations

import math
import sqlite3
from typing import Any

from . import health, metrics, queries, valuation


def _internal(key: str) -> bool:
    """Base-year valuation inputs, stored as hidden metrics; not shown on the explorer's pages."""
    return key.startswith("fin_")


def _slim(v: dict[str, Any]) -> dict[str, Any]:
    """A value without its provenance text and empty fields (the snapshot repeats these hundreds of thousands of
    times; the UI treats a missing field as empty)."""
    return {k: x for k, x in v.items() if x is not None and k != "detail"}


DIGITS = 7  # significant digits kept in a snapshot: far beyond what the pages show, and a third smaller


def rounded(x: Any) -> Any:
    """Every float in a nested structure rounded to DIGITS significant digits (non-finite ones to None)."""
    if isinstance(x, float):
        return float(f"{x:.{DIGITS}g}") if math.isfinite(x) else None
    if isinstance(x, dict):
        return {k: rounded(v) for k, v in x.items()}
    if isinstance(x, list):
        return [rounded(v) for v in x]
    return x


def build(con: sqlite3.Connection, market: valuation.Market | None = None) -> dict[str, Any]:
    rules = queries.Rules()
    chains = queries.chains(con)
    ctx: dict[str, Any] = {}  # load the data and each chain's index once for the whole snapshot
    models = {c["id"]: queries.chain_model(con, c["id"], rules, ctx) for c in chains}
    links = {lk["id"]: queries.link_view(con, lk["id"], rules, ctx) for m in models.values() for lk in m["links"]}
    histories = {lid: queries.link_history(con, lid, rules, ctx) for lid in links}
    for lk in links.values():
        for row in lk["companies"]:
            row["metrics"] = {k: _slim(v) for k, v in row["metrics"].items() if not _internal(k)}
    tickers = [r[0] for r in con.execute("SELECT DISTINCT ticker FROM membership ORDER BY ticker")]
    companies = {}
    for t in tickers:
        c = queries.company_view(con, t, rules, ctx)
        # the 10-K figures (fin_*) stay in the company's history: its Financials tab shows them. Its shard is the
        # only one a company page loads, so they don't slow the first load.
        # Of the closes, pages use the latest only.
        c["history"] = {
            k: [_slim(h) for h in (hs[-1:] if k == metrics.PRICE else hs)] for k, hs in c["history"].items()
        }
        c["metrics"] = {k: _slim(v) for k, v in c["metrics"].items() if not _internal(k)}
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
    valuation_bases = {}  # the browser values companies from these (web/src/engine.ts)
    if market is not None:
        for t in tickers:
            try:
                valuation_bases[t] = valuation.base(con, t, market)
            except valuation.Unavailable:
                continue
    return rounded(
        {
            "rules": rules.as_dict(),
            "metrics": queries.metric_defs(con),
            "chains": chains,
            "status": queries.status(con),
            "health": {"report": health.latest(con)},
            "models": models,
            "links": links,
            "histories": histories,
            "companies": companies,
            "company_index": index,
            "valuation_bases": valuation_bases,
        }
    )


# ---- split snapshot: a small core file plus shards loaded on demand

# Top-level dicts keyed by an id that the app needs one entry of at a time, by shard group:
# group -> (keys, number of shards). A key not listed stays in core.json.
SPLIT: dict[str, tuple[tuple[str, ...], int]] = {
    "c": (("companies", "valuation_bases"), 64),
    "l": (("links", "histories"), 64),
    "m": (("macro", "macro_sectors"), 1),
    "h": (("health",), 1),
}
PER_COMPANY = SPLIT["c"][0]


def shard(key: str, n: int) -> int:
    """32-bit FNV-1a of the id's UTF-8 bytes, mod n; static.ts computes the same."""
    h = 0x811C9DC5
    for b in key.encode("utf-8"):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h % n


def split(data: dict[str, Any]) -> dict[str, Any]:
    """{file name: content}: core.json without the split keys (plus an index of them), and one file per shard."""
    files: dict[str, Any] = {}
    index: dict[str, dict[str, Any]] = {}
    for group, (keys, n) in SPLIT.items():
        shards: list[dict[str, dict[str, Any]]] = [{} for _ in range(n)]
        for key in keys:
            if not data.get(key):
                continue
            index[key] = {"group": group, "shards": n}
            for id_, value in data[key].items():
                shards[shard(id_, n)].setdefault(key, {})[id_] = value
        for i, part in enumerate(shards):
            if part:
                files[f"{group}{i:02d}.json"] = part
    core = {k: v for k, v in data.items() if k not in index}
    core["split"] = index
    return {"core.json": core, **files}
