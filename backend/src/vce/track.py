"""How figures changed over time. The rest of the database keeps only what a figure is now; `record` notes each company's
and segment's figures when they differ from the last ones noted, so that a watchlist can say what changed since a day.

Segments are noted under the default exposure rules. A company's market multiples are left out: they move with every
close, and its share price tells that story; so are the latest quarter's, which are read from the quarters."""

from __future__ import annotations

import math
import sqlite3
from typing import Any

from . import metrics, queries

POOL = "pool_usd"
SAME = 1e-6  # relative difference under which two figures are the same


def _keys(data: queries.Data) -> tuple[list[str], list[str]]:
    """The metrics followed for a company and for a segment."""
    shown = [d["key"] for d in data.defs if d["visible"] and d["aggregation"] == "median"]
    skip = {*metrics.MARKET, *metrics.RETURNS, *metrics.QUARTERLY}
    return [k for k in shown if k not in skip], [k for k in shown if k not in metrics.RETURNS]


def now(con: sqlite3.Connection) -> dict[tuple[str, str, str], tuple[float | None, str | None]]:
    """{(kind, id, metric): (value, period)} as the app shows them now."""
    ctx: dict[str, Any] = {}
    data = queries._data(con, ctx)
    company, segment = _keys(data)
    out: dict[tuple[str, str, str], tuple[float | None, str | None]] = {}
    for t, ms in data.values.items():
        for k in company:
            if (v := ms.get(k)) and v["source"] != "sample" and v["value"] is not None:
                out["company", t, k] = (v["value"], v["period"])
    for (chain,) in con.execute("SELECT id FROM chain").fetchall():
        idx = queries._index(con, chain, ctx)
        for lid in idx.links:
            seg = queries.segment(data, idx.shares(lid), queries.Rules())
            if seg["pool_usd"]:
                out["segment", lid, POOL] = (seg["pool_usd"], None)
            for k in segment:
                m = seg["metrics"].get(k)
                if m and m["mode"] == "median" and m["value"] is not None:
                    out["segment", lid, k] = (m["value"], None)
    return out


def _same(a: float | None, b: float | None) -> bool:
    return a == b if a is None or b is None else math.isclose(a, b, rel_tol=SAME, abs_tol=1e-9)


def last(con: sqlite3.Connection) -> dict[tuple[str, str, str], tuple[float | None, str | None]]:
    # with one MAX(), SQLite takes the other columns from the row that has it
    q = "SELECT kind, id, metric, MAX(at), value, period FROM figure_change GROUP BY kind, id, metric"
    return {(r[0], r[1], r[2]): (r[4], r[5]) for r in con.execute(q)}


def record(con: sqlite3.Connection, at: str) -> int:
    """Note what differs from the last figures noted (NULL for one that is gone). Returns how many changed."""
    before, after = last(con), now(con)
    rows = [
        (*k, at, *v)
        for k, v in after.items()
        if k not in before or not _same(before[k][0], v[0]) or before[k][1] != v[1]
    ]
    rows += [(*k, at, None, None) for k, v in before.items() if k not in after and v[0] is not None]
    con.executemany("INSERT OR REPLACE INTO figure_change VALUES (?,?,?,?,?,?)", rows)
    con.commit()
    return len(rows)


def empty(con: sqlite3.Connection) -> bool:
    return con.execute("SELECT 1 FROM figure_change LIMIT 1").fetchone() is None


def changes(con: sqlite3.Connection, kind: str, id_: str, since: str) -> list[dict[str, Any]]:
    """Each figure that is not what it was at `since` (or when it was first noted, if later: then `from` says when)."""
    out = []
    rows: dict[str, list[sqlite3.Row]] = {}
    for r in con.execute(
        "SELECT metric, at, value, period FROM figure_change WHERE kind=? AND id=? ORDER BY at", (kind, id_)
    ):
        rows.setdefault(r["metric"], []).append(r)
    for metric, rs in rows.items():
        a = next((r for r in reversed(rs) if r["at"] <= since), rs[0])
        b = rs[-1]
        if a["value"] is None or b["value"] is None or _same(a["value"], b["value"]):
            continue
        row = {"metric": metric, "before": a["value"], "after": b["value"], "period": b["period"]}
        out.append(row | ({"from": a["at"]} if a["at"] > since else {}))
    return out
