"""Figures that fit banks, insurers and property companies, where margins and invested capital say little.

Return on equity works for every company. The others need the right kind of filer, which is decided from the SIC code and
the filed figures themselves (`applies`, and the checks in each calculator):

- Banks and card lenders: net interest margin and efficiency ratio.
- Insurers: combined ratio (property and casualty, reinsurance, title) and loss ratio (those and managed care).
- Property companies: funds from operations (FFO), the way Nareit defines it.

All of it comes from XBRL figures in annual and quarterly reports. Companies print these ratios with inputs that no tag
holds (average earning assets, their share of joint ventures' depreciation), so each one here is an estimate:
the metric descriptions say how it is made. How close they get is in README.md.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from collections.abc import Iterable
from datetime import date
from decimal import Decimal
from typing import Any

from finkit import instance, xbrl

Items = dict[str, dict[date, xbrl.Fact]]
Figure = tuple[Decimal, tuple[xbrl.Fact, ...]]  # a value and the facts it comes from


def _gaap(*names: str) -> list[str]:
    return ["us-gaap:" + n for n in names]


GAINS = "vce:PropertyGains"  # gains tagged with a company's own concept (corrections.yaml, `property_gains`)

FLOWS: dict[str, list[str]] = {
    # what is left for common shareholders
    "net_income_common": _gaap("NetIncomeLossAvailableToCommonStockholdersBasic"),
    "preferred_dividends": _gaap(
        "PreferredStockDividendsIncomeStatementImpact",
        "PreferredStockDividendsAndOtherAdjustments",
        "DividendsPreferredStock",
        "DividendsPreferredStockCash",
        "PaymentsOfDividendsPreferredStockAndPreferenceStock",
    ),
    # banks
    "noninterest_expense": _gaap("NoninterestExpense"),
    "interest_after_losses": _gaap("InterestIncomeExpenseAfterProvisionForLoanLoss"),
    "credit_losses": _gaap(
        "ProvisionForLoanLeaseAndOtherLosses",
        "ProvisionForLoanAndLeaseLosses",
        "FinancingReceivableExcludingAccruedInterestCreditLossExpenseReversal",
    ),
    # insurers
    "premiums": _gaap("PremiumsEarnedNet", "SupplementaryInsuranceInformationPremiumRevenue"),
    "claims": _gaap(
        "PolicyholderBenefitsAndClaimsIncurredNet",
        "SupplementaryInsuranceInformationBenefitsClaimsLossesAndSettlementExpense",
    ),
    "claims_incurred": _gaap("LiabilityForUnpaidClaimsAndClaimsAdjustmentExpenseIncurredClaims1"),
    "acquisition_costs": _gaap(
        "DeferredPolicyAcquisitionCostAmortizationExpense",
        "SupplementaryInsuranceInformationAmortizationOfDeferredPolicyAcquisitionCosts",
    ),
    "underwriting_expense": _gaap("OtherUnderwritingExpense"),
    "investment_income": _gaap("NetInvestmentIncome", "InvestmentIncomeInterestAndDividend"),
    "investment_gains": _gaap(
        "GainLossOnInvestments",
        "RealizedInvestmentGainsLosses",
        "GainLossOnInvestmentsExcludingOtherThanTemporaryImpairments",
        "DebtAndEquitySecuritiesGainLoss",
        "GainLossOnSaleOfInvestments",
        "MarketableSecuritiesGainLoss",
        "EquitySecuritiesFvNiGainLoss",
    ),
    "equity_method_income": _gaap("IncomeLossFromEquityMethodInvestments"),
    "interest_cost": _gaap(
        "InterestExpense", "InterestExpenseDebt", "InterestExpenseNonoperating", "InterestExpenseOperating"
    ),
    # property companies
    "property_depreciation": _gaap(
        "DepreciationDepletionAndAmortization",
        "DepreciationAndAmortization",
        "DepreciationAmortizationAndAccretionNet",
        "RealEstateDepreciation",
        "Depreciation",
        "DepreciationAmortizationAndOther",
        "CostOfGoodsAndServicesSoldDepreciationAndAmortization",
    ),
    "property_gains": [
        GAINS,
        *_gaap(
            "GainLossOnSaleOfProperties",
            "GainsLossesOnSalesOfInvestmentRealEstate",
            "GainLossOnSaleOfPropertiesNetOfApplicableIncomeTaxes",
            "GainLossOnDispositionOfRealEstateDiscontinuedOperations",
            "GainLossOnDispositionOfAssets1",
            "GainLossOnDispositionOfAssets",
            "GainLossOnSaleOfPropertyPlantEquipment",
            "GainsLossesOnSalesOfOtherRealEstate",
            "GainLossOnSalesOfAssetsAndAssetImpairmentCharges",
            "DisposalGroupNotDiscontinuedOperationGainLossOnDisposal",
        ),
    ],
    "property_impairment": _gaap(
        "ImpairmentOfRealEstate",
        "AssetImpairmentCharges",
        "ImpairmentOfLongLivedAssetsHeldForUse",
        "ImpairmentOfLongLivedAssetsToBeDisposedOf",
        "TangibleAssetImpairmentCharges",
        "OtherAssetImpairmentCharges",
    ),
    "continuing": _gaap("IncomeLossFromContinuingOperations"),
    "discontinued": _gaap(
        "IncomeLossFromDiscontinuedOperationsNetOfTax",
        "IncomeLossFromDiscontinuedOperationsNetOfTaxAttributableToReportingEntity",
    ),
    "property_sales": _gaap(
        "ProceedsFromSaleOfRealEstateHeldforinvestment",
        "ProceedsFromSaleOfPropertyHeldForSale",
        "ProceedsFromSaleOfRealEstate",
        "ProceedsFromRealEstateAndRealEstateJointVentures",
        "ProceedsFromSaleOfPropertyPlantAndEquipment",
        "ProceedsFromSaleOfProductiveAssets",
    ),
}
INSTANTS: dict[str, list[str]] = {
    "total_assets": _gaap("Assets") + ["ifrs-full:Assets"],
    "book_equity_all": ["ifrs-full:Equity"],  # for filers that don't give the owners' part of it apart (TD)
    # preferred stock at its issue value; the plain tag often holds the par value only, so the larger one counts
    "preferred_equity": _gaap(
        "PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount",
        "PreferredStockIncludingAdditionalPaidInCapital",
        "PreferredStockValueOutstanding",
        "PreferredStockLiquidationPreferenceValue",
    ),
    "preferred_par": _gaap("PreferredStockValue"),
    "deposits": _gaap("Deposits"),
    "goodwill": _gaap("Goodwill"),
    "intangibles": _gaap("IntangibleAssetsNetExcludingGoodwill", "FiniteLivedIntangibleAssetsNet"),
    "cash_due": _gaap("CashAndDueFromBanks"),
    "premises": _gaap("PropertyPlantAndEquipmentNet"),
    "other_assets": _gaap("OtherAssets"),
    "life_policies": _gaap("BankOwnedLifeInsurance"),
    "derivatives": _gaap("DerivativeAssets"),
    "property": _gaap("RealEstateInvestmentPropertyNet"),
    "property_wear": _gaap("RealEstateInvestmentPropertyAccumulatedDepreciation", "RealEstateAccumulatedDepreciation"),
}
NOT_EARNING = ("goodwill", "intangibles", "cash_due", "premises", "other_assets", "life_policies", "derivatives")

ZERO = Decimal(0)
PREFERRED_YIELD = Decimal("0.06")  # preferred stock that no tag gives a value for, from its dividends
MIN_DEPOSITS = Decimal("0.4")  # of assets: below it a company is a broker, a card network or an insurer with a bank
MIN_PREMIUMS = Decimal("0.75")  # of revenue: below it the combined ratio would carry other businesses
MIN_PROPERTY = Decimal("0.15")  # of assets: below it a REIT holds mortgages, not buildings
UNKNOWN_GAINS = Decimal("0.05")  # of FFO: sales above it with no gain tagged leave FFO unknown
MAX_JUMP = Decimal("1.6")  # FFO of the last twelve months / that of the fiscal year they mostly overlap

PROPERTY_CASUALTY = {6331, 6351, 6361, 6399}  # also surety, title and other insurers
MANAGED_CARE = {6324}
REIT = 6798
LANDLORDS = {6500, 6510, 6512, 6513}  # SIC codes some REITs are filed under; brokers and developers are 6531, 6552


def _get(items: Items, key: str, end: date) -> xbrl.Fact | None:
    return items.get(key, {}).get(end)


def _val(items: Items, key: str, end: date, facts: list[xbrl.Fact]) -> Decimal:
    """The figure, or 0 when the company reports none; the fact goes on `facts`."""
    f = _get(items, key, end)
    if f:
        facts.append(f)
    return f.val if f else ZERO


def _revenue(items: Items, end: date) -> xbrl.Fact | None:
    return _get(items, "revenues_total", end) or _get(items, "revenue", end)


def _dropped(items: Items, key: str, end: date) -> bool:
    """A figure of the year before that has no value now: tagged in annual reports only, or under another concept."""
    return end not in items.get(key, {}) and any(0 < (end - e).days <= 430 for e in items.get(key, {}))


def year_before(items: Items, key: str, end: date) -> date | None:
    """The balance-sheet date about a year before `end`."""
    return next((e for e in items.get(key, {}) if 300 <= (end - e).days <= 430), None)


# --------------------------------------------------------------------------- equity


def common_income(items: Items, end: date) -> Figure | None:
    """Net income left for common shareholders, after preferred dividends."""
    if f := _get(items, "net_income_common", end):
        return f.val, (f,)
    ni = _get(items, "net_income", end)
    if not ni:
        return None
    facts = [ni]
    return ni.val - abs(_val(items, "preferred_dividends", end, facts)), tuple(facts)


def common_equity(items: Items, end: date) -> Figure | None:
    """Shareholders' equity without preferred stock. Where the balance sheet gives no value for the preferred stock,
    it is taken from the year's preferred dividends at PREFERRED_YIELD."""
    eq = _get(items, "book_equity", end) or _get(items, "book_equity_all", end)
    if not eq:
        return None
    held = [f for k in ("preferred_equity", "preferred_par") if (f := _get(items, k, end))]
    best = max(held, key=lambda f: f.val, default=None)
    if best and 0 < best.val < eq.val:
        pref, facts = best.val, [eq, best]
    else:
        pref, facts = ZERO, [eq]
    paid = _get(items, "preferred_dividends", end)
    # par value only (PNC: 0.5 of 5,750 million), or no tag at all (Morgan Stanley)
    if paid and pref < abs(paid.val) * 4 and abs(paid.val) / PREFERRED_YIELD < eq.val:
        pref, facts = abs(paid.val) / PREFERRED_YIELD, [eq, paid]
    return eq.val - pref, tuple(facts)


