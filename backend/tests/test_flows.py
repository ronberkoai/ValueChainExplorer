import copy

import pytest
import yaml
from conftest import DATA

from vce import chains, flows, queries

LEAVES = {"a", "b", "m", "z"}
DOC = {
    "chain": "x",
    "flows": [
        {"from": ["a", "b"], "to": "z", "via": "m", "note": "Small buyers use m.", "what": "Ore"},
        {"from": "m", "to": "a", "kind": "enable", "what": "Tools"},
    ],
    "ends": {"Households": ["z"], "Governments": ["z", "m"]},
}


def test_parse_expands_lists_and_defaults():
    fl = flows.parse(DOC, LEAVES)
    assert [(f["from"], f["to"], f["kind"], f["via"]) for f in fl.flows] == [
        ("a", "z", "supply", ["m"]),
        ("b", "z", "supply", ["m"]),
        ("m", "a", "enable", []),
    ]
    assert fl.ends == {"z": ["Households", "Governments"], "m": ["Governments"]}


@pytest.mark.parametrize(
    ("change", "match"),
    [
        ({"to": "nope"}, "unknown or non-leaf"),
        ({"via": "z"}, "loops onto itself"),
        ({"note": None}, "needs a note"),
        ({"kind": "maybe"}, "kind must be"),
        ({"what": None}, "needs from, to and what"),
        ({"tar and gas": None}, "quote text with commas"),
        ({"from": ["a", "a"]}, "listed twice"),
    ],
)
def test_parse_rejects(change, match):
    doc = copy.deepcopy(DOC)
    doc["flows"][0].update(change)
    with pytest.raises(flows.FlowError, match=match):
        flows.parse(doc, LEAVES)


def test_every_chain_has_flows_and_every_leaf_is_connected(con):
    files = {yaml.safe_load(p.read_text())["chain"] for p in (DATA / "flows").glob("*.yaml")}
    assert files == {r[0] for r in con.execute("SELECT id FROM chain")}
    for cid in files:
        fs = flows.of_chain(con, cid)
        touched = {x for f in fs for x in (f["from"], f["to"], *f["via"])}
        assert flows.leaf_ids(con, cid) - touched == set(), cid


def test_model_carries_flows_and_end_markets(con):
    m = queries.chain_model(con, "oilgas")
    crude = next(f for f in m["flows"] if f["what"] == "Crude oil")
    assert crude["via"] == ["oilgas-s-pipelines-and-storage"] and crude["note"]
    by_id = {lk["id"]: lk for lk in m["links"]}
    assert by_id["oilgas-s-lng"]["end_markets"] == ["Utilities and industry abroad"]
    assert by_id["oilgas-midstream"]["end_markets"] == []


def test_reloading_replaces_flows(con):
    n = con.execute("SELECT COUNT(*) FROM flow").fetchone()[0]
    flows.load_dir(con, DATA / "flows")
    assert con.execute("SELECT COUNT(*) FROM flow").fetchone()[0] == n
    chains.store(con, chains.load_file(DATA / "chains" / "ev.yaml"))
    assert flows.of_chain(con, "ev") == []  # dropped with the old links, so `vce load` loads flows last
