"""The table behind the Scenarios page: the inputs `valuation.run` starts from, and who is left out and why."""

from __future__ import annotations

import threading

import pytest
from fastapi.testclient import TestClient
from test_ingest import FakeClient
from test_valuation import MARKET, nvda_facts

from vce import api, ingest, macro, market, scenario, snapshot, valuation

LIVE = macro.Live(risk_free=("2025-03-10", 0.045), erp=("2025-03-01", 0.043), spreads={})
CLOSE = "2025-03-14"


def _price(con, day: str = CLOSE, tickers=("NVDA",), close: float = 40.0):
    for t in tickers:
        con.execute(
            "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
            "VALUES ('company', ?, 'price', ?, ?, 'USD', 'massive')",
            (t, day, close),
        )
        market.compute(con, t)
    con.commit()


@pytest.fixture
def valued(con):
    ingest.ingest_sec(
        con, FakeClient({t: nvda_facts() for t in ("NVDA", "AMD")}), ["NVDA", "AMD"], progress=lambda s: None
    )
    _price(con)
    return con


def _inputs(table: dict, ticker: str) -> dict[str, float]:
    return {**table["common"], **dict(zip(table["fields"], table["companies"][ticker]["v"], strict=True))}


def test_a_row_holds_the_defaults_of_the_valuation_tab(valued):
    got = scenario.table(valued, MARKET, LIVE)
    row = _inputs(got, "NVDA")
    out = valuation.run(valued, "NVDA", MARKET, valuation.Request(price=40.0), LIVE)
    for i in out["inputs"]:
        if not i["linked"]:
            assert row[i["key"]] == pytest.approx(i["default"]), i["key"]
    assert row["cap"] == pytest.approx(40 * 105)  # US$m
    assert (row["fx"], row["book"]) == (1, 900)
    assert got["as_of"] == CLOSE
    assert got["market"]["risk_free"] == {"value": 0.045, "date": "2025-03-10"}


def test_januarys_market_inputs_have_no_date(valued):
    assert scenario.table(valued, MARKET)["market"]["erp"] == {"value": 0.05, "date": None}


def test_companies_left_out_say_why(valued):
    skipped = scenario.table(valued, MARKET)["skipped"]
    assert skipped["AMD"] == scenario.NO_PRICE  # filed figures, no close
    assert skipped["MSFT"] == scenario.NO_INPUTS  # sample values are never valued
    assert "NVDA" not in skipped


def test_a_close_long_before_the_newest_does_not_count(valued):
    _price(valued, "2025-06-30", ("AMD",))
    got = scenario.table(valued, MARKET)
    assert got["skipped"]["NVDA"] == scenario.NO_PRICE and "AMD" in got["companies"]


def test_old_figures_are_not_held_against_todays_price(valued):
    _price(valued, "2026-12-11")
    assert scenario.table(valued, MARKET)["skipped"]["NVDA"] == scenario.STALE


def test_financials_are_left_out_even_without_operating_income(valued):
    valued.execute("DELETE FROM attribute WHERE entity_type='link' AND key='damodaran'")
    for t in ("NVDA", "MSFT"):  # one with figures, one without
        valued.execute("UPDATE company SET sic=6022 WHERE ticker=?", (t,))
    skipped = scenario.table(valued, MARKET)["skipped"]
    assert {skipped["NVDA"], skipped["MSFT"]} == {scenario.FINANCIAL}


def test_a_foreign_filer_carries_its_exchange_rate(con):
    ingest.ingest_sec(con, FakeClient({"TSM": nvda_facts("TWD")}), ["TSM"], progress=lambda s: None)
    _price(con, tickers=("TSM",))
    got = scenario.table(con, MARKET)
    assert got["companies"]["TSM"]["cur"] == "TWD"
    assert 0.02 < _inputs(got, "TSM")["fx"] < 0.05
    assert _inputs(got, "TSM")["revenue"] == pytest.approx(1440)


def test_no_companies_gives_an_empty_table(con):
    got = scenario.table(con, MARKET)
    assert got["companies"] == {} and got["fields"] == list(scenario.FIELDS)


def test_the_cache_rebuilds_after_a_change(valued):
    cache, lock = scenario.Cache(), threading.Lock()
    first = cache.get(valued, MARKET, LIVE, lock)
    assert cache.get(valued, MARKET, LIVE, lock) is first
    _price(valued, "2025-03-17", close=50.0)
    assert _inputs(cache.get(valued, MARKET, LIVE, lock), "NVDA")["cap"] == pytest.approx(50 * 105)


def test_api_and_snapshot(valued, tmp_path):
    client = TestClient(api.create_app(valued, web_dist=tmp_path, market=lambda: MARKET))
    body = client.get("/api/scenarios").json()
    assert "NVDA" in body["companies"]
    files = snapshot.split({"scenarios": {"table": body}, "models": {}})
    assert files["core.json"]["split"]["scenarios"] == {"group": "v", "shards": 1}
    assert files["v00.json"]["scenarios"]["table"] == body


def test_api_without_damodarans_data_says_so(valued, tmp_path):
    client = TestClient(api.create_app(valued, web_dist=tmp_path, market=valuation.MarketCache(tmp_path / "none").get))
    r = client.get("/api/scenarios")
    assert r.status_code == 409 and "vce damodaran" in r.json()["detail"]
