"""Metric registry: every data point the app knows, and how to compute it from XBRL annual items.

To add a data point: append a `Metric` here with a calculator (or `calc=None` for values entered by hand
or loaded from elsewhere), then run `vce ingest`. The UI lists whatever the registry marks visible.
"""

from __future__ import annotations

from collections.abc import Callable, Iterable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from finkit import xbrl

from . import sectors

Items = dict[str, dict[date, xbrl.Fact]]

# Concepts finkit 0.1.0 does not list yet. Passed to xbrl.annual_items() next to finkit's own lists;
# candidates to move into finkit 0.2.0.
EXTRA_FLOWS: dict[str, list[str]] = {
    "capex_alt": ["us-gaap:PaymentsToAcquireProductiveAssets"],
    # Total revenue including lease income; finkit prefers contract revenue (ASC 606), which leaves out the
    # rental income of lessors such as tower and data center REITs. See normalize().
    "revenues_total": ["us-gaap:Revenues", "us-gaap:RevenuesNetOfInterestExpense"],
    "rd_expense": [
        "us-gaap:ResearchAndDevelopmentExpense",
        "us-gaap:ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost",
        "ifrs-full:ResearchAndDevelopmentExpense",
    ],
    "sbc": ["us-gaap:ShareBasedCompensation", "us-gaap:AllocatedShareBasedCompensationExpense"],
    "operating_cash_flow": [
        "us-gaap:NetCashProvidedByUsedInOperatingActivities",
        "us-gaap:NetCashProvidedByUsedInOperatingActivitiesContinuingOperations",
        "ifrs-full:CashFlowsFromUsedInOperatingActivities",
    ],
    "depreciation_alt": [
        "us-gaap:Depreciation",
        "us-gaap:DepreciationAmortizationAndAccretionNet",
        "ifrs-full:DepreciationAndAmortisationExpense",
    ],
}
EXTRA_INSTANTS: dict[str, list[str]] = {
    "receivables": [
        "us-gaap:AccountsReceivableNetCurrent",
        "us-gaap:ReceivablesNetCurrent",
        "us-gaap:AccountsNotesAndLoansReceivableNetCurrent",
        "ifrs-full:CurrentTradeReceivables",
        "ifrs-full:TradeAndOtherCurrentReceivables",
    ],
    "inventory": ["us-gaap:InventoryNet", "ifrs-full:Inventories"],
    # Components, summed when a filer reports no inventory total (e.g. Silicon Motion)
    "inventory_finished": ["us-gaap:InventoryFinishedGoodsNetOfReserves", "us-gaap:InventoryFinishedGoods"],
    "inventory_wip": ["us-gaap:InventoryWorkInProcessNetOfReserves", "us-gaap:InventoryWorkInProcess"],
    "inventory_raw": ["us-gaap:InventoryRawMaterialsNetOfReserves", "us-gaap:InventoryRawMaterials"],
    "payables": [
        "us-gaap:AccountsPayableCurrent",
        "us-gaap:AccountsPayableTradeCurrent",
        "ifrs-full:CurrentTradePayables",
        "ifrs-full:TradeAndOtherCurrentPayables",
        "ifrs-full:TradeAndOtherCurrentPayablesToTradeSuppliers",
    ],
}

EXTRA_FLOWS |= sectors.FLOWS
EXTRA_INSTANTS |= sectors.INSTANTS


@dataclass(frozen=True)
class Result:
    value: Decimal
    unit: str | None
    facts: tuple[xbrl.Fact, ...]


Calc = Callable[[Items, date], Result | None]


@dataclass(frozen=True)
class Metric:
    key: str
    label: str
    short: str
    unit: str
    description: str
    calc: Calc | None
    higher_is_better: bool | None = None
    aggregation: str = "median"
    visible: bool = True
    axis: tuple[float, float] | None = None


def sector(figure: Callable[[Items, date], sectors.Figure | None], *, amount: bool = False) -> Calc:
    """A figure of sectors.py as a calculator; amounts carry the currency of the facts."""

    def calc(items: Items, end: date) -> Result | None:
        f = figure(items, end)
        return Result(f[0], f[1][0].unit if amount else None, f[1]) if f else None

    return calc


