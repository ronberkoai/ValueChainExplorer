"""Chain definitions live as YAML files (reviewed in pull requests) and are loaded into the database.

A chain is a tree of links. Depth is resolution: top-level links are level 1 (coarse), their children
level 2, and so on. Every leaf sits at the same depth and lists its key companies. Optional extras:

- `metrics:` (chain top level) defines manual metrics, e.g. a market size entered from a report.
- `data:` on a link or company entry holds manual values: {metric_key: {value, period, source}}.
- `attributes:` on a link or company holds free-form facts stored as JSON (e.g. `drivers`, `subsegments`).
- `share:` on a company entry is the estimated fraction of its revenue that comes from that link (0 to 1).
  It sizes revenue pools and drives the pure-play test. A company may sit on several leaves; its shares
  must not add up to more than 1.
- `members:` on a company entry lists the XBRL members of its reported segment or product revenue that make up
  the link (e.g. [msft:IntelligentCloudMember]). With the filing data loaded (`vce segments`), the share is
  computed from them and the YAML `share` is the fallback.
- `profit:` on a company entry lists the reported business segments whose operating margin the placement gets
  (segprofit.py), when they are not its `members`: usually the larger segment it is a part of. `profit: []` keeps the
  company's own margin although segments are reported.
- `others:` on a leaf names leading players with no SEC filings; they are shown without figures.
- `min_companies:` (chain top level) is the minimum number of companies per leaf (default 5).
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import yaml

MIN_COMPANIES = 5


class ChainError(ValueError):
    pass


@dataclass
class Chain:
    id: str
    name: str
    description: str
    links: list[dict[str, Any]]  # flattened: id, parent_id, level, ord, name, description, companies, data, attributes
    metrics: list[dict[str, Any]] = field(default_factory=list)

    @property
    def depth(self) -> int:
        return max(link["level"] for link in self.links)


def parse(doc: dict[str, Any], *, min_companies: int | None = None) -> Chain:
    if min_companies is None:
        min_companies = int(doc.get("min_companies", MIN_COMPANIES))
    for key in ("id", "name", "links"):
        if key not in doc:
            raise ChainError(f"chain file is missing '{key}'")
    flat: list[dict[str, Any]] = []
    seen: set[str] = set()

    def walk(nodes: list[dict[str, Any]], parent: str | None, level: int) -> None:
        for node in nodes:
            lid = node.get("id")
            if not lid or not node.get("name"):
                raise ChainError(f"every link needs an id and a name (under {parent or 'chain root'})")
            if lid in seen:
                raise ChainError(f"duplicate link id '{lid}'")
            seen.add(lid)
            kids = node.get("children") or []
            cos = node.get("companies") or []
            if kids and cos:
                raise ChainError(f"link '{lid}' has both children and companies; companies go on leaf links")
            if node.get("others") and kids:
                raise ChainError(f"link '{lid}': 'others' go on leaf links")
            flat.append(
                {
                    "id": lid,
                    "parent_id": parent,
                    "level": level,
                    "name": node["name"],
                    "description": node.get("description", ""),
                    "companies": cos,
                    "data": node.get("data") or {},
                    "attributes": {
                        **(node.get("attributes") or {}),
                        **({"others": node["others"]} if node.get("others") else {}),
                    },
                }
            )
            walk(kids, lid, level + 1)

    walk(doc["links"], None, 1)
    leaves = [link for link in flat if not any(o["parent_id"] == link["id"] for o in flat)]
    depths = {link["level"] for link in leaves}
    if len(depths) != 1:
        raise ChainError(f"all leaf links must sit at the same depth, found depths {sorted(depths)}")
    for leaf in leaves:
        for c in leaf["companies"]:
            if not isinstance(c, dict) or not isinstance(c.get("ticker"), str):
                # YAML reads unquoted ON, NO, Y and the like as booleans: quote such tickers
                raise ChainError(f"link '{leaf['id']}': ticker {c!r} must be a string; quote it in the YAML")
        tickers = [c["ticker"] for c in leaf["companies"]]
        if len(tickers) < min_companies:
            raise ChainError(f"link '{leaf['id']}' lists {len(tickers)} companies; at least {min_companies} needed")
        if len(set(tickers)) != len(tickers):
            raise ChainError(f"link '{leaf['id']}' lists a company twice")
        for c in leaf["companies"]:
            share = c.get("share")
            if share is not None and not (isinstance(share, int | float) and 0 < share <= 1):
                raise ChainError(f"link '{leaf['id']}': {c['ticker']} share must be a number in (0, 1]")
            for key in ("members", "profit"):
                names = c.get(key)
                if key == "profit" and names == []:
                    continue  # the reported segments don't fit: keep the company's own margin
                if names is not None and not (
                    isinstance(names, list) and names and all(isinstance(m, str) and ":" in m for m in names)
                ):
                    raise ChainError(
                        f"link '{leaf['id']}': {c['ticker']} {key} must be a list of 'prefix:Member' names"
                    )
    totals: dict[str, float] = {}
    for leaf in leaves:
        for c in leaf["companies"]:
            totals[c["ticker"]] = totals.get(c["ticker"], 0.0) + (c.get("share") or 0.0)
    over = sorted(t for t, v in totals.items() if v > 1.0001)
    if over:
        raise ChainError(f"revenue shares add up to more than 1 for {', '.join(over)}")
    # A link without a description of its own inherits its parent's
    by_id = {link["id"]: link for link in flat}
    for link in flat:
        if not link["description"] and link["parent_id"]:
            link["description"] = by_id[link["parent_id"]]["description"]
    # Order along the chain = depth-first order within each level
    counters: dict[int, int] = {}
    for link in flat:
        link["ord"] = counters[link["level"]] = counters.get(link["level"], -1) + 1
    return Chain(doc["id"], doc["name"], doc.get("description", ""), flat, doc.get("metrics") or [])


def load_file(path: str | Path) -> Chain:
    return parse(yaml.safe_load(Path(path).read_text(encoding="utf-8")))


def load_dir(path: str | Path) -> list[Chain]:
    return [load_file(p) for p in sorted(Path(path).glob("*.yaml"))]


def _manual_values(con: sqlite3.Connection, etype: str, eid: str, data: dict[str, Any]) -> None:
    for key, v in data.items():
        if not isinstance(v, dict) or "value" not in v or "period" not in v:
            raise ChainError(f"{etype} '{eid}' data '{key}' needs value and period")
        con.execute(
            """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source,
               detail) VALUES (?,?,?,?,?,?,?,?)""",
            (
                etype,
                eid,
                key,
                str(v["period"]),
                v["value"],
                v.get("unit"),
                f"manual: {v.get('source', 'unsourced')}",
                v.get("note"),
            ),
        )


def store(con: sqlite3.Connection, chain: Chain) -> None:
    """Replace a chain's structure in the database. Company rows and observations are kept."""
    from . import metrics

    metrics.sync_registry(con, chain.metrics)
    con.execute("DELETE FROM chain WHERE id = ?", (chain.id,))  # cascades to links and memberships
    con.execute("INSERT INTO chain (id, name, description) VALUES (?,?,?)", (chain.id, chain.name, chain.description))
    for link in chain.links:
        con.execute(
            "INSERT INTO link (id, chain_id, parent_id, level, ord, name, description) VALUES (?,?,?,?,?,?,?)",
            (link["id"], chain.id, link["parent_id"], link["level"], link["ord"], link["name"], link["description"]),
        )
        _manual_values(con, "link", link["id"], link["data"])
        for k, v in link["attributes"].items():
            con.execute("INSERT OR REPLACE INTO attribute VALUES ('link',?,?,?)", (link["id"], k, json.dumps(v)))
        for c in link["companies"]:
            con.execute(
                "INSERT INTO company (ticker, name) VALUES (?,?) ON CONFLICT(ticker) DO NOTHING",
                (c["ticker"], c.get("name") or c["ticker"]),
            )
            con.execute(
                "INSERT INTO membership (ticker, link_id, role, share, members, profit) VALUES (?,?,?,?,?,?)",
                (
                    c["ticker"],
                    link["id"],
                    c.get("role", "key"),
                    c.get("share"),
                    json.dumps(c["members"]) if c.get("members") else None,
                    json.dumps(c["profit"]) if c.get("profit") is not None else None,
                ),
            )
            _manual_values(con, "company", c["ticker"], c.get("data") or {})
            for k, v in (c.get("attributes") or {}).items():
                con.execute(
                    "INSERT OR REPLACE INTO attribute VALUES ('company',?,?,?)", (c["ticker"], k, json.dumps(v))
                )
    con.commit()


def load_fx(con: sqlite3.Connection, path: str | Path) -> int:
    """Load annual average FX rates (US dollars per unit) from a YAML file. Returns rows written."""
    doc = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    rows = [(cur, int(y), float(v), doc.get("source", "")) for cur, by in doc["rates"].items() for y, v in by.items()]
    con.executemany("INSERT OR REPLACE INTO fx_rate (currency, year, usd, source) VALUES (?,?,?,?)", rows)
    con.commit()
    return len(rows)
