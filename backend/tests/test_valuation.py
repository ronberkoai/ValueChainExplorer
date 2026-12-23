"""Company valuation through finkit (quickval's logic): stored base-year financials, defaults, overrides, Monte Carlo.

Offline: Damodaran's tables are small hand-made fixtures and the filings come from a fake EDGAR client.
"""

from __future__ import annotations

import json
from decimal import Decimal

import numpy as np
import pandas as pd
import pytest
from conftest import company_facts
from fastapi.testclient import TestClient
from finkit import damodaran, dcf
from finkit import valuation as fv
from test_ingest import FakeClient

from vce import api, filings, ingest, snapshot, valuation

INDUSTRIES = pd.DataFrame(
    {
        "unlevered_beta": [1.2, 1.0, 0.6],
        "pretax_margin": [0.30, 0.12, 0.25],
        "sales_to_capital": [1.5, 2.0, 1.0],
    },
    index=["Semiconductor", damodaran.MARKET_ROW, "Banks (Regional)"],
)
RATINGS = pd.DataFrame(
    {
        "low": [-100000, 0.2, 3.0, 8.5],
        "high": [0.199999, 2.999999, 8.499999, 100000],
        "rating": ["D2/D", "B2/B", "A3/A-", "Aaa/AAA"],
        "spread": [0.19, 0.0321, 0.0089, 0.004],
    }
)
MARKET = valuation.Market(INDUSTRIES, damodaran.MarketData(risk_free=0.04, erp=0.05, as_of="start of 2026"), RATINGS)


def nvda_facts(unit: str = "USD") -> dict:
    years = {
        y: {
            "Revenues": 1000e6 * (1.2 ** (y - 2022)),
            "OperatingIncomeLoss": 250e6 * (1.2 ** (y - 2022)),
            "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest": 240e6,
            "IncomeTaxExpenseBenefit": 48e6,
            "InterestExpense": 10e6,
            "CashAndCashEquivalentsAtCarryingValue": 300e6,
            "LongTermDebtNoncurrent": 200e6,
            "StockholdersEquity": 900e6,
            "CommonStockSharesOutstanding": 100e6,
        }
        for y in (2022, 2023, 2024)
    }
    cf = company_facts(years, unit=unit)
    count = cf["facts"]["us-gaap"]["CommonStockSharesOutstanding"]
    count["units"] = {"shares": count["units"].pop(unit)}
    cf["facts"]["dei"] = {
        "EntityCommonStockSharesOutstanding": {
            "units": {
                "shares": [
                    {
                        "val": 105e6,
                        "end": "2025-02-01",
                        "form": "10-K",
                        "filed": "2025-02-15",
                        "accn": "0000000000-25-000001",
                    }
                ]
            }
        }
    }
    return cf


@pytest.fixture
def valued(con):
    ingest.ingest_sec(con, FakeClient({"NVDA": nvda_facts()}), ["NVDA"], progress=lambda s: None)
    return con


def test_ingest_stores_base_year_financials(valued):
    table, shares, currency = valuation.load_table(valued, "NVDA")
    assert list(table.index.year) == [2022, 2023, 2024]
    assert table["revenue"].iloc[-1] == pytest.approx(1440e6)
    assert table["total_debt"].iloc[-1] == pytest.approx(200e6)
    assert table["effective_tax"].iloc[-1] == pytest.approx(0.2)
    assert shares == 105e6 and currency == "USD"
    detail = valued.execute(
        "SELECT detail FROM observation WHERE entity_id='NVDA' AND metric_key='fin_book_equity'"
    ).fetchone()[0]
    assert detail == "us-gaap:StockholdersEquity"