def _get(items: Items, key: str, end: date) -> xbrl.Fact | None:
    return items.get(key, {}).get(end)


def _ratio(num: Decimal, facts: list[xbrl.Fact], revenue: xbrl.Fact) -> Result | None:
    if revenue.val <= 0:
        return None
    return Result(num / revenue.val, None, (*facts, revenue))


def revenue(items: Items, end: date) -> Result | None:
    r = _get(items, "revenue", end)
    return Result(r.val, r.unit, (r,)) if r else None


def gross_margin(items: Items, end: date) -> Result | None:
    """Gross profit / revenue; gross profit is reported or derived from cost of revenue (see normalize)."""
    rev, gp = _get(items, "revenue", end), _get(items, "gross_profit", end)
    if not (rev and gp):
        return None
    return _ratio(gp.val, [gp], rev)


def operating_margin(items: Items, end: date) -> Result | None:
    rev, oi = _get(items, "revenue", end), _get(items, "operating_income", end)
    return _ratio(oi.val, [oi], rev) if rev and oi else None


def capex_pct_revenue(items: Items, end: date) -> Result | None:
    rev = _get(items, "revenue", end)
    capex = _get(items, "capex", end) or _get(items, "capex_alt", end)
    return _ratio(abs(capex.val), [capex], rev) if rev and capex else None


def owc_pct_revenue(items: Items, end: date) -> Result | None:
    """(Receivables + Inventory - Payables) / Revenue at year end.

    Inventory is the reported total, else the sum of its reported components, else zero (no inventory)."""
    rev, ar, ap = _get(items, "revenue", end), _get(items, "receivables", end), _get(items, "payables", end)
    if not (rev and ar and ap):
        return None
    inv_facts = (
        [inv]
        if (inv := _get(items, "inventory", end))
        else [f for k in ("inventory_finished", "inventory_wip", "inventory_raw") if (f := _get(items, k, end))]
    )
    inventory = sum((f.val for f in inv_facts), Decimal(0))
    return _ratio(ar.val + inventory - ap.val, [ar, *inv_facts, ap], rev)


def _prior(items: Items, key: str, end: date) -> xbrl.Fact | None:
    """The fact for the fiscal year before `end` (a year end 300 to 430 days earlier)."""
    return next((f for e, f in items.get(key, {}).items() if 300 <= (end - e).days <= 430), None)


def revenue_growth(items: Items, end: date) -> Result | None:
    rev, prev = _get(items, "revenue", end), _prior(items, "revenue", end)
    if not (rev and prev) or prev.val <= 0 or rev.unit != prev.unit:
        return None
    return Result(rev.val / prev.val - 1, None, (rev, prev))


def rd_pct_revenue(items: Items, end: date) -> Result | None:
    rev, rd = _get(items, "revenue", end), _get(items, "rd_expense", end)
    return _ratio(rd.val, [rd], rev) if rev and rd else None


def sbc_pct_revenue(items: Items, end: date) -> Result | None:
    rev, sbc = _get(items, "revenue", end), _get(items, "sbc", end)
    return _ratio(sbc.val, [sbc], rev) if rev and sbc else None


def fcf_margin(items: Items, end: date) -> Result | None:
    """(Operating cash flow - capex) / revenue."""
    rev, ocf = _get(items, "revenue", end), _get(items, "operating_cash_flow", end)
    capex = _get(items, "capex", end) or _get(items, "capex_alt", end)
    return _ratio(ocf.val - abs(capex.val), [ocf, capex], rev) if rev and ocf and capex else None


def _depreciation(items: Items, end: date) -> xbrl.Fact | None:
    return _get(items, "depreciation_amortization", end) or _get(items, "depreciation_alt", end)


def capex_to_depreciation(items: Items, end: date) -> Result | None:
    capex = _get(items, "capex", end) or _get(items, "capex_alt", end)
    da = _depreciation(items, end)
    if not (capex and da) or da.val <= 0:
        return None
    return Result(abs(capex.val) / da.val, None, (capex, da))


