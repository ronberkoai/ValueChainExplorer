"""What changed in the companies and segments the user follows: filings, results, share prices and figures."""

from __future__ import annotations

import sqlite3
from datetime import date, timedelta
from itertools import pairwise
from typing import Any

from . import closes, newfilings, quarters, queries, track, user

WINDOWS = (7, 30, 90)  # days
FIRST_DAYS = 7  # shown before the user has marked anything as seen
SEEN = "seen"
BIG_MOVE = 0.05  # a single day's move worth pointing out
MAX_FILINGS = 25
MOVERS = 3

Since = dict[str, Any]  # at (UTC time), day (its date), close (the last close known then, if marked), seen


def mark_seen(con: sqlite3.Connection, mine: sqlite3.Connection) -> None:
    user.put(mine, SEEN, {"at": user.now(), "close": closes.newest(con)})


def since(mine: sqlite3.Connection, window: str, today: date) -> Since:
    """Where the comparison starts: the last time everything was marked as seen, or a number of days ago."""
    seen = user.get(mine, SEEN)
    if window == SEEN and seen:
        return {"at": seen["at"], "day": seen["at"][:10], "close": seen["close"], "seen": True}
    day = str(today - timedelta(days=FIRST_DAYS if window == SEEN else int(window)))
    return {"at": day + "T00:00:00+00:00", "day": day, "close": None, "seen": False}


def lists(con: sqlite3.Connection, mine: sqlite3.Connection) -> dict[str, Any]:
    """The lists with the names of what is on them, and how many filings are new since the last look."""
    names = {r[0]: r[1] for r in con.execute("SELECT ticker, name FROM company")}
    links = {
        r["id"]: dict(r)
        for r in con.execute(
            "SELECT l.id, l.name, l.chain_id, c.name AS chain FROM link l JOIN chain c ON c.id=l.chain_id"
        )
    }
    out = user.lists(mine)
    for x in out:
        for i in x["items"]:
            if i["kind"] == user.COMPANY:
                i["name"] = names.get(i["id"])  # None: no longer in the app
            else:
                i["name"] = links[i["id"]]["name"] if i["id"] in links else None
                i["chain"] = links[i["id"]]["chain"] if i["id"] in links else None
                i["chain_id"] = links[i["id"]]["chain_id"] if i["id"] in links else None
    seen = user.get(mine, SEEN)
    return {"lists": out, "seen": seen and seen["at"], "new": _new(con, mine)}


def _new(con: sqlite3.Connection, mine: sqlite3.Connection) -> int:
    ts = user.followed(mine, user.COMPANY)
    s = since(mine, SEEN, date.today())
    q = f"SELECT COUNT(DISTINCT accession) FROM filing WHERE ticker IN ({','.join('?' * len(ts))}) AND {_after(s)[0]}"
    return con.execute(q, (*ts, _after(s)[1])).fetchone()[0]


def _after(s: Since) -> tuple[str, str]:
    """The condition for a filing to be in the window: found after the last look, or filed in the last days."""
    return ("found > ?", s["at"]) if s["seen"] else ("filed >= ?", s["day"])


def _filings(con: sqlite3.Connection, tickers: list[str], s: Since) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    cond, arg = _after(s)
    q = f"SELECT * FROM filing WHERE ticker IN ({','.join('?' * len(tickers))}) AND {cond} ORDER BY filed DESC, accession DESC"
    for r in con.execute(q, (*tickers, arg)):
        items = [i for i in (r["items"] or "").split(",") if i]
        out.setdefault(r["ticker"], []).append(
            {k: r[k] for k in ("accession", "form", "filed", "period", "url", "figures")} | {"items": items}
        )
    return out


def _price(s: closes.Series | None, start: Since) -> dict[str, Any] | None:
    """The latest close, the change since the start of the window, and its largest day."""
    if not s or not s[0]:
        return None
    days, prices = s
    out: dict[str, Any] = {"day": days[-1], "close": prices[-1], "change": None, "big": None}
    from_day = start["close"] or start["day"]
    b = closes.base(s, from_day)
    if b and days[-1] > from_day:
        out["change"] = prices[-1] / b - 1
        moves = [(q / p - 1, d) for (p, _), (q, d) in pairwise(zip(prices, days, strict=True)) if d > from_day and p]
        if moves and abs(m := max(moves, key=lambda x: abs(x[0]))[0]) >= BIG_MOVE and len(moves) > 1:
            out["big"] = {"day": next(d for v, d in moves if v == m), "change": m}
    return out


