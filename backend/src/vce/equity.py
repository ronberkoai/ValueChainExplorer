"""The equity model: what the shares of a bank, an insurer or a landlord are worth from their return on equity.

A cash-flow DCF values the firm first and takes off its debt. That says little about a bank or an insurer, whose deposits
and claims are its raw material, and about a landlord, whose depreciation is mostly not a cost. For these the model values
the equity directly (Damodaran's excess return model for financial firms):

    value = equity today + present value of (return on equity - cost of equity) x opening equity, year by year

- "equity": common book equity and net income to common shareholders, for banks, insurers, lenders and mortgage REITs.
- "ffo": funds from operations on common equity before depreciation of the buildings, for property companies.

Growth and returns follow the DCF's shape: years 1-5, then a slide to maturity in year 10. After that the return equals the
cost of equity unless `terminal_roe` says otherwise, so growth beyond adds nothing. What isn't kept to grow is paid out.

Pure: no database. The logic belongs in finkit with the DCF and can move there. `web/src/engine.ts` is its copy in the
browser (`tests/engine_cases.py` makes the parity cases). Money in millions, rates as decimals.
"""

from __future__ import annotations

from dataclasses import dataclass, fields, replace
from typing import Any

import numpy as np
import pandas as pd
from finkit import damodaran
from finkit import montecarlo as mc
from finkit import valuation as fv

EQUITY, FFO, FCFF = "equity", "ffo", "fcff"  # the methods; FCFF is finkit's DCF
YEARS, HIGH = 10, 5
_T = np.arange(1, YEARS + 1)
MILLION = 1e6
LINKED = ("terminal_growth", "terminal_roe", "cost_of_equity", "terminal_cost_of_equity")
HISTORY = 5  # years the long-run return is taken from

# columns of `valuation.load_table`: (income, equity), and what to use before a company is loaded with the first two
COLUMNS = {
    EQUITY: (("common_income", "common_equity"), ("net_income", "book_equity")),
    FFO: (("ffo_common", "property_equity"),),
}
WORDS = {
    EQUITY: ("net income to common shareholders", "common equity", "return on equity"),
    FFO: ("funds from operations (FFO)", "common equity before property depreciation", "FFO return on equity"),
}


@dataclass
class EquityInputs:
    """Scalars, or arrays of one length for a simulation."""

    book: Any
    base_roe: Any
    growth_y1: Any
    growth_y2_5: Any
    terminal_growth: Any
    target_roe: Any
    roe_convergence_year: Any
    cost_of_equity: Any
    terminal_cost_of_equity: Any
    shares: Any
    terminal_roe: Any = None  # None: equal to the terminal cost of equity


@dataclass
class EquityResult:
    """Arrays of shape (n,) for totals and (n, 10) for yearly paths."""

    value_per_share: np.ndarray
    equity_value: np.ndarray
    pv_excess: np.ndarray
    pv_terminal: np.ndarray
    valid: np.ndarray
    growth: np.ndarray
    opening: np.ndarray
    roe: np.ndarray
    income: np.ndarray
    paid_out: np.ndarray
    cost: np.ndarray
    excess: np.ndarray
    discount_factor: np.ndarray


def _slide(start: np.ndarray, end: np.ndarray) -> np.ndarray:
    """Years 1-5 at `start`, years 6-10 moving evenly to `end`."""
    step = np.clip(_T - HIGH, 0, None) / (YEARS - HIGH)
    return start[:, None] + (end - start)[:, None] * step[None, :]


