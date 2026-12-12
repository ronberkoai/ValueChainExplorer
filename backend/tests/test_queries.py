import pytest

from vce import queries


def test_quantile_matches_numpy_linear():
    assert queries.quantile([1, 2, 3, 4], 0.5) == 2.5
    assert queries.quantile([1, 2, 3, 4], 0.25) == 1.75
    assert queries.quantile([7], 0.75) == 7


def test_chain_view_levels_roll_up(con):
    coarse = queries.chain_view(con, "semis", 1)
    fine = queries.chain_view(con, "semis", 3)
    assert [x["name"] for x in coarse["links"]] == ["Design & inputs", "Manufacturing", "Systems", "Cloud"]
    assert sum(x["company_count"] for x in coarse["links"]) == sum(x["company_count"] for x in fine["links"]) == 99
    assert queries.chain_view(con, "semis")["level"] == 2  # middle resolution by default


def test_link_aggregate_is_median_of_companies(con):
    v = queries.link_view(con, "f-fd")
    gm = v["metrics"]["gross_margin"]
    # companies without a value (no sample row for the newer ones) are left out of the median
    vals = sorted(c["metrics"]["gross_margin"]["value"] for c in v["companies"] if "gross_margin" in c["metrics"])
    assert len(v["companies"]) == 8 and len(vals) == 5
    assert gm["value"] == vals[2] and gm["n"] == 5 and gm["source"] == "sample"
    assert [p["id"] for p in v["path"]] == ["c-mfg", "s-fd", "f-fd"]


def test_direct_link_value_wins(con):
    con.execute("""INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, source)
                   VALUES ('link','f-fd','gross_margin','2025-12-31',0.5,'manual: test')""")
    m = queries.link_view(con, "f-fd")["metrics"]["gross_margin"]
    assert m["value"] == 0.5 and m["direct"] and m["n"] == 5


def test_company_view_and_search(con):
    c = queries.company_view(con, "nvda")
    assert c["ticker"] == "NVDA" and c["metrics"]["gross_margin"]["value"] == 0.75
    assert [p["name"] for p in c["placements"][0]["path"]] == ["Design & inputs", "Chip design", "Compute & AI chips"]
    hits = queries.search(con, "micro")
    assert {h["ticker"] for h in hits} >= {"MCHP", "MU", "MSFT", "AMD"} - {"AMD"}
    assert queries.search(con, "MU")[0]["ticker"] == "MU"
    with pytest.raises(queries.NotFound):
        queries.company_view(con, "ZZZZ")
