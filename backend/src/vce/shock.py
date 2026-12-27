"""The shock simulator's base: how much every segment buys from every other, and the events that can hit a chain.

The browser spreads a shock over this (web/src/shock.ts), so any size or mix of events works without a round trip. Flows
(flows.py) say who supplies whom but not how much, so the amounts are estimated here, on the chain's leaf segments:

- A segment's purchases are its companies' cost of revenue plus capital spending, by their latest figures. COVERED of that
  is taken to come from the suppliers drawn in the chain; the rest is labour and everything not drawn.
- They are split over its suppliers by the suppliers' size. A supporting input (kind enable) counts ENABLE as much, and the
  part of a flow that goes through optional mediators HALF; one product takes at most LARGEST. Well-known shares in data/shocks.yaml (`inputs`) come first, but leave the others
  LEFT of the total.
- A customer that a company names in its annual report sets a floor: that amount is known.
- No seller sells more than its own revenue: at least OUTSIDE goes to buyers not drawn (END when the flow file lists end
  customers for it, everything when it has no buyers).

These are orders of magnitude, not measurements, and the page says so.
"""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

from . import flows, geography, profit, queries, segprofit

KINDS = ("demand", "spending", "price", "cost", "supply")
COVERED = 0.6
ENABLE = 0.25
HALF = 0.5
LARGEST = 0.5  # the most of its purchases that one product takes, unless known
LEFT = 0.25  # what well-known purchases leave at least for the others
OUTSIDE = 0.1
END = 0.3
OVERHEAD = 0.6  # purchases as a part of all operating costs, for companies that report no cost of revenue
MAX_SHARE = 0.95  # of a buyer's revenue spent on what it buys
USED = ("revenue", "operating_margin", "gross_margin", "capex_pct_revenue")


class ShockError(ValueError):
    pass


@dataclass
class Shocks:
    events: list[dict[str, Any]]
    inputs: dict[tuple[str, str], float]  # (seller, buyer) -> share of the buyer's revenue
    pass_through: dict[str, dict[str, Any]]  # leaf -> {part, why}
    many: set[str]  # leaves that a missing input doesn't stop
    whole_capex: set[str]  # leaves whose companies invest there out of all their revenue


def _list(x: Any) -> list[str]:
    return x if isinstance(x, list) else [x]


def parse(doc: dict[str, Any]) -> Shocks:
    events, seen, views = [], set(), geography.atlas().views
    for e in doc.get("events") or []:
        name = e.get("id")
        need = {"id", "name", "group", "unit", "default", "min", "max", "step", "text", "hits"}
        if missing := need - set(e):
            raise ShockError(f"event {name} is missing {sorted(missing)}")
        if name in seen:
            raise ShockError(f"event {name} is listed twice")
        seen.add(name)
        if e["unit"] not in ("pct", "pt"):
            raise ShockError(f"event {name}: unit must be pct or pt")
        if not e["min"] <= e["default"] <= e["max"]:
            raise ShockError(f"event {name}: default is outside min and max")
        hits: dict[str, list[dict[str, Any]]] = {}
        for chain, hs in e["hits"].items():
            for h in hs:
                if h.get("region") and (h["region"] not in views or h["kind"] != "demand"):
                    raise ShockError(f"event {name}: `region` is a view of regions.yaml, for demand only")
                if h.get("by") and (h["by"] not in views or h["kind"] != "cost"):
                    raise ShockError(f"event {name}: `by` is a view of regions.yaml, for costs only")
                if h.get("kind") not in KINDS:
                    raise ShockError(f"event {name}: kind must be one of {KINDS}")
                if h.get("what") and h["kind"] != "price":
                    raise ShockError(f"event {name}: `what` is for prices only")
                if h["kind"] == "supply" and max(e["min"] * h["per"], e["max"] * h["per"]) > 0:
                    raise ShockError(f"event {name}: supply can only be cut")
                if not h.get("why"):
                    raise ShockError(f"event {name}: every hit needs a why")
                for at in _list(h["at"]):
                    hits.setdefault(chain, []).append(
                        {
                            "at": at,
                            "kind": h["kind"],
                            "per": h["per"],
                            "what": h.get("what"),
                            "product": h.get("product", h["per"]),
                            "why": h["why"],
                            **{k: h[k] for k in ("region", "by") if h.get(k)},
                        }  # fmt: skip
                    )
        if e.get("pick") and e["pick"] not in views:
            raise ShockError(f"event {name}: `pick` is a view of regions.yaml")
        own = {"pick": e["pick"]} if e.get("pick") else {}
        events.append({**{k: e[k] for k in need}, "series": e.get("series"), "hits": hits, **own})
    inputs = {(i["from"], to): v for i in doc.get("inputs") or [] for to, v in i["to"].items()}
    if bad := [k for k, v in inputs.items() if not 0 < v < 1]:
        raise ShockError(f"inputs must be between 0 and 1: {bad}")
    through = {at: {"part": p["part"], "why": p["why"]} for p in doc.get("pass_through") or [] for at in _list(p["at"])}
    many = {x for row in doc.get("many_products") or [] for x in _list(row)}
    return Shocks(events, inputs, through, many, set(doc.get("whole_capex") or []))


