"""Read side: chains at a resolution, link detail with aggregates, company profiles. Returns plain dicts."""

from __future__ import annotations

import sqlite3
from typing import Any


class NotFound(LookupError):
    pass


def quantile(values: list[float], p: float) -> float:
    """Linear-interpolated quantile (same as numpy's default)."""
    s = sorted(values)
    i = (len(s) - 1) * p
    lo = int(i)
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (i - lo)


def metric_defs(con: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = con.execute("SELECT * FROM metric_def ORDER BY ord, key").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["visible"] = bool(d["visible"])
        d["higher_is_better"] = None if d["higher_is_better"] is None else bool(d["higher_is_better"])
        out.append(d)
    return out


def _latest(con: sqlite3.Connection, etype: str, ids: list[str]) -> dict[str, dict[str, dict[str, Any]]]:
    """{entity_id: {metric_key: {value, period, unit, source}}} using each entity's latest period per metric."""
    if not ids:
        return {}
    marks = ",".join("?" * len(ids))
    rows = con.execute(
        f"""SELECT entity_id, metric_key, period_end, value, unit, source FROM (
              SELECT *, ROW_NUMBER() OVER (PARTITION BY entity_id, metric_key ORDER BY period_end DESC) AS rn
              FROM observation WHERE entity_type = ? AND entity_id IN ({marks})) WHERE rn = 1""",
        (etype, *ids),
    ).fetchall()
    out: dict[str, dict[str, dict[str, Any]]] = {}
    for r in rows:
        out.setdefault(r["entity_id"], {})[r["metric_key"]] = {
            "value": r["value"],
            "period": r["period_end"],
            "unit": r["unit"],
            "source": r["source"],
        }
    return out


class ChainIndex:
    """One chain's link tree, loaded once per request."""

    def __init__(self, con: sqlite3.Connection, chain_id: str):
        chain = con.execute("SELECT * FROM chain WHERE id = ?", (chain_id,)).fetchone()
        if not chain:
            raise NotFound(f"chain '{chain_id}'")
        self.chain = dict(chain)
        self.links = {r["id"]: dict(r) for r in con.execute("SELECT * FROM link WHERE chain_id = ?", (chain_id,))}
        self.children: dict[str, list[str]] = {}
        for link in sorted(self.links.values(), key=lambda x: x["ord"]):
            if link["parent_id"]:
                self.children.setdefault(link["parent_id"], []).append(link["id"])
        self.levels = sorted({link["level"] for link in self.links.values()})
        self.members: dict[str, list[str]] = {}
        for r in con.execute(
            "SELECT m.link_id, m.ticker FROM membership m JOIN link l ON l.id = m.link_id WHERE l.chain_id = ? "
            "ORDER BY m.rowid",
            (chain_id,),
        ):
            self.members.setdefault(r["link_id"], []).append(r["ticker"])

    def at_level(self, level: int) -> list[dict[str, Any]]:
        return sorted((x for x in self.links.values() if x["level"] == level), key=lambda x: x["ord"])

    def companies(self, link_id: str) -> list[str]:
        kids = self.children.get(link_id)
        if not kids:
            return list(self.members.get(link_id, []))
        return [t for k in kids for t in self.companies(k)]

    def path(self, link_id: str) -> list[dict[str, Any]]:
        out = []
        cur: str | None = link_id
        while cur:
            out.append(self.links[cur])
            cur = self.links[cur]["parent_id"]
        return out[::-1]

    def leaf_of(self, ticker: str) -> str | None:
        return next((lid for lid, ts in self.members.items() if ticker in ts), None)

    def ancestor_at(self, link_id: str, level: int) -> dict[str, Any] | None:
        return next((x for x in self.path(link_id) if x["level"] == level), None)


def _aggregate(
    defs: list[dict[str, Any]],
    values: dict[str, dict[str, dict[str, Any]]],
    tickers: list[str],
    direct: dict[str, dict[str, Any]],
) -> dict[str, dict[str, Any]]:
    out: dict[str, dict[str, Any]] = {}
    for d in defs:
        key = d["key"]
        got = [values[t][key] for t in tickers if key in values.get(t, {}) and values[t][key]["value"] is not None]
        agg: dict[str, Any] = {}
        if d["aggregation"] == "median" and got:
            v = [g["value"] for g in got]
            agg = {
                "value": quantile(v, 0.5),
                "p25": quantile(v, 0.25),
                "p75": quantile(v, 0.75),
                "n": len(v),
                "source": "sample" if any(g["source"] == "sample" for g in got) else "aggregate",
            }
        if key in direct:  # a value entered for the link itself wins over the aggregate
            agg = {**agg, **direct[key], "direct": True}
        if agg:
            out[key] = agg
    return out


def chains(con: sqlite3.Connection) -> list[dict[str, Any]]:
    out = []
    for c in con.execute("SELECT * FROM chain ORDER BY name"):
        idx = ChainIndex(con, c["id"])
        out.append(
            {**idx.chain, "levels": idx.levels, "company_count": len({t for ts in idx.members.values() for t in ts})}
        )
    return out


def chain_view(con: sqlite3.Connection, chain_id: str, level: int | None = None) -> dict[str, Any]:
    idx = ChainIndex(con, chain_id)
    level = level or (idx.levels[len(idx.levels) // 2] if idx.levels else 1)
    if level not in idx.levels:
        raise NotFound(f"level {level} in chain '{chain_id}'")
    defs = metric_defs(con)
    links = idx.at_level(level)
    tickers = sorted({t for link in links for t in idx.companies(link["id"])})
    values = _latest(con, "company", tickers)
    direct = _latest(con, "link", [link["id"] for link in links])
    return {
        **idx.chain,
        "levels": idx.levels,
        "level": level,
        "links": [
            {
                **link,
                "company_count": len(idx.companies(link["id"])),
                "metrics": _aggregate(defs, values, idx.companies(link["id"]), direct.get(link["id"], {})),
            }
            for link in links
        ],
    }


def _chain_of_link(con: sqlite3.Connection, link_id: str) -> str:
    row = con.execute("SELECT chain_id FROM link WHERE id = ?", (link_id,)).fetchone()
    if not row:
        raise NotFound(f"link '{link_id}'")
    return row[0]


def link_view(con: sqlite3.Connection, link_id: str) -> dict[str, Any]:
    idx = ChainIndex(con, _chain_of_link(con, link_id))
    link = idx.links[link_id]
    defs = metric_defs(con)
    tickers = idx.companies(link_id)
    values = _latest(con, "company", tickers)
    names = {
        r["ticker"]: r["name"]
        for r in con.execute(
            f"SELECT ticker, name FROM company WHERE ticker IN ({','.join('?' * len(tickers))})", tickers
        )
    }
    return {
        **link,
        "chain": {"id": idx.chain["id"], "name": idx.chain["name"]},
        "path": [{"id": x["id"], "name": x["name"], "level": x["level"]} for x in idx.path(link_id)],
        "children": [{"id": k, "name": idx.links[k]["name"]} for k in idx.children.get(link_id, [])],
        "metrics": _aggregate(defs, values, tickers, _latest(con, "link", [link_id]).get(link_id, {})),
        "companies": [
            {"ticker": t, "name": names.get(t, t), "leaf_id": idx.leaf_of(t), "metrics": values.get(t, {})}
            for t in tickers
        ],
    }


def company_view(con: sqlite3.Connection, ticker: str) -> dict[str, Any]:
    row = con.execute("SELECT * FROM company WHERE ticker = ?", (ticker.upper(),)).fetchone()
    if not row:
        raise NotFound(f"company '{ticker}'")
    t = row["ticker"]
    hist: dict[str, list[dict[str, Any]]] = {}
    for r in con.execute(
        """SELECT metric_key, period_end, value, unit, source, detail FROM observation
           WHERE entity_type='company' AND entity_id=? ORDER BY period_end""",
        (t,),
    ):
        hist.setdefault(r["metric_key"], []).append(
            {
                "period": r["period_end"],
                "value": r["value"],
                "unit": r["unit"],
                "source": r["source"],
                "detail": r["detail"],
            }
        )
    chain_ids = [
        r[0]
        for r in con.execute(
            "SELECT DISTINCT l.chain_id FROM membership m JOIN link l ON l.id = m.link_id WHERE m.ticker = ?", (t,)
        )
    ]
    placements = []
    for cid in chain_ids:
        idx = ChainIndex(con, cid)
        for lid, ts in idx.members.items():
            if t in ts:
                placements.append(
                    {
                        "chain_id": cid,
                        "chain_name": idx.chain["name"],
                        "path": [{"id": x["id"], "name": x["name"], "level": x["level"]} for x in idx.path(lid)],
                    }
                )
    return {
        **dict(row),
        "placements": placements,
        "metrics": {k: v[-1] for k, v in hist.items()},
        "history": hist,
    }


def search(con: sqlite3.Connection, q: str, limit: int = 8) -> list[dict[str, Any]]:
    q = q.strip()
    if not q:
        return []
    rows = con.execute(
        """SELECT c.ticker, c.name, l.id AS link_id, l.name AS link_name, l.chain_id FROM company c
           JOIN membership m ON m.ticker = c.ticker JOIN link l ON l.id = m.link_id
           WHERE c.ticker LIKE ? OR c.name LIKE ? OR c.name LIKE ?
           ORDER BY (c.ticker = ?) DESC, (c.ticker LIKE ?) DESC, c.name LIMIT ?""",
        (f"{q}%", f"{q}%", f"% {q}%", q.upper(), f"{q}%", limit),
    ).fetchall()
    return [dict(r) for r in rows]


def status(con: sqlite3.Connection) -> dict[str, Any]:
    counts = dict(
        con.execute(
            "SELECT source, COUNT(DISTINCT entity_id) FROM observation WHERE entity_type='company' GROUP BY source"
        ).fetchall()
    )
    last = con.execute("SELECT MAX(computed_at) FROM observation WHERE source='sec'").fetchone()[0]
    return {"companies_by_source": counts, "last_sec_ingest": last}
