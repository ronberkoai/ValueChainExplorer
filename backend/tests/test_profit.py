import pytest
from fastapi.testclient import TestClient

from vce import chains, db, profit, snapshot
from vce.api import create_app


def doc(id_, *stages):
    """A chain of stages, each (id, [(ticker, share), ...])."""
    links = [
        {"id": sid, "name": sid.upper(), "companies": [{"ticker": t, "share": s} for t, s in cos]}
        for sid, cos in stages
    ]
    return {
        "id": id_,
        "name": id_.upper(),
        "min_companies": 0,
        "links": [{"id": f"{id_}-top", "name": "Top", "children": links}],
    }


def put(con, ticker, period, revenue, margin=None, pretax=None, unit="USD", source="sec"):
    rows = [("revenue", revenue, unit), ("operating_margin", margin, None), ("fin_pretax_income", pretax, unit)]
    con.executemany(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company',?,?,?,?,?,?)",
        [(ticker, k, period, v, u, source) for k, v, u in rows if v is not None],
    )


@pytest.fixture
def con():
    c = db.connect(":memory:")
    # the hidden pre-tax metric is registered when a chain is stored
    chains.store(c, chains.parse(doc("m", ("chips", [("A", 1), ("B", 0.5)]), ("apps", [("B", 0.5), ("BANK", 1)]))))
    yield c
    c.close()


def fill(con):
    for y, a, b in ((2023, 0.1, 0.4), (2024, 0.5, 0.4)):
        put(con, "A", f"{y}-12-31", 100, a)
        put(con, "B", f"{y}-12-31", 200, b)
        put(con, "BANK", f"{y}-12-31", 100, pretax=30)


def test_profit_is_margin_times_segment_revenue_and_adds_up(con):
    fill(con)
    p = profit.pools(con, "m")
    assert p["periods"] == ["2023", "2024", "Latest"]
    chips, apps, top = (p["stages"][k] for k in ("chips", "apps", "m-top"))
    assert chips["revenue"] == [200, 200, 200]
    assert chips["profit"] == pytest.approx([10 + 40, 50 + 40, 50 + 40])
    assert chips["margin"] == pytest.approx([0.25, 0.45, 0.45])
    # a coarser segment counts each company once, with its shares added up
    assert top["profit"] == pytest.approx([a + b for a, b in zip(chips["profit"], apps["profit"], strict=True)])
    assert top["companies"] == 3
    # B's margin is company-wide, spread by revenue: 40 of the 90 rests on that
    assert chips["split_usd"] == pytest.approx(40) and top["split_usd"] == 0


def test_banks_count_with_pretax_profit(con):
    fill(con)
    apps = profit.pools(con, "m")["stages"]["apps"]
    assert apps["profit"][-1] == pytest.approx(40 + 30) and apps["pretax_usd"] == pytest.approx(30)
    assert {c["ticker"]: c["basis"] for c in apps["top"]} == {"B": "operating", "BANK": "pretax"}


def test_basis_never_mixes_within_a_company(con):
    fill(con)
    put(con, "A", "2025-12-31", 100, pretax=20)  # stopped reporting operating income a year ago: still current
    a = next(c for c in profit.pools(con, "m")["stages"]["chips"]["top"] if c["ticker"] == "A")
    assert a["basis"] == "operating" and a["margin"] == 0.5
    put(con, "A", "2026-12-31", 100, pretax=20)  # now its last operating margin is two years old
    a = next(c for c in profit.pools(con, "m")["stages"]["chips"]["top"] if c["ticker"] == "A")
    assert a["basis"] == "pretax" and a["profit"][0] is None and a["profit"][-1] == pytest.approx(20)


def test_company_without_a_profit_figure_lowers_coverage_not_the_margin(con):
    fill(con)
    con.execute("DELETE FROM observation WHERE entity_id = 'A' AND metric_key = 'operating_margin'")
    chips = profit.pools(con, "m")["stages"]["chips"]
    assert chips["profit"][-1] == pytest.approx(40) and chips["margin"][-1] == pytest.approx(0.4)
    assert chips["coverage"][-1] == 0.5 and chips["with_profit"] == 1 and chips["with_revenue"] == 2


def test_concentration(con):
    fill(con)
    put(con, "A", "2025-09-30", 300, 0.5, source="sec-ltm")
    p = profit.pools(con, "m")
    chips = p["stages"]["chips"]
    assert p["periods"][-1] == "LTM Q3'25"
    assert chips["hhi"] == pytest.approx([0.5, 0.5, 0.75**2 + 0.25**2])
    assert chips["top_share"] == pytest.approx([0.5, 0.5, 0.75])


def test_first_year_needs_most_of_todays_revenue(con):
    fill(con)
    put(con, "A", "2022-12-31", 100, 0.1)  # a quarter of today's revenue: comparing its shares would mislead
    assert profit.pools(con, "m")["periods"][0] == "2023"


def test_foreign_currency(con):
    fill(con)
    con.execute("INSERT INTO fx_rate VALUES ('EUR', 2024, 2.0, 't')")
    con.execute("UPDATE observation SET unit = 'EUR' WHERE entity_id = 'BANK' AND unit = 'USD'")
    assert profit.pools(con, "m")["stages"]["apps"]["profit"][-1] == pytest.approx(40 + 60)


def test_whole_company_is_noted_where_another_chain_splits_it(con):
    chains.store(con, chains.parse(doc("x", ("cloud", [("A", 0.18)]), ("shop", [("A", 0.6), ("BANK", 1)]))))
    fill(con)
    chips = profit.pools(con, "m")["stages"]["chips"]
    a, b = (next(c for c in chips["top"] if c["ticker"] == t) for t in "AB")
    assert a["elsewhere"] == {"chain": "X", "parts": [["SHOP", 0.6, None], ["CLOUD", 0.18, None]]}
    assert "elsewhere" not in b  # already split here


def test_no_figures(con):
    p = profit.pools(con, "m")
    assert p["periods"] == ["Latest"]
    assert p["stages"]["chips"]["profit"] == [None] and p["stages"]["chips"]["coverage"] == [0]


def test_api_and_snapshot(con, tmp_path):
    fill(con)
    c = TestClient(create_app(con, web_dist=tmp_path))
    assert c.get("/api/chains/m/profit").json()["stages"]["chips"]["companies"] == 2
    assert c.get("/api/chains/nope/profit").status_code == 404
    files = snapshot.split(snapshot.build(con))
    assert files[f"p{snapshot.shard('m', 16):02d}.json"]["profits"]["m"]["periods"] == ["2023", "2024", "Latest"]