def inventory_days(items: Items, end: date) -> Result | None:
    """Year-end inventory / cost of revenue x 365. None for companies that report no inventory."""
    rev, inv = _get(items, "revenue", end), _get(items, "inventory", end)
    if not (rev and inv):
        return None
    if cost := _get(items, "cost_of_revenue", end):
        cogs, facts = cost.val, [inv, cost]
    elif gp := _get(items, "gross_profit", end):
        cogs, facts = rev.val - gp.val, [inv, gp, rev]
    else:
        return None
    return Result(inv.val / cogs * 365, "days", tuple(facts)) if cogs > 0 else None


def _debt(items: Items, end: date) -> tuple[Decimal, list[xbrl.Fact]] | None:
    """Total financial debt: reported total, else non-current plus current; plus short-term borrowings."""
    if total := _get(items, "long_term_debt_total", end):
        parts = [total]
    else:
        parts = [f for k in ("long_term_debt_noncurrent", "debt_current") if (f := _get(items, k, end))]
    if cp := _get(items, "commercial_paper", end):
        parts.append(cp)
    if not parts:
        return None
    return sum((f.val for f in parts), Decimal(0)), parts


TAX_DEFAULT = Decimal("0.21")


def roic(items: Items, end: date) -> Result | None:
    """Operating income after tax / (debt + equity - cash) at year end.

    The tax rate is the year's effective rate (income tax / pretax income), kept within 0-35%; 21% when
    it cannot be computed. Companies with no reported debt count as debt-free."""
    oi, eq = _get(items, "operating_income", end), _get(items, "book_equity", end)
    if not (oi and eq):
        return None
    tax, pre = _get(items, "income_tax", end), _get(items, "pretax_income", end)
    rate = tax.val / pre.val if tax and pre and pre.val > 0 else TAX_DEFAULT
    rate = min(max(rate, Decimal(0)), Decimal("0.35"))
    debt, dfacts = _debt(items, end) or (Decimal(0), [])
    cash = _get(items, "cash", end)
    invested = debt + eq.val - (cash.val if cash else 0)
    if invested <= 0:
        return None
    facts = [oi, eq, *dfacts, *(f for f in (cash, tax, pre) if f)]
    return Result(oi.val * (1 - rate) / invested, None, tuple(facts))


def net_debt_ebitda(items: Items, end: date) -> Result | None:
    """(Debt - cash - short-term investments) / (operating income + depreciation and amortization)."""
    oi, da = _get(items, "operating_income", end), _depreciation(items, end)
    if not (oi and da):
        return None
    ebitda = oi.val + da.val
    if ebitda <= 0:
        return None
    debt, dfacts = _debt(items, end) or (Decimal(0), [])
    liquid = [f for k in ("cash", "marketable_securities") if (f := _get(items, k, end))]
    net = debt - sum((f.val for f in liquid), Decimal(0))
    return Result(net / ebitda, "x", (oi, da, *dfacts, *liquid))


