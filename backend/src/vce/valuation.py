"""Company valuation: quickval's Damodaran-style FCFF DCF and Monte Carlo, through finkit.

The logic is finkit's (`finkit.valuation`, `finkit.dcf`, `finkit.montecarlo`, moved there from quickval), so a
company valued here gets the same defaults and the same value as in quickval. This module only:

- stores each company's base-year financials at ingest, as hidden `fin_*` observations (quickval's annual table,
  from finkit's `xbrl.annual_table`), so a valuation needs no EDGAR call and works from a snapshot;
- loads Damodaran's datasets from a folder (`vce damodaran` downloads them);
- runs one valuation for a request (overrides, price, Monte Carlo settings) and returns plain JSON.

Units follow quickval: money in millions of the reporting currency, shares in millions, rates as decimals.
"""

from __future__ import annotations

import json
import math
import sqlite3
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from finkit import damodaran, dcf, xbrl
from finkit import montecarlo as mc
from finkit import valuation as fv

from . import metrics

BASE_FIELDS = metrics.FINANCIALS
PREFIX = metrics.FIN_PREFIX
SHARES_LATEST = metrics.SHARES_LATEST
SEC, SEC_LTM = metrics.SEC, metrics.SEC_LTM
MILLION = 1e6
MAX_RUNS = 50_000


class Unavailable(Exception):
    """A valuation can't run: no filed financials for the company, or no Damodaran data."""


# --------------------------------------------------------------------------- ingest


# Source notes for values finkit derives because the filer reports none (shown as the Financials tab's tooltips)
DERIVED_NOTES = {
    xbrl.DERIVED_EBIT: "Not reported: derived as pre-tax income + interest expense (see the operating margin's sources)",
    xbrl.DERIVED_GROSS_PROFIT: "Not reported: derived as revenue - cost of revenue",
}


def base_rows(
    facts: dict, years: int = 5, *, financial: bool = False
) -> tuple[dict[str, dict[str, tuple[float, str | None]]], float | None, str | None]:
    """({column: {period_end: (value, concept)}} for BASE_FIELDS, latest share count, LTM period end or None).

    The rows are the last `years` fiscal years plus, when a 10-Q is newer than the latest 10-K, the last twelve months.
    Operating income a filer doesn't report is derived (`xbrl.derive_items`), except for financials.
    """
    table, sources = xbrl.annual_table(facts, years=years, ltm=True, derive=not financial)
    out: dict[str, dict[str, tuple[float, str | None]]] = {}
    ltm_end = next((e.isoformat() for e, src in sources.items() if src.get("period") == xbrl.LTM), None)
    for end, row in table.items():
        for col in BASE_FIELDS:
            v = row.get(col)
            if v is not None:
                concept = sources.get(end, {}).get(col)
                out.setdefault(col, {})[end.isoformat()] = (float(v), DERIVED_NOTES.get(concept, concept))
    shares = xbrl.latest_shares(facts)
    return out, float(shares) if shares is not None else None, ltm_end


def store_base(
    con: sqlite3.Connection,
    ticker: str,
    facts: dict,
    years: int = 5,
    unit: str | None = None,
    *,
    financial: bool = False,
) -> int:
    """Write the valuation's base-year financials for one company (after `ingest.store_company`).

    The last-twelve-months row, if any, is stored with source 'sec-ltm'."""
    rows, shares, ltm_end = base_rows(facts, years, financial=financial)
    con.execute(
        "DELETE FROM observation WHERE entity_type='company' AND entity_id=? AND metric_key LIKE 'fin\\_%' ESCAPE '\\'",
        (ticker,),
    )
    n = 0
    for col, by_end in rows.items():
        u = unit if BASE_FIELDS[col][1] == "amount" else None
        for end, (val, concept) in by_end.items():
            con.execute(
                """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit,
                   source, detail) VALUES ('company',?,?,?,?,?,?,?)""",
                (ticker, PREFIX + col, end, val, u, SEC_LTM if end == ltm_end else SEC, concept),
            )
            n += 1
    if shares is not None and rows.get("revenue"):
        last = max(rows["revenue"])
        con.execute(
            """INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, source, detail)
               VALUES ('company',?,?,?,?,'sec','dei:EntityCommonStockSharesOutstanding, latest filing')""",
            (ticker, SHARES_LATEST, last, shares),
        )
        n += 1
    con.commit()
    return n


def ltm_label(end) -> str:
    """'LTM Q3'26': the twelve months to a 10-Q period end (see queries.ltm_label)."""
    from .queries import ltm_label as label

    return label(pd.Timestamp(end).date())


