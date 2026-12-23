"""Bank, insurer and property figures: the arithmetic, and when a figure is left out rather than guessed."""

from datetime import date
from decimal import Decimal

import pytest
from conftest import company_facts

from vce import corrections, metrics, sectors

THEN, END = date(2023, 12, 31), date(2024, 12, 31)
BANK, INSURER, REIT = 6022, 6331, 6798
INSTANT_NAMES = ("AccumulatedDepreciation",)


def items(years: dict[int, dict[str, float]], taxonomy: str = "us-gaap"):
    from finkit import xbrl

    facts = company_facts(years, taxonomy)
    for name, concept in facts["facts"][taxonomy].items():
        for rows in concept["units"].values():
            for f in rows:
                if any(n in name for n in INSTANT_NAMES):
                    f.pop("start", None)
                elif name.startswith(
                    ("GainLoss", "Impairment", "Proceeds", "PolicyholderBenefits", "Premiums", "Net", "Preferred")
                ):
                    if name != "PreferredStockValue":
                        f["start"] = f["end"][:4] + "-01-01"
    return xbrl.annual_items(
        facts, flows=xbrl.FLOW_CONCEPTS | metrics.EXTRA_FLOWS, instants=xbrl.INSTANT_CONCEPTS | metrics.EXTRA_INSTANTS
    )


def at_end(years, sic, without=()):
    return {
        k: float(v[END].value) for k, v in metrics.compute(items(years), sic=sic, without=without).items() if END in v
    }


def bank(**over):
    now = {
        "Revenues": 90,
        "InterestIncomeExpenseNet": 60,
        "NoninterestIncome": 30,
        "NoninterestExpense": 54,
        "NetIncomeLoss": 22,
        "PreferredStockDividendsIncomeStatementImpact": 2,
        "PreferredStockValue": 40,
        "StockholdersEquity": 240,
        "Assets": 2200,
        "Deposits": 1600,
        "Goodwill": 100,
    }
    return {2023: {**now, "StockholdersEquity": 200, "Assets": 2000}, 2024: {**now, **over}}


def test_bank_figures():
    got = at_end(bank(), BANK)
    assert got["roe"] == pytest.approx(20 / 180)  # common income over average equity less preferred stock
    assert got["nim"] == pytest.approx(60 / 2000)  # average assets less goodwill
    assert got["efficiency_ratio"] == pytest.approx(54 / 90)
    assert not {"combined_ratio", "loss_ratio", "ffo_margin"} & got.keys()


def test_only_roe_outside_the_sector():
    got = at_end(bank(), 3674)
    assert "roe" in got and not {"nim", "efficiency_ratio"} & got.keys()


def test_a_lender_without_deposits_has_no_interest_margin():
    got = at_end(bank(Deposits=300), BANK)
    assert "nim" not in got and "efficiency_ratio" in got


def test_a_figure_ruled_out_by_hand_is_left_out():
    assert "efficiency_ratio" not in at_end(bank(), BANK, without=("efficiency_ratio",))


def test_preferred_stock_at_par_is_valued_from_its_dividends():
    # PNC: the tag holds the par value, a fraction of what was paid in
    got = at_end(bank(PreferredStockValue=0.1), BANK)
    assert got["roe"] == pytest.approx(20 / (((240 - 2 / 0.06) + 160) / 2))


def test_negative_equity_has_no_return():
    assert "roe" not in at_end(bank(StockholdersEquity=-5), BANK)


def test_ifrs_equity_with_minorities_when_the_owners_part_is_not_given():
    got = items({2024: {"Revenue": 10, "Equity": 50, "ProfitLossAttributableToOwnersOfParent": 5}}, "ifrs-full")
    assert sectors.common_equity(got, END)[0] == 50


INSURANCE = {
    "Revenues": 110,
    "PremiumsEarnedNet": 100,
    "PolicyholderBenefitsAndClaimsIncurredNet": 65,
    "NetIncomeLoss": 10,
    "StockholdersEquity": 100,
}


def test_combined_ratio_from_its_parts():
    parts = {"DeferredPolicyAcquisitionCostAmortizationExpense": 18, "OtherUnderwritingExpense": 11}
    got = at_end({2024: INSURANCE | parts}, INSURER)
    assert got["combined_ratio"] == pytest.approx(0.94) and got["loss_ratio"] == pytest.approx(0.65)
    assert "combined_ratio" not in at_end({2024: INSURANCE | parts}, 6311)  # a life insurer
    assert "loss_ratio" in at_end({2024: INSURANCE}, 6324)  # managed care


PRETAX = "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"


