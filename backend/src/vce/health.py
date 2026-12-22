"""The data check: what is missing, out of date or implausible, company by company.

`vce ingest` and `vce prices` run it after every load and `vce check` on demand. The report is stored as one
attribute (entity 'dataset') for the data-health page (`GET /api/health`), with the findings that are new since the
last run marked. A finding that was looked into and is no error is listed under `reviewed` in data/corrections.yaml
and shown as a note.
"""

from __future__ import annotations

import json
import sqlite3
from collections import Counter
from datetime import date, datetime, timedelta
from typing import Any

from . import corrections, filings, metrics, queries, valuation

ERROR, REVIEW, NOTE = "error", "review", "note"
# check: (severity, label, what it means)
CHECKS: dict[str, tuple[str, str, str]] = {
    "ingest_failed": (ERROR, "Load failed", "The last load from the SEC failed, so any figures shown are older."),
    "no_revenue": (ERROR, "No revenue", "No revenue figure could be read from the company's filings."),
    "stale_revenue": (ERROR, "Out-of-date revenue", "The latest revenue is for a period that ended over 18 months ago."),
    "no_market_cap": (ERROR, "No market cap", "A price, a share count or the ADS ratio is missing."),
        "currency": (ERROR, "No exchange rate", "Figures are in a currency without a rate, so they are in no total."),
    "market_cap_low": (REVIEW, "Market cap low for its revenue", "Market cap is under 1/50 of yearly revenue."),
    "market_cap_high": (REVIEW, "Market cap high for its revenue", "Market cap is over 100 times yearly revenue."),
    "shares_jump": (REVIEW, "Share count jumped", "The latest share count is over twice, or under half, the last year-end's, splits aside."),
    "behind": (REVIEW, "Latest report not used", "The company has filed a newer report than the figures shown."),
    "stale_price": (REVIEW, "No recent price", "The latest close is over 10 days old: the share may have left the market."),
    "split": (REVIEW, "Possible stock split", "The price moved by a split-like factor after the share count was filed."),
    "revenue_jump": (REVIEW, "Revenue jumped", "Revenue is over 5 times, or under a fifth of, the year before."),
    "scale_fixed": (NOTE, "Wrong scale put right", "The filing tagged amounts 1,000 or 1,000,000 times off. They are corrected here."),
    "corrected": (NOTE, "Corrected by hand", "A value the filing leaves out or gets wrong comes from corrections.yaml."),
    "not_common": (NOTE, "Not common stock", "Only preferred shares or notes are listed, so there is no market cap."),
    "reviewed": (NOTE, "Checked, no error", "A finding that was looked into and is right as filed."),
}  # fmt: skip
SPLITS = (1.5, 2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 25, 30, 40, 50)
MIN_JUMP_USD = 50e6  # smaller companies' revenue does jump


