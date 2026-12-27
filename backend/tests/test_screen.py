import pytest
from fastapi.testclient import TestClient

from vce import chains, db, health, queries, screen, snapshot
from vce.api import create_app

CHAIN = {
    "id": "m",
    "name": "Mini",
    "min_companies": 1,
    "links": [
        {
            "id": "a",
            "name": "Alpha",
            "children": [
                {"id": "a1", "name": "One", "companies": [{"ticker": "NEW", "share": 0.4}, {"ticker": "EU"}]},
                {"id": "a2", "name": "Two", "companies": [{"ticker": "NEW", "share": 0.6}, {"ticker": "BARE"}]},
            ],
        }
    ],
}


def put(con, ticker, key, period, value, unit=None, source="sec"):
    con.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company',?,?,?,?,?,?)",
        (ticker, key, period, value, unit, source),
    )


@pytest.fixture
def mini(tmp_path):
    con = db.connect(":memory:")
    chains.store(con, chains.parse(CHAIN))
    (tmp_path / "fx.yaml").write_text("source: test\nrates:\n  EUR: {2025: 1.1}\n")
    chains.load_fx(con, tmp_path / "fx.yaml")
    put(con, "NEW", "revenue", "2026-09-30", 1000, "USD", "sec-ltm")
    put(con, "NEW", "operating_margin", "2026-09-30", 0.2, source="sec-ltm")
    put(con, "NEW", "gross_margin", "2025-12-31", 0.5)  # in the last annual report only
    put(con, "NEW", "roic", "2023-12-31", 0.3)  # not reported since
    put(con, "NEW", "market_cap", "2024-12-31", 9000, "USD", "massive")
    put(con, "NEW", "market_cap", "2026-12-11", 5000, "USD", "massive")
    put(con, "NEW", "price", "2026-12-11", 50, "USD", "massive")
    put(con, "NEW", "ev_revenue", "2026-12-11", 5.0, "x", "massive")
    put(con, "NEW", "pe", "2024-12-31", 12.0, "x", "massive")  # a loss since: no P/E today
    put(con, "EU", "revenue", "2025-12-31", 100, "EUR")
    yield con
    con.close()


def row(tab, ticker):
    c = next(c for c in tab["companies"] if c["ticker"] == ticker)
    return c, dict(zip(tab["metrics"], c["values"], strict=True))


def test_only_current_figures_count(mini):
    tab = screen.table(mini)
    c, v = row(tab, "NEW")
    assert v["revenue"] == 1000 and v["market_cap"] == 5000 and v["ev_revenue"] == 5.0
    assert v["pe"] is None  # the last one is from an earlier close
    assert v["operating_margin"] == 0.2 and v["roic"] is None
    assert v["gross_margin"] == 0.5 and c["older"] == {"gross_margin": "2025-12-31"}
    assert c["ltm"] is True and c["close"] == tab["as_of"] == "2026-12-11"


def test_dollars_placements_and_links(mini):
    tab = screen.table(mini)
    eu, v = row(tab, "EU")
    assert v["revenue"] == pytest.approx(110) and eu["at"] == [["a1", 1.0]]
    assert "older" not in eu and "ltm" not in eu  # empty fields are left out
    assert row(tab, "NEW")[0]["at"] == [["a1", 0.4], ["a2", 0.6]]
    assert "BARE" not in {c["ticker"] for c in tab["companies"]}  # no figures at all
    assert tab["links"][0] == {"chain": "m", "id": "a", "name": "Alpha", "level": 1, "parent": None}
    assert [x["parent"] for x in tab["links"]] == [None, "a", "a"]


def test_errors_of_the_data_check_are_carried(mini, monkeypatch):
    found = [
        {"ticker": "EU", "severity": health.ERROR, "text": "No market cap"},
        {"ticker": "NEW", "severity": health.REVIEW, "text": "Revenue jumped"},
    ]
    monkeypatch.setattr(health, "load", lambda con: {"findings": found})
    tab = screen.table(mini)
    assert row(tab, "EU")[0]["issue"] == "No market cap" and "issue" not in row(tab, "NEW")[0]


def test_screens_size_and_the_metrics_with_medians(con):
    keys = screen.metric_keys(queries.metric_defs(con))
    assert keys[:3] == ["revenue", "market_cap", "enterprise_value"]
    assert {"revenue_growth", "operating_margin", "roic", "ev_ebitda", "pe"} <= set(keys)
    assert len(keys) == len(set(keys)) and not any(k.startswith("fin_") for k in keys)


def test_endpoint_and_snapshot_agree(con, tmp_path):
    api = TestClient(create_app(con, web_dist=tmp_path)).get("/api/screener").json()
    assert len(api["companies"]) > 50 and api["companies"][0]["sample"] is True
    snap = snapshot.build(con)
    assert [c["ticker"] for c in snap["screener"]["table"]["companies"]] == [c["ticker"] for c in api["companies"]]
    files = snapshot.split(snap)
    assert "screener" not in files["core.json"] and files["core.json"]["split"]["screener"]["shards"] == 1
    assert files["x00.json"]["screener"]["table"]["metrics"] == api["metrics"]
