"""A static snapshot of every API answer under the default rules, for sharing the app without a server.

`vce snapshot out.json` writes it; the web app built with VITE_STATIC=1 reads it instead of calling the API.
Exposure settings are fixed at the defaults in a snapshot, and filing provenance text is left out to keep it small.
Each company with filed financials carries the inputs its valuation starts from (`valuation.base`), when Damodaran's
datasets are available; the browser runs the model. The Macro page is stored for each window in MACRO_WINDOWS, with
the grids its correlations are computed from.
"""

from __future__ import annotations

import math
import sqlite3
from typing import Any

from . import (
    closes,
    config,
    exposure,
    health,
    macro,
    metrics,
    profit,
    quarters,
    queries,
    scenario,
    screen,
    shock,
    signals,
    valuation,
    watch,
)

MACRO_WINDOWS = (6, 12, 24, 60, 120, 300)


def _internal(key: str) -> bool:
    """Base-year valuation inputs, stored as hidden metrics; not shown on the explorer's pages."""
    return key.startswith("fin_")


def _slim(v: dict[str, Any], detail: bool = False) -> dict[str, Any]:
    """A value without its provenance text and empty fields (the snapshot repeats these hundreds of thousands of
    times; the UI treats a missing field as empty)."""
    return {k: x for k, x in v.items() if x is not None and (detail or k != "detail")}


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


def build(
    con: sqlite3.Connection,
    market: valuation.Market | None = None,
    catalogue: macro.Catalogue | None = None,
    live: bool = False,
) -> dict[str, Any]:
    """`live`: for the app on Cloudflare, which has watchlists and shows where each figure was filed."""
    rules = queries.Rules()
    chains = queries.chains(con)
    ctx: dict[str, Any] = {}  # load the data and each chain's index once for the whole snapshot
    models = {c["id"]: queries.chain_model(con, c["id"], rules, ctx) for c in chains}
    links = {lk["id"]: queries.link_view(con, lk["id"], rules, ctx) for m in models.values() for lk in m["links"]}
    histories = {lid: queries.link_history(con, lid, rules, ctx) for lid in links}
    for lk in links.values():
        for row in lk["companies"]:
            row["metrics"] = {k: _slim(v, live) for k, v in row["metrics"].items() if not _internal(k)}
    tickers = [r[0] for r in con.execute("SELECT DISTINCT ticker FROM membership ORDER BY ticker")]
    companies = {}
    for t in tickers:
        c = queries.company_view(con, t, rules, ctx)
        # the 10-K figures (fin_*) stay in the company's history: its Financials tab shows them. Its shard is the
        # only one a company page loads, so they don't slow the first load.
        # Of the closes, pages use the latest only.
        c["history"] = {
            k: [_slim(h, live) for h in (hs[-1:] if k == metrics.PRICE else hs)] for k, hs in c["history"].items()
        }
        c["metrics"] = {k: _slim(v, live) for k, v in c["metrics"].items() if not _internal(k)}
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
    inputs = macro.live_inputs(con, catalogue) if catalogue else None
    valuation_bases = {}  # the browser values companies from these (web/src/engine.ts)
    if market is not None:
        for t in tickers:
            try:
                valuation_bases[t] = valuation.base(con, t, market, inputs)
            except valuation.Unavailable:
                continue
    shocks = shock.load(config.shocks_file())
    return rounded(
        {
            "rules": rules.as_dict(),
            "metrics": queries.metric_defs(con),
            "chains": chains,
            "status": queries.status(con),
            "health": {"report": health.latest(con)},
            "screener": {"table": screen.table(con, ctx)},
            "scenarios": {"table": scenario.table(con, market, inputs)} if market is not None else {},
            "models": models,
            "profits": {cid: profit.pools(con, cid, ctx) for cid in models},
            "geographies": {cid: exposure.of_chain(con, cid, ctx) for cid in models},
            "shocks": {cid: shock.base(con, cid, shocks, ctx) for cid in models},
            "signals": {k: signals.view(con, k) for k in (*models, signals.CUSTOMERS)},
            "links": links,
            "histories": histories,
            "companies": companies,
            "link_quarters": {lid: quarters.link_view(con, lid, rules, ctx) for lid in links},
            "link_closes": {lid: closes.link_view(con, lid, rules, ctx) for lid in links},
            "company_quarters": {t: quarters.company_view(con, t, ctx) for t in tickers},
            "company_closes": {t: closes.company_view(con, t, ctx) for t in tickers},
            "company_index": index,
            "valuation_bases": valuation_bases,
            "macro": macro.snapshot(con, catalogue, MACRO_WINDOWS) if catalogue else {},
            "macro_sectors": {s: macro.sector_strip(con, catalogue, s) for s in catalogue.sectors} if catalogue else {},
            **(watch.snapshot(con, ctx) if live else {}),
        }
    )


# ---- split snapshot: a small core file plus shards loaded on demand

# Top-level dicts keyed by an id that the app needs one entry of at a time, by shard group:
# group -> (keys, number of shards). A key not listed stays in core.json.
SPLIT: dict[str, tuple[tuple[str, ...], int]] = {
    "n": (("models",), 16),  # one chain's segments; search reads them all
    "c": (("companies", "valuation_bases"), 64),
    "l": (("links", "histories"), 64),
    # quarters and share prices, loaded when they are opened
    "q": (("company_quarters", "company_closes"), 64),
    "t": (("link_quarters", "link_closes"), 32),
    "p": (("profits", "shocks"), 16),
    "e": (("signals",), 16),
    "g": (("geographies",), 16),
    "m": (("macro",), 16),
    "s": (("macro_sectors",), 1),
    "h": (("health",), 1),
    "x": (("screener",), 1),
    "v": (("scenarios",), 1),
    # watchlists, in the app on Cloudflare only
    "w": (("watch",), 32),
    "g": (("watch_links",), 8),
    "f": (("watch_info",), 1),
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