def ltm_end(con: sqlite3.Connection, ticker: str) -> date | None:
    """The period end of a company's last-twelve-months base row, if it has one."""
    r = con.execute(
        "SELECT period_end FROM observation WHERE entity_type='company' AND entity_id=? AND metric_key=? AND source=?",
        (ticker, PREFIX + "revenue", SEC_LTM),
    ).fetchone()
    return date.fromisoformat(r[0]) if r else None


def load_table(con: sqlite3.Connection, ticker: str) -> tuple[pd.DataFrame, float | None, str | None]:
    """(annual table in reporting currency units, latest share count, currency) from stored observations."""
    rows = con.execute(
        """SELECT metric_key, period_end, value, unit FROM observation
           WHERE entity_type='company' AND entity_id=? AND source IN ('sec','sec-ltm') AND metric_key LIKE 'fin\\_%' ESCAPE '\\'""",
        (ticker,),
    ).fetchall()
    data: dict[str, dict[str, float]] = {}
    shares, currency = None, None
    for r in rows:
        if r["metric_key"] == SHARES_LATEST:
            shares = r["value"]
            continue
        data.setdefault(r["period_end"], {})[r["metric_key"][len(PREFIX) :]] = r["value"]
        if r["metric_key"] == PREFIX + "revenue" and r["unit"]:
            currency = r["unit"]
    if not data:
        return pd.DataFrame(), shares, currency
    df = pd.DataFrame.from_dict(data, orient="index").reindex(columns=list(BASE_FIELDS))
    df.index = pd.to_datetime(df.index)
    return df.sort_index().astype(float), shares, currency


# --------------------------------------------------------------------------- Damodaran data


@dataclass
class Market:
    """Damodaran's industry table, market data and ratings table, as finkit.damodaran loads them."""

    industries: pd.DataFrame
    market: damodaran.MarketData
    ratings: pd.DataFrame
    vintage: str | None = None


@dataclass
class MarketCache:
    """Loads a Damodaran folder once, and again when its files change."""

    folder: Path
    _stamp: float | None = None
    _market: Market | None = field(default=None, repr=False)

    def get(self) -> Market:
        missing = damodaran.missing_files(self.folder)
        if missing:
            raise Unavailable(
                "Damodaran's datasets are not downloaded yet (missing " + ", ".join(missing) + "). Run: vce damodaran"
            )
        stamp = max((self.folder / n).stat().st_mtime for n in damodaran.FILES)
        if self._market is None or stamp != self._stamp:
            vintage = damodaran.data_vintage(self.folder)
            self._market = Market(
                damodaran.load_industries(self.folder),
                damodaran.load_market(self.folder),
                damodaran.load_ratings(self.folder),
                vintage.isoformat() if vintage else None,
            )
            self._stamp = stamp
        return self._market


# --------------------------------------------------------------------------- one valuation


@dataclass
class Request:
    price: float | None = None
    industry: str | None = None
    include_operating_leases: bool = False
    overrides: dict[str, float | None] = field(default_factory=dict)
    monte_carlo: bool = False
    runs: int = 10_000
    seed: int = 42
    specs: dict[str, dict[str, Any]] = field(default_factory=dict)  # {key: {"kind":..., "params":[...]}}


def _num(x: Any) -> float | None:
    if x is None:
        return None
    x = float(x)
    return x if math.isfinite(x) else None


def _arr(a: np.ndarray, i: int = 0) -> list[float | None]:
    return [_num(v) for v in np.asarray(a)[i]]


def _histogram(values: np.ndarray, bins: int = 30) -> dict[str, list]:
    if not len(values):
        return {"edges": [], "counts": []}
    lo, hi = np.percentile(values, [0.5, 99.5])
    if hi <= lo:
        hi = lo + 1.0
    counts, edges = np.histogram(np.clip(values, lo, hi), bins=bins, range=(lo, hi))
    return {"edges": [float(e) for e in edges], "counts": [int(c) for c in counts]}


def suggested_industry(con: sqlite3.Connection, ticker: str, sic: int | None) -> tuple[str, str]:
    """The Damodaran industry to start from, and where it came from.

    A segment's `damodaran` attribute in the chain YAML wins over the SIC code, because some SIC codes are shared
    (2080 "Beverages" holds both Coca-Cola and Constellation Brands). With several, the largest revenue share wins.
    """
    hit = con.execute(
        "SELECT a.value, l.name FROM membership m JOIN attribute a ON a.entity_type = 'link' "
        "AND a.entity_id = m.link_id AND a.key = 'damodaran' JOIN link l ON l.id = m.link_id "
        "WHERE m.ticker = ? ORDER BY m.share DESC, l.id LIMIT 1",
        (ticker,),
    ).fetchone()
    if hit:
        return json.loads(hit[0]), f"segment {hit[1]}"
    return damodaran.industry_for_sic(sic), "SIC code"


BOOK_NOTE = "No price typed: debt-to-equity uses book equity. Type a price for market weights."
INVALID_NOTE = "No valid value: check that terminal cost of capital stays above terminal growth."


