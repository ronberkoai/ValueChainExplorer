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
from dataclasses import dataclass, field, replace
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
from finkit import damodaran, dcf, xbrl
from finkit import montecarlo as mc
from finkit import valuation as fv

from . import equity, macro, metrics
from .corrections import Correction
from .filings import NOT_COMMON, Filed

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


SHARES_NOTE = (
    "Listed shares, all classes together, as they stood then (before later splits). Where the balance sheet doesn't "
    "give them: the year's average shares, or the latest count"
)


def base_rows(
    filed: Filed, years: int = 5, *, financial: bool = False, fix: Correction | None = None
) -> tuple[dict[str, dict[str, tuple[float, str | None]]], float | None, str | None]:
    """({column: {period_end: (value, concept)}} for BASE_FIELDS, latest share count, LTM period end or None).

    Shares are listed shares, what a US share price is the price of: ADSs for an ADR, all classes together.
    The rows are the last `years` fiscal years plus, when a 10-Q is newer than the latest 10-K, the last twelve months.
    Operating income a filer doesn't report is derived (`xbrl.derive_items`), except for financials.
    """
    flows = xbrl.FLOW_CONCEPTS | (fix.flows() if fix else {})
    table, sources = xbrl.annual_table(filed.facts, years=years, ltm=True, derive=not financial, flows=flows)
    out: dict[str, dict[str, tuple[float, str | None]]] = {}
    ltm_end = next((e.isoformat() for e, src in sources.items() if src.get("period") == xbrl.LTM), None)
    latest = filed.listed(filed.count.total) if filed.count else None
    for end, row in table.items():
        tagged = row.get("shares_outstanding")
        n = latest if end.isoformat() == ltm_end else filed.at(end)
        row["shares_outstanding"] = n
        if n is not None and (tagged is None or filed.listed(tagged) != n):
            sources.setdefault(end, {})["shares_outstanding"] = SHARES_NOTE
        for col in BASE_FIELDS:
            v = row.get(col)
            if v is not None:
                concept = sources.get(end, {}).get(col)
                out.setdefault(col, {})[end.isoformat()] = (float(v), DERIVED_NOTES.get(concept, concept))
    return out, float(latest) if latest is not None else None, ltm_end


def store_base(
    con: sqlite3.Connection,
    ticker: str,
    filed: Filed,
    years: int = 5,
    unit: str | None = None,
    *,
    financial: bool = False,
    fix: Correction | None = None,
    extra: dict[str, dict[date, metrics.Result]] | None = None,
) -> int:
    """Write the valuation's base-year financials for one company (after `ingest.store_company`).

    `extra` holds the equity and FFO figures (`metrics.sector_base`), kept for the periods the other figures have.
    The last-twelve-months row, if any, is stored with source 'sec-ltm'."""
    rows, _, ltm_end = base_rows(filed, years, financial=financial, fix=fix)
    dates = {end for by_end in rows.values() for end in by_end}
    for col, results in (extra or {}).items():
        kept = {e.isoformat(): r for e, r in results.items() if e.isoformat() in dates}
        rows[col] = {end: (float(r.value), "\n".join(f.quote() for f in r.facts)) for end, r in kept.items()}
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
    n += store_shares(con, ticker, filed, max(rows.get("revenue", {}), default=None))
    con.commit()
    return n


def store_shares(con: sqlite3.Connection, ticker: str, filed: Filed, period: str | None = None) -> int:
    """Write the latest listed share count, dated `period` (the latest figures) or else its own date."""
    con.execute(
        "DELETE FROM observation WHERE entity_type='company' AND entity_id=? AND metric_key=?", (ticker, SHARES_LATEST)
    )
    if not filed.count:
        return 0
    con.execute(
        """INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, source, detail)
           VALUES ('company',?,?,?,?,'sec',?)""",
        (
            ticker,
            SHARES_LATEST,
            period or filed.count.as_of.isoformat(),
            float(filed.listed(filed.count.total)),
            share_note(filed.shares),
        ),
    )
    return 1


def split_factor(con: sqlite3.Connection, ticker: str, since: str | None, to: str | None = None) -> float:
    """New shares per old one from the stock splits (and ADS ratio changes) after `since`, up to `to`."""
    r = con.execute(
        "SELECT value FROM attribute WHERE entity_type='company' AND entity_id=? AND key='splits'", (ticker,)
    ).fetchone()
    return math.prod(f for day, f in json.loads(r[0]) if since and since < day <= (to or "9999")) if r else 1.0