def test_default_value_matches_quickval_path(valued):
    """Same answer as quickval's own steps: finkit tables -> company_defaults -> resolve -> run_dcf."""
    out = valuation.run(valued, "NVDA", MARKET, valuation.Request())
    facts = nvda_facts()
    table, _ = fv.annual_financials(facts)
    defaults = fv.company_defaults(
        table, 105e6, "NVDA", "Semiconductor", INDUSTRIES.loc["Semiconductor"], MARKET.market, RATINGS
    )
    values, _ = fv.resolve({k: d.value for k, d in defaults.items()}, None, 900.0)
    expected = float(dcf.run_dcf(fv.to_dcf_inputs(values)).value_per_share[0])
    assert out["result"]["value_per_share"] == pytest.approx(expected)
    assert out["industry"] == "Semiconductor" and out["base_year"] == "FY2024"
    inputs = {i["key"]: i for i in out["inputs"]}
    assert inputs["target_margin"]["value"] == 0.30 and "Damodaran" in inputs["target_margin"]["source"]
    assert inputs["growth_y1"]["value"] == pytest.approx(0.2)
    assert inputs["terminal_growth"]["linked"] and inputs["terminal_growth"]["value"] == 0.04
    r = out["result"]
    assert r["pv_fcff"] + r["pv_terminal"] == pytest.approx(r["value_of_operations"])
    assert len(out["projection"]["revenue"]) == 10 and out["sensitivity"]["values"][2][2] == pytest.approx(expected)
    assert out["monte_carlo"] is None


def test_overrides_price_and_linked_inputs(valued):
    base = valuation.run(valued, "NVDA", MARKET, valuation.Request())["result"]["value_per_share"]
    up = valuation.run(valued, "NVDA", MARKET, valuation.Request(overrides={"target_margin": 0.40}, price=20.0))
    assert up["result"]["value_per_share"] > base
    assert up["result"]["upside"] == pytest.approx(up["result"]["value_per_share"] / 20 - 1)
    assert up["cost_of_capital"]["equity_basis"] == "market"
    inputs = {i["key"]: i for i in up["inputs"]}
    assert inputs["target_margin"]["overridden"] and inputs["target_margin"]["default"] == 0.30
    # a linked input follows its formula until overridden
    moved = valuation.run(valued, "NVDA", MARKET, valuation.Request(overrides={"risk_free": 0.03}))
    assert {i["key"]: i for i in moved["inputs"]}["terminal_growth"]["value"] == pytest.approx(0.03)
    with pytest.raises(ValueError):
        valuation.run(valued, "NVDA", MARKET, valuation.Request(overrides={"nope": 1}))
    with pytest.raises(ValueError):
        valuation.run(valued, "NVDA", MARKET, valuation.Request(industry="Nope"))


def test_monte_carlo_is_seeded_and_ordered(valued):
    req = valuation.Request(monte_carlo=True, runs=2000, price=10.0)
    a = valuation.run(valued, "NVDA", MARKET, req)["monte_carlo"]
    b = valuation.run(valued, "NVDA", MARKET, req)["monte_carlo"]
    assert a == b and a["runs"] == 2000
    p = [a["percentiles"][k] for k in ("5", "25", "50", "75", "95")]
    assert p == sorted(p) and 0 <= a["p_above_price"] <= 1
    assert sum(a["histogram"]["counts"]) == pytest.approx(2000 * a["valid_share"])
    assert set(a["specs"]) >= {"growth_y2_5", "target_margin", "sales_to_capital", "initial_wacc"}
    assert a["tornado"][0]["input"] in a["specs"]
    fixed = valuation.run(
        valued,
        "NVDA",
        MARKET,
        valuation.Request(
            monte_carlo=True,
            runs=500,
            specs={
                k: {"kind": "Fixed", "params": [v["params"][1] if v["kind"] == "Triangular" else v["params"][0]]}
                for k, v in a["specs"].items()
            },
        ),
    )["monte_carlo"]
    assert np.isclose(fixed["percentiles"]["5"], fixed["percentiles"]["95"])


def test_unavailable_without_filings_and_notes(con, valued):
    with pytest.raises(valuation.Unavailable):
        valuation.run(con, "MSFT", MARKET, valuation.Request())  # sample values only
    out = valuation.run(valued, "NVDA", MARKET, valuation.Request(industry="Banks (Regional)"))
    assert any("financial industry" in n for n in out["notes"])
    assert any("book equity" in n for n in out["notes"])


def test_foreign_currency_is_labelled(con):
    ingest.ingest_sec(con, FakeClient({"TSM": nvda_facts("TWD")}), ["TSM"], progress=lambda s: None)
    out = valuation.run(con, "TSM", MARKET, valuation.Request())
    assert out["currency"] == "TWD" and any("TWD per ADS (5 ordinary shares each)" in n for n in out["notes"])