def fixed_notes(industry: str, currency: str | None) -> list[str]:
    """Notes that depend on the company and industry only, not on the request."""
    notes = []
    if industry in damodaran.FINANCIAL_INDUSTRIES:
        notes.append(
            f"{industry} is a financial industry: for banks and insurers debt is raw material, not financing, so an "
            "FCFF DCF does not fit. Treat the result with great caution."
        )
    if currency and currency != "USD":
        notes.append(
            f"Figures are in {currency} as filed, so the value is {currency} per ordinary share. "
            "An ADR can represent several shares: convert before comparing with a US price."
        )
    return notes


# The keys of `run`'s answer that `base` keeps: everything the browser engine (web/src/engine.ts) needs to rebuild
# the full answer for any price, overrides and Monte Carlo settings, at the default industry.
BASE_KEYS = ("ticker", "name", "currency", "base_year", "industry", "suggested_industry", "suggested_from", "damodaran")


def base(con: sqlite3.Connection, ticker: str, market: Market) -> dict[str, Any]:
    """A compact valuation for static snapshots: default inputs with their sources, book equity, history and the
    request-independent notes. The browser runs the DCF, sensitivity and Monte Carlo from it (web/src/engine.ts),
    so a snapshot needs no server. Changing the industry still needs the server."""
    out = run(con, ticker, market, Request(monte_carlo=False))
    leases = run(con, ticker, market, Request(monte_carlo=False, include_operating_leases=True))
    debt = next(i for i in leases["inputs"] if i["key"] == "debt")
    table, _, currency = load_table(con, out["ticker"])
    return {
        **{k: out[k] for k in BASE_KEYS},
        "inputs": [
            {k: i[k] for k in ("key", "label", "group", "unit", "source", "default", "linked")} for i in out["inputs"]
        ],
        "lease_debt": {"default": debt["default"], "source": debt["source"]},
        "book_equity_m": float(table[table["revenue"].notna()]["book_equity"].iloc[-1]) / MILLION,  # as `run`
        "history": out["history"],
        "notes": fixed_notes(out["industry"], currency),
    }