REGISTRY: list[Metric] = [
    Metric(
        "gross_margin",
        "Gross margin",
        "Gross",
        "ratio",
        "(Revenue - cost of revenue) / revenue",
        gross_margin,
        True,
        axis=(0, 1),
    ),
    Metric(
        "operating_margin",
        "Operating margin",
        "Op.",
        "ratio",
        "Operating income / revenue",
        operating_margin,
        True,
        axis=(-0.2, 0.7),
    ),
    Metric(
        "capex_pct_revenue",
        "Capex % of revenue",
        "Capex",
        "ratio",
        "Purchases of property, plant and equipment / revenue",
        capex_pct_revenue,
        None,
        axis=(0, 0.5),
    ),
    Metric(
        "owc_pct_revenue",
        "Operating working capital % of revenue",
        "OWC",
        "ratio",
        "(Receivables + inventory - payables) at year end / revenue",
        owc_pct_revenue,
        None,
        axis=(-0.15, 0.6),
    ),
    Metric(
        "revenue_growth",
        "Revenue growth",
        "Growth",
        "ratio",
        "Revenue / prior fiscal year revenue - 1",
        revenue_growth,
        True,
        axis=(-0.3, 1.0),
    ),
    Metric(
        "rd_pct_revenue",
        "R&D % of revenue",
        "R&D",
        "ratio",
        "Research and development expense / revenue",
        rd_pct_revenue,
        None,
        axis=(0, 0.4),
    ),
    Metric(
        "inventory_days",
        "Inventory days",
        "Inv. days",
        "days",
        "Year-end inventory / cost of revenue x 365",
        inventory_days,
        False,
        axis=(0, 250),
    ),
    Metric(
        "fcf_margin",
        "Free cash flow margin",
        "FCF",
        "ratio",
        "(Operating cash flow - purchases of PP&E) / revenue",
        fcf_margin,
        True,
        axis=(-0.3, 0.5),
    ),
    Metric(
        "sbc_pct_revenue",
        "Stock compensation % of revenue",
        "SBC",
        "ratio",
        "Share-based compensation / revenue",
        sbc_pct_revenue,
        False,
        axis=(0, 0.4),
    ),
    Metric(
        "roic",
        "Return on invested capital",
        "ROIC",
        "ratio",
        "Operating income after tax / (debt + equity - cash) at year end",
        roic,
        True,
        axis=(-0.1, 0.5),
    ),
    Metric(
        "net_debt_ebitda",
        "Net debt / EBITDA",
        "ND/EBITDA",
        "multiple",
        "(Debt - cash - short-term investments) / (operating income + D&A)",
        net_debt_ebitda,
        False,
        axis=(-2, 6),
    ),
    Metric(
        "capex_to_depreciation",
        "Capex / depreciation",
        "Capex/D&A",
        "multiple",
        "Purchases of PP&E / depreciation and amortization",
        capex_to_depreciation,
        None,
        axis=(0, 5),
    ),
    Metric(
        "roe",
        "Return on equity",
        "ROE",
        "ratio",
        "Net income to common shareholders / average common equity over the year. Preferred stock without a filed value is "
        "estimated from its dividends",
        sector(sectors.roe),
        True,
        axis=(-0.1, 0.4),
    ),
    Metric(
        "nim",
        "Net interest margin",
        "NIM",
        "ratio",
        "Banks: net interest income / average earning assets, taken as total assets less goodwill, premises, cash due from "
        "banks and other assets at both year ends. Banks print it on daily averages, so expect small differences",
        sector(sectors.nim),
        True,
        axis=(0, 0.08),
    ),
    Metric(
        "efficiency_ratio",
        "Efficiency ratio",
        "Effic.",
        "ratio",
        "Banks and brokers: noninterest expense / (net interest income + noninterest income). Lower is better",
        sector(sectors.efficiency_ratio),
        False,
        axis=(0.2, 1),
    ),
    Metric(
        "combined_ratio",
        "Combined ratio",
        "Comb.",
        "ratio",
        "Property and casualty insurers: claims, acquisition and underwriting costs / premiums earned; under 100% is a "
        "profit before investment income. For the whole company, so it can be a few points above the ratio an insurer "
        "prints for its property and casualty business",
        sector(sectors.combined_ratio),
        False,
        axis=(0.7, 1.15),
    ),
    Metric(
        "loss_ratio",
        "Loss ratio",
        "Loss",
        "ratio",
        "Insurers and health plans: claims and benefits / premiums earned. Health plans call it the medical loss or "
        "benefit ratio",
        sector(sectors.loss_ratio),
        False,
        axis=(0, 1),
    ),
    Metric(
        "ffo_margin",
        "FFO margin",
        "FFO",
        "ratio",
        "Property companies: funds from operations / revenue. Funds from operations: profit + depreciation - gains on "
        "property + impairments, from continuing operations, without the company's part in joint ventures' depreciation",
        sector(sectors.ffo_margin),
        True,
        axis=(0, 0.8),
    ),
    Metric(
        "revenue",
        "Revenue",
        "Revenue",
        "amount",
        "Annual revenue in the reporting currency",
        revenue,
        None,
        aggregation="none",
        visible=False,
    ),
]

