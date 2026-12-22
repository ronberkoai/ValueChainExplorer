from datetime import date

import pytest

from vce import chains, db, queries

# Two pillars. Leaf b1 has five companies, one of them (BIG) only partly in it but dominant;
# EU reports in euros. Leaf b2 holds BIG's other business and two small pure plays.
MINI = {
    "id": "m",
    "name": "Mini",
    "min_companies": 1,
    "links": [
        {
            "id": "a",
            "name": "Alpha",
            "attributes": {"metrics": ["roic"]},
            "children": [
                {
                    "id": "a1",
                    "name": "Alpha one",
                    "attributes": {
                        "drivers": ["Optical demand"],
                        "subsegments": [{"name": "Lasers", "description": "d", "drivers": []}],
                    },
                    "others": ["Private Co"],
                    "companies": [
                        {"ticker": t, "share": s}
                        for t, s in [("P1", 1), ("P2", 0.9), ("P3", 0.8), ("EU", 1), ("BIG", 0.2)]
                    ],
                },
            ],
        },
        {
            "id": "b",
            "name": "Beta",
            "children": [
                {"id": "b1", "name": "Beta one", "companies": [{"ticker": "BIG", "share": 0.3}, {"ticker": "Q1"}]},
                {"id": "b2", "name": "Beta two", "companies": [{"ticker": "Q2", "share": 0.6}]},
            ],
        },
    ],
}
FIGS = {  # ticker: (revenue, unit, period, operating margin)
    "P1": (100, "USD", "2025-12-31", 0.10),
    "P2": (100, "USD", "2025-12-31", 0.20),
    "P3": (100, "USD", "2025-12-31", 0.30),
    "EU": (100, "EUR", "2025-12-31", 0.40),
    "BIG": (5000, "USD", "2025-12-31", 0.50),
    "Q1": (50, "USD", "2023-06-30", 0.05),
    "Q2": (10, "USD", "2025-12-31", None),
}


@pytest.fixture
def mini(tmp_path):
    con = db.connect(":memory:")
    chains.store(con, chains.parse(MINI))
    (tmp_path / "fx.yaml").write_text("source: test\nrates:\n  EUR: {2024: 1.1}\n")
    chains.load_fx(con, tmp_path / "fx.yaml")
    for t, (rev, unit, period, om) in FIGS.items():
        con.execute(
            "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
            "VALUES ('company',?,?,?,?,?,'sec')",
            (t, "revenue", period, rev, unit),
        )
        if om is not None:
            con.execute(
                "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, source) "
                "VALUES ('company',?,?,?,?,'sec')",
                (t, "operating_margin", period, om),
            )
    yield con
    con.close()


def test_quantile_matches_numpy_linear():
    assert queries.quantile([1, 2, 3, 4], 0.5) == 2.5
    assert queries.quantile([1, 2, 3, 4], 0.25) == 1.75
    assert queries.quantile([7], 0.75) == 7


def test_pool_uses_shares_and_fx(mini):
    v = queries.link_view(mini, "a1")
    # 100 + 90 + 80 + 100 EUR at 1.1 (nearest year on file) + 20% of 5000
    assert v["pool_usd"] == pytest.approx(100 + 90 + 80 + 110 + 1000)
    eu = next(c for c in v["companies"] if c["ticker"] == "EU")
    assert eu["revenue_usd"] == pytest.approx(110) and "nearest year" in eu["fx_note"]
    assert v["drivers"] == ["Optical demand"] and v["others"] == ["Private Co"] and v["subsegment_count"] == 1
    assert v["subsegment_names"] == [{"name": "Lasers", "children": []}]


def test_core_is_pure_play_or_significant(mini):
    rules = queries.Rules(pure=0.5, sig=0.15)
    cos = {c["ticker"]: c for c in queries.link_view(mini, "a1", rules)["companies"]}
    assert cos["BIG"]["pure"] is False and cos["BIG"]["core"] is True  # 1000 of 1380 is significant
    assert cos["BIG"]["significance"] == pytest.approx(1000 / 1380)
    om = queries.link_view(mini, "a1", rules)["metrics"]["operating_margin"]
    assert om["mode"] == "median" and om["basis"] == "core" and om["value"] == 0.3 and om["n"] == 5
    # stricter thresholds: BIG drops out of the core, so the core has 4 and the median falls back to all
    strict = queries.link_view(mini, "a1", queries.Rules(pure=0.85, sig=0.9))
    assert {c["ticker"] for c in strict["companies"] if c["core"]} == {"P1", "P2", "EU"}
    assert strict["metrics"]["operating_margin"]["basis"] == "all"


def test_median_rule_needs_five(mini):
    v = queries.link_view(mini, "b1")
    assert v["metrics"]["operating_margin"] == {"mode": "figures", "basis": "all", "n": 2}
    assert queries.link_view(mini, "b2")["metrics"]["operating_margin"] == {"mode": "none", "n": 0}


def test_model_rolls_up_and_counts_companies_once(mini):
    m = queries.chain_model(mini, "m")
    by = {x["id"]: x for x in m["links"]}
    assert [x["id"] for x in m["links"]] == ["a", "b", "a1", "b1", "b2"]
    assert by["b"]["company_count"] == 3 and by["b"]["pool_usd"] == pytest.approx(1500 + 50 + 6)
    assert m["metric_sets"] == {"a": ["roic"], "b": []}
    assert m["company_count"] == 7


