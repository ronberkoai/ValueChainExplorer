from datetime import date
from decimal import Decimal

from conftest import company_facts
from finkit import xbrl

from vce import metrics


def items_for(cf):
    return xbrl.annual_items(
        cf, flows=xbrl.FLOW_CONCEPTS | metrics.EXTRA_FLOWS, instants=xbrl.INSTANT_CONCEPTS | metrics.EXTRA_INSTANTS
    )


def test_four_metrics_from_us_gaap():
    cf = company_facts(
        {
            2024: {
                "Revenues": 1000,
                "GrossProfit": 600,
                "OperatingIncomeLoss": 250,
                "PaymentsToAcquirePropertyPlantAndEquipment": 80,
                "AccountsReceivableNetCurrent": 150,
                "InventoryNet": 100,
                "AccountsPayableCurrent": 70,
            }
        }
    )
    out = metrics.compute(items_for(cf))
    end = date(2024, 12, 31)
    assert out["gross_margin"][end].value == Decimal("0.6")
    assert out["operating_margin"][end].value == Decimal("0.25")
    assert out["capex_pct_revenue"][end].value == Decimal("0.08")
    assert out["owc_pct_revenue"][end].value == Decimal("0.18")
    assert out["revenue"][end].value == 1000 and out["revenue"][end].unit == "USD"
    # provenance: every input fact is kept
    assert {f.concept for f in out["owc_pct_revenue"][end].facts} == {
        "us-gaap:AccountsReceivableNetCurrent",
        "us-gaap:InventoryNet",
        "us-gaap:AccountsPayableCurrent",
        "us-gaap:Revenues",
    }


def test_gross_margin_falls_back_to_cost_of_revenue_and_owc_without_inventory():
    cf = company_facts(
        {
            2024: {
                "Revenues": 200,
                "CostOfRevenue": 50,
                "AccountsReceivableNetCurrent": 30,
                "AccountsPayableCurrent": 40,
                "PaymentsToAcquireProductiveAssets": 20,
            }
        }
    )
    out = metrics.compute(items_for(cf))
    end = date(2024, 12, 31)
    assert out["gross_margin"][end].value == Decimal("0.75")
    assert out["owc_pct_revenue"][end].value == Decimal("-0.05")
    assert out["capex_pct_revenue"][end].value == Decimal("0.1")
    assert "operating_margin" not in out  # no operating income reported: left out, never guessed


def test_ifrs_filer_in_other_currency():
    cf = company_facts(
        {
            2024: {
                "Revenue": 3000,
                "GrossProfit": 1700,
                "ProfitLossFromOperatingActivities": 1300,
                "PurchaseOfPropertyPlantAndEquipmentClassifiedAsInvestingActivities": 900,
            }
        },
        taxonomy="ifrs-full",
        unit="TWD",
    )
    out = metrics.compute(items_for(cf))
    end = date(2024, 12, 31)
    assert round(out["gross_margin"][end].value, 4) == Decimal("0.5667")
    assert out["capex_pct_revenue"][end].value == Decimal("0.3")
    assert out["revenue"][end].unit == "TWD"


def test_keeps_last_n_years():
    cf = company_facts({y: {"Revenues": 100 + y, "OperatingIncomeLoss": 10} for y in range(2018, 2025)})
    out = metrics.compute(items_for(cf), years=3)
    assert sorted(d.year for d in out["operating_margin"]) == [2022, 2023, 2024]


def test_registry_sync_includes_manual_metrics(con):
    metrics.sync_registry(con, [{"key": "market_size", "label": "Market size", "unit": "amount"}])
    keys = [r[0] for r in con.execute("SELECT key FROM metric_def ORDER BY ord")]
    assert keys[:4] == ["gross_margin", "operating_margin", "capex_pct_revenue", "owc_pct_revenue"]
    assert "market_size" in keys


def test_owc_sums_inventory_components_when_no_total():
    cf = company_facts(
        {
            2024: {
                "Revenues": 1000,
                "AccountsNotesAndLoansReceivableNetCurrent": 100,
                "InventoryFinishedGoodsNetOfReserves": 30,
                "InventoryRawMaterialsNetOfReserves": 20,
                "InventoryWorkInProcessNetOfReserves": 50,
                "AccountsPayableTradeCurrent": 60,
            }
        }
    )
    out = metrics.compute(items_for(cf))
    assert out["owc_pct_revenue"][date(2024, 12, 31)].value == Decimal("0.14")


