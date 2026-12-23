"""Parity cases for the browser valuation engine (web/src/engine.ts).

`build_cases()` values the offline NVDA fixture (with operating leases), a made-up bank and a made-up property company
(the equity model of equity.py) through the backend for several requests.
web/src/engine.test.ts feeds the same base to the browser engine and checks it gives the same answers, and
test_valuation.py checks that the committed file still matches the backend. After a finkit or valuation change, run
`uv run python tests/engine_cases.py` from backend/ and commit the new file.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

HERE = Path(__file__).parent
OUT = HERE.parent.parent / "web" / "src" / "engine.cases.json"

REQUESTS = [
    {},
    {"price": 120.0},
    {"price": 120.0, "market_inputs": "damodaran"},
    {"overrides": {"risk_free": 0.03}},
    {"overrides": {"growth_y1": 0.3, "target_margin": 0.25, "terminal_roic": 0.15, "nol": 100.0, "failure_prob": 0.1}},
    {"price": 50.0, "overrides": {"initial_wacc": 0.12, "terminal_wacc": 0.1, "sales_to_capital_6_10": 2.5}},
    {"include_operating_leases": True, "price": 80.0},
    {"overrides": {"terminal_growth": 0.1, "terminal_wacc": 0.08}},
    {"overrides": {"operating_income": -100.0, "margin_convergence_year": 8.0, "nol": 50.0}},
    {
        "specs": {
            "sales_to_capital": {"kind": "Lognormal", "params": [1.5, 0.3]},
            "growth_y2_5": {"kind": "Fixed", "params": [0.12]},
            "terminal_growth": {"kind": "Triangular", "params": [0.03, 0.04, 0.045]},
        }
    },
]


EQUITY_REQUESTS = [
    {},
    {"price": 40.0},
    {"price": 40.0, "market_inputs": "damodaran", "overrides": {"growth_y1": 0.12, "roe_convergence_year": 8.0}},
    {"overrides": {"base_roe": 0.1, "target_roe": 0.05, "terminal_roe": 0.1, "cost_of_equity": 0.11}},
    {"overrides": {"terminal_growth": 0.1}},
    {
        "specs": {
            "target_roe": {"kind": "Uniform", "params": [0.08, 0.14]},
            "roe_convergence_year": {"kind": "Triangular", "params": [2.0, 5.0, 9.0]},
        }
    },
]
YEARS = range(2020, 2025)
MADE_UP = {
    "BANK": (
        6022,
        {
            y: {
                "Revenues": 500e6 * 1.05 ** (y - 2020),
                "NetIncomeLoss": 110e6 + 9e6 * (y - 2020),
                "PreferredStockDividendsIncomeStatementImpact": 6e6,
                "PreferredStockValue": 100e6,
                "StockholdersEquity": 1000e6 * 1.06 ** (y - 2020),
                "CommonStockSharesOutstanding": 50e6,
            }
            for y in YEARS
        },
    ),
    "LAND": (
        6798,
        {
            y: {
                "Revenues": 300e6 * 1.04 ** (y - 2020),
                "NetIncomeLoss": 60e6,
                "Depreciation": 80e6 + 4e6 * (y - 2020),
                "Assets": 3000e6,
                "RealEstateInvestmentPropertyNet": 2600e6,
                "RealEstateInvestmentPropertyAccumulatedDepreciation": 500e6 + 70e6 * (y - 2020),
                "StockholdersEquity": 1200e6,
                "CommonStockSharesOutstanding": 50e6,
            }
            for y in YEARS
        },
    ),
}


# Made-up market data, so that the live inputs differ from the January ones
LIVE = {
    "risk_free": ("2025-06-02", 0.0475),
    "erp": ("2025-06-01", 0.0405),
    "spreads": {b: [("2024-12-31", 1.0), ("2025-06-02", 1.3)] for b in ("AAA", "AA", "A", "BBB", "BB", "B", "CCC")},
}


def _round(x):
    if isinstance(x, float):
        return float(f"{x:.10g}") if math.isfinite(x) else None
    if isinstance(x, dict):
        return {k: _round(v) for k, v in x.items()}
    if isinstance(x, list):
        return [_round(v) for v in x]
    return x


def load(con, ticker: str) -> None:
    """Load one of the made-up companies as if from its filings."""
    from conftest import company_facts
    from test_ingest import FakeClient

    from vce import ingest

    sic, years = MADE_UP[ticker]
    facts = company_facts(years)
    count = facts["facts"]["us-gaap"]["CommonStockSharesOutstanding"]
    count["units"] = {"shares": count["units"].pop("USD")}

    for f in (
        facts["facts"]["us-gaap"]
        .get("RealEstateInvestmentPropertyAccumulatedDepreciation", {})
        .get("units", {})
        .get("USD", ())
    ):
        f.pop("start", None)  # a balance, whatever its name says

    class Client(FakeClient):
        def company_profile(self, cik):
            return {**super().company_profile(cik), "sic": sic}

    con.execute("INSERT INTO company (ticker, name) VALUES (?, ?)", (ticker, f"{ticker} Corp"))
    failed = ingest.ingest_sec(con, Client({ticker: facts}), [ticker], progress=lambda s: None)
    assert not failed, failed


def _values(con, ticker: str, requests: list[dict]) -> dict:
    import test_valuation as tv

    from vce import macro, valuation

    live = macro.Live(**LIVE)
    cases = []
    for r in requests:
        req = valuation.Request(
            price=r.get("price"),
            include_operating_leases=r.get("include_operating_leases", False),
            overrides=r.get("overrides", {}),
            specs=r.get("specs", {}),
            market_inputs=r.get("market_inputs", "live"),
            monte_carlo=True,
            runs=20_000,
        )
        cases.append({"request": r, "expected": valuation.run(con, ticker, tv.MARKET, req, live)})
    return {"base": valuation.base(con, ticker, tv.MARKET, live), "cases": cases}


def build_cases() -> dict:
    sys.path.insert(0, str(HERE))
    import test_valuation as tv
    from test_ingest import FakeClient

    from vce import chains, db, ingest

    con = db.connect(":memory:")
    for ch in chains.load_dir(HERE.parent / "data" / "chains"):
        chains.store(con, ch)
    facts = tv.nvda_facts()
    for y, v in ((2022, 40e6), (2023, 45e6), (2024, 50e6)):
        facts["facts"]["us-gaap"].setdefault("OperatingLeaseLiability", {"units": {"USD": []}})["units"]["USD"].append(
            {
                "val": v,
                "end": f"{y}-12-31",
                "form": "10-K",
                "filed": f"{y + 1}-02-15",
                "accn": f"0000000000-{y % 100:02d}-000001",
                "fy": y,
                "fp": "FY",
            }
        )
    ingest.ingest_sec(con, FakeClient({"NVDA": facts}), ["NVDA"], progress=lambda s: None)
    for t in MADE_UP:
        load(con, t)
    own = {t: _values(con, t, EQUITY_REQUESTS) for t in MADE_UP}
    return _round({**_values(con, "NVDA", REQUESTS), "equity": own["BANK"], "ffo": own["LAND"]})


if __name__ == "__main__":
    OUT.write_text(json.dumps(build_cases(), indent=1) + "\n", encoding="utf-8")
    print(f"Wrote {OUT}")