def load(path: str | Path) -> Shocks:
    return parse(yaml.safe_load(Path(path).read_text(encoding="utf-8")))


def check(shocks: Shocks, chain_id: str, leaves: set[str], chain_flows: list[dict[str, Any]]) -> None:
    """Every id in the file must exist in the chain it is used for, and every product must be one the segment sells."""
    pairs = {(f["from"], f["to"]) for f in chain_flows}
    sold: dict[str, set[str]] = {}
    for f in chain_flows:
        sold.setdefault(f["from"], set()).add(f["what"])
    for e in shocks.events:
        for h in e["hits"].get(chain_id, []):
            if h["at"] not in leaves:
                raise ShockError(f"event {e['id']}: {h['at']} is not a leaf segment of {chain_id}")
            if bad := set(h["what"] or []) - sold.get(h["at"], set()):
                raise ShockError(f"event {e['id']}: {h['at']} doesn't sell {sorted(bad)}")
    for a, b in shocks.inputs:
        if (a in leaves or b in leaves) and (a, b) not in pairs:
            raise ShockError(f"inputs: no flow from {a} to {b}")


def _purchases(ms: dict[str, Any], margin: float | None) -> tuple[float, float] | None:
    """(running costs bought in, capital spending) as shares of revenue; None without any margin."""

    def get(key: str) -> float | None:
        v = ms.get(key)
        return v["value"] if v else None

    gross = get("gross_margin")
    if gross is not None:
        cost = 1 - gross
    elif margin is not None:
        cost = OVERHEAD * (1 - margin)
    else:
        return None
    if margin is not None:
        cost = min(cost, 1 - margin)  # a segment that earns more than its company's gross margin
    return min(max(cost, 0.05), 1.0), min(max(get("capex_pct_revenue") or 0.0, 0.0), 1.0)