def roe(items: Items, end: date) -> Figure | None:
    """Net income to common / common equity, averaged over the year where the year before is known."""
    ni, now = common_income(items, end), common_equity(items, end)
    if not ni or not now or now[0] <= 0:
        return None
    prior = year_before(items, "book_equity", end) or year_before(items, "book_equity_all", end)
    then = common_equity(items, prior) if prior else None
    if then and then[0] > 0:
        return ni[0] / ((now[0] + then[0]) / 2), (*ni[1], *now[1], *then[1])
    return ni[0] / now[0], (*ni[1], *now[1])


# --------------------------------------------------------------------------- banks


def _net_interest(items: Items, end: date) -> Figure | None:
    if f := _get(items, "net_interest_income", end):
        return f.val, (f,)
    after, lost = _get(items, "interest_after_losses", end), _get(items, "credit_losses", end)
    if after and lost:
        return after.val + lost.val, (after, lost)
    earned, paid = _get(items, "interest_income", end), _get(items, "interest_cost", end)
    return (earned.val - paid.val, (earned, paid)) if earned and paid else None


def _is_bank(items: Items, end: date) -> bool:
    deposits, assets = _get(items, "deposits", end), _get(items, "total_assets", end)
    return bool(deposits and assets and assets.val > 0 and deposits.val >= MIN_DEPOSITS * assets.val)