def test_api_valuation(valued):
    client = TestClient(api.create_app(valued, market=lambda: MARKET))
    r = client.post("/api/companies/nvda/valuation", json={"price": 15, "monte_carlo": True, "runs": 1000})
    assert r.status_code == 200 and r.json()["monte_carlo"]["runs"] == 1000
    assert client.post("/api/companies/NVDA/valuation").status_code == 200
    assert client.post("/api/companies/MSFT/valuation").status_code == 409
    assert client.post("/api/companies/ZZZZ/valuation").status_code == 404
    assert client.post("/api/companies/NVDA/valuation", json={"overrides": {"x": 1}}).status_code == 422

    def no_data():
        raise valuation.Unavailable("Damodaran's datasets are not downloaded yet")

    r = TestClient(api.create_app(valued, market=no_data)).post("/api/companies/NVDA/valuation")
    assert r.status_code == 409 and "not downloaded" in r.json()["detail"]


def test_market_cache_reports_missing_files(tmp_path):
    with pytest.raises(valuation.Unavailable, match="vce damodaran"):
        valuation.MarketCache(tmp_path).get()


def test_snapshot_carries_valuation_bases(valued):
    snap = snapshot.build(valued, MARKET)
    assert set(snap["valuation_bases"]) == {"NVDA"}
    b = snap["valuation_bases"]["NVDA"]
    assert {i["key"] for i in b["inputs"]} >= {"revenue", "initial_wacc", "shares"}
    assert b["book_equity_m"] == pytest.approx(900)
    assert "monte_carlo" not in b and len(json.dumps(b)) < 8_000
    assert snapshot.build(valued)["valuation_bases"] == {}


def test_segment_industry_wins_over_shared_sic_code(con):
    """SIC 2080 holds both Coca-Cola and Constellation Brands; their market segments say which Damodaran row fits."""
    assert damodaran.industry_for_sic(2080) == "Beverage (Soft)"
    ind, src = valuation.suggested_industry(con, "KO", 2080)
    assert (ind, src) == ("Beverage (Soft)", "segment Soft Drinks & Non-alcoholic Beverages")
    ind, src = valuation.suggested_industry(con, "STZ", 2080)
    assert (ind, src) == ("Beverage (Alcoholic)", "segment Brewers, Distillers & Vintners")
    assert valuation.suggested_industry(con, "NOPE", 3674) == ("Semiconductor", "SIC code")


def test_segment_industries_name_damodaran_rows(con):
    known = {name for _, _, name in damodaran.SIC_RANGES} | damodaran.FINANCIAL_INDUSTRIES | {damodaran.MARKET_ROW}
    named = {json.loads(v) for (v,) in con.execute("SELECT value FROM attribute WHERE key = 'damodaran'")}
    assert named and named <= known


def test_browser_engine_cases_are_current():
    """web/src/engine.test.ts checks the browser engine against this file; it must match today's backend.
    If this fails after a finkit or valuation change, run `uv run python tests/engine_cases.py` and commit."""
    from engine_cases import OUT, build_cases

    def close(a, b):
        if isinstance(b, float) and isinstance(a, float):
            return a == pytest.approx(b, rel=1e-8, abs=1e-12)
        if isinstance(b, dict):
            return isinstance(a, dict) and a.keys() == b.keys() and all(close(a[k], b[k]) for k in b)
        if isinstance(b, list):
            return isinstance(a, list) and len(a) == len(b) and all(close(x, y) for x, y in zip(a, b, strict=True))
        return a == b

    committed = json.loads(OUT.read_text(encoding="utf-8"))
    fresh = build_cases()
    for new, old in ((fresh, committed), *((fresh[k], committed[k]) for k in ("equity", "ffo"))):
        assert close(new["base"], old["base"])
        for f, c in zip(new["cases"], old["cases"], strict=True):
            for case in (f, c):  # histogram bin counts can move by one run at a bin edge
                if case["expected"]["monte_carlo"]:
                    case["expected"]["monte_carlo"].pop("histogram")
            assert close(f, c), f["request"]


def test_base_rows_derive_operating_income_except_for_financials():
    cf = company_facts(
        {
            y: {
                "Revenues": 1000.0 + y - 2020,
                "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest": 90.0,
                "InterestExpense": 10.0,
            }
            for y in (2023, 2024)
        }
    )
    filed = filings.Filed(cf, None, Decimal(1), {})
    rows, _, _ = valuation.base_rows(filed)
    val, note = rows["operating_income"]["2024-12-31"]
    assert val == 100 and note.startswith("Not reported: derived as pre-tax income + interest expense")
    rows, _, _ = valuation.base_rows(filed, financial=True)
    assert "operating_income" not in rows
