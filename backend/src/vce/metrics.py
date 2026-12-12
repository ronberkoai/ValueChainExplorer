"""Metric registry: every data point the app knows, and how to compute it from XBRL annual items.

To add a data point: append a `Metric` here with a calculator (or `calc=None` for values entered by hand
or loaded from elsewhere), then run `vce ingest`. The UI lists whatever the registry marks visible.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import date
from decimal import Decimal

from finkit import xbrl

Items = dict[str, dict[date, xbrl.Fact]]

# Concepts finkit 0.1.0 does not list yet. Passed to xbrl.annual_items() next to finkit's own lists;
# candidates to move into finkit 0.2.0.
EXTRA_FLOWS: dict[str, list[str]] = {
    "gross_profit": ["us-gaap:GrossProfit", "ifrs-full:GrossProfit"],
    "cost_of_revenue": [
        "us-gaap:CostOfRevenue",
        "us-gaap:CostOfGoodsAndServicesSold",
        "us-gaap:CostOfGoodsSold",
        "ifrs-full:CostOfSales",
    ],
    "capex_alt": ["us-gaap:PaymentsToAcquireProductiveAssets"],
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
    rev = _get(items, "revenue", end)
    if not rev:
        return None
    if gp := _get(items, "gross_profit", end):
        return _ratio(gp.val, [gp], rev)
    if cost := _get(items, "cost_of_revenue", end):
        return _ratio(rev.val - cost.val, [cost], rev)
    return None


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


def compute(items: Items, years: int = 5) -> dict[str, dict[date, Result]]:
    """Every registry metric with a calculator, for the last `years` revenue year-ends."""
    ends = sorted(items.get("revenue", {}))[-years:]
    out: dict[str, dict[date, Result]] = {}
    for m in REGISTRY:
        if m.calc is None:
            continue
        vals = {e: r for e in ends if (r := m.calc(items, e)) is not None}
        if vals:
            out[m.key] = vals
    return out
