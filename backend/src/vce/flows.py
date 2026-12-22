"""What flows between the segments of a chain: the value chain as a network, not a line.

The link tree (chains.py) says which segments exist and at what resolution; its order is only a reading order. Flows
say who supplies whom. They live in `data/flows/<chain>.yaml`, apart from the chain files, because `vce place` rewrites
those, and are drawn by hand: general industry knowledge, not filings, and never a claim about two named companies.

    chain: oilgas
    flows:
    - from: oilgas-s-exploration-and-production   # a leaf link, or a list of them
      to: oilgas-s-refining                       # a leaf link, or a list; every from sells to every to
      what: Crude oil                             # what moves
      via: oilgas-s-pipelines-and-storage         # optional mediator(s): some of the flow goes through them, the
      note: Most crude moves by pipeline; ...     #   rest goes direct. `note` says when; required with `via`
    - {from: a, to: b, kind: enable, what: ...}   # a supporting input (tools, freight, credit, space): it helps the
                                                  #   buyer work but does not become part of what the buyer sells
    ends:
      Households: [leaf, ...]                     # customers outside the chain

A mediator every unit must pass through is not a `via`: write two flows. Flows may form loops (recycling, usage data).
Endpoints are leaves; coarser resolutions are rolled up from them by the web app (web/src/flows.ts).
"""

from __future__ import annotations

import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

KINDS = ("supply", "enable")


class FlowError(ValueError):
    pass


@dataclass
class Flows:
    chain_id: str
    flows: list[dict[str, Any]]  # one per (from, to): from, to, kind, what, via (list), note
    ends: dict[str, list[str]]  # leaf -> customers outside the chain


def _list(x: Any) -> list[str]:
    return [] if x is None else x if isinstance(x, list) else [x]


def parse(doc: dict[str, Any], leaves: set[str]) -> Flows:
    """Expand and check a flow file against the chain's leaf ids."""
    if not isinstance(doc, dict) or not doc.get("chain"):
        raise FlowError("flow file is missing 'chain'")
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, str, str]] = set()

    def check(ids: list[str], where: str) -> None:
        if bad := [i for i in ids if i not in leaves]:
            raise FlowError(f"{doc['chain']}: {where} names unknown or non-leaf links {bad}")

    for f in doc.get("flows") or []:
        extra = set(f) - {"from", "to", "what", "via", "note", "kind"}
        src, dst, via = _list(f.get("from")), _list(f.get("to")), _list(f.get("via"))
        where = f"flow {f.get('from')} -> {f.get('to')}"
        if extra:
            # an unquoted comma in a one-line `what:` ends up here
            raise FlowError(
                f"{doc['chain']}: {where} has unknown keys {sorted(map(str, extra))}; quote text with commas"
            )
        if not src or not dst or not isinstance(f.get("what"), str):
            raise FlowError(f"{doc['chain']}: {where} needs from, to and what")
        kind = f.get("kind", "supply")
        if kind not in KINDS:
            raise FlowError(f"{doc['chain']}: {where} kind must be one of {KINDS}")
        if via and not f.get("note"):
            raise FlowError(f"{doc['chain']}: {where} needs a note saying when the mediator is used")
        check([*src, *dst, *via], where)
        for a in src:
            for b in dst:
                if a == b or a in via or b in via:
                    raise FlowError(f"{doc['chain']}: {where} loops onto itself")
                if (a, b, f["what"]) in seen:
                    raise FlowError(f"{doc['chain']}: {a} -> {b} ({f['what']}) is listed twice")
                seen.add((a, b, f["what"]))
                out.append({"from": a, "to": b, "kind": kind, "what": f["what"], "via": via, "note": f.get("note")})
    ends: dict[str, list[str]] = {}
    for who, ids in (doc.get("ends") or {}).items():
        check(_list(ids), f"ends '{who}'")
        for i in _list(ids):
            ends.setdefault(i, []).append(who)
    return Flows(doc["chain"], out, ends)


def leaf_ids(con: sqlite3.Connection, chain_id: str) -> set[str]:
    return {
        r[0]
        for r in con.execute(
            "SELECT id FROM link WHERE chain_id = ? AND id NOT IN "
            "(SELECT parent_id FROM link WHERE parent_id IS NOT NULL)",
            (chain_id,),
        )
    }


def store(con: sqlite3.Connection, fl: Flows) -> None:
    """Replace a chain's flows. Reloading a chain (chains.store) drops them, so load flows after chains."""
    con.execute("DELETE FROM flow WHERE chain_id = ?", (fl.chain_id,))
    con.executemany(
        "INSERT INTO flow (chain_id, from_id, to_id, kind, what, via, note) VALUES (?,?,?,?,?,?,?)",
        [(fl.chain_id, f["from"], f["to"], f["kind"], f["what"], json.dumps(f["via"]), f["note"]) for f in fl.flows],
    )
    con.execute(
        "DELETE FROM attribute WHERE entity_type = 'link' AND key = 'end_markets' "
        "AND entity_id IN (SELECT id FROM link WHERE chain_id = ?)",
        (fl.chain_id,),
    )
    con.executemany(
        "INSERT INTO attribute VALUES ('link', ?, 'end_markets', ?)",
        [(lid, json.dumps(who)) for lid, who in fl.ends.items()],
    )
    con.commit()


def load_dir(con: sqlite3.Connection, path: str | Path) -> dict[str, int]:
    """Load every flow file for the chains already in the database. Returns {chain id: flows}."""
    counts: dict[str, int] = {}
    for p in sorted(Path(path).glob("*.yaml")):
        doc = yaml.safe_load(p.read_text(encoding="utf-8"))
        fl = parse(doc, leaf_ids(con, (doc or {}).get("chain", "")))
        store(con, fl)
        counts[fl.chain_id] = len(fl.flows)
    return counts


def of_chain(con: sqlite3.Connection, chain_id: str) -> list[dict[str, Any]]:
    return [
        {
            "from": r["from_id"],
            "to": r["to_id"],
            "kind": r["kind"],
            "what": r["what"],
            "via": json.loads(r["via"]),
            "note": r["note"],
        }
        for r in con.execute("SELECT * FROM flow WHERE chain_id = ? ORDER BY id", (chain_id,))
    ]