def share_info(con: sqlite3.Connection, ticker: str) -> dict[str, Any]:
    """How a company's share count was made (`filings.read`); empty for databases ingested before it was kept."""
    r = con.execute(
        "SELECT value FROM attribute WHERE entity_type='company' AND entity_id=? AND key='shares'", (ticker,)
    ).fetchone()
    return json.loads(r[0]) if r else {}


def share_note(info: dict[str, Any]) -> str:
    """'25,932.4M shares (cover, 2025-12-31) / 5 per ADS': the latest count in words."""
    if not info.get("total"):
        return ""
    out = f"{info['total'] / 1e6:,.1f}M shares ({info['source']}, {info['as_of']})"
    if info["ads"] != 1:
        out += f" / {info['ads']:g} per ADS"
    if info.get("detail"):
        out += f": {info['detail']}"
    return out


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
    """(annual table in reporting currency units, latest share count, currency) from stored observations.

    The latest share count is adjusted for stock splits since its date. When the share count includes the operating-company units of outside owners (an Up-C), their part of the business
    is in the market cap already, so minority interests are 0 here."""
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
    info = share_info(con, ticker)
    if shares is not None:
        shares *= split_factor(con, ticker, info.get("as_of"))
    if not data:
        return pd.DataFrame(), shares, currency
    df = pd.DataFrame.from_dict(data, orient="index").reindex(columns=list(BASE_FIELDS))
    # a year whose count is the latest one (its own has share classes missing): as it was before later splits
    raw = next((r["value"] for r in rows if r["metric_key"] == SHARES_LATEST), None)
    for end in df.index[df["shares_outstanding"] == raw] if raw else ():
        df.loc[end, "shares_outstanding"] = raw / split_factor(con, ticker, end, info.get("as_of"))
    df.index = pd.to_datetime(df.index)
    if info.get("units"):
        df["minority_interests"] = 0.0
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
    market_inputs: str = "live"  # 'live': today's 10Y, monthly ERP, scaled spreads; 'damodaran': his January data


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
INVALID_EQUITY_NOTE = "No valid value: check that the terminal cost of equity stays above terminal growth."


METHOD_NOTES = {
    equity.EQUITY: "Valued from its return on equity, not from cash flows: for a bank, lender or insurer, debt is raw "
    "material rather than financing.",
    equity.FFO: "Valued from funds from operations on shareholders' equity before property depreciation, because buildings "
    "seldom lose value the way accounts say. Upkeep of the buildings is not taken off, so the value is on the high side.",
}


def fixed_notes(
    industry: str, currency: str | None, info: dict[str, Any] | None = None, method: str = equity.FCFF
) -> list[str]:
    """Notes that depend on the company and industry only, not on the request."""
    notes = [METHOD_NOTES[method]] if method in METHOD_NOTES else []
    if method == equity.EQUITY and industry == "R.E.I.T.":
        notes = [
            "Valued from its return on equity, like a lender: it holds mortgages, or its filings give no usable funds "
            "from operations."
        ]
    if method == equity.FCFF and industry in damodaran.FINANCIAL_INDUSTRIES:
        notes.append(
            f"{industry} is a financial industry. This company reports an operating income and earns fees more than "
            "interest, so it is valued on cash flows like other companies; client money on its balance sheet can blur "
            "its cash and debt."
        )
    info = info or {}
    ads = info.get("ads", 1)
    if currency and currency != "USD":
        per = f"per ADS ({ads:g} ordinary shares each)" if ads != 1 else "per listed share"
        notes.append(
            f"Figures are in {currency} as filed, so the value is {currency} {per}. "
            "Convert it before comparing with a US price."
        )
    elif ads != 1:
        notes.append(f"The value is per ADS, as the US price is: one ADS stands for {ads:g} ordinary shares.")
    if info.get("units"):
        outside = (info["total"] - info["listed"]) / info["ads"] / MILLION
        notes.append(
            f"The share count includes {outside:,.0f}M units of the operating company that outside owners hold, so "
            "minority interests are not taken off again."
        )
    return notes


# The keys of `run`'s answer that `base` keeps: everything the browser engine (web/src/engine.ts) needs to rebuild
# the full answer for any price, overrides and Monte Carlo settings, at the default industry.
BASE_KEYS = (
    "ticker",
    "name",
    "method",
    "currency",
    "base_year",
    "industry",
    "suggested_industry",
    "suggested_from",
    "damodaran",
)