def _sizes(
    idx: queries.ChainIndex,
    data: queries.Data,
    series: dict[str, Any],
    whole_capex: set[str],
    margins: segprofit.Margins,
) -> dict[str, dict[str, Any]]:
    """Revenue, margin and purchases of every leaf segment."""
    out: dict[str, dict[str, Any]] = {}
    for leaf in idx.links:
        if idx.children.get(leaf):
            continue
        pool = with_margin = earned = with_cost = cost = capex = 0.0
        for t, share in idx.shares(leaf).items():
            now = series.get(t, {}).get("latest")
            if not now or now[0] <= 0:
                continue
            rev = now[0] * share
            pool += rev
            margin = margins.margin(leaf, t, now[1], series[t]["ends"]["latest"])
            if margin is not None:
                with_margin += rev
                earned += rev * margin
            if bought := _purchases(data.values.get(t, {}), margin):
                with_cost += rev
                cost += rev * bought[0]
                capex += (now[0] if leaf in whole_capex else rev) * bought[1]
        out[leaf] = {
            "pool": pool,
            "margin": earned / with_margin if with_margin else None,
            "cost": cost / with_cost if with_cost else OVERHEAD,
            "capex": capex / with_cost if with_cost else 0.0,
        }
    # a segment whose companies are all private still passes shocks on: give it the size of a small one here
    sizes = sorted(s["pool"] for s in out.values() if s["pool"] > 0)
    small = sizes[len(sizes) // 4] if sizes else 1.0
    for s in out.values():
        s["size"] = s["pool"] or small
    return out


def _filed(con: sqlite3.Connection, idx: queries.ChainIndex, data: queries.Data) -> dict[tuple[str, str], float]:
    """USD sold between two leaf segments according to the customers that annual reports name."""
    home: dict[str, tuple[str, float]] = {}
    for leaf, members in idx.members.items():
        for t, share in members:
            if t not in home or share > home[t][1]:
                home[t] = (leaf, share)
    out: dict[tuple[str, str], float] = {}
    for r in con.execute(
        "SELECT seller, buyer, share FROM customer_link WHERE kind = 'named' AND scope = '' AND share IS NOT NULL"
    ):
        if r["seller"] not in home or r["buyer"] not in home or r["seller"] not in data.revenue_usd:
            continue
        a, b = home[r["seller"]], home[r["buyer"]]
        if a[0] != b[0]:
            # the seller's sales in its main segment, so a company spread over many doesn't count wholly in one
            out[(a[0], b[0])] = out.get((a[0], b[0]), 0.0) + data.revenue_usd[r["seller"]] * a[1] * r["share"]
    return out


def _legs(chain_flows: list[dict[str, Any]]) -> dict[tuple[str, str, str], dict[str, Any]]:
    """(seller, buyer, product) -> kind and weight, with the legs through optional mediators spelled out."""
    out: dict[tuple[str, str, str], dict[str, Any]] = {}

    def put(a: str, b: str, f: dict[str, Any], w: float) -> None:
        leg = out.setdefault((a, b, f["what"]), {"kind": f["kind"], "weight": 0.0})
        leg["weight"] = max(leg["weight"], w)

    for f in chain_flows:
        w = ENABLE if f["kind"] == "enable" else 1.0
        if not f["via"]:
            put(f["from"], f["to"], f, w)
            continue
        put(f["from"], f["to"], f, w * (1 - HALF))
        for v in f["via"]:
            put(f["from"], v, f, w * HALF / len(f["via"]))
            put(v, f["to"], f, w * HALF / len(f["via"]))
    return out


def _limit(s: dict[str, Any]) -> float:
    """What a segment can spend on purchases, as a share of its revenue."""
    return min(MAX_SHARE, s["cost"]) + s["capex"] if s["capex"] > 1 else min(MAX_SHARE, s["cost"] + s["capex"])


def amounts(
    size: dict[str, dict[str, Any]],
    chain_flows: list[dict[str, Any]],
    ends: set[str],
    inputs: dict[tuple[str, str], float],
    filed: dict[tuple[str, str], float],
) -> list[dict[str, Any]]:
    """Every product flow with its estimated yearly amount in USD and what that rests on."""
    legs = _legs(chain_flows)
    # known input shares, split over the direct leg and the mediators' legs
    known: dict[tuple[str, str, str], float] = {}
    for (a, b), share in inputs.items():
        own = [f for f in chain_flows if (f["from"], f["to"]) == (a, b)]
        for f in own:
            usd = share * size[b]["size"] / len(own)
            direct = (a, b, f["what"])
            known[direct] = known.get(direct, 0.0) + usd * (1 - HALF if f["via"] else 1)
            for v in f["via"]:
                through = usd * HALF / len(f["via"])
                known[(v, b, f["what"])] = known.get((v, b, f["what"]), 0.0) + through
                # the mediator bought it from this seller first
                bought = through * min(1.0, size[v]["cost"])
                known[(a, v, f["what"])] = known.get((a, v, f["what"]), 0.0) + bought
    out: dict[tuple[str, str, str], dict[str, Any]] = {}
    for b in size:
        mine = {k: v for k, v in legs.items() if k[1] == b}
        budget = COVERED * _limit(size[b]) * size[b]["size"]
        left = max(LEFT * budget, budget - sum(known.get(k, 0.0) for k in mine))
        rest = {k: leg["weight"] * size[k[0]]["size"] for k, leg in mine.items() if k not in known}
        total = sum(rest.values())
        for k, leg in mine.items():
            if k in known:
                usd = known[k]
            else:
                usd = min(left * rest[k] / total, LARGEST * leg["weight"] * budget) if total else 0.0
            out[k] = {"from": k[0], "to": b, "what": k[2], "kind": leg["kind"], "usd": usd,
                      "basis": "known" if k in known else "size"}  # fmt: skip
    # a seller can't sell more than it has
    room = {a: 1 - (END if a in ends else OUTSIDE) for a in size}
    for a in size:
        mine = [x for x in out.values() if x["from"] == a]
        total = sum(x["usd"] for x in mine)
        if total > room[a] * size[a]["size"]:
            for x in mine:
                x["usd"] *= room[a] * size[a]["size"] / total
    for (a, b), usd in filed.items():
        mine = [x for x in out.values() if (x["from"], x["to"]) == (a, b)]
        usd = min(usd, MAX_SHARE * size[a]["size"], 0.5 * size[b]["size"])
        have = sum(x["usd"] for x in mine)
        if not mine:
            out[(a, b, "")] = {"from": a, "to": b, "what": "", "kind": "supply", "usd": usd, "basis": "filed"}
        elif have < usd:
            for x in mine:
                x["usd"] = x["usd"] * usd / have if have else usd / len(mine)
                x["basis"] = "filed"
    # what is filed stands; if it took a seller over its revenue or a buyer over its costs, the estimates give way
    for side, limit in (("from", lambda s: MAX_SHARE), ("to", _limit)):
        for n, s in size.items():
            mine = [x for x in out.values() if x[side] == n]
            fixed = sum(x["usd"] for x in mine if x["basis"] == "filed")
            soft = sum(x["usd"] for x in mine if x["basis"] != "filed")
            top = max(limit(s) * s["size"], 0.0)
            if soft and fixed + soft > top:
                for x in mine:
                    if x["basis"] != "filed":
                        x["usd"] *= max(0.0, top - fixed) / soft
            elif fixed > top:
                for x in mine:
                    x["usd"] *= top / fixed
    return [x for x in out.values() if x["usd"] > 0]


def base(con: sqlite3.Connection, chain_id: str, shocks: Shocks, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """Everything the browser needs to run events on a chain, at leaf level."""
    ctx = {} if ctx is None else ctx
    idx = queries._index(con, chain_id, ctx)
    data = queries._data(con, ctx)
    chain_flows = flows.of_chain(con, chain_id)
    leaves = flows.leaf_ids(con, chain_id)
    placed: dict[str, dict[str, float]] = {}
    for leaf in leaves:
        for t, share in idx.shares(leaf).items():
            placed.setdefault(t, {})[leaf] = share
    series = profit._series(con, data, sorted(placed)) if placed else {}
    margins = queries._margins(con, idx, ctx)
    size = _sizes(idx, data, series, shocks.whole_capex, margins)
    ends = {lid for lid in leaves if idx.attrs[lid].get("end_markets")}
    inputs = {k: v for k, v in shocks.inputs.items() if k[0] in leaves and k[1] in leaves}
    # a database loaded before a flow was renamed simply lacks that input
    pairs = {(f["from"], f["to"]) for f in chain_flows}
    trade = amounts(size, chain_flows, ends, {k: v for k, v in inputs.items() if k in pairs}, _filed(con, idx, data))
    companies = []
    for t, parts in sorted(placed.items()):
        now = series.get(t, {}).get("latest")
        if now and now[0] > 0:
            row = {"ticker": t, "name": data.names.get(t, t), "revenue": now[0], "margin": now[1], "parts": parts}
            # its margin in the segments it reports a profit for (segprofit.py); the others have the company's
            own = {
                leaf: margins.margin(leaf, t, now[1], series[t]["ends"]["latest"])
                for leaf in parts
                if (leaf, t) in margins.gaps
            }
            if own and now[1] is not None:
                row["margins"] = own
            companies.append(row)
    events = [
        {
            **{k: v for k, v in e.items() if k != "hits"},
            "hits": [h for h in e["hits"].get(chain_id, []) if h["at"] in leaves],
        }
        for e in shocks.events
        if chain_id in e["hits"] or e.get("pick")
    ]
    return {
        "id": chain_id,
        "nodes": {
            lid: {
                "pool": s["pool"],
                "size": s["size"],
                "margin": s["margin"],
                "cost": s["cost"],
                "capex": s["capex"],
                "pass": shocks.pass_through.get(lid),
                "many": lid in shocks.many,
            }
            for lid, s in size.items()
        },
        "trade": trade,
        "companies": companies,
        "events": events,
        "sample": any(data.values.get(t, {}).get(k, {}).get("source") == "sample" for t in placed for k in USED),
    }