def _results(rows: list[tuple[dict[str, Any], quarters.Row]], found: dict[str, str], s: Since) -> dict[str, Any] | None:
    """The newest quarter, when it was reported in the window."""
    if not rows:
        return None
    q, row = rows[-1]
    at = found.get(q["accn"])
    if not (at > s["at"] if s["seen"] and at else q["filed"] >= s["day"]):
        return None
    before = rows[-2] if len(rows) > 1 and quarters._step(rows[-2][0]["calendar"], q["calendar"]) == 1 else None
    return {
        **{k: q[k] for k in ("calendar", "period_end", "filed", "form", "unit")},
        "revenue": quarters._v(row, "revenue"),
        "growth": quarters._growth(row),
        "growth_before": quarters._growth(before[1]) if before else None,
        "margin": quarters._of_revenue(row, "operating_income"),
        "margin_before": quarters._of_revenue(row, "operating_income", 1),
    }


def changes(
    con: sqlite3.Connection, mine: sqlite3.Connection, list_id: int, window: str = SEEN, today: date | None = None
) -> dict[str, Any]:
    """Every item of a list with what changed since the start of the window."""
    today = today or date.today()
    items = next((x["items"] for x in user.lists(mine) if x["id"] == list_id), None)
    if items is None:
        raise queries.NotFound(f"list {list_id}")
    s = since(mine, window, today)
    first = con.execute("SELECT MIN(at) FROM figure_change").fetchone()[0]
    return {
        "list_id": list_id,
        "window": window,
        "since": s["at"],
        "marked": s["seen"],
        "as_of": closes.newest(con),
        "tracked_since": first,  # figures from before are not known
        "items": report(con, items, s, {}),
    }


def report(con: sqlite3.Connection, items: list[dict[str, Any]], s: Since, ctx: dict[str, Any]) -> list[dict[str, Any]]:
    """What changed in each of these companies and segments (`kind`, `id`, `added`) since `s`."""
    data = queries._data(con, ctx)
    chain_of = {r[0]: r[1] for r in con.execute("SELECT id, chain_id FROM link")}
    segments = {
        i["id"]: queries._index(con, chain_of[i["id"]], ctx).shares(i["id"])
        for i in items
        if i["kind"] == user.SEGMENT and i["id"] in chain_of
    }
    own = [i["id"] for i in items if i["kind"] == user.COMPANY and i["id"] in data.names]
    tickers = sorted({*own, *(t for shares in segments.values() for t in shares)})
    prices, reported = closes._load(con, tickers), quarters._load(con, tickers)
    filed = _filings(con, tickers, s)
    marks = ",".join("?" * len(tickers))
    found = {r[0]: r[1] for r in con.execute(f"SELECT accession, found FROM filing WHERE ticker IN ({marks})", tickers)}
    results = {t: r for t in tickers if (r := _results(reported.get(t, []), found, s))}

    def company(t: str) -> dict[str, Any]:
        fs = filed.get(t, [])
        return {
            "name": data.names[t],
            "price": _price(prices.get(t), s),
            "filings": fs[:MAX_FILINGS],
            "filing_count": len(fs),
            "results": results.get(t),
            "figures": track.changes(con, user.COMPANY, t, s["at"]),
        }

    def segment(lid: str) -> dict[str, Any]:
        shares, idx = segments[lid], queries._index(con, chain_of[lid], ctx)
        seg = queries.segment(data, shares, queries.Rules())
        moves = {t: p["change"] for t in shares if (p := _price(prices.get(t), s)) and p["change"] is not None}
        core = [t for t in moves if seg["companies"][t]["core"]]
        least = queries.Rules().min_median
        use = core if len(core) >= least else list(moves)
        ranked = sorted(moves, key=lambda t: moves[t])
        row = lambda t: {"ticker": t, "name": data.names[t], "change": moves[t]}  # noqa: E731
        return {
            "name": idx.links[lid]["name"],
            "chain": idx.chain["name"],
            "chain_id": idx.chain["id"],
            "companies": len(shares),
            "price": {"change": queries.quantile([moves[t] for t in use], 0.5), "n": len(use)}
            if len(use) >= least
            else None,
            "up": [row(t) for t in ranked[::-1][:MOVERS] if moves[t] > 0],
            "down": [row(t) for t in ranked[:MOVERS] if moves[t] < 0],
            "reported": sorted(
                (
                    {"ticker": t, "name": data.names[t]}
                    | {k: results[t][k] for k in ("calendar", "filed", "growth", "growth_before")}
                    for t in shares
                    if t in results
                ),
                key=lambda r: (r["filed"], r["ticker"]),
                reverse=True,
            ),
            "filing_count": len(
                {f["accession"] for t in shares for f in filed.get(t, []) if f["form"] in newfilings.PERIODIC}
            ),
            "figures": track.changes(con, user.SEGMENT, lid, s["at"]),
        }

    out = []
    for i in items:
        known = i["id"] in data.names if i["kind"] == user.COMPANY else i["id"] in segments
        body = (company if i["kind"] == user.COMPANY else segment)(i["id"]) if known else {"name": None}
        out.append({"kind": i["kind"], "id": i["id"], "added": i["added"], **body})
    return out