def base(con: sqlite3.Connection, ticker: str, market: Market, live: macro.Live | None = None) -> dict[str, Any]:
    """A compact valuation for static snapshots: default inputs with their sources, book equity, history and the
    request-independent notes. The browser runs the DCF, sensitivity and Monte Carlo from it (web/src/engine.ts),
    so a snapshot needs no server. Changing the industry still needs the server.

    `inputs` are Damodaran's January defaults; with stored macro series, `live` holds the inputs today's markets
    replace and where they came from, so the page can switch between the two."""
    out = run(con, ticker, market, Request(monte_carlo=False))
    if out["method"] != equity.FCFF:
        return _equity_base(con, out, run(con, ticker, market, Request(monte_carlo=False), live) if live else out)
    leases = run(con, ticker, market, Request(monte_carlo=False, include_operating_leases=True))
    debt = next(i for i in leases["inputs"] if i["key"] == "debt")
    table, _, currency = load_table(con, out["ticker"])
    today = run(con, ticker, market, Request(monte_carlo=False), live) if live else out
    used = today["market_inputs"]["used"]
    replaced = {i["key"]: {"default": i["default"], "source": i["source"]} for i in today["inputs"] if i["key"] in used}
    return {
        **{k: out[k] for k in BASE_KEYS},
        "inputs": [
            {k: i[k] for k in ("key", "label", "group", "unit", "source", "default", "linked")} for i in out["inputs"]
        ],
        "lease_debt": {"default": debt["default"], "source": debt["source"]},
        "book_equity_m": float(table[table["revenue"].notna()]["book_equity"].iloc[-1]) / MILLION,  # as `run`
        "history": out["history"],
        "notes": fixed_notes(out["industry"], currency, share_info(con, out["ticker"])),
        **({"live": {"inputs": replaced, "used": used}} if used else {}),
    }


def _equity_base(con: sqlite3.Connection, out: dict[str, Any], today: dict[str, Any]) -> dict[str, Any]:
    """`base` for a company valued from its return on equity."""
    used = today["market_inputs"]["used"]
    replaced = {i["key"]: {"default": i["default"], "source": i["source"]} for i in today["inputs"] if i["key"] in used}
    return {
        **{k: out[k] for k in BASE_KEYS},
        "inputs": [
            {k: i[k] for k in ("key", "label", "group", "unit", "source", "default", "linked")} for i in out["inputs"]
        ],
        "history": out["equity"]["history"],
        "notes": fixed_notes(out["industry"], out["currency"], share_info(con, out["ticker"]), out["method"]),
        **({"live": {"inputs": replaced, "used": used}} if used else {}),
    }


def dataset_start(market: damodaran.MarketData) -> str:
    """'2026-01-01' for Damodaran's 'start of 2026' data: the day his January figures describe."""
    return f"{market.as_of.split()[-1]}-01-01"


def apply_live(
    defaults: dict[str, fv.Default], table: pd.DataFrame, market: Market, live: macro.Live
) -> dict[str, Any]:
    """Replace the market-wide defaults with live values where stored; returns what was used, for the page."""
    used: dict[str, Any] = {}
    jan = fv.dataset_label(market.market)
    if live.risk_free:
        d, v = live.risk_free
        defaults["risk_free"] = replace(
            defaults["risk_free"],
            value=v,
            source=f"10-year Treasury, {d} (FRED DGS10); {jan}: {market.market.risk_free:.2%}",
        )
        used["risk_free"] = {"date": d, "value": v, "damodaran": market.market.risk_free}
    if live.erp:
        d, v = live.erp
        defaults["erp"] = replace(
            defaults["erp"], value=v, source=f"Damodaran monthly implied ERP, {d}; {jan}: {market.market.erp:.2%}"
        )
        used["erp"] = {"date": d, "value": v, "damodaran": market.market.erp}
    if "default_spread" not in defaults:  # the equity model has no debt
        return used
    cov = table["interest_coverage"].iloc[-1] if "interest_coverage" in table else None
    cov = float(cov) if cov is not None and np.isfinite(cov) else np.inf
    rating, spread = damodaran.synthetic_rating(cov, market.ratings)
    bucket = macro.rating_bucket(str(rating))
    scale = live.spread_scale(bucket, dataset_start(market.market)) if bucket else None
    if scale:
        k, base_d, base_v, now_d, now_v = scale
        defaults["default_spread"] = replace(
            defaults["default_spread"],
            value=spread * k,
            source=(
                f"Synthetic rating {rating}: Damodaran's {spread:.2%} ({jan}) x ICE BofA {bucket} spread "
                f"{now_v:.2f}% ({now_d}) / {base_v:.2f}% ({base_d})"
            ),
        )
        used["default_spread"] = {
            "date": now_d,
            "value": spread * k,
            "damodaran": spread,
            "rating": rating,
            "bucket": bucket,
            "scale": k,
        }
    return used