# Base-year financials a valuation reads (quickval's annual table, finkit `xbrl.annual_table`), stored at ingest as
# hidden `fin_<column>` metrics by `valuation.store_base`. {column: (label, unit)}; also the Financials tab's rows.
FIN_PREFIX = "fin_"
SHARES_LATEST = "fin_shares_latest"
FINANCIALS: dict[str, tuple[str, str]] = {
    "revenue": ("Revenue", "amount"),
    "operating_income": ("Operating income (EBIT)", "amount"),
    "depreciation_amortization": ("Depreciation and amortization", "amount"),
    "net_income": ("Net income", "amount"),
    "operating_margin": ("Operating margin", "ratio"),
    "revenue_growth": ("Revenue growth", "ratio"),
    "pretax_income": ("Pre-tax income", "amount"),
    "income_tax": ("Income tax", "amount"),
    "effective_tax": ("Effective tax rate", "ratio"),
    "interest_expense": ("Interest expense", "amount"),
    "interest_coverage": ("Interest coverage", "multiple"),
    "cash_and_securities": ("Cash and marketable securities", "amount"),
    "total_debt": ("Total debt (borrowings + finance leases)", "amount"),
    "operating_lease_liabilities": ("Operating lease liabilities", "amount"),
    "minority_interests": ("Minority interests", "amount"),
    "book_equity": ("Book equity", "amount"),
    "shares_outstanding": ("Shares outstanding (balance sheet)", "count"),
    "sales_to_capital": ("Sales-to-capital", "multiple"),
    # from sectors.py (`sectors.BASE`): what an equity valuation starts from
    "common_income": ("Net income to common shareholders", "amount"),
    "common_equity": ("Common equity", "amount"),
    "ffo": ("Funds from operations (FFO), estimated", "amount"),
    "ffo_common": ("FFO of common shareholders", "amount"),
    "property_equity": ("Common equity before property depreciation", "amount"),
}
REGISTRY += [
    Metric(
        FIN_PREFIX + col,
        label,
        label,
        unit,
        "As filed in the 10-K; read by the valuation",
        None,
        aggregation="none",
        visible=False,
    )
    for col, (label, unit) in FINANCIALS.items()
]
REGISTRY.append(
    Metric(
        SHARES_LATEST,
        "Shares outstanding (latest)",
        "Shares",
        "count",
        "Latest 10-K or 10-Q cover page",
        None,
        aggregation="none",
        visible=False,
    )
)

# Market values (market.py): from end-of-day closes (`vce prices`) and the stored 10-K figures above. Each fiscal
# year-end gets them at the close nearest before it, and the latest close gets them on the latest 10-K.
PRICE = "price"
MARKET: dict[str, tuple[str, str, str, str, bool | None]] = {
    # key: (label, unit, short, description, higher_is_better)
    "market_cap": ("Market capitalisation", "amount", "Market cap", "Share price x shares outstanding", None),
    "net_debt": (
        "Net debt",
        "amount",
        "Net debt",
        "Total debt (borrowings + finance leases) - cash and securities",
        None,
    ),
    "enterprise_value": (
        "Enterprise value",
        "amount",
        "EV",
        "Market cap + net debt + minority interests",
        None,
    ),
    "ev_revenue": ("EV / revenue", "multiple", "EV/Sales", "Enterprise value / revenue of the fiscal year", None),
    "ev_ebitda": (
        "EV / EBITDA",
        "multiple",
        "EV/EBITDA",
        "Enterprise value / (EBIT + D&A); positive EBITDA only",
        None,
    ),
    "ev_ebit": ("EV / EBIT", "multiple", "EV/EBIT", "Enterprise value / operating income; positive EBIT only", None),
    "pe": (
        "Price / earnings",
        "multiple",
        "P/E",
        "Market cap / net income to common shareholders; profitable years only",
        None,
    ),
    "pb": (
        "Price / book",
        "multiple",
        "P/B",
        "Market cap / book equity without preferred stock; positive equity only",
        None,
    ),
    "p_ffo": (
        "Price / FFO",
        "multiple",
        "P/FFO",
        "Property companies: market cap / funds from operations of the common shareholders; positive FFO only",
        None,
    ),
}
REGISTRY.append(
    Metric(PRICE, "Share price", "Price", "amount", "End-of-day close", None, aggregation="none", visible=False)
)
REGISTRY += [
    Metric(
        k,
        label,
        short,
        unit,
        desc,
        None,
        higher_is_better=hib,
        aggregation="median" if unit == "multiple" else "none",
        axis=(0.0, 40.0) if unit == "multiple" else None,
    )
    for k, (label, unit, short, desc, hib) in MARKET.items()
]

