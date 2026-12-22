import pytest
from conftest import DATA
from fastapi.testclient import TestClient

from vce import flows, queries, shock, snapshot
from vce.api import create_app


def size(pool=100.0, cost=0.5, capex=0.0):
    return {"pool": pool, "size": pool, "margin": 0.2, "cost": cost, "capex": capex}


def flow(a, b, what="x", kind="supply", via=()):
    return {"from": a, "to": b, "what": what, "kind": kind, "via": list(via), "note": None}


def by(rows):
    return {(r["from"], r["to"]): r for r in rows}


def test_purchases_are_split_by_supplier_size():
    s = {"big": size(300), "small": size(100), "buyer": size(100)}
    got = by(shock.amounts(s, [flow("big", "buyer"), flow("small", "buyer", "y")], set(), {}, {}))
    budget = shock.COVERED * 0.5 * 100
    assert got[("big", "buyer")]["usd"] == pytest.approx(budget * shock.LARGEST)  # 75% by size, but capped
    assert got[("small", "buyer")]["usd"] == pytest.approx(budget * 0.25)


def test_a_supporting_input_counts_less():
    s = {"a": size(), "b": size(), "buyer": size()}
    got = by(shock.amounts(s, [flow("a", "buyer"), flow("b", "buyer", "y", "enable")], set(), {}, {}))
    assert got[("b", "buyer")]["usd"] < got[("a", "buyer")]["usd"] / 2


def test_known_shares_come_first_and_half_goes_through_the_mediator():
    s = {"oil": size(1000), "pipe": size(1000), "refinery": size(100)}
    got = by(
        shock.amounts(s, [flow("oil", "refinery", via=["pipe"])], set(), {("oil", "refinery"): 0.4}, {}),
    )
    assert got[("oil", "refinery")]["usd"] == pytest.approx(20)
    assert got[("pipe", "refinery")]["usd"] == pytest.approx(20)
    assert got[("oil", "pipe")]["usd"] == pytest.approx(10)  # what the pipeline paid for it
    assert {r["basis"] for r in got.values()} == {"known"}


def test_no_seller_sells_more_than_it_has():
    s = {"tiny": size(10), "buyer": size(1000)}
    chain = [flow("tiny", "buyer")]
    assert shock.amounts(s, chain, set(), {}, {})[0]["usd"] == pytest.approx(9)
    assert shock.amounts(s, chain, {"tiny"}, {}, {})[0]["usd"] == pytest.approx(7)  # it has end customers too


def test_customers_named_in_filings_set_a_floor():
    s = {"a": size(100), "b": size(100), "c": size(1000)}
    got = by(shock.amounts(s, [flow("a", "c"), flow("b", "c", "y")], set(), {}, {("a", "c"): 93.0, ("b", "a"): 10.0}))
    assert got[("a", "c")] == {**got[("a", "c")], "usd": pytest.approx(93), "basis": "filed"}
    assert got[("b", "a")]["what"] == "" and got[("b", "a")]["basis"] == "filed"  # not among the drawn flows


def event(**x):
    hit = {"at": "a", "kind": "demand", "per": 1, "why": "because", **x.pop("hit", {})}
    return {"id": "e", "name": "E", "group": "g", "unit": "pct", "default": 0.1, "min": -1, "max": 1, "step": 0.1,
            "text": "t", "hits": {"m": [hit]}, **x}  # fmt: skip


@pytest.mark.parametrize(
    "bad",
    [
        event(unit="usd"),
        event(default=2),
        event(hit={"kind": "magic"}),
        event(hit={"kind": "supply"}),
        event(hit={"what": ["x"]}),
        event(hit={"why": ""}),
        {"id": "e"},
    ],
)
def test_mistakes_in_the_event_file_are_caught(bad):
    with pytest.raises(shock.ShockError):
        shock.parse({"events": [bad]})


def test_the_event_file_fits_every_chain(con):
    s = shock.load(DATA / "shocks.yaml")
    chains = [c["id"] for c in queries.chains(con)]
    every = {c: flows.leaf_ids(con, c) for c in chains}
    for c in chains:
        shock.check(s, c, every[c], flows.of_chain(con, c))
        assert any(c in e["hits"] for e in s.events), f"{c} has no event"
    assert {c for e in s.events for c in e["hits"]} <= set(chains)
    leaves = set().union(*every.values())
    assert set(s.pass_through) | s.many | s.whole_capex | {x for k in s.inputs for x in k} <= leaves


def test_series_of_events_exist():
    from vce import macro

    cat = macro.load_catalogue(DATA / "macro.yaml")
    for e in shock.load(DATA / "shocks.yaml").events:
        assert e["series"] is None or e["series"] in cat.series


def test_base_through_the_api_and_the_snapshot(con):
    leaves = flows.leaf_ids(con, "ai")
    tickers = [r[0] for r in con.execute("SELECT DISTINCT entity_id FROM observation WHERE entity_type = 'company'")]
    con.executemany(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company', ?, 'revenue', '2025-12-31', ?, 'USD', 'sec')",
        [(t, 1e9 * (i % 7 + 1)) for i, t in enumerate(tickers)],
    )
    client = TestClient(create_app(con))
    b = client.get("/api/chains/ai/shock").json()
    assert set(b["nodes"]) == leaves and b["companies"]
    assert b["sample"] is True  # the margins are
    assert {e["id"] for e in b["events"]} >= {"aispend", "chips"}
    sold: dict[str, float] = {}
    for t in b["trade"]:
        assert {t["from"], t["to"]} <= leaves and t["usd"] > 0
        sold[t["from"]] = sold.get(t["from"], 0) + t["usd"]
    assert len(sold) > 10
    assert all(v <= b["nodes"][k]["size"] for k, v in sold.items())
    assert client.get("/api/chains/nope/shock").status_code == 404

    files = snapshot.split({"shocks": {"ai": b}})
    assert files[f"p{snapshot.shard('ai', 16):02d}.json"]["shocks"]["ai"]["trade"] == b["trade"]


def test_without_filed_revenue_no_company_is_shown(con):
    b = shock.base(con, "ai", shock.load(DATA / "shocks.yaml"))  # the bundled sample has margins but no revenue
    assert b["companies"] == []
    assert all(n["pool"] >= 0 and n["cost"] >= 0 for n in b["nodes"].values())
