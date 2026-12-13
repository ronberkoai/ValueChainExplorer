import pytest
from conftest import DATA

from vce import chains


def cos(n):
    return [{"ticker": f"T{i}", "name": f"Co {i}"} for i in range(n)]


def test_bundled_ai_chain():
    ch = chains.load_file(DATA / "chains" / "ai.yaml")
    assert ch.depth == 3
    by_level = {lv: [x for x in ch.links if x["level"] == lv] for lv in (1, 2, 3)}
    assert [len(v) for v in by_level.values()] == [6, 23, 49]
    assert [x["ord"] for x in by_level[2]] == list(range(23))
    tickers = {c["ticker"] for x in by_level[3] for c in x["companies"]}
    assert len(tickers) >= 200
    assert all(0 < c["share"] <= 1 for x in by_level[3] for c in x["companies"])
    # every pillar names its extra metrics, and each of them is a registry metric
    from vce.metrics import BY_KEY

    assert all(set(p["attributes"]["metrics"]) <= set(BY_KEY) for p in by_level[1])
    # leaves keep the atlas drivers and sub-segments; leaders without SEC filings are named
    hbm = next(x for x in by_level[3] if x["name"].startswith("High-Bandwidth Memory"))
    assert hbm["attributes"]["drivers"] and hbm["attributes"]["subsegments"]
    assert "SK hynix" in hbm["attributes"]["others"]


def test_shares_are_validated():
    doc = {
        "id": "x",
        "name": "X",
        "min_companies": 1,
        "links": [
            {"id": "a", "name": "A", "companies": [{"ticker": "T", "share": 0.7}]},
            {"id": "b", "name": "B", "companies": [{"ticker": "T", "share": 0.4}]},
        ],
    }
    with pytest.raises(chains.ChainError, match="more than 1 for T"):
        chains.parse(doc)
    doc["links"][1]["companies"][0]["share"] = 1.5
    with pytest.raises(chains.ChainError, match="share must be"):
        chains.parse(doc)
    doc["links"][1]["companies"][0]["share"] = 0.3
    assert chains.parse(doc).links[1]["companies"][0]["share"] == 0.3


def test_rejects_too_few_companies():
    with pytest.raises(chains.ChainError, match="at least 5"):
        chains.parse({"id": "x", "name": "X", "links": [{"id": "a", "name": "A", "companies": cos(4)}]})


def test_rejects_uneven_depth():
    doc = {
        "id": "x",
        "name": "X",
        "links": [
            {"id": "a", "name": "A", "companies": cos(5)},
            {"id": "b", "name": "B", "children": [{"id": "b1", "name": "B1", "companies": cos(5)}]},
        ],
    }
    with pytest.raises(chains.ChainError, match="same depth"):
        chains.parse(doc)


def test_rejects_duplicate_ids_and_mixed_nodes():
    with pytest.raises(chains.ChainError, match="duplicate"):
        chains.parse(
            {
                "id": "x",
                "name": "X",
                "links": [
                    {"id": "a", "name": "A", "companies": cos(5)},
                    {"id": "a", "name": "A2", "companies": cos(5)},
                ],
            }
        )
    with pytest.raises(chains.ChainError, match="both children and companies"):
        chains.parse(
            {
                "id": "x",
                "name": "X",
                "links": [
                    {
                        "id": "a",
                        "name": "A",
                        "companies": cos(5),
                        "children": [{"id": "b", "name": "B", "companies": cos(5)}],
                    }
                ],
            }
        )


def test_manual_link_data_and_metric_defs_are_stored(con):
    doc = {
        "id": "y",
        "name": "Y",
        "metrics": [{"key": "market_size", "label": "Market size", "unit": "amount"}],
        "links": [
            {
                "id": "y1",
                "name": "Y1",
                "companies": cos(5),
                "data": {"market_size": {"value": 5e9, "period": "2025-12-31", "source": "Report X"}},
                "attributes": {"note": "hello"},
            }
        ],
    }
    chains.store(con, chains.parse(doc))
    row = con.execute("SELECT value, source FROM observation WHERE entity_id='y1'").fetchone()
    assert tuple(row) == (5e9, "manual: Report X")
    assert con.execute("SELECT source FROM metric_def WHERE key='market_size'").fetchone()[0] == "manual"


def test_rejects_ticker_yaml_reads_as_boolean():
    doc = {"id": "x", "name": "X", "links": [{"id": "a", "name": "A", "companies": [*cos(4), {"ticker": True}]}]}
    with pytest.raises(chains.ChainError, match="quote it"):
        chains.parse(doc)