def test_pillar_metrics_from_us_gaap():
    base = {
        "Revenues": 1000,
        "CostOfRevenue": 400,
        "OperatingIncomeLoss": 200,
        "PaymentsToAcquirePropertyPlantAndEquipment": 90,
        "DepreciationDepletionAndAmortization": 60,
        "ResearchAndDevelopmentExpense": 150,
        "ShareBasedCompensation": 50,
        "NetCashProvidedByUsedInOperatingActivities": 290,
        "InventoryNet": 80,
        "IncomeTaxExpenseBenefit": 40,
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest": 200,
        "LongTermDebt": 500,
        "StockholdersEquity": 900,
        "CashAndCashEquivalentsAtCarryingValue": 200,
        "MarketableSecuritiesCurrent": 100,
    }
    out = metrics.compute(items_for(company_facts({2023: {"Revenues": 800}, 2024: base})))
    end = date(2024, 12, 31)
    v = {k: out[k][end].value for k in out if end in out[k]}
    assert v["revenue_growth"] == Decimal("0.25")
    assert v["rd_pct_revenue"] == Decimal("0.15")
    assert v["sbc_pct_revenue"] == Decimal("0.05")
    assert v["fcf_margin"] == Decimal("0.2")  # (290 - 90) / 1000
    assert v["capex_to_depreciation"] == Decimal("1.5")
    assert v["inventory_days"] == Decimal("73")  # 80 / 400 * 365
    assert round(v["roic"], 6) == Decimal("0.133333")
    # 200 * (1 - 0.2) / (500 + 900 - 200) = 160 / 1200
    assert round(v["net_debt_ebitda"], 4) == Decimal("0.7692")  # (500 - 200 - 100) / (200 + 60)
    assert "revenue_growth" not in {k for k in out if date(2023, 12, 31) in out[k]}  # no prior year


def test_roic_tax_rate_falls_back_and_is_capped():
    loss_year = {
        "Revenues": 100,
        "OperatingIncomeLoss": 10,
        "StockholdersEquity": 100,
        "IncomeTaxExpenseBenefit": 5,
        "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest": -1,
    }
    out = metrics.compute(items_for(company_facts({2024: loss_year})))
    assert out["roic"][date(2024, 12, 31)].value == Decimal("0.079")  # 10 * (1 - 0.21) / 100, no debt or cash
    loss_year["IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"] = 10
    out = metrics.compute(items_for(company_facts({2024: loss_year})))
    assert out["roic"][date(2024, 12, 31)].value == Decimal("0.065")  # 50% effective rate capped at 35%


def test_negative_ebitda_and_missing_inventory_give_no_value():
    out = metrics.compute(
        items_for(
            company_facts(
                {2024: {"Revenues": 100, "OperatingIncomeLoss": -50, "DepreciationDepletionAndAmortization": 10}}
            )
        )
    )
    assert "net_debt_ebitda" not in out and "inventory_days" not in out


def test_total_revenue_wins_for_lessors():
    # A tower REIT tags only its non-lease revenue as contract revenue; Revenues holds the total
    cf = company_facts(
        {
            2024: {
                "RevenueFromContractWithCustomerExcludingAssessedTax": 90,
                "Revenues": 1000,
                "OperatingIncomeLoss": 400,
            }
        }
    )
    out = metrics.compute(items_for(cf))
    assert out["revenue"][date(2024, 12, 31)].value == 1000
    assert out["operating_margin"][date(2024, 12, 31)].value == Decimal("0.4")


def test_operating_margin_derived_when_not_reported():
    # Chevron, Johnson & Johnson: no operating subtotal, so EBIT = pre-tax income + interest expense
    cf = company_facts(
        {
            2024: {
                "Revenues": 1000,
                "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest": 180,
                "InterestExpense": 20,
                "CostOfGoodsAndServiceExcludingDepreciationDepletionAndAmortization": 550,
                "CostOfGoodsAndServicesSoldDepreciationAndAmortization": 50,
            }
        }
    )
    end = date(2024, 12, 31)
    out = metrics.compute(items_for(cf))
    om = out["operating_margin"][end]
    assert om.value == Decimal("0.2")
    detail = "\n".join(f.quote() for f in om.facts)
    assert "derived as pre-tax income + interest expense" in detail and "us-gaap:InterestExpense" in detail
    assert out["gross_margin"][end].value == Decimal("0.4")  # 1000 - 550 - 50
    # banks, insurers and REITs get no derived EBIT
    assert "operating_margin" not in metrics.compute(items_for(cf), financial=True)


def test_ifrs_operating_margin_from_profit_before_tax():
    # Shell: no operating profit tag; profit before tax + interest expense
    cf = company_facts(
        {2024: {"Revenue": 2000, "ProfitLossBeforeTax": 250, "InterestExpense": 50}}, taxonomy="ifrs-full"
    )
    assert metrics.compute(items_for(cf))["operating_margin"][date(2024, 12, 31)].value == Decimal("0.15")


def test_is_financial():
    assert metrics.is_financial(6022) and metrics.is_financial("6798") and metrics.is_financial(6311)
    assert not metrics.is_financial(2911) and not metrics.is_financial(None) and not metrics.is_financial("")
