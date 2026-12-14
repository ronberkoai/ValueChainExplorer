"""The last twelve months (10-K + 10-Qs) as each company's latest period. Offline: a fake EDGAR client."""

from __future__ import annotations

import datetime as dt

import pytest
from conftest import fact
from test_ingest import FakeClient
from test_valuation import MARKET, nvda_facts

from vce import ingest, market, queries, valuation


def with_10q(cf: dict) -> dict:
    """NVDA fixture (fiscal years 2022-2024) plus 10-Qs for the nine months to Sep 2024 and Sep 2025."""
    g = cf["facts"]["us-gaap"]
    q24, q25 = "0000000000-24-000009", "0000000000-25-000009"
    for concept, ytd23, ytd24, ytd25 in (
        ("Revenues", 700e6, 850e6, 1150e6),
        ("OperatingIncomeLoss", 170e6, 210e6, 320e6),
    ):
        g[concept]["units"]["USD"] += [
            fact(ytd23, "2023-09-30", "2023-01-01", "10-Q", "2024-11-01", q24),  # comparative in the 2024 10-Q
            fact(ytd24, "2024-09-30", "2024-01-01", "10-Q", "2024-11-01", q24),
            fact(ytd24, "2024-09-30", "2024-01-01", "10-Q", "2025-11-01", q25),  # comparative in the 2025 10-Q
            fact(ytd25, "2025-09-30", "2025-01-01", "10-Q", "2025-11-01", q25),
        ]
    g["LongTermDebtNoncurrent"]["units"]["USD"].append(fact(500e6, "2025-09-30", None, "10-Q", "2025-11-01", q25))
    g["CashAndCashEquivalentsAtCarryingValue"]["units"]["USD"].append(
        fact(350e6, "2025-09-30", None, "10-Q", "2025-11-01", q25)
    )
    g["StockholdersEquity"]["units"]["USD"].append(fact(1000e6, "2025-09-30", None, "10-Q", "2025-11-01", q25))
    return cf


@pytest.fixture
def ltm(con):
    ingest.ingest_sec(con, FakeClient({"NVDA": with_10q(nvda_facts())}), ["NVDA"], progress=lambda s: None)
    return con


def obs(con, key):
    return {
        r["period_end"]: (r["value"], r["source"])
        for r in con.execute(
            "SELECT period_end, value, source FROM observation WHERE entity_id='NVDA' AND metric_key=?", (key,)
        )
    }


def test_ltm_is_the_latest_period(ltm):
    fy24 = 1000e6 * 1.2**2  # 1440
    rev = obs(ltm, "revenue")
    assert rev["2025-09-30"] == (pytest.approx(fy24 + 1150e6 - 850e6), "sec-ltm")
    assert rev["2024-12-31"][1] == "sec"
    prior = 1.2 * 1000e6 + 850e6 - 700e6  # the twelve months to Sep 2024
    assert obs(ltm, "revenue_growth")["2025-09-30"][0] == pytest.approx((fy24 + 300e6) / prior - 1)
    assert obs(ltm, "fin_revenue")["2025-09-30"][1] == "sec-ltm"
    assert obs(ltm, "net_debt")["2025-09-30"] == (pytest.approx(150e6), "sec-ltm")  # 10-Q debt - cash
    assert valuation.ltm_end(ltm, "NVDA").isoformat() == "2025-09-30"

    data = queries.Data(ltm)
    assert data.values["NVDA"]["operating_margin"]["period"] == "2025-09-30"
    view = queries.company_view(ltm, "NVDA")
    assert view["period"] == "2025-09-30" and view["ltm"] is True


def test_valuation_starts_from_the_ltm(ltm):
    v = valuation.run(ltm, "NVDA", MARKET, valuation.Request(monte_carlo=False))
    assert v["base_year"] == "LTM Sep 2025"
    assert v["history"]["labels"][-1] == "LTM Sep 2025" and v["history"]["labels"][-2] == "FY2024"
    rev = next(i for i in v["inputs"] if i["key"] == "revenue")
    assert rev["default"] == pytest.approx((1440e6 + 300e6) / 1e6)
    assert rev["source"] == "NVDA LTM to 2025-09-30 (10-K + 10-Qs)"


def test_market_values_use_the_ltm_at_the_latest_close(ltm):
    market.store_prices(ltm, dt.date(2025, 12, 1), {"NVDA": 20.0})
    market.compute(ltm, "NVDA")
    ev = obs(ltm, "enterprise_value")
    assert "2025-09-30" not in ev  # past market values stay on fiscal year-ends
    detail = ltm.execute(
        "SELECT detail FROM observation WHERE entity_id='NVDA' AND metric_key='enterprise_value' AND period_end='2025-12-01'"
    ).fetchone()[0]
    assert "last twelve months to 2025-09-30" in detail
    assert ev["2025-12-01"][0] == pytest.approx(20.0 * 105e6 + 150e6)


def test_no_ltm_when_the_10k_is_newest(con):
    ingest.ingest_sec(con, FakeClient({"NVDA": nvda_facts()}), ["NVDA"], progress=lambda s: None)
    assert "sec-ltm" not in {s for _, s in obs(con, "revenue").values()}
    assert valuation.ltm_end(con, "NVDA") is None