@dataclass
class Start:
    """What a valuation of one company starts from: its financials, share count, industry and default inputs."""

    ticker: str
    name: str
    table: pd.DataFrame  # years with revenue, oldest first
    currency: str | None
    info: dict[str, Any]
    industry: str
    suggested: str
    suggested_from: str
    is_ltm: bool
    defaults: dict[str, fv.Default]
    live_used: dict[str, Any]
    method: str = equity.FCFF

    @property
    def book_equity_m(self) -> float:
        return float(self.table["book_equity"].iloc[-1]) / MILLION


# In these industries the capital behind a dollar of sales is mostly loans and client money. The companies the DCF values
# there (exchanges, payment firms, asset managers) don't need that much, so the ratio of the market takes its place.
LENDERS = {
    "Bank (Money Center)",
    "Banks (Regional)",
    "Brokerage & Investment Banking",
    "Financial Svcs. (Non-bank & Insurance)",
}


def _own_capital(defaults: dict[str, fv.Default], market: Market) -> None:
    ratio = float(market.industries.loc[damodaran.MARKET_ROW]["sales_to_capital"])
    source = f"Damodaran, {damodaran.MARKET_ROW}, {fv.dataset_label(market.market)} (the industry's includes loans)"
    for key in ("sales_to_capital", "sales_to_capital_6_10"):
        defaults[key] = replace(defaults[key], value=ratio, source=source)


def _equity_start(
    con: sqlite3.Connection,
    ticker: str,
    table: pd.DataFrame,
    method: str,
    shares: float | None,
    industry: str,
    market: Market,
    ltm: date | None,
) -> tuple[pd.DataFrame, dict[str, fv.Default]]:
    """The table up to the last period the equity model has figures for, and the model's default inputs."""
    f = equity.figures(table, method)
    income, own = equity.WORDS[method][:2]
    if not len(f):
        raise Unavailable(f"{ticker}'s filings give no {income} or no {own}, so it can't be valued.")
    if f["equity"].iloc[-1] <= 0:
        raise Unavailable(f"{ticker}'s {own} is negative, so its return on equity says nothing about its value.")
    table = table.loc[: f.index[-1]]
    if ltm and ltm != table.index[-1].date():
        ltm = None
    defaults = equity.defaults(
        table,
        method,
        shares or float(table["shares_outstanding"].iloc[-1]),
        ticker,
        industry,
        market.industries.loc[industry],
        market.market,
        lambda d: ltm_label(d) if ltm and d.date() == ltm else fv.fiscal_label(d),
        ltm is not None,
    )
    return table, defaults


def start(con: sqlite3.Connection, ticker: str, market: Market, req: Request, live: macro.Live | None = None) -> Start:
    """Load one company and build its default inputs; `Unavailable` says why a company can't be valued."""
    row = con.execute("SELECT ticker, name, sic FROM company WHERE ticker = ?", (ticker.upper(),)).fetchone()
    if not row:
        raise LookupError(ticker)
    t = row["ticker"]
    table, shares, currency = load_table(con, t)
    if table.empty or table["revenue"].isna().all():
        raise Unavailable(f"No filed financials for {t} yet: run `vce ingest {t}` (sample values are not valued).")
    table = table[table["revenue"].notna()]
    suggested, suggested_from = suggested_industry(con, t, row["sic"])
    method = equity.method(table, suggested, row["sic"])
    needed = () if method != equity.FCFF else ("operating_income", "cash_and_securities", "total_debt", "book_equity")
    for col in needed:
        if pd.isna(table[col].iloc[-1]):
            raise Unavailable(f"{t}'s latest 10-K has no {BASE_FIELDS[col][0].lower()} figure, so it can't be valued.")
    info = share_info(con, t)
    if info.get("problem") == NOT_COMMON:
        raise Unavailable(
            f"{t}'s listed securities are preferred shares or notes, so there is no common share to value."
        )
    if not shares and pd.isna(table["shares_outstanding"].iloc[-1]) and not req.overrides.get("shares"):
        raise Unavailable(f"{t}'s filings give no usable share count, so it can't be valued per share.")

    industry = req.industry or suggested
    if industry not in market.industries.index:
        if req.industry:
            raise ValueError(f"Unknown Damodaran industry '{req.industry}'")
        industry = damodaran.MARKET_ROW
    ltm = ltm_end(con, t)
    if method != equity.FCFF:
        table, defaults = _equity_start(con, t, table, method, shares, industry, market, ltm)
        live_used = apply_live(defaults, table, market, live) if live and req.market_inputs == "live" else {}
        is_ltm = ltm == table.index[-1].date()
        return Start(
            t,
            row["name"],
            table,
            currency,
            info,
            industry,
            suggested,
            suggested_from,
            is_ltm,
            defaults,
            live_used,
            method,
        )
    is_ltm = ltm == table.index[-1].date()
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
    if industry in LENDERS:
        _own_capital(defaults, market)
    live_used: dict[str, Any] = {}
    if live is not None and req.market_inputs == "live":
        live_used = apply_live(defaults, table, market, live)
    return Start(
        t, row["name"], table, currency, info, industry, suggested, suggested_from, is_ltm, defaults, live_used
    )


