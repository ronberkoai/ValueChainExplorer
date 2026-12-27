"""Read side: the chain model at every level, link detail, company profiles and search. Returns plain dicts.

Accuracy rules (see README):
- A company's segment revenue is its revenue (in USD) times its `share` of the segment. A segment's pool is the
  sum over its companies; a coarser segment counts each company once, with its shares added up.
- A company is *core* in a segment when the segment is at least `Rules.pure` of its revenue (a pure play) or
  it holds at least `Rules.sig` of the segment's revenue pool (a significant player). Both are user settings.
- A median (with the middle half) is shown only when at least `Rules.min_median` companies have the metric.
  Core companies are used when there are enough of them, else every company. With fewer, the companies'
  own figures are listed without a median; with none the segment is qualitative.
- Alongside the median, the same companies give a simple average and averages weighted by segment revenue
  (revenue x share) and by enterprise value (EV x share, positive EV only). A weighted average also needs
  `Rules.min_median` companies with a weight. The UI picks which one to show.
- Only current figures count (`current`). A metric a company stopped having keeps its last value in the database, say
  a P/E from its last profitable year; its history still shows it, but no median, ranking or latest figure does.
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from datetime import date
from typing import Any

from . import customers, exposure, flows, segprofit
from .metrics import LATEST_ONLY, MARKET


class NotFound(LookupError):
    pass


@dataclass(frozen=True)
class Rules:
    pure: float = 0.5  # minimum share of a company's revenue for it to count as a pure play
    sig: float = 0.15  # or minimum share of the segment's revenue pool
    min_median: int = 5

    def as_dict(self) -> dict[str, float]:
        return {"pure": self.pure, "sig": self.sig, "min_median": self.min_median}


STALE_DAYS = 548  # a fiscal year that ended more than 18 months ago is flagged


def quantile(values: list[float], p: float) -> float:
    """Linear-interpolated quantile (same as numpy's default)."""
    s = sorted(values)
    i = (len(s) - 1) * p
    lo = int(i)
    hi = min(lo + 1, len(s) - 1)
    return s[lo] + (s[hi] - s[lo]) * (i - lo)


def averages(vals: list[float], rev_w: list[float | None], ev_w: list[float | None], min_n: int) -> dict[str, Any]:
    """Simple, revenue-weighted and EV-weighted means of `vals`; a weighted mean needs `min_n` positive weights."""

    def wmean(ws: list[float | None]) -> tuple[float | None, int]:
        pairs = [(v, w) for v, w in zip(vals, ws, strict=True) if w is not None and w > 0]
        total = sum(w for _, w in pairs)
        ok = len(pairs) >= min_n and total > 0
        return (sum(v * w for v, w in pairs) / total if ok else None), len(pairs)

    rev, rev_n = wmean(rev_w)
    ev, ev_n = wmean(ev_w)
    return {
        "mean": sum(vals) / len(vals) if vals else None,
        "rev_wmean": rev,
        "rev_n": rev_n,
        "ev_wmean": ev,
        "ev_n": ev_n,
    }


def metric_defs(con: sqlite3.Connection) -> list[dict[str, Any]]:
    rows = con.execute("SELECT * FROM metric_def ORDER BY ord, key").fetchall()
    out = []
    for r in rows:
        d = dict(r)
        d["visible"] = bool(d["visible"])
        d["higher_is_better"] = None if d["higher_is_better"] is None else bool(d["higher_is_better"])
        out.append(d)
    return out


def _latest(con: sqlite3.Connection, etype: str, ids: list[str] | None) -> dict[str, dict[str, dict[str, Any]]]:
    """{entity_id: {metric_key: {value, period, unit, source}}} using each entity's latest period per metric."""
    where, args = "entity_type = ?", [etype]
    if ids is not None:
        if not ids:
            return {}
        where += f" AND entity_id IN ({','.join('?' * len(ids))})"
        args += ids
    rows = con.execute(
        f"""SELECT entity_id, metric_key, period_end, value, unit, source FROM (
              SELECT *, ROW_NUMBER() OVER (PARTITION BY entity_id, metric_key ORDER BY period_end DESC) AS rn
              FROM observation WHERE {where}) WHERE rn = 1""",
        args,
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


AT_CLOSE = {"enterprise_value"} | {k for k, m in MARKET.items() if m[1] == "multiple"}  # worked out at each close
MAX_LAG_DAYS = 400  # a figure in the last annual report but not in the newer LTM period still counts


def current(ms: dict[str, dict[str, Any]], checked: set[str]) -> dict[str, dict[str, Any]]:
    """One company's latest values without the outdated ones, among the metrics in `checked`.

    Market values count at the latest close only (the period of the latest market cap), and figures from filings
    within MAX_LAG_DAYS of the company's latest revenue."""
    close = (ms.get("market_cap") or {}).get("period")
    latest = (ms.get("revenue") or {}).get("period")

    def ok(key: str, period: str) -> bool:
        if key not in checked:
            return True
        if key in AT_CLOSE:
            return close is None or period == close
        return latest is None or (date.fromisoformat(latest) - date.fromisoformat(period)).days <= MAX_LAG_DAYS

    return {k: v for k, v in ms.items() if ok(k, v["period"])}


class Fx:
    """Annual average rates to US dollars; a missing year falls back to the nearest year on file."""

    def __init__(self, con: sqlite3.Connection):
        self.rates: dict[str, dict[int, float]] = {}
        for r in con.execute("SELECT currency, year, usd FROM fx_rate"):
            self.rates.setdefault(r["currency"], {})[r["year"]] = r["usd"]

    def to_usd(self, value: float, unit: str | None, period: str) -> tuple[float | None, str | None]:
        """(value in USD, note) where note says which rate was used, or None for USD amounts."""
        if unit in (None, "USD"):
            return value, None
        by_year = self.rates.get(unit)
        if not by_year:
            return None, f"no {unit} rate on file"
        year = int(period[:4])
        used = year if year in by_year else min(by_year, key=lambda y: abs(y - year))
        note = f"{unit} at {by_year[used]:g} USD ({used} average" + (", nearest year on file)" if used != year else ")")
        return value * by_year[used], note


class Data:
    """Every company's latest figures, loaded once per request, with revenue in US dollars."""

    def __init__(self, con: sqlite3.Connection, today: date | None = None):
        self.today = today or date.today()
        self.defs = metric_defs(con)
        # metrics people see as "latest"; the valuation's hidden inputs and closes keep their own dates
        self.checked = AT_CLOSE | {d["key"] for d in self.defs if d["aggregation"] == "median"}
        self.values = {t: current(ms, self.checked) for t, ms in _latest(con, "company", None).items()}
        self.names = {r["ticker"]: r["name"] for r in con.execute("SELECT ticker, name FROM company")}
        fx = self.fx = Fx(con)
        self.revenue_usd: dict[str, float] = {}
        self.fx_note: dict[str, str] = {}
        for t, ms in self.values.items():
            rev = ms.get("revenue")
            if rev and rev["value"] is not None:
                usd, note = fx.to_usd(rev["value"], rev["unit"], rev["period"])
                if usd is not None:
                    self.revenue_usd[t] = usd
                if note:
                    self.fx_note[t] = note
        # enterprise value is computed in USD from US closes only (market.py)
        self.ev_usd: dict[str, float] = {
            t: ev["value"] for t, ms in self.values.items() if (ev := ms.get("enterprise_value")) and ev["value"]
        }

    def stale(self, ticker: str) -> bool:
        rev = self.values.get(ticker, {}).get("revenue")
        return bool(rev) and (self.today - date.fromisoformat(rev["period"])).days > STALE_DAYS


def reported_revenue(con: sqlite3.Connection, tickers: list[str]) -> dict[str, dict[str, Any]]:
    """{ticker: revenue by reported segment and product}, as stored by `vce segments`."""
    if not tickers:
        return {}
    marks = ",".join("?" * len(tickers))
    return {
        r[0]: json.loads(r[1])
        for r in con.execute(
            f"SELECT entity_id, value FROM attribute WHERE entity_type = 'company' AND key = 'reported_revenue' "
            f"AND entity_id IN ({marks})",
            tickers,
        )
    }


def reported_share(rep: dict[str, Any] | None, members: list[str]) -> tuple[float, dict[str, Any]] | None:
    """A placement's share of revenue from the filing: the named members' revenue over the total.

    None when there are no members, no filing data, or any member is missing from the filing (the estimate is
    kept then, rather than a share built from part of the segment)."""
    if not rep or not members or not rep.get("total"):
        return None
    found: dict[str, dict[str, Any]] = {}
    for item in rep["items"]:
        if item["member"] in members and item["member"] not in found:
            found[item["member"]] = item
    if len(found) != len(members):
        return None
    share = sum(found[m]["value"] for m in members) / rep["total"]
    if not 0 < share <= 1.0001:
        return None
    return min(share, 1.0), {
        "source": "reported",
        "segments": [found[m]["label"] for m in members],
        "form": rep["form"],
        "period": rep["period"],
        "url": rep["url"],
    }


class ChainIndex:
    """One chain's link tree and placements, loaded once per request."""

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
        self.members: dict[str, list[tuple[str, float]]] = {}  # leaf -> [(ticker, share)]
        # (leaf, ticker) -> where the share comes from: {"source": "reported" | "estimate", ...}
        self.share_info: dict[tuple[str, str], dict[str, Any]] = {}
        # (leaf, ticker) -> XBRL members of its revenue, and the reported segments its margin comes from (segprofit.py)
        self.revenue_members: dict[tuple[str, str], list[str]] = {}
        self.profit_members: dict[tuple[str, str], list[str]] = {}
        rows = con.execute(
            "SELECT m.link_id, m.ticker, m.share, m.members, m.profit FROM membership m JOIN link l ON l.id = m.link_id "
            "WHERE l.chain_id = ? ORDER BY m.rowid",
            (chain_id,),
        ).fetchall()
        reported = reported_revenue(con, sorted({r["ticker"] for r in rows if r["members"]}))
        for r in rows:
            share = 1.0 if r["share"] is None else r["share"]
            # a company placed wholly in one segment needs no revenue split, so its share is not an estimate
            info: dict[str, Any] = {"source": "whole" if share >= 1 else "estimate"}
            members = json.loads(r["members"]) if r["members"] else []
            rep = reported_share(reported.get(r["ticker"]), members)
            self.revenue_members[r["link_id"], r["ticker"]] = members
            self.profit_members[r["link_id"], r["ticker"]] = (
                json.loads(r["profit"]) if r["profit"] else (members if r["profit"] is None else [])
            )
            if rep:
                share, info = rep
            self.share_info[(r["link_id"], r["ticker"])] = info
            self.members.setdefault(r["link_id"], []).append((r["ticker"], share))
        self.attrs: dict[str, dict[str, Any]] = {lid: {} for lid in self.links}
        for r in con.execute(
            "SELECT a.entity_id, a.key, a.value FROM attribute a JOIN link l ON l.id = a.entity_id "
            "WHERE a.entity_type = 'link' AND l.chain_id = ?",
            (chain_id,),
        ):
            self.attrs[r["entity_id"]][r["key"]] = json.loads(r["value"])

    def at_level(self, level: int) -> list[dict[str, Any]]:
        return sorted((x for x in self.links.values() if x["level"] == level), key=lambda x: x["ord"])

    def leaves(self, link_id: str) -> list[str]:
        kids = self.children.get(link_id)
        return [x for k in kids for x in self.leaves(k)] if kids else [link_id]

    def shares(self, link_id: str) -> dict[str, float]:
        """{ticker: share of its revenue in this link}, summed over the link's leaves, in placement order."""
        out: dict[str, float] = {}
        for leaf in self.leaves(link_id):
            for t, s in self.members.get(leaf, []):
                out[t] = min(1.0, out.get(t, 0.0) + s)
        return out

    def share_sources(self, link_id: str) -> dict[str, str]:
        """{ticker: 'reported' | 'whole' | 'estimate' | 'mixed'} for the shares of this link."""
        out: dict[str, str] = {}
        for leaf in self.leaves(link_id):
            for t, _ in self.members.get(leaf, []):
                src = self.share_info[(leaf, t)]["source"]
                out[t] = src if out.get(t, src) == src else "mixed"
        return out

    def path(self, link_id: str) -> list[dict[str, Any]]:
        out = []
        cur: str | None = link_id
        while cur:
            out.append(self.links[cur])
            cur = self.links[cur]["parent_id"]
        return out[::-1]

    def pillar(self, link_id: str) -> dict[str, Any]:
        return self.path(link_id)[0]

    def placements(self, ticker: str) -> list[tuple[str, float]]:
        return [(lid, s) for lid, ms in self.members.items() for t, s in ms if t == ticker]

    def metric_set(self, link_id: str) -> list[str]:
        return self.attrs[self.pillar(link_id)["id"]].get("metrics", [])


def segment(
    data: Data,
    shares: dict[str, float],
    rules: Rules,
    direct: dict[str, Any] | None = None,
    sources: dict[str, str] | None = None,
) -> dict:
    """Pool, exposure of each company, and per-metric aggregates for one segment under the rules."""
    seg_rev = {t: data.revenue_usd[t] * s for t, s in shares.items() if t in data.revenue_usd}
    pool = sum(seg_rev.values())
    cos: dict[str, dict[str, Any]] = {}
    for t, s in shares.items():
        sig = seg_rev[t] / pool if t in seg_rev and pool > 0 else None
        pure = s >= rules.pure - 1e-9
        cos[t] = {
            "share": s,
            "share_source": (sources or {}).get(t, "estimate"),
            "segment_revenue_usd": seg_rev.get(t),
            "significance": sig,
            "pure": pure,
            "core": pure or (sig is not None and sig >= rules.sig - 1e-9),
        }
    metrics: dict[str, dict[str, Any]] = {}
    for d in data.defs:
        if d["aggregation"] != "median":
            continue
        key = d["key"]
        have = [t for t in shares if (v := data.values.get(t, {}).get(key)) and v["value"] is not None]
        core = [t for t in have if cos[t]["core"]]
        basis, use = ("core", core) if len(core) >= rules.min_median else ("all", have)
        if len(use) >= rules.min_median:
            vals = [data.values[t][key]["value"] for t in use]
            ev_w = [data.ev_usd[t] * shares[t] if t in data.ev_usd else None for t in use]
            agg: dict[str, Any] = {
                "mode": "median",
                "basis": basis,
                "value": quantile(vals, 0.5),
                "p25": quantile(vals, 0.25),
                "p75": quantile(vals, 0.75),
                "n": len(vals),
                "sample": any(data.values[t][key]["source"] == "sample" for t in use),
                **averages(vals, [seg_rev.get(t) for t in use], ev_w, rules.min_median),
            }
        elif use:
            agg = {"mode": "figures", "basis": "all", "n": len(use)}
        else:
            agg = {"mode": "none", "n": 0}
        if direct and key in direct:  # a value entered for the link itself wins over the aggregate
            agg = {**agg, **direct[key], "mode": "direct"}
        metrics[key] = agg
    return {
        "pool_usd": pool,
        # part of the pool whose shares are not estimates (reported segment revenue or whole-company placements)
        "pool_estimated_usd": sum(v for t, v in seg_rev.items() if cos[t]["share_source"] in ("estimate", "mixed")),
        "company_count": len(shares),
        "core_count": sum(c["core"] for c in cos.values()),
        "pure_count": sum(c["pure"] for c in cos.values()),
        "metrics": metrics,
        "companies": cos,
    }


def _link_summary(idx: ChainIndex, link: dict[str, Any], seg: dict[str, Any]) -> dict[str, Any]:
    a = idx.attrs[link["id"]]
    return {
        **link,
        "drivers": a.get("drivers", []),
        "others": a.get("others", []),
        "end_markets": a.get("end_markets", []),
        "added": bool(a.get("added")),
        "subsegment_count": _count_subs(a.get("subsegments", [])),
        "subsegment_names": _sub_names(a.get("subsegments", [])),
        "child_count": len(idx.children.get(link["id"], [])),
        "pool_usd": seg["pool_usd"],
        "pool_estimated_usd": seg["pool_estimated_usd"],
        "company_count": seg["company_count"],
        "core_count": seg["core_count"],
        "pure_count": seg["pure_count"],
        "metrics": seg["metrics"],
        "companies": list(seg["companies"]),
    }


def _sub_names(subs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [{"name": s["name"], "children": _sub_names(s.get("children", []))} for s in subs]


def _count_subs(subs: list[dict[str, Any]]) -> int:
    return sum(1 + _count_subs(s.get("children", [])) for s in subs)


def chains(con: sqlite3.Connection) -> list[dict[str, Any]]:
    out = []
    for c in con.execute(
        "SELECT * FROM chain c ORDER BY (SELECT COUNT(*) FROM link l WHERE l.chain_id = c.id) DESC, name"
    ):
        idx = ChainIndex(con, c["id"])
        out.append(
            {**idx.chain, "levels": idx.levels, "company_count": len({t for ms in idx.members.values() for t, _ in ms})}
        )
    return out


def _data(con: sqlite3.Connection, ctx: dict[str, Any] | None) -> Data:
    """Data for this request; `ctx` (a dict shared across calls, e.g. by the snapshot) reuses it."""
    if ctx is None:
        return Data(con)
    if "data" not in ctx:
        ctx["data"] = Data(con)
    return ctx["data"]


def _index(con: sqlite3.Connection, chain_id: str, ctx: dict[str, Any] | None) -> ChainIndex:
    if ctx is None:
        return ChainIndex(con, chain_id)
    return ctx.setdefault("idx", {}).get(chain_id) or ctx["idx"].setdefault(chain_id, ChainIndex(con, chain_id))


def chain_model(
    con: sqlite3.Connection, chain_id: str, rules: Rules = Rules(), ctx: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Every link of a chain at every level with its pool and aggregates: drives the map, rail and tree."""
    idx = _index(con, chain_id, ctx)
    data = _data(con, ctx)
    direct = _latest(con, "link", list(idx.links))
    links = sorted(idx.links.values(), key=lambda x: (x["level"], x["ord"]))
    places: dict[str, list[tuple[str, float]]] = {}
    for leaf, ms in idx.members.items():
        for t, share in ms:
            places.setdefault(t, []).append((leaf, share))
    tickers = set(places)
    return {
        **idx.chain,
        "levels": idx.levels,
        "rules": rules.as_dict(),
        "metric_sets": {p["id"]: idx.attrs[p["id"]].get("metrics", []) for p in idx.at_level(1)},
        "company_count": len(tickers),
        "flows": flows.of_chain(con, chain_id),
        "customers": customers.of_chain(con, places, data.names),
        "companies_with_figures": sum(1 for t in tickers if t in data.revenue_usd),
        "links": [
            _link_summary(
                idx,
                link,
                segment(data, idx.shares(link["id"]), rules, direct.get(link["id"]), idx.share_sources(link["id"])),
            )
            for link in links
        ],
    }


def _chain_of_link(con: sqlite3.Connection, link_id: str) -> str:
    row = con.execute("SELECT chain_id FROM link WHERE id = ?", (link_id,)).fetchone()
    if not row:
        raise NotFound(f"link '{link_id}'")
    return row[0]


def _company_row(data: Data, t: str, exp: dict[str, Any]) -> dict[str, Any]:
    rev = data.values.get(t, {}).get("revenue")
    return {
        "ticker": t,
        "name": data.names.get(t, t),
        **exp,
        "revenue_usd": data.revenue_usd.get(t),
        "fx_note": data.fx_note.get(t),
        "period": rev["period"] if rev else None,
        "ltm": bool(rev) and rev["source"] == "sec-ltm",  # the period is the last twelve months, not a fiscal year
        "stale": data.stale(t),
        "metrics": data.values.get(t, {}),
    }


def link_view(
    con: sqlite3.Connection, link_id: str, rules: Rules = Rules(), ctx: dict[str, Any] | None = None
) -> dict[str, Any]:
    idx = _index(con, _chain_of_link(con, link_id), ctx)
    data = _data(con, ctx)
    link = idx.links[link_id]
    seg = segment(
        data, idx.shares(link_id), rules, _latest(con, "link", [link_id]).get(link_id), idx.share_sources(link_id)
    )
    leaf_of: dict[str, list[str]] = {}
    for leaf in idx.leaves(link_id):
        for t, _ in idx.members.get(leaf, []):
            leaf_of.setdefault(t, []).append(leaf)
    peers = [x for x in idx.at_level(link["level"]) if x["parent_id"] == link["parent_id"]]
    return {
        **_link_summary(idx, link, seg),
        "chain": {"id": idx.chain["id"], "name": idx.chain["name"]},
        "rules": rules.as_dict(),
        "path": [{"id": x["id"], "name": x["name"], "level": x["level"]} for x in idx.path(link_id)],
        "pillar_id": idx.pillar(link_id)["id"],
        "metric_set": idx.metric_set(link_id),
        "children": [{"id": k, "name": idx.links[k]["name"]} for k in idx.children.get(link_id, [])],
        "peers": [{"id": x["id"], "name": x["name"]} for x in peers],
        "subsegments": idx.attrs[link_id].get("subsegments", []),
        "companies": [
            {**_company_row(data, t, exp), "leaf_ids": leaf_of.get(t, [])} for t, exp in seg["companies"].items()
        ],
    }


def ltm_label(end: date) -> str:
    """'LTM Q3'26': the calendar quarter most of the last three months fall in (a 52/53-week period can end a few
    weeks into the next quarter)."""
    d = date.fromordinal(end.toordinal() - 45)
    return f"LTM Q{(d.month - 1) // 3 + 1}'{d.year % 100:02d}"


def fiscal_year(period: str) -> int:
    """Calendar year a fiscal year mostly falls in: years ending January to May count as the previous year."""
    d = date.fromisoformat(period)
    return d.year - 1 if d.month < 6 else d.year


def link_history(
    con: sqlite3.Connection, link_id: str, rules: Rules = Rules(), ctx: dict[str, Any] | None = None
) -> dict[str, Any]:
    """A segment, industry or sector over time: revenue pool and metric medians by fiscal year.

    Uses today's placements and shares for every year, so the series shows how today's companies evolved (no
    survivorship adjustment). Each year's coverage is the share of those companies with a revenue figure for it;
    a recent year with low coverage is still being filed. Pool growth is like-for-like: only companies with
    revenue in both years."""
    idx = _index(con, _chain_of_link(con, link_id), ctx)
    shares = idx.shares(link_id)
    data = _data(con, ctx)
    core = {t for t, c in segment(data, shares, rules)["companies"].items() if c["core"]}
    defs = [d for d in data.defs if d["aggregation"] == "median" and d["visible"] and d["key"] not in LATEST_ONLY]
    keys = ["revenue", "enterprise_value"] + [d["key"] for d in defs if d["key"] not in ("revenue", "enterprise_value")]
    fx = Fx(con)
    series: dict[str, dict[int, dict[str, float]]] = {}  # ticker -> year -> metric -> value
    tickers = list(shares)
    if tickers:
        rows = con.execute(
            f"SELECT entity_id, metric_key, period_end, value, unit, source FROM observation "
            f"WHERE entity_type = 'company' AND entity_id IN ({','.join('?' * len(tickers))}) "
            f"AND metric_key IN ({','.join('?' * len(keys))}) AND value IS NOT NULL AND source NOT IN ('sample', 'sec-ltm') "
            f"ORDER BY period_end",
            tickers + keys,
        ).fetchall()
        for r in rows:
            v = r["value"]
            if r["metric_key"] == "revenue":
                v, _ = fx.to_usd(v, r["unit"], r["period_end"])
                if v is None:
                    continue
            series.setdefault(r["entity_id"], {}).setdefault(fiscal_year(r["period_end"]), {})[r["metric_key"]] = v
    years = sorted({y for ys in series.values() for y in ys})
    with_rev = [t for t in tickers if any("revenue" in m for m in series.get(t, {}).values())]
    rev = {t: {y: m["revenue"] * shares[t] for y, m in series.get(t, {}).items() if "revenue" in m} for t in tickers}
    out_years, pool, coverage, growth, labels = [], [], [], [], []
    avg_keys = ("mean", "rev_wmean", "ev_wmean")
    metrics: dict[str, dict[str, list]] = {
        d["key"]: {k: [] for k in ("median", "p25", "p75", "n", *avg_keys)} for d in defs
    }

    def add_point(vals: dict[str, dict[str, float]], revs: dict[str, float]) -> None:
        """One column: `vals` {ticker: {metric: value}}, `revs` {ticker: segment revenue in USD}."""
        pool.append(sum(revs.values()))
        coverage.append(len(revs) / len(with_rev))
        for d in defs:
            vals_all = {t: vals[t][d["key"]] for t in tickers if d["key"] in vals.get(t, {})}
            who = [t for t in vals_all if t in core]
            if len(who) < rules.min_median:
                who = list(vals_all)
            use = [vals_all[t] for t in who]
            m = metrics[d["key"]]
            ok = len(use) >= rules.min_median
            m["median"].append(quantile(use, 0.5) if ok else None)
            m["p25"].append(quantile(use, 0.25) if ok else None)
            m["p75"].append(quantile(use, 0.75) if ok else None)
            m["n"].append(len(use))
            ev_w = [(vals[t].get("enterprise_value") or 0) * shares[t] or None for t in who]
            av = averages(use, [revs.get(t) for t in who], ev_w, rules.min_median)
            for k in avg_keys:
                m[k].append(av[k] if ok else None)

    # fiscal years, from the first with at least half of today's companies (earlier ones are a few early filers)
    started = False
    for y in years:
        have = [t for t in with_rev if y in rev[t]]
        if not have or (not started and len(have) < 0.5 * len(with_rev)):
            continue
        started = True
        out_years.append(y)
        labels.append(str(y))
        both = [t for t in have if y - 1 in rev[t]]
        prev = sum(rev[t][y - 1] for t in both)
        growth.append(sum(rev[t][y] for t in both) / prev - 1 if both and prev > 0 else None)
        add_point({t: series[t][y] for t in tickers if y in series.get(t, {})}, {t: rev[t][y] for t in have})
    # then the latest column: each company's last twelve months where a 10-Q is newer than its 10-K, else its
    # latest fiscal year (the figures the segment panel shows)
    latest = {
        t: {
            k: v["value"]
            for k, v in data.values.get(t, {}).items()
            if v["source"] != "sample" and v["value"] is not None
        }
        for t in tickers
    }
    latest_rev = {t: data.revenue_usd[t] * shares[t] for t in with_rev if t in data.revenue_usd}
    if out_years and latest_rev:
        # a fiscal year still being filed next to the LTM column only confuses: the LTM already holds those filings
        while len(out_years) > 1 and coverage[-1] < 0.8:
            for lst in (out_years, labels, growth, pool, coverage):
                lst.pop()
            for m in metrics.values():
                for lst in m.values():
                    lst.pop()
        ltm_ends = [
            date.fromisoformat(v["period"])
            for t in tickers
            if (v := data.values.get(t, {}).get("revenue")) and v["source"] == "sec-ltm"
        ]
        out_years.append(out_years[-1] + 1)
        labels.append(ltm_label(max(set(ltm_ends), key=ltm_ends.count)) if ltm_ends else "Latest")
        growth.append(None)
        add_point(latest, latest_rev)
    return {
        "link_id": link_id,
        "years": out_years,
        # tick labels: fiscal years, then "LTM" for the latest column (its `years` entry is only a position)
        "labels": labels,
        "pool_usd": pool,
        "coverage": coverage,
        # a year counts as complete when at least 80% of the companies have filed it
        "complete": [c >= 0.8 for c in coverage],
        "growth_like_for_like": growth,
        "companies": len(with_rev),
        "metrics": metrics,
    }


def _own_margin(data: Data, ticker: str) -> tuple[float | None, str | None]:
    """A company's current operating margin and the period of its latest revenue."""
    ms = data.values.get(ticker, {})
    margin, revenue = ms.get("operating_margin"), ms.get("revenue")
    return margin["value"] if margin else None, revenue["period"] if revenue else None


def _margins(con: sqlite3.Connection, idx: ChainIndex, ctx: dict[str, Any] | None) -> segprofit.Margins:
    if ctx is None:
        return segprofit.Margins(con, idx)
    key = ("margins", idx.chain["id"])
    if key not in ctx:
        ctx[key] = segprofit.Margins(con, idx)
    return ctx[key]


def company_view(
    con: sqlite3.Connection, ticker: str, rules: Rules = Rules(), ctx: dict[str, Any] | None = None
) -> dict[str, Any]:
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
    data = _data(con, ctx)
    chain_ids = [
        r[0]
        for r in con.execute(
            "SELECT DISTINCT l.chain_id FROM membership m JOIN link l ON l.id = m.link_id WHERE m.ticker = ?", (t,)
        )
    ]
    placements = []
    own = _own_margin(data, t)
    for cid in chain_ids:
        idx = _index(con, cid, ctx)
        margins = _margins(con, idx, ctx)
        for lid, share in sorted(idx.placements(t), key=lambda p: -p[1]):
            seg = segment(data, idx.shares(lid), rules, sources=idx.share_sources(lid))
            placements.append(
                {
                    "chain_id": cid,
                    "chain_name": idx.chain["name"],
                    "link_id": lid,
                    "pillar_id": idx.pillar(lid)["id"],
                    "path": [{"id": x["id"], "name": x["name"], "level": x["level"]} for x in idx.path(lid)],
                    **seg["companies"][t],
                    "share": share,
                    "share_detail": idx.share_info[(lid, t)],
                    "margin": margins.margin(lid, t, *own),
                    "margin_detail": margins.info[lid, t],
                }
            )
    rev = data.values.get(t, {}).get("revenue")
    return {
        **dict(row),
        "placements": placements,
        "metrics": {k: v[-1] for k, v in hist.items() if k not in data.checked or k in data.values.get(t, {})},
        "history": hist,
        "revenue_usd": data.revenue_usd.get(t),
        "fx_note": data.fx_note.get(t),
        "period": rev["period"] if rev else None,
        "ltm": bool(rev) and rev["source"] == "sec-ltm",  # the period is the last twelve months, not a fiscal year
        "stale": data.stale(t),
        "reported_revenue": reported_revenue(con, [t]).get(t),
        "segment_profit": segprofit.load(con, [t]).get(t),
        "customers": customers.of_company(con, t, data.fx),
        "geography": exposure.of_company(con, t),
    }


def _words(text: str, q: str) -> bool:
    """True when a word of `text` starts with `q` (case-insensitive), e.g. 'opt' in 'Scale-Out Optical'."""
    t, q = text.lower(), q.lower()
    return t.startswith(q) or any(t[i - 1] in " -(/&" and t.startswith(q, i) for i in range(1, len(t)))


def search(con: sqlite3.Connection, q: str, limit: int = 8) -> list[dict[str, Any]]:
    """Companies by ticker or name, then segments by name, driver or sub-segment."""
    q = q.strip()
    if not q:
        return []
    rows = con.execute(
        """SELECT c.ticker, c.name, MIN(l.id) AS link_id, l.chain_id FROM company c
           JOIN membership m ON m.ticker = c.ticker JOIN link l ON l.id = m.link_id
           WHERE c.ticker LIKE ? OR c.name LIKE ? OR c.name LIKE ?
           GROUP BY c.ticker
           ORDER BY (c.ticker = ?) DESC, (c.ticker LIKE ?) DESC, c.name LIMIT ?""",
        (f"{q}%", f"{q}%", f"% {q}%", q.upper(), f"{q}%", limit),
    ).fetchall()
    out: list[dict[str, Any]] = [{"type": "company", **dict(r)} for r in rows]
    if len(q) < 2:
        return out
    seg_hits: list[dict[str, Any]] = []
    for c in con.execute("SELECT id FROM chain"):
        idx = ChainIndex(con, c["id"])
        for link in sorted(idx.links.values(), key=lambda x: (x["level"], x["ord"])):
            a = idx.attrs[link["id"]]
            base = {"type": "segment", "link_id": link["id"], "chain_id": c["id"], "name": link["name"]}
            if _words(link["name"], q):
                seg_hits.append({**base, "match": "name", "rank": 0})
                continue
            if d := next((d for d in a.get("drivers", []) if _words(d, q)), None):
                seg_hits.append({**base, "match": "driver", "detail": d, "rank": 2})
                continue
            if s := next((s for s in _flat_subs(a.get("subsegments", [])) if _words(s, q)), None):
                seg_hits.append({**base, "match": "subsegment", "detail": s, "rank": 1})
    seg_hits.sort(key=lambda h: h["rank"])
    return out + [{k: v for k, v in h.items() if k != "rank"} for h in seg_hits[: max(0, limit - len(out)) or 3]]


def _flat_subs(subs: list[dict[str, Any]]) -> list[str]:
    return [x for s in subs for x in [s["name"], *_flat_subs(s.get("children", []))]]


def status(con: sqlite3.Connection) -> dict[str, Any]:
    counts = dict(
        con.execute(
            "SELECT source, COUNT(DISTINCT entity_id) FROM observation WHERE entity_type='company' GROUP BY source"
        ).fetchall()
    )
    last = con.execute("SELECT MAX(computed_at) FROM observation WHERE source='sec'").fetchone()[0]
    fx = con.execute("SELECT MIN(source) FROM fx_rate").fetchone()[0]
    return {"companies_by_source": counts, "last_sec_ingest": last, "fx_source": fx}