# The newest quarter against the year and the quarter before (quarters.latest), and share-price returns (closes.latest).
# Only the latest value is kept here; the series are in their own tables.
QUARTERLY: dict[str, tuple[str, str, str, str, tuple[float, float]]] = {
    # key: (label, short, unit, description, axis)
    "quarter_growth": (
        "Revenue growth, latest quarter",
        "Qtr growth",
        "ratio",
        "Revenue of the latest quarter / the same quarter a year earlier - 1",
        (-0.3, 1.0),
    ),
    "quarter_acceleration": (
        "Change in growth on the quarter before",
        "Growth chg.",
        "points",
        "Year-on-year revenue growth of the latest quarter less that of the quarter before",
        (-0.2, 0.2),
    ),
    "quarter_margin_change": (
        "Operating margin change on a year earlier",
        "Margin chg.",
        "points",
        "Operating margin of the latest quarter less that of the same quarter a year earlier",
        (-0.15, 0.15),
    ),
}
RETURNS: dict[str, tuple[str, str, str, str, tuple[float, float]]] = {
    "return_3m": (
        "Share price, 3 months",
        "3M",
        "ratio",
        "Share price change over three months, adjusted for splits and spin-offs, without dividends",
        (-0.4, 0.6),
    ),
    "return_12m": (
        "Share price, 12 months",
        "12M",
        "ratio",
        "Share price change over twelve months, adjusted for splits and spin-offs, without dividends",
        (-0.6, 1.2),
    ),
}
LATEST_ONLY = QUARTERLY.keys() | RETURNS.keys()  # metrics with no history in `observation`
REGISTRY += [
    Metric(k, label, short, unit, desc, None, higher_is_better=True, axis=axis)
    for k, (label, short, unit, desc, axis) in (QUARTERLY | RETURNS).items()
]

# Revenue by place from annual reports (exposure.py), for companies that break the region out.
REGIONS: dict[str, tuple[str, str, str]] = {
    # key: (label, short, what)
    "geo_us": ("Revenue from the United States", "US", "in the United States"),
    "geo_emea": ("Revenue from Europe, Middle East and Africa", "EMEA", "in Europe, the Middle East and Africa"),
    "geo_asia": ("Revenue from Asia-Pacific", "Asia", "in Asia-Pacific, China included"),
    "geo_china": ("Revenue from China", "China", "in China, with Hong Kong"),
}
REGISTRY += [
    Metric(
        k,
        label,
        short,
        "ratio",
        f"Share of the last fiscal year's revenue {what}, for companies whose annual report breaks it out",
        None,
        axis=(0, 1) if k == "geo_us" else (0, 0.6),
    )
    for k, (label, short, what) in REGIONS.items()
]

BY_KEY = {m.key: m for m in REGISTRY}