def test_company_view_lists_every_placement(mini):
    c = queries.company_view(mini, "big")
    assert [(p["link_id"], p["share"]) for p in c["placements"]] == [("b1", 0.3), ("a1", 0.2)]
    assert c["placements"][1]["pillar_id"] == "a" and c["placements"][0]["core"] is True
    q1 = queries.company_view(mini, "Q1")
    assert q1["stale"] is True and q1["period"] == "2023-06-30"
    with pytest.raises(queries.NotFound):
        queries.company_view(mini, "ZZZZ")


def test_stale_is_18_months(mini):
    data = queries.Data(mini, today=date(2027, 7, 1))
    assert data.stale("P1") is False and data.stale("Q1") is True
    assert queries.Data(mini, today=date(2027, 8, 1)).stale("P1") is True


def test_direct_link_value_wins(mini):
    mini.execute("""INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, source)
                    VALUES ('link','b2','operating_margin','2025-12-31',0.12,'manual: test')""")
    m = queries.link_view(mini, "b2")["metrics"]["operating_margin"]
    assert m["value"] == 0.12 and m["mode"] == "direct"


def test_search_companies_segments_drivers_subsegments(mini):
    assert queries.search(mini, "p1")[0] == {
        "type": "company",
        "ticker": "P1",
        "name": "P1",
        "link_id": "a1",
        "chain_id": "m",
    }
    hits = queries.search(mini, "opti")
    assert hits == [
        {
            "type": "segment",
            "link_id": "a1",
            "chain_id": "m",
            "name": "Alpha one",
            "match": "driver",
            "detail": "Optical demand",
        }
    ]
    assert queries.search(mini, "lase")[0]["match"] == "subsegment"
    assert queries.search(mini, "beta")[0]["link_id"] == "b"


def test_bundled_chain_loads(con):
    m = queries.chain_model(con, "ai")
    assert [x["level"] for x in m["links"]].count(1) == 6
    assert m["company_count"] >= 200


def test_snapshot_holds_every_answer(mini):
    from vce import snapshot

    s = snapshot.build(mini)
    assert set(s["links"]) == {"a", "b", "a1", "b1", "b2"} and set(s["companies"]) == set(FIGS)
    assert s["models"]["m"]["rules"]["pure"] == 0.5
    assert {"type": "company", "ticker": "BIG", "name": "BIG", "link_id": "b1", "chain_id": "m"} in s["company_index"]


def test_split_snapshot_shards_by_id(mini):
    from vce import snapshot

    s = snapshot.build(mini)
    files = snapshot.split(s)
    core = files["core.json"]
    assert "links" not in core and "companies" not in core and "models" not in core
    assert core["split"]["companies"] == {"group": "c", "shards": 64}
    # every entry sits in exactly the shard its id hashes to, and nothing is lost
    for key in ("models", "links", "companies"):
        group, n = core["split"][key]["group"], core["split"][key]["shards"]
        seen = {}
        for name, part in files.items():
            if name.startswith(group) and key in part:
                for id_, v in part[key].items():
                    assert name == f"{group}{snapshot.shard(id_, n):02d}.json"
                    seen[id_] = v
        assert seen == s[key]
    # empty dicts (no valuations here) are left out of the index
    assert "valuation_bases" not in core["split"]


def test_shard_hash_matches_static_ts():
    from vce import snapshot

    # the same values are asserted in web/src/static.test.ts
    assert [snapshot.shard(k, 64) for k in ("NVDA", "MSFT", "a1", "mkt-semis")] == [22, 51, 39, 49]
    assert snapshot.shard("", 7) == 0x811C9DC5 % 7


def test_outdated_figures_are_left_out(mini):
    """A figure a company no longer has keeps its last value in the database; medians and latest figures skip it."""

    def put(t, key, period, value):
        mini.execute(
            "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, source) "
            "VALUES ('company',?,?,?,?,'massive')",
            (t, key, period, value),
        )

    for i, t in enumerate(("P1", "P2", "P3", "EU", "BIG")):
        put(t, "market_cap", "2026-12-11", 1000)
        put(t, "pe", "2026-12-11" if t != "BIG" else "2024-12-31", 10 + i)  # BIG has made a loss since
        put(t, "roic", "2025-12-31" if t != "P1" else "2023-12-31", 0.1)  # P1 stopped reporting an input
        put(t, "gross_margin", "2024-12-31", 0.5)  # 365 days before the latest revenue: still counts
    v = queries.link_view(mini, "a1")
    assert v["metrics"]["pe"] == {"mode": "figures", "basis": "all", "n": 4}
    assert v["metrics"]["roic"]["n"] == 4 and v["metrics"]["gross_margin"]["n"] == 5
    assert "pe" not in next(c for c in v["companies"] if c["ticker"] == "BIG")["metrics"]
    big = queries.company_view(mini, "BIG")
    assert "pe" not in big["metrics"] and big["history"]["pe"][0]["period"] == "2024-12-31"
    assert "operating_margin" in big["metrics"]