def _money(v: float, unit: str = "USD") -> str:
    a = abs(v)
    n, s = next(((d, x) for d, x in ((1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")) if a >= d), (1, ""))
    text = f"{v / n:,.4g}{s}"
    return f"${text}" if unit == "USD" else f"{unit} {text}"


def _days(a: str, b: str) -> int:
    return (date.fromisoformat(b) - date.fromisoformat(a)).days


def _split_move(series: list[tuple[str, float]], since: str) -> tuple[str, float, float] | None:
    """(day, close before, close after) of a month's move by a split-like factor (over 2.7 times) after `since`."""
    rows = [r for i, r in enumerate(series) if r[0] >= since or (i + 1 < len(series) and series[i + 1][0] >= since)]
    for (_, a), (day, b) in zip(rows, rows[1:], strict=False):
        r = max(a, b) / min(a, b) if min(a, b) > 0 else 1
        if r > 1.4 and any(abs(r / k - 1) < 0.04 for k in SPLITS) and (r > 2.7 or abs(r / 2 - 1) < 0.04):
            return day, a, b
    return None


def check(
    con: sqlite3.Connection, today: date | None = None, fixes: dict[str, corrections.Correction] | None = None
) -> list[dict[str, Any]]:
    """Every finding: {ticker, name, check, severity, text, source?}, errors first, largest companies first."""
    today = today or date.today()
    fixes = corrections.load() if fixes is None else fixes
    data = queries.Data(con, today)
    attrs: dict[str, dict[str, Any]] = {}
    for t, k, v in con.execute(
        "SELECT entity_id, key, value FROM attribute WHERE entity_type='company' "
        "AND key IN ('shares','scale_fixes','ingest_error')"
    ):
        attrs.setdefault(t, {})[k] = json.loads(v)
    series: dict[str, dict[str, list[tuple[str, float, str | None]]]] = {}
    fin_rev, fin_sh = metrics.FIN_PREFIX + "revenue", metrics.FIN_PREFIX + "shares_outstanding"
    # with the splits loaded (`vce prices`), share counts are adjusted for them and a price move is just that
    splits = con.execute("SELECT 1 FROM attribute WHERE entity_type='dataset' AND key='splits'").fetchone()
    for t, k, end, v, unit in con.execute(
        "SELECT entity_id, metric_key, period_end, value, unit FROM observation WHERE entity_type='company' "
        "AND metric_key IN (?,?,?) AND source NOT IN ('sample','sec-ltm') AND value IS NOT NULL "
        "ORDER BY entity_id, metric_key, period_end",
        (metrics.PRICE, fin_rev, fin_sh),
    ):
        series.setdefault(t, {}).setdefault(k, []).append((end, v, unit))
    newest_price = max((s[metrics.PRICE][-1][0] for s in series.values() if metrics.PRICE in s), default=None)
    out: list[dict[str, Any]] = []

    def add(t: str, kind: str, text: str, source: str | None = None) -> None:
        fix = fixes.get(t)
        if fix and kind in fix.reviewed:
            kind, text = "reviewed", f"{fix.reviewed[kind]} ({text.rstrip('.')})"
        row = {"ticker": t, "name": data.names[t], "check": kind, "severity": CHECKS[kind][0], "text": text}
        out.append(row | ({"source": source} if source else {}))

    for t in data.names:
        vals, at, s = data.values.get(t, {}), attrs.get(t, {}), series.get(t, {})
        info, prices, fix = at.get("shares", {}), s.get(metrics.PRICE, []), fixes.get(t)
        rev, cap = vals.get("revenue"), vals.get("market_cap")
        problem = info.get("problem")
        if err := at.get("ingest_error"):
            add(t, "ingest_failed", err[:1].upper() + err[1:] + ".")
        if not rev or rev["value"] is None:
            if not err:
                add(t, "no_revenue", "No revenue tag with a value in the filings.")
        else:
            if data.stale(t):
                add(t, "stale_revenue", f"The latest revenue is for the period to {rev['period']}.")
            elif (new := info.get("filing")) and _days(rev["period"], new["period"]) > 45:
                add(
                    t,
                    "behind",
                    f"Revenue is for the period to {rev['period']}; the {new['form']} for {new['period']} is out.",
                )
            if t not in data.revenue_usd:
                add(t, "currency", f"Revenue is in {rev['unit']}, which has no rate in fx.yaml.")
        if problem == filings.NOT_COMMON:
            add(t, "not_common", (fix.reason if fix else "") + ".", fix.source if fix else None)
        elif newest_price and not (cap and cap["period"] == prices[-1][0] if prices else False):
            if not prices:
                why = "No share price was found for this ticker."
            elif problem == filings.NO_RATIO:
                why = "A depositary share is listed and the filing doesn't say how many ordinary shares it stands for."
            elif problem == filings.NO_COUNT:
                why = "No plausible share count in the latest filings."
            else:
                why = "Nothing could be read from the filings."
            add(t, "no_market_cap", why)
        if (
            prices
            and newest_price
            and prices[-1][0] < (date.fromisoformat(newest_price) - timedelta(days=10)).isoformat()
        ):
            add(t, "stale_price", f"The latest close is from {prices[-1][0]}; other prices run to {newest_price}.")

        usd = data.revenue_usd.get(t)
        if cap and cap["value"] and usd and usd > 0:
            ratio = cap["value"] / usd
            text = f"Market cap {_money(cap['value'])} on revenue of {_money(usd)}."
            if ratio < 1 / 50:
                add(t, "market_cap_low", text)
            elif ratio > 100 and usd > MIN_JUMP_USD:
                add(t, "market_cap_high", text)
        now, ends = vals.get(metrics.SHARES_LATEST), s.get(fin_sh, [])
        if now and now["value"] and ends and ends[-1][1] and now["value"] != ends[-1][1]:
            end, then, _ = ends[-1]
            before = then * valuation.split_factor(con, t, end, info.get("as_of"))
            if not 1 / 2 < now["value"] / before < 2:
                add(t, "shares_jump", f"{now['value'] / 1e6:,.1f}M shares now, {before / 1e6:,.1f}M at {end}.")
        if not splits and info.get("as_of") and (move := _split_move([(d, v) for d, v, _ in prices], info["as_of"])):
            day, a, b = move
            add(
                t, "split", f"The close went from {a:,.2f} to {b:,.2f} by {day}; the share count is of {info['as_of']}."
            )
        years = s.get(fin_rev, [])
        for (_, a, ua), (end, b, ub) in list(zip(years, years[1:], strict=False))[-2:]:
            rate = (usd / rev["value"]) if usd and rev and rev["value"] else 1
            if ua == ub and min(a, b) > 0 and max(a, b) * rate > MIN_JUMP_USD and not 1 / 5 < b / a < 5:
                add(
                    t,
                    "revenue_jump",
                    f"Revenue went from {_money(a, ua or 'USD')} to {_money(b, ub or 'USD')} in the year to {end}.",
                )
        by_what: dict[tuple[str | None, float], list[dict[str, Any]]] = {}
        for x in at.get("scale_fixes") or []:
            by_what.setdefault((x["concept"], x["factor"]), []).append(x)
        for (concept, f), xs in by_what.items():
            x = max(xs, key=lambda x: x["filed"])
            what = concept.split(":")[1] if concept else "Every amount"
            off = f"{f:,.0f} times too high" if f > 1 else f"{1 / f:,.0f} times too low"
            where = f"the {x['form']} filed on {x['filed']}"
            add(
                t,
                "scale_fixed",
                f"{what} was {off} in {where if len(xs) == 1 else f'{len(xs)} filings, last in {where}'}.",
            )
        if fix and fix.note:
            add(t, "reviewed", fix.note + ".")
        if fix and fix.reason and fix.common:
            add(t, "corrected", fix.reason + ".", fix.source)
    rank = {ERROR: 0, REVIEW: 1, NOTE: 2}
    order = {k: i for i, k in enumerate(CHECKS)}
    out.sort(key=lambda x: (rank[x["severity"]], order[x["check"]], -data.revenue_usd.get(x["ticker"], 0), x["ticker"]))
    return out


def _id(f: dict[str, Any]) -> tuple[str, str]:
    return f["ticker"], f["check"]


def report(
    con: sqlite3.Connection, today: date | None = None, fixes: dict[str, corrections.Correction] | None = None
) -> dict[str, Any]:
    """The findings with counts, coverage, and which are new since the stored report."""
    found = check(con, today, fixes)
    before = load(con)
    known = {_id(f) for f in before["findings"]} if before else None
    for f in found:
        if known is not None and _id(f) not in known:
            f["new"] = True
    counts = Counter(f["check"] for f in found)

    def having(key: str) -> int:
        q = "SELECT COUNT(DISTINCT entity_id) FROM observation WHERE entity_type='company' AND metric_key=? AND source!='sample'"
        return con.execute(q, (key,)).fetchone()[0]

    return {
        "checked_at": datetime.now().isoformat(timespec="seconds"),
        "companies": con.execute("SELECT COUNT(*) FROM company").fetchone()[0],
        "with_revenue": having("revenue"),
        "with_market_cap": having("market_cap"),
        "last_price": con.execute(
            "SELECT MAX(period_end) FROM observation WHERE metric_key=?", (metrics.PRICE,)
        ).fetchone()[0],
        "resolved": len(known - {_id(f) for f in found}) if known is not None else 0,
        "checks": [
            {"key": k, "severity": sev, "label": label, "description": text, "count": counts[k]}
            for k, (sev, label, text) in CHECKS.items()
        ],
        "findings": found,
    }


def store(
    con: sqlite3.Connection, today: date | None = None, fixes: dict[str, corrections.Correction] | None = None
) -> dict[str, Any]:
    """Run the check and keep the report."""
    out = report(con, today, fixes)
    con.execute("INSERT OR REPLACE INTO attribute VALUES ('dataset', 'all', 'health', ?)", (json.dumps(out),))
    con.commit()
    return out


def load(con: sqlite3.Connection) -> dict[str, Any] | None:
    r = con.execute("SELECT value FROM attribute WHERE entity_type='dataset' AND key='health'").fetchone()
    return json.loads(r[0]) if r else None


def latest(con: sqlite3.Connection) -> dict[str, Any]:
    """The stored report, or a fresh one for a database that was never checked."""
    return load(con) or report(con)


def summary(rep: dict[str, Any]) -> str:
    """The report in a few lines, for the command line."""
    n = Counter(f["severity"] for f in rep["findings"])
    new = sum(1 for f in rep["findings"] if f.get("new"))
    lines = [
        f"Data check: {n[ERROR]} errors, {n[REVIEW]} to review, {n[NOTE]} notes; {new} new, {rep['resolved']} gone "
        f"since the last check. Market cap for {rep['with_market_cap']} of {rep['companies']} companies."
    ]
    lines += [f"  {c['label']}: {c['count']}" for c in rep["checks"] if c["count"] and c["severity"] != NOTE]
    return "\n".join(lines)