def run(
    con: sqlite3.Connection, ticker: str, market: Market, req: Request, live: macro.Live | None = None
) -> dict[str, Any]:
    """Value one company: quickval's defaults, the user's overrides, the DCF, sensitivity and Monte Carlo.

    With `live` (stored macro series) and `req.market_inputs == 'live'`, the risk-free rate, ERP and default spread
    come from today's markets instead of Damodaran's January data.
    """
    if req.market_inputs not in ("live", "damodaran"):
        raise ValueError("market_inputs must be 'live' or 'damodaran'")
    s = start(con, ticker, market, req, live)
    if s.method != equity.FCFF:
        return _run_equity(s, market, req, live)
    table, currency, defaults = s.table, s.currency, s.defaults
    industry, is_ltm = s.industry, s.is_ltm
    unknown = set(req.overrides) - set(defaults)
    if unknown:
        raise ValueError("Unknown inputs: " + ", ".join(sorted(unknown)))
    values = {k: d.value for k, d in defaults.items()}
    values.update({k: _num(v) for k, v in req.overrides.items()})
    for k, v in values.items():
        if v is None and k not in fv.LINKED:
            raise ValueError(f"'{k}' needs a number")
    price = req.price if req.price and req.price > 0 else None
    book_equity_m = s.book_equity_m
    auto, _ = fv.resolve({**values, **dict.fromkeys(fv.LINKED)}, price, book_equity_m)
    auto["terminal_roic"] = auto["terminal_wacc"]
    resolved, coc = fv.resolve(values, price, book_equity_m)
    inp = fv.to_dcf_inputs(resolved)
    res = dcf.run_dcf(inp)
    valid = bool(res.valid[0])
    vps = _num(res.value_per_share[0]) if valid else None

    notes = fixed_notes(industry, currency, s.info)
    if coc.equity_basis == "book":
        notes.append(BOOK_NOTE)
    if not valid:
        notes.append(INVALID_NOTE)

    years = [d.year for d in table.index]
    labels = [ltm_label(d) if is_ltm and i == len(table) - 1 else fv.fiscal_label(d) for i, d in enumerate(table.index)]
    out: dict[str, Any] = {
        "base_year": labels[-1],
        **_setting(s, market, req, live),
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


def _setting(s: Start, market: Market, req: Request, live: macro.Live | None) -> dict[str, Any]:
    """The part of the answer that both models share: the company, its industry and where market inputs come from."""
    return {
        "ticker": s.ticker,
        "name": s.name,
        "method": s.method,
        "currency": s.currency or "USD",
        "industry": s.industry,
        "suggested_industry": s.suggested,
        "suggested_from": s.suggested_from,
        "industries": sorted(market.industries.index),
        "damodaran": {
            "as_of": market.market.as_of,
            "dataset": fv.dataset_label(market.market),
            "downloaded": market.vintage,
        },
        "market_inputs": {
            "mode": "live" if s.live_used else "damodaran",
            "requested": req.market_inputs,
            "live_available": bool(live and (live.risk_free or live.erp)),
            "used": s.live_used,
        },
    }


def _run_equity(s: Start, market: Market, req: Request, live: macro.Live | None) -> dict[str, Any]:
    """`run` for a company valued from its return on equity (equity.py). Its projection, history and
    sensitivity are under `equity`."""
    defaults, table = s.defaults, s.table
    if unknown := set(req.overrides) - set(defaults):
        raise ValueError("Unknown inputs: " + ", ".join(sorted(unknown)))
    values = {k: d.value for k, d in defaults.items()}
    values.update({k: _num(v) for k, v in req.overrides.items()})
    for k, v in values.items():
        if v is None and k not in equity.LINKED:
            raise ValueError(f"'{k}' needs a number")
    price = req.price if req.price and req.price > 0 else None
    auto = equity.resolve({**values, **dict.fromkeys(equity.LINKED)})
    resolved = equity.resolve(values)
    for v in (auto, resolved):
        if v["terminal_roe"] is None:
            v["terminal_roe"] = v["terminal_cost_of_equity"]
    # left empty, the terminal return follows the terminal cost of equity in every run of the simulation
    inp = equity.to_inputs({**resolved, "terminal_roe": values["terminal_roe"]})
    res = equity.run_equity(inp)
    valid = bool(res.valid[0])
    vps = _num(res.value_per_share[0]) if valid else None
    f = equity.figures(table, s.method)
    label = lambda d: ltm_label(d) if s.is_ltm and d == table.index[-1] else fv.fiscal_label(d)  # noqa: E731
    notes = fixed_notes(s.industry, s.currency, s.info, s.method)
    if not valid:
        notes.append(INVALID_EQUITY_NOTE)
    out: dict[str, Any] = {
        "base_year": label(table.index[-1]),
        **_setting(s, market, req, live),
        "price": price,
        "include_operating_leases": False,
        "inputs": [
            {
                "key": d.key,
                "label": d.label,
                "group": d.group,
                "unit": d.unit,
                "source": d.source,
                "default": _num(auto[d.key]) if d.key in equity.LINKED else _num(d.value),
                "value": _num(resolved[d.key]),
                "linked": d.key in equity.LINKED,
                "overridden": d.key in req.overrides and req.overrides[d.key] is not None,
            }
            for d in defaults.values()
        ],
        "result": {
            "valid": valid,
            "value_per_share": vps,
            "equity_value": _num(res.equity_value[0]),
            "shares": resolved["shares"],
            "upside": _num(vps / price - 1) if vps is not None and price else None,
        },
        "equity": {
            "book": resolved["book"],
            "pv_excess": _num(res.pv_excess[0]),
            "pv_terminal": _num(res.pv_terminal[0]),
            "projection": {
                "years": list(range(1, equity.YEARS + 1)),
                **{
                    k: _arr(getattr(res, k))
                    for k in ("growth", "opening", "roe", "income", "paid_out", "cost", "excess")
                },
                "pv_excess": _arr(res.excess * res.discount_factor),
            },
            "history": {
                "labels": [label(d) for d in f.index],
                "equity": [_num(v / MILLION) for v in f["equity"]],
                "income": [_num(v / MILLION) for v in f["income"]],
                "roe": [_num(v) for v in f["roe"]],
            },
            "sensitivity": equity.sensitivity(inp) if valid else None,
        },
        "monte_carlo": None,
        "notes": notes,
    }
    if req.monte_carlo and valid:
        specs = equity.default_specs(resolved)
        for k, sp in req.specs.items():
            if k not in equity.VARIABLES:
                raise ValueError(f"'{k}' can't be uncertain; choose from {', '.join(equity.VARIABLES)}")
            specs[k] = mc.Spec(sp["kind"], tuple(float(p) for p in sp["params"]))
        n = max(100, min(int(req.runs), MAX_RUNS))
        out["monte_carlo"] = _simulated(
            equity.simulate(inp, specs, n, req.seed), equity.tornado(inp, specs), specs, price
        )
    return out


def simulate(inp: dcf.DCFInputs, resolved: dict, req: Request, price: float | None) -> dict[str, Any]:
    base = {k: resolved.get(k) for k in mc.VARIABLES}
    specs = mc.default_specs(base)
    for k, s in req.specs.items():
        if k not in mc.VARIABLES:
            raise ValueError(f"'{k}' can't be uncertain; choose from {', '.join(mc.VARIABLES)}")
        specs[k] = mc.Spec(s["kind"], tuple(float(p) for p in s["params"]))
    n = max(100, min(int(req.runs), MAX_RUNS))
    return _simulated(
        mc.simulate(inp, specs, n=n, seed=req.seed), mc.tornado(inp, specs).to_dict("records"), specs, price
    )


def _simulated(
    sim: mc.Simulation, torn: list[dict[str, Any]], specs: dict[str, mc.Spec], price: float | None
) -> dict[str, Any]:
    s = mc.summary(sim, price)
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
            for r in torn
        ],
    }