def test_combined_ratio_from_what_is_left_of_the_profit():
    rest = {PRETAX: 14, "NetInvestmentIncome": 9, "InterestExpense": 1, "GainLossOnInvestments": 2}
    assert at_end({2024: INSURANCE | rest}, INSURER)["combined_ratio"] == pytest.approx(0.96)  # 14 + 1 - 9 - 2 = 4
    # mostly other business, or a gain that was tagged a year ago and not now: no figure
    assert "combined_ratio" not in at_end({2024: INSURANCE | rest | {"Revenues": 200}}, INSURER)
    gone = {k: v for k, v in (INSURANCE | rest).items() if k != "GainLossOnInvestments"}
    assert "combined_ratio" not in at_end({2023: INSURANCE | rest, 2024: gone}, INSURER)


LANDLORD = {
    "Revenues": 100,
    "ProfitLoss": 40,
    "NetIncomeLoss": 32,
    "Depreciation": 30,
    "GainLossOnSaleOfProperties": 12,
    "ImpairmentOfRealEstate": 2,
    "Assets": 1000,
    "RealEstateInvestmentPropertyNet": 800,
    "RealEstateInvestmentPropertyAccumulatedDepreciation": 200,
    "StockholdersEquity": 400,
}


def test_ffo():
    got = items({2024: LANDLORD})
    assert sectors.ffo(got, END)[0] == 60  # 40 + 30 - 12 + 2
    assert sectors.ffo_common(got, END)[0] == 48  # the parent has 80% of the profit
    assert sectors.property_equity(got, END)[0] == 560
    assert at_end({2024: LANDLORD}, REIT)["ffo_margin"] == pytest.approx(0.6)
    assert "ffo_margin" in at_end({2024: LANDLORD}, 6512) and "ffo_margin" not in at_end({2024: LANDLORD}, 6531)


def test_ffo_is_left_out_where_it_would_be_wrong():
    ffo = lambda over, drop=(): sectors.ffo(  # noqa: E731
        items({2024: {k: v for k, v in (LANDLORD | over).items() if k not in drop}}), END
    )
    gain = ("GainLossOnSaleOfProperties",)
    assert ffo({"ProceedsFromSaleOfRealEstate": 50}, gain) is None  # large sales, no gain tagged
    assert ffo({"ProceedsFromSaleOfRealEstate": 1}, gain)[0] == 72
    assert ffo({"GainLossOnSaleOfProperties": -60}) is None  # more than revenue: the sign is wrong
    assert ffo({"RealEstateInvestmentPropertyNet": 50}) is None  # a mortgage REIT


def test_buildings_without_depreciation():
    bare = {k: v for k, v in LANDLORD.items() if "Accumulated" not in k}
    assert sectors.property_equity(items({2024: bare}), END)[0] == 400  # VICI: let as financing leases
    assert sectors.property_equity(items({2023: LANDLORD, 2024: bare}), END) is None  # tagged a year ago


OWN = b"""<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:c="http://co/2024" xmlns:iso4217="http://www.xbrl.org/2003/iso4217">
<context id="y"><entity><identifier scheme="s">1</identifier></entity>
<period><startDate>2024-01-01</startDate><endDate>2024-12-31</endDate></period></context>
<unit id="u"><measure>iso4217:USD</measure></unit>
<c:GainA contextRef="y" unitRef="u" decimals="0">7</c:GainA><c:GainB contextRef="y" unitRef="u" decimals="0">5</c:GainB>
<c:Other contextRef="y" unitRef="u" decimals="0">99</c:Other></xbrl>"""


def test_gains_tagged_with_the_filers_own_concepts_add_up():
    got = sectors.own_gains(OWN, ("GainA", "GainB"), form="10-K", filed="2025-02-01", accn="a")
    (row,) = got["facts"]["vce"]["PropertyGains"]["units"]["USD"]
    assert (row["val"], row["start"], row["end"]) == (12, "2024-01-01", "2024-12-31")
    assert sectors.own_gains(OWN, ("Nope",), form="10-K", filed="", accn="") == {"facts": {}}


def test_corrections_name_metrics_that_exist():
    fixes = corrections.load()
    assert {m for f in fixes.values() for m in f.without} <= {m.key for m in metrics.REGISTRY}
    assert fixes["WELL"].property_gains and all(isinstance(x, str) for f in fixes.values() for x in f.property_gains)


def test_values_carry_the_facts_they_come_from():
    r = metrics.compute(items(bank()), sic=BANK)["efficiency_ratio"][END]
    assert r.value == Decimal("0.6") and any("NoninterestExpense" in f.quote() for f in r.facts)