def nim(items: Items, end: date) -> Figure | None:
    """Net interest income / average earning assets (total assets less those that earn no interest).

    A class of assets tagged in one of the two years only counts at the same amount in both."""
    nii, prior = _net_interest(items, end), year_before(items, "total_assets", end)
    if not nii or nii[0] <= 0 or not prior or not _is_bank(items, end):
        return None
    facts = list(nii[1])
    earning = _val(items, "total_assets", end, facts) + _val(items, "total_assets", prior, facts)
    for k in NOT_EARNING:
        held = [f for e in (end, prior) if (f := _get(items, k, e))]
        facts += held
        earning -= sum((f.val for f in held), ZERO) * (2 // len(held) if held else 0)
    return (nii[0] / (earning / 2), tuple(facts)) if earning > 0 else None


def efficiency_ratio(items: Items, end: date) -> Figure | None:
    """Noninterest expense / (net interest income + noninterest income)."""
    cost, other = _get(items, "noninterest_expense", end), _get(items, "noninterest_income", end)
    nii = _net_interest(items, end)
    if not (cost and other and nii) or nii[0] + other.val <= 0:
        return None
    return cost.val / (nii[0] + other.val), (cost, *nii[1], other)


# --------------------------------------------------------------------------- insurers


def _claims(items: Items, end: date, premiums: xbrl.Fact) -> xbrl.Fact | None:
    if f := _get(items, "claims", end):
        return f
    f = _get(items, "claims_incurred", end)  # some tag it for a part of the business only
    return f if f and f.val >= premiums.val / 2 else None


def loss_ratio(items: Items, end: date) -> Figure | None:
    """Claims and benefits / premiums earned."""
    premiums = _get(items, "premiums", end)
    if not premiums or premiums.val <= 0 or not (claims := _claims(items, end, premiums)):
        return None
    return claims.val / premiums.val, (claims, premiums)


def combined_ratio(items: Items, end: date) -> Figure | None:
    """(Claims + acquisition costs + underwriting expenses) / premiums earned.

    Few insurers tag their underwriting expenses. For the others the underwriting result is what remains of pre-tax
    income after investment income, gains and the cost of debt, so it carries head-office costs and small businesses."""
    premiums = _get(items, "premiums", end)
    if not premiums or premiums.val <= 0:
        return None
    parts = [
        _claims(items, end, premiums),
        _get(items, "acquisition_costs", end),
        _get(items, "underwriting_expense", end),
    ]
    if all(parts):
        return sum((f.val for f in parts), ZERO) / premiums.val, (*parts, premiums)
    pretax, invested = _get(items, "pretax_income", end), _get(items, "investment_income", end)
    revenue = _revenue(items, end)
    if not (pretax and invested and revenue) or premiums.val < MIN_PREMIUMS * revenue.val:
        return None
    if any(_dropped(items, k, end) for k in ("interest_cost", "investment_gains", "equity_method_income")):
        return None
    facts = [pretax, invested, premiums]
    result = pretax.val + _val(items, "interest_cost", end, facts) - invested.val
    result -= _val(items, "investment_gains", end, facts) + _val(items, "equity_method_income", end, facts)
    return 1 - result / premiums.val, tuple(facts)


# --------------------------------------------------------------------------- property companies


def _owns_property(items: Items, end: date) -> bool:
    """False for a REIT that holds mortgages, and for a property firm that isn't mainly a landlord."""
    assets, prop = _get(items, "total_assets", end), _get(items, "property", end)
    revenue, interest = _get(items, "revenue", end), _get(items, "interest_income", end)
    if not assets or assets.val <= 0 or (revenue and interest and interest.val >= revenue.val / 2):
        return False
    return prop is None or prop.val >= MIN_PROPERTY * assets.val  # towers, billboards and timber have no standard tag


def _ffo(items: Items, end: date) -> Figure | None:
    profit = _get(items, "profit_loss", end) or _get(items, "net_income", end)
    wear = _get(items, "property_depreciation", end)
    if not (profit and wear):
        return None
    sold, kept = _get(items, "discontinued", end), _get(items, "continuing", end)
    if sold and sold.val:  # what was sold takes its gain or loss with it
        facts, out = ([kept, wear], kept.val) if kept else ([profit, sold, wear], profit.val - sold.val)
    else:
        facts, out = [profit, wear], profit.val
    out += wear.val - abs(_val(items, "preferred_dividends", end, facts))
    out += abs(_val(items, "property_impairment", end, facts))
    gain, sales = _get(items, "property_gains", end), _get(items, "property_sales", end)
    if gain:
        facts.append(gain)
        out -= gain.val
    elif sales and abs(sales.val) > UNKNOWN_GAINS * abs(out):
        return None
    return out, tuple(facts)


def ffo(items: Items, end: date) -> Figure | None:
    """Profit from continuing operations before noncontrolling interests - preferred dividends + depreciation
    - gains on property + impairments.

    None where a gain is missing or wrong: the year's property sales are large enough to matter and no gain on them is
    tagged, FFO is more than revenue, or the last twelve months are far above the fiscal year they mostly repeat."""
    if not _owns_property(items, end) or not (out := _ffo(items, end)):
        return None
    revenue = _revenue(items, end)
    if revenue and out[0] > revenue.val:
        return None
    if out[1][0].form == xbrl.LTM:
        year = max((e for e, f in items["net_income"].items() if e < end and f.form != xbrl.LTM), default=None)
        full = _ffo(items, year) if year else None
        if full and out[0] > max(full[0], ZERO) * MAX_JUMP:
            return None
    return out


def ffo_margin(items: Items, end: date) -> Figure | None:
    f, revenue = ffo(items, end), _revenue(items, end)
    return (f[0] / revenue.val, (*f[1], revenue)) if f and revenue and revenue.val > 0 else None


def _own_part(items: Items, end: date) -> tuple[Decimal, list[xbrl.Fact]]:
    """The part of the profit that is the parent's: partners in its buildings and holders of operating partnership units
    have the rest. 1 in a year without a profit to split."""
    whole, own = _get(items, "profit_loss", end), _get(items, "net_income", end)
    if whole and own and ZERO < own.val < whole.val and own.val >= whole.val / 2:
        return own.val / whole.val, [whole, own]
    return Decimal(1), []


def ffo_common(items: Items, end: date) -> Figure | None:
    """FFO less the part of the outside owners, in proportion to their part of the profit: what a share price buys."""
    f, (part, facts) = ffo(items, end), _own_part(items, end)
    return (f[0] * part, (*f[1], *facts)) if f else None


def property_equity(items: Items, end: date) -> Figure | None:
    """Common equity with the shareholders' part of the buildings' depreciation added back: what they have put in."""
    eq, wear = common_equity(items, end), _get(items, "property_wear", end)
    if not eq or not _owns_property(items, end) or _dropped(items, "property_wear", end):
        return None
    if not wear:  # buildings let as financing leases aren't depreciated (VICI), or no total is given
        return eq
    part, facts = _own_part(items, end)
    return eq[0] + abs(wear.val) * part, (*eq[1], wear, *facts)


# What the valuation starts from (`valuation.store_base`), stored next to the figures of finkit's annual table
BASE = {
    "common_income": common_income,
    "common_equity": common_equity,
    "ffo": ffo,
    "ffo_common": ffo_common,
    "property_equity": property_equity,
}


# --------------------------------------------------------------------------- which figures a company gets


def applies(key: str, sic: int | str | None, items: Items) -> bool:
    """Whether a figure of this module fits a company with this SIC code. Return on equity fits all."""
    try:
        code = int(sic or 0)
    except ValueError:
        code = 0
    if key in ("nim", "efficiency_ratio"):
        return 6000 <= code < 6300
    if key == "combined_ratio":
        return code in PROPERTY_CASUALTY
    if key == "loss_ratio":
        return code in PROPERTY_CASUALTY | MANAGED_CARE
    if key in ("ffo", "ffo_common", "ffo_margin", "property_equity"):
        return code == REIT or (code in LANDLORDS and bool(items.get("property")))
    return True


# --------------------------------------------------------------------------- a company's own concepts


def own_gains(xml: bytes, concepts: Iterable[str], *, form: str, filed: str, accn: str) -> dict[str, Any]:
    """Gains on property that a filer tags with its own concepts, summed per period, shaped like company facts.

    EDGAR's company facts hold standard concepts only. `concepts` are local names (corrections.yaml)."""
    wanted = set(concepts)
    root = ET.fromstring(xml)
    contexts, units = instance._contexts(root), instance._units(root)
    found: dict[tuple[str, str, str], dict[str, Decimal]] = {}
    for el in root:
        name = el.tag.partition("}")[2]
        cx, unit = contexts.get(el.get("contextRef", "")), units.get(el.get("unitRef", ""))
        if name not in wanted or not cx or not unit or cx.dims or not cx.start or not (el.text or "").strip():
            continue
        found.setdefault((unit, cx.start, cx.end), {})[name] = Decimal(el.text.strip())
    rows: dict[str, list[dict[str, Any]]] = {}
    for (unit, start, end), vals in found.items():
        row = {"start": start, "end": end, "val": float(sum(vals.values())), "accn": accn, "form": form}
        rows.setdefault(unit, []).append(row | {"filed": filed})
    ns, concept = GAINS.split(":")
    return {"facts": {ns: {concept: {"units": rows}}}} if rows else {"facts": {}}