def sync_registry(con, extra: list[dict] | None = None) -> None:
    """Write the registry (plus manual metric definitions from chain files) into metric_def."""
    rows = [
        (
            m.key,
            m.label,
            m.short,
            m.unit,
            m.description,
            None if m.higher_is_better is None else int(m.higher_is_better),
            m.aggregation,
            int(m.visible),
            m.axis[0] if m.axis else None,
            m.axis[1] if m.axis else None,
            i,
            "registry",
        )
        for i, m in enumerate(REGISTRY)
    ]
    for j, d in enumerate(extra or []):
        axis = d.get("axis") or [None, None]
        hib = d.get("higher_is_better")
        rows.append(
            (
                d["key"],
                d["label"],
                d.get("short", d["label"]),
                d.get("unit", "ratio"),
                d.get("description", ""),
                None if hib is None else int(hib),
                d.get("aggregation", "none"),
                int(d.get("visible", True)),
                axis[0],
                axis[1],
                len(REGISTRY) + j,
                "manual",
            )
        )
    con.executemany(
        """INSERT INTO metric_def (key,label,short,unit,description,higher_is_better,aggregation,visible,axis_min,axis_max,
           ord,source) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(key) DO UPDATE SET label=excluded.label, short=excluded.short, unit=excluded.unit,
           description=excluded.description, higher_is_better=excluded.higher_is_better,
           aggregation=excluded.aggregation, visible=excluded.visible, axis_min=excluded.axis_min,
           axis_max=excluded.axis_max, ord=excluded.ord, source=excluded.source""",
        rows,
    )
    con.commit()


def is_financial(sic: int | str | None) -> bool:
    """Banks, insurers, brokers and REITs (SIC 6000-6799): pre-tax income + interest expense is no EBIT for them."""
    try:
        return 6000 <= int(sic or 0) <= 6799
    except ValueError:
        return False


def normalize(items: Items, *, financial: bool = False) -> Items:
    """Derive the operating income (EBIT) and gross profit a filer doesn't report (`finkit.xbrl.derive_items`; no
    derived EBIT for financials)."""
    return xbrl.derive_items(items, operating_income=not financial)


SEC, SEC_LTM = "sec", "sec-ltm"  # observation sources: 10-K fiscal years, and the last twelve months from 10-Qs
SEC_QUARTER = "sec-quarter"  # the latest fiscal quarter (quarters.py)


def _calculated(items: Items, sic: int | str | None, without: Iterable[str]) -> list[Metric]:
    """The registry metrics to work out for a company: those that fit its business and aren't ruled out by hand."""
    return [m for m in REGISTRY if m.calc and m.key not in without and sectors.applies(m.key, sic, items)]


def compute_at(
    items: Items, end: date, *, sic: int | str | None = None, without: Iterable[str] = ()
) -> dict[str, dict[date, Result]]:
    """Every registry metric with a calculator at one period end (the LTM end; `items` hold its year-earlier LTM)."""
    items = normalize(items, financial=is_financial(sic))
    out: dict[str, dict[date, Result]] = {}
    for m in _calculated(items, sic, without):
        if (r := m.calc(items, end)) is not None:
            out[m.key] = {end: r}
    return out


def compute(
    items: Items, years: int = 5, *, sic: int | str | None = None, without: Iterable[str] = ()
) -> dict[str, dict[date, Result]]:
    """Every registry metric with a calculator, for the last `years` revenue year-ends.

    A pre-revenue company (no revenue in any year) is dated by its net income year-ends instead."""
    items = normalize(items, financial=is_financial(sic))
    ends = sorted(items.get("revenue") or items.get("net_income") or {})[-years:]
    out: dict[str, dict[date, Result]] = {}
    for m in _calculated(items, sic, without):
        vals = {e: r for e in ends if (r := m.calc(items, e)) is not None}
        if vals:
            out[m.key] = vals
    return out


def sector_base(
    items: Items, ends: Iterable[date], *, sic: int | str | None = None, without: Iterable[str] = ()
) -> dict[str, dict[date, Result]]:
    """The equity and FFO figures a valuation starts from (`sectors.BASE`), at each of `ends`."""
    out: dict[str, dict[date, Result]] = {}
    for key, figure in sectors.BASE.items():
        if sectors.applies(key, sic, items) and not (key.startswith("ffo") and "ffo_margin" in without):
            calc = sector(figure, amount=True)
            if vals := {e: r for e in ends if (r := calc(items, e)) is not None}:
                out[key] = vals
    return out