# --------------------------------------------------------------------------- for the browser

HISTORY_DAYS = 400  # of closes and filings: a last look further back shows no price change
BADGE_DAYS = 90  # of filings counted in the header


def snapshot(con: sqlite3.Connection, ctx: dict[str, Any], today: date | None = None) -> dict[str, dict[str, Any]]:
    """What `changes` and `lists` need, for the app on Cloudflare: its browser works them out itself (web/src/watchlocal.ts,
    checked against this module by tests/watch_cases.py). Keyed for the shards of snapshot.py."""
    today = today or date.today()
    data = queries._data(con, ctx)
    start = str(today - timedelta(days=HISTORY_DAYS))
    prices, reported = closes._load(con, ctx=ctx), quarters._load(con, ctx=ctx)
    filed: dict[str, list[sqlite3.Row]] = {}
    for r in con.execute("SELECT * FROM filing WHERE filed >= ? ORDER BY filed DESC, accession DESC", (start,)):
        filed.setdefault(r["ticker"], []).append(r)
    # only figures that ever changed: one that was noted once has nothing to tell
    figures: dict[tuple[str, str], dict[str, list[Any]]] = {}
    for r in con.execute("SELECT * FROM figure_change ORDER BY at"):
        figures.setdefault((r["kind"], r["id"]), {}).setdefault(r["metric"], []).append(
            [r["at"], r["value"], r["period"]]
        )

    def changed(kind: str, id_: str) -> dict[str, list[Any]]:
        return {m: rows for m, rows in figures.get((kind, id_), {}).items() if len(rows) > 1}

    companies = {}
    for t, name in data.names.items():
        days, px = prices.get(t, ([], []))
        i = next((i for i, d in enumerate(days) if d >= start), len(days))
        found = {r["accession"]: r["found"] for r in filed.get(t, [])}
        result = None
        if rows := reported.get(t):
            ever = {"at": "", "day": "", "seen": False}
            result = (_results(rows, {}, ever) or {}) | {"found": found.get(rows[-1][0]["accn"])}
        companies[t] = {
            "name": name,
            # a share that stopped trading before the window keeps its last close
            "days": days[i:] or days[-1:],
            "closes": px[i:] or px[-1:],
            "filings": [
                {k: r[k] for k in ("accession", "form", "filed", "found", "period", "url", "figures")}
                | {"items": [x for x in (r["items"] or "").split(",") if x]}
                for r in filed.get(t, [])
            ],
            "results": result,
            "figures": changed(user.COMPANY, t),
        }
    links, names = {}, {}
    for lid, chain in con.execute("SELECT id, chain_id FROM link").fetchall():
        idx = queries._index(con, chain, ctx)
        shares = idx.shares(lid)
        seg = queries.segment(data, shares, queries.Rules())
        names[lid] = [idx.links[lid]["name"], chain]
        links[lid] = {
            "name": idx.links[lid]["name"],
            "chain": idx.chain["name"],
            "chain_id": chain,
            "core": {t: bool(seg["companies"][t]["core"]) for t in shares},
            "figures": changed(user.SEGMENT, lid),
        }
    recent = str(today - timedelta(days=BADGE_DAYS))
    info = {
        "names": names,
        "as_of": closes.newest(con),
        "tracked_since": con.execute("SELECT MIN(at) FROM figure_change").fetchone()[0],
        "recent": {
            t: [[r["accession"], r["filed"], r["found"]] for r in rs if r["filed"] >= recent]
            for t, rs in filed.items()
            if t in data.names and rs[0]["filed"] >= recent
        },
    }
    return {"watch": companies, "watch_links": links, "watch_info": {"all": info}}