def run_equity(inp: EquityInputs) -> EquityResult:
    raw = {f.name: getattr(inp, f.name) for f in fields(inp)}
    if raw["terminal_roe"] is None:
        raw["terminal_roe"] = raw["terminal_cost_of_equity"]
    n = max(int(np.size(v)) for v in raw.values())
    a = {k: np.broadcast_to(np.asarray(v, dtype=float).reshape(-1), (n,)) for k, v in raw.items()}
    g, conv = a["terminal_growth"], a["roe_convergence_year"]

    growth = _slide(a["growth_y2_5"], g)
    growth[:, 0] = a["growth_y1"]
    closing = a["book"][:, None] * np.cumprod(1 + growth, axis=1)
    opening = np.concatenate([a["book"][:, None], closing[:, :-1]], axis=1)

    # to the target by the convergence year, and from year 6 on to the terminal return
    with np.errstate(divide="ignore", invalid="ignore"):
        left = np.clip((conv[:, None] - _T[None, :]) / conv[:, None], 0, None)
    roe = a["target_roe"][:, None] - (a["target_roe"] - a["base_roe"])[:, None] * left
    late = np.clip(_T - HIGH, 0, None) / (YEARS - HIGH)
    roe = roe + (a["terminal_roe"][:, None] - roe) * late[None, :]

    cost = _slide(a["cost_of_equity"], a["terminal_cost_of_equity"])
    discount = np.cumprod(1 / (1 + cost), axis=1)
    income = roe * opening
    excess = (roe - cost) * opening
    pv_excess = (excess * discount).sum(axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        terminal = (a["terminal_roe"] - a["terminal_cost_of_equity"]) * closing[:, -1]
        terminal = terminal / (a["terminal_cost_of_equity"] - g)
        pv_terminal = terminal * discount[:, -1]
        value = a["book"] + pv_excess + pv_terminal
        per_share = value / a["shares"]
    valid = (a["terminal_cost_of_equity"] > g) & (a["book"] > 0) & (a["shares"] > 0) & (conv > 0)
    valid &= (cost > -1).all(axis=1) & np.isfinite(per_share)
    blank = lambda x: np.where(valid, x, np.nan)  # noqa: E731
    return EquityResult(
        value_per_share=blank(per_share),
        equity_value=blank(value),
        pv_excess=blank(pv_excess),
        pv_terminal=blank(pv_terminal),
        valid=valid,
        growth=growth,
        opening=opening,
        roe=roe,
        income=income,
        paid_out=income - (closing - opening),
        cost=cost,
        excess=excess,
        discount_factor=discount,
    )


# --------------------------------------------------------------------------- which model fits


def _lends_or_insures(sic: int | None) -> bool:
    """Banks, lenders and insurers by SIC code; not payment firms, exchanges, fund managers or brokers."""
    s = sic or 0
    return 6000 <= s < 6099 or 6100 <= s < 6199 or (6300 <= s < 6400 and s != 6324)


def figures(table: pd.DataFrame, method: str) -> pd.DataFrame:
    """The method's income, equity and return on equity by period (oldest first), on the average of opening and closing
    equity where there is an opening one. Empty when the filings don't give them."""
    for income, equity in COLUMNS[method]:
        if income in table and equity in table:
            out = table[[income, equity]].dropna().set_axis(["income", "equity"], axis=1)
            if len(out):
                before = out["equity"].shift().where(lambda s: s > 0)
                out["roe"] = out["income"] / out["equity"].add(before).div(2).fillna(out["equity"])
                out.attrs["filed"] = income in ("common_income", "ffo_common")
                return out
    return pd.DataFrame(columns=["income", "equity", "roe"])


def method(table: pd.DataFrame, industry: str, sic: int | None) -> str:
    """The model that suits a company. `industry` is the one suggested for it, not one chosen on the page."""
    latest = table.index[-1]
    recent = lambda f: len(f) and (latest - f.index[-1]).days <= 370  # noqa: E731
    if recent(figures(table, FFO)):
        return FFO
    operating = pd.notna(table["operating_income"].iloc[-1])
    if industry in damodaran.FINANCIAL_INDUSTRIES:
        # an exchange or a fund manager earns fees on little capital: with an operating income a DCF tells more
        return EQUITY if _lends_or_insures(sic) or not operating else FCFF
    if industry == "R.E.I.T." and not operating and recent(figures(table, EQUITY)):
        return EQUITY  # a mortgage REIT
    return FCFF


# --------------------------------------------------------------------------- inputs


def defaults(
    table: pd.DataFrame,
    kind: str,
    shares: float,
    ticker: str,
    industry: str,
    row: pd.Series,
    market: damodaran.MarketData,
    label: Any,
    ltm: bool,
) -> dict[str, fv.Default]:
    """Every input with its default and source. `label` names a period end; `ltm`: the last row is twelve months to a
    10-Q, which overlaps the year before it."""
    f = figures(table, kind)
    income_words, equity_words, return_words = WORDS[kind]
    if not f.attrs.get("filed"):
        income_words, equity_words = "net income", "book equity"
    last = label(f.index[-1])
    src = f"{ticker} {last}"
    dam = f"Damodaran, {industry}, {fv.dataset_label(market)}"
    mkt = f"Damodaran, {market.as_of}"

    own = f["roe"]
    if ltm and f.index[-1] == table.index[-1] and len(own) > 1:
        own = own.drop(own.index[-2])
    own = own.iloc[-HISTORY:]
    span = label(own.index[0]) if len(own) == 1 else f"{label(own.index[0])}-{label(own.index[-1])}"
    target, target_src = float(own.median()), f"{ticker} median {span}"
    beta = row.get("levered_beta")
    levered = beta is not None and np.isfinite(beta)
    beta = float(beta) if levered else float(row["unlevered_beta"])
    if target <= 0:  # losses don't last forever: it ends them, or stops writing business
        today, target_src = float(own.iloc[-1]), f"{target_src} is a loss, so "
        target = today if today > 0 else market.risk_free + beta * market.erp
        target_src += f"the return of {last}" if today > 0 else "the cost of equity: worth its equity, no more or less"

    years = (f.index[-1] - f.index[0]).days / 365.25
    first, now = f["equity"].iloc[0], f["equity"].iloc[-1]
    if years > 0.9 and first > 0 and now > 0:
        past = (now / first) ** (1 / years) - 1
        growth_src = f"{equity_words.capitalize()} grew {past:.1%} a year, {label(f.index[0])}-{last}"
    else:
        past, growth_src = market.risk_free, "No earlier year; set to the risk-free rate"
    cap = min(fv.GROWTH_CAP, max(target, fv.GROWTH_FLOOR))  # faster needs new shares, whose buyers want their part
    growth = min(max(past, fv.GROWTH_FLOOR), cap)
    if growth != past:
        growth_src += f"; limited to {fv.GROWTH_FLOOR:.0%}-{cap:.1%}, what the long-run return can pay for"

    out = [
        ("book", f"{equity_words.capitalize()} today", now / MILLION, src, "usd_m", "Base year"),
        (
            "base_roe",
            f"{return_words.capitalize()} today" if kind == EQUITY else "FFO return on equity today",
            float(f["roe"].iloc[-1]),
            f"{src}: {income_words} / average {equity_words}",
            "pct",
            "Base year",
        ),
        ("shares", "Shares outstanding", shares / MILLION, "Latest 10-K or 10-Q cover page", "shares_m", "Base year"),
        ("growth_y1", "Equity growth, year 1", growth, growth_src, "pct", "Growth"),
        ("growth_y2_5", "Equity growth, years 2-5", growth, "Same as year 1", "pct", "Growth"),
        (
            "terminal_growth",
            "Terminal growth",
            None,
            "Risk-free rate (growth can't exceed the economy's)",
            "pct",
            "Growth",
        ),
        (
            "target_roe",
            f"Long-run {return_words}" if kind == EQUITY else "Long-run FFO return on equity",
            target,
            target_src,
            "pct",
            "Returns",
        ),
        ("roe_convergence_year", "Year the return reaches it", 5, "As in the cash-flow model", "year", "Returns"),
        (
            "terminal_roe",
            "Return on equity after year 10",
            None,
            "Equal to the terminal cost of equity (no excess returns forever)",
            "pct",
            "Returns",
        ),
        (
            "risk_free",
            "Risk-free rate",
            market.risk_free,
            f"{mkt}: 10-year T-bond {market.risk_free:.2%}",
            "pct",
            "Cost of equity",
        ),
        ("erp", "Equity risk premium", market.erp, f"{mkt}: implied ERP {market.erp:.2%}", "pct", "Cost of equity"),
        (
            "beta",
            "Beta",
            beta,
            f"{dam}: {beta:.2f}" + (", with the industry's debt in it" if levered else " (unlevered)"),
            "x",
            "Cost of equity",
        ),
        ("cost_of_equity", "Cost of equity, years 1-5", None, "Risk-free rate + beta x ERP", "pct", "Cost of equity"),
        (
            "terminal_cost_of_equity",
            "Terminal cost of equity",
            None,
            "Risk-free rate + ERP (a mature firm with beta 1, Damodaran's default)",
            "pct",
            "Cost of equity",
        ),
    ]
    return {k: fv.Default(k, name, None if v is None else float(v), s, u, g) for k, name, v, s, u, g in out}


def resolve(values: dict[str, float | None]) -> dict[str, float | None]:
    """Fill the linked inputs that are left empty."""
    v = dict(values)
    if v.get("terminal_growth") is None:
        v["terminal_growth"] = v["risk_free"]
    if v.get("cost_of_equity") is None:
        v["cost_of_equity"] = v["risk_free"] + v["beta"] * v["erp"]
    if v.get("terminal_cost_of_equity") is None:
        v["terminal_cost_of_equity"] = v["risk_free"] + v["erp"]
    v.setdefault("terminal_roe", None)
    return v


def to_inputs(v: dict[str, Any]) -> EquityInputs:
    return EquityInputs(**{f.name: v.get(f.name) for f in fields(EquityInputs)})


# --------------------------------------------------------------------------- sensitivity and Monte Carlo

COST_SHIFTS = (-0.01, -0.005, 0.0, 0.005, 0.01)
ROE_SHIFTS = (-0.04, -0.02, 0.0, 0.02, 0.04)


def sensitivity(inp: EquityInputs) -> dict[str, list]:
    """Value per share as the cost of equity (both rates) and the long-run return shift."""
    dc, dr = (x.ravel() for x in np.meshgrid(COST_SHIFTS, ROE_SHIFTS, indexing="ij"))
    grid = replace(
        inp,
        cost_of_equity=inp.cost_of_equity + dc,
        terminal_cost_of_equity=inp.terminal_cost_of_equity + dc,
        target_roe=inp.target_roe + dr,
    )
    return {
        "cost": [inp.cost_of_equity + s for s in COST_SHIFTS],
        "roe": [inp.target_roe + s for s in ROE_SHIFTS],
        "values": run_equity(grid).value_per_share.reshape(len(COST_SHIFTS), len(ROE_SHIFTS)).tolist(),
    }


# {input: (range draws are clipped to, typical spread)}
VARIABLES: dict[str, tuple[tuple[float, float], float]] = {
    "growth_y1": ((-0.9, 3.0), 0.03),
    "growth_y2_5": ((-0.9, 3.0), 0.03),
    "terminal_growth": ((-0.05, 0.10), 0.005),
    "target_roe": ((-1.0, 2.0), 0.03),
    "roe_convergence_year": ((1.0, 10.0), 2.0),
    "cost_of_equity": ((0.01, 0.40), 0.0075),
    "terminal_cost_of_equity": ((0.01, 0.40), 0.0075),
}
DEFAULT_KINDS = {"growth_y2_5": "Triangular", "target_roe": "Normal", "cost_of_equity": "Normal"}


def default_specs(base: dict[str, Any]) -> dict[str, mc.Spec]:
    out = {}
    for k, (_, d) in VARIABLES.items():
        b, kind = float(base[k]), DEFAULT_KINDS.get(k, "Fixed")
        out[k] = mc.Spec(kind, {"Normal": (b, d), "Triangular": (b - d, b, b + d)}.get(kind, (b,)))
    return out


def simulate(inp: EquityInputs, specs: dict[str, mc.Spec], n: int, seed: int) -> mc.Simulation:
    rng = np.random.default_rng(seed)
    draws = {k: np.clip(mc.sample(specs[k], n, rng), *VARIABLES[k][0]) for k in VARIABLES if k in specs}
    res = run_equity(replace(inp, **draws))
    wide = lambda x: np.broadcast_to(x, (n,)).copy()  # noqa: E731
    return mc.Simulation(pd.DataFrame(draws), wide(res.value_per_share), wide(res.valid))


def tornado(inp: EquityInputs, specs: dict[str, mc.Spec], low: float = 0.1, high: float = 0.9) -> list[dict[str, Any]]:
    """Each uncertain input at its low and high quantile, the others at the base case; largest swing first."""
    base = replace(inp, **{k: s.params[0] for k, s in specs.items() if s.is_fixed})
    rows = []
    for k in VARIABLES:
        if k not in specs or specs[k].is_fixed:
            continue
        ends = np.array([np.clip(mc.quantile(specs[k], q), *VARIABLES[k][0]) for q in (low, high)])
        lo, hi = run_equity(replace(base, **{k: ends})).value_per_share
        row = {"input": k, "low_input": float(ends[0]), "high_input": float(ends[1])}
        rows.append({**row, "low_value": float(lo), "high_value": float(hi)})
    return sorted(rows, key=lambda r: -abs(r["high_value"] - r["low_value"]))