def run(con: sqlite3.Connection, ticker: str, market: Market, req: Request) -> dict[str, Any]:
    """Value one company: quickval's defaults, the user's overrides, the DCF, sensitivity and Monte Carlo."""
    row = con.execute("SELECT ticker, name, sic FROM company WHERE ticker = ?", (ticker.upper(),)).fetchone()
    if not row:
        raise LookupError(ticker)
    t = row["ticker"]
    table, shares, currency = load_table(con, t)
    if table.empty or table["revenue"].isna().all():
        raise Unavailable(f"No filed financials for {t} yet: run `vce ingest {t}` (sample values are not valued).")
    table = table[table["revenue"].notna()]
    for col in ("operating_income", "cash_and_securities", "total_debt", "book_equity"):
        if pd.isna(table[col].iloc[-1]):
            raise Unavailable(f"{t}'s latest 10-K has no {BASE_FIELDS[col][0].lower()} figure, so it can't be valued.")

    suggested, suggested_from = suggested_industry(con, t, row["sic"])
    industry = req.industry or suggested
    if industry not in market.industries.index:
        if req.industry:
            raise ValueError(f"Unknown Damodaran industry '{req.industry}'")
        industry = damodaran.MARKET_ROW
    is_ltm = ltm_end(con, t) == table.index[-1].date()
    defaults = fv.company_defaults(
        table,
        shares,
        t,
        industry,
        market.industries.loc[industry],
        market.market,
        market.ratings,
        include_operating_leases=req.include_operating_leases,
        ltm=is_ltm,
    )
    unknown = set(req.overrides) - set(defaults)
    if unknown:
        raise ValueError("Unknown inputs: " + ", ".join(sorted(unknown)))
    values = {k: d.value for k, d in defaults.items()}
    values.update({k: _num(v) for k, v in req.overrides.items()})
    for k, v in values.items():
        if v is None and k not in fv.LINKED:
            raise ValueError(f"'{k}' needs a number")
    price = req.price if req.price and req.price > 0 else None
    book_equity_m = float(table["book_equity"].iloc[-1]) / MILLION
    auto, _ = fv.resolve({**values, **dict.fromkeys(fv.LINKED)}, price, book_equity_m)
    auto["terminal_roic"] = auto["terminal_wacc"]
    resolved, coc = fv.resolve(values, price, book_equity_m)
    inp = fv.to_dcf_inputs(resolved)
    res = dcf.run_dcf(inp)
    valid = bool(res.valid[0])
    vps = _num(res.value_per_share[0]) if valid else None

    notes = fixed_notes(industry, currency)
    if coc.equity_basis == "book":
        notes.append(BOOK_NOTE)
    if not valid:
        notes.append(INVALID_NOTE)

    years = [d.year for d in table.index]
    labels = [ltm_label(d) if is_ltm and i == len(table) - 1 else fv.fiscal_label(d) for i, d in enumerate(table.index)]
    out: dict[str, Any] = {
        "ticker": t,
        "name": row["name"],
        "currency": currency or "USD",
        "base_year": labels[-1],
        "industry": industry,
        "suggested_industry": suggested,
        "suggested_from": suggested_from,
        "industries": sorted(market.industries.index),
        "damodaran": {
            "as_of": market.market.as_of,
            "dataset": fv.dataset_label(market.market),
            "downloaded": market.vintage,
        },
        "price": price,
        "include_operating_leases": req.include_operating_leases,
        "inputs": [
            {
                "key": d.key,
                "label": d.label,
                "group": d.group,
                "unit": d.unit,
                "source": d.source,
                "default": _num(d.value) if d.key not in fv.LINKED else _num(auto[d.key]),
                "value": _num(resolved.get(d.key))
                if d.key != "terminal_roic"
                else _num(inp.terminal_roic or inp.terminal_wacc),
                "linked": d.key in fv.LINKED,
                "overridden": d.key in req.overrides and req.overrides[d.key] is not None,
            }
            for d in defaults.values()
        ],
        "cost_of_capital": {k: _num(v) if not isinstance(v, str) else v for k, v in vars(coc).items()},
        "result": {
            "valid": valid,
            "value_per_share": vps,
            "equity_value": _num(res.equity_value[0]),
            "value_of_operations": _num(res.value_of_operations[0]),
            "pv_fcff": _num(res.pv_fcff[0]),
            "pv_terminal": _num(res.pv_terminal[0]),
            "terminal_value": _num(res.terminal_value[0]),
            "cash": resolved["cash"],
            "debt": resolved["debt"],
            "minority_interests": resolved["minority_interests"],
            "non_operating_assets": resolved["non_operating_assets"],
            "options_value": resolved["options_value"],
            "shares": resolved["shares"],
            "upside": _num(vps / price - 1) if vps is not None and price else None,
        },
        "projection": {
            "years": list(range(1, dcf.YEARS + 1)),
            **{
                k: _arr(getattr(res, k))
                for k in ("growth", "revenue", "margin", "ebit", "tax_rate", "nopat", "reinvestment", "fcff", "wacc")
            },
            "pv_fcff": _arr(res.fcff * res.discount_factor),
        },
        "history": {
            "years": years,
            "labels": labels,
            "revenue": [_num(v / MILLION) for v in table["revenue"]],
            "operating_margin": [_num(v) for v in table["operating_margin"]],
            "fcff": [_num(v) for v in fv.historical_fcff(table)],
        },
        "sensitivity": None,
        "monte_carlo": None,
        "notes": notes,
    }
    if valid:
        grid = fv.sensitivity_grid(inp)
        out["sensitivity"] = {
            "wacc": [float(x) for x in grid.index],
            "growth": [float(x) for x in grid.columns],
            "values": [[_num(v) for v in r] for r in grid.to_numpy()],
        }
    if req.monte_carlo and valid:
        out["monte_carlo"] = simulate(inp, resolved, req, price)
    return out


def simulate(inp: dcf.DCFInputs, resolved: dict, req: Request, price: float | None) -> dict[str, Any]:
    base = {k: resolved.get(k) for k in mc.VARIABLES}
    specs = mc.default_specs(base)
    for k, s in req.specs.items():
        if k not in mc.VARIABLES:
            raise ValueError(f"'{k}' can't be uncertain; choose from {', '.join(mc.VARIABLES)}")
        specs[k] = mc.Spec(s["kind"], tuple(float(p) for p in s["params"]))
    n = max(100, min(int(req.runs), MAX_RUNS))
    sim = mc.simulate(inp, specs, n=n, seed=req.seed)
    s = mc.summary(sim, price)
    torn = mc.tornado(inp, specs)
    return {
        "runs": s["runs"],
        "valid_share": s["valid_share"],
        "mean": _num(s["mean"]),
        "sd": _num(s["sd"]),
        "percentiles": {str(p): _num(v) for p, v in s["percentiles"].items()},
        "p_above_price": _num(s["p_above_price"]),
        "histogram": _histogram(sim.values),
        "specs": {k: {"kind": sp.kind, "params": list(sp.params)} for k, sp in specs.items()},
        "kinds": {k: list(v) for k, v in mc.PARAMS.items()},
        "tornado": [
            {
                k: (_num(r[k]) if k != "input" else r[k])
                for k in ("input", "low_input", "high_input", "low_value", "high_value")
            }
            for r in torn.to_dict("records")
        ],
    }
