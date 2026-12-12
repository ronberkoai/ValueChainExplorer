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
