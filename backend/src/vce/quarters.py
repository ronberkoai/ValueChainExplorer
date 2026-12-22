"""Quarterly figures: every company's discrete fiscal quarters since XBRL filing began (about 2009).

A 10-Q tags the quarter itself for the income statement but often only the year to date (always so for cash flows), and
no filing tags the fourth quarter. A quarter is therefore the reported three months where there are any, else the year
to date less the year to date one quarter before (for the fourth quarter: the year less nine months).

Each quarter is stored *as reported at the time*, next to the same quarter a year earlier *as given in the same reports*
(`prior`). Growth on that pair compares like with like after a spin-off, a restatement or a new accounting standard,
which would otherwise show up as a jump, and `filed` says when a figure became known. The one case the pair can't solve
is a business reclassified between the third quarter's 10-Q and the 10-K: the year is on the new basis and the nine
months on the old one. That shows in the year before (`_recast`), and the fourth quarter then comes from the next
year's reports, or is left out.

Tables: `quarter` (one row per company and quarter) and `quarter_value` (its items, in the reporting currency).
Ratios are worked out when read. `latest` keeps the newest quarter's changes as ordinary company metrics.
"""

from __future__ import annotations

import sqlite3
from collections import defaultdict
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from datetime import date, timedelta
from decimal import Decimal
from statistics import median
from typing import Any

from finkit import xbrl
from finkit.edgar import ANNUAL_FORMS, EdgarClient, EdgarError
from finkit.xbrl import Fact

from . import metrics, queries

FLOW_ITEMS = {
    "revenue": "Revenue",
    "cost_of_revenue": "Cost of revenue",
    "gross_profit": "Gross profit",
    "rd_expense": "Research and development",
    "operating_income": "Operating income",
    "net_income": "Net income",
    "depreciation": "Depreciation and amortization",
    "sbc": "Stock compensation",
    "operating_cash_flow": "Operating cash flow",
    "capex": "Capital expenditure",
}
STOCK_ITEMS = {
    "receivables": "Receivables",
    "inventory": "Inventory",
    "payables": "Payables",
    "cash": "Cash and short-term investments",
    "debt": "Total debt",
    "book_equity": "Book equity",
}
ITEMS = FLOW_ITEMS | STOCK_ITEMS

QUARTER_DAYS = (75, 125)  # 12 to 17 weeks: some retailers have one 16- or 17-week quarter
REPORT_DAYS = 200  # a period is reported within this many days; later filings show it as a comparative
RECAST = Decimal("0.03")  # the year before moved by this much more in the 10-K than in the 10-Q: reclassified
SAME = Decimal("0.01")

Period = tuple[date, date]
Periods = dict[Period, list[Fact]]


def _days(p: Period) -> int:
    return (p[1] - p[0]).days + 1


def _near(a: date, b: date, days: int = 10) -> bool:
    return abs((a - b).days) <= days


def _year_before(d: date) -> date:
    return d.replace(year=d.year - 1, day=28) if (d.month, d.day) == (2, 29) else d.replace(year=d.year - 1)


def _periods(cf: dict[str, Any], concept: str) -> Periods:
    """A concept's reported periods, with a year tagged as its last quarter put right, and the year to date before a
    reported quarter worked out where no report gives it (its 10-Q is missing from the SEC's data)."""
    out: Periods = defaultdict(list)
    for f in xbrl.facts(cf, concept):
        if f.start is not None and f.start < f.end:
            out[f.start, f.end].append(f)
    for p, rows in out.items():  # some 10-Qs tag a quarter's figure with the dates of the last full year (Axon)
        if _days(p) > 300 and any(f.form in ANNUAL_FORMS for f in rows):
            out[p] = [f for f in rows if f.form in ANNUAL_FORMS]
    lo, hi = QUARTER_DAYS
    spans = [p for p in out if hi < _days(p) <= xbrl.YEAR_DAYS[1]]
    for p in [p for p in out if lo <= _days(p) <= hi and any(f.form in ANNUAL_FORMS for f in out[p])]:
        wrong = _year_as_quarter(out, spans, p)
        if wrong:
            start = min((s for s in spans if 0 < (p[0] - s[1]).days <= 7 and _days(s) > 240), default=None)
            rows = [f for f in out[p] if f.val == wrong.val]
            out[p] = [f for f in out[p] if f.val != wrong.val]
            if start and not any(_days(s) > 300 and s[1] == p[1] for s in spans):
                out[start[0], p[1]] += [replace(f, start=start[0]) for f in rows]
            if not out[p]:
                del out[p]
    ends = {p[1] for p in out}
    for start, end in [p for p in out if hi < _days(p) <= xbrl.YEAR_DAYS[1]]:
        for q in [q for q in out if q[1] == end and lo <= _days(q) <= hi and q[0] > start]:
            before = q[0] - timedelta(days=1)
            if any(_near(before, e) for e in ends):
                continue
            by_accn = {f.accn: f for f in out[q]}
            for f in out[start, end]:
                if (last := by_accn.get(f.accn)) and last.unit == f.unit:
                    part = replace(
                        f, val=f.val - last.val, end=before, parts=(f, last), formula="less the last quarter"
                    )
                    out[start, before].append(part)
    return dict(out)


def _year_as_quarter(out: Periods, spans: list[Period], p: Period) -> Fact | None:
    """A 10-K's figure for the full year that was tagged as the fourth quarter's (NiSource, L3Harris)."""
    f = max(out[p], key=lambda f: (f.filed, f.accn))
    for s in spans:
        if s[1] == p[1] and _days(s) > 300 and any(y.accn == f.accn and y.val == f.val != 0 for y in out[s]):
            return f
        if 0 < (p[0] - s[1]).days <= 7 and _days(s) > 240:
            nine = out[s][0].val
            if nine > 0 and Decimal("0.75") < f.val / (nine * 4 / 3) < Decimal("1.25"):
                return f
    return None


def _filed(rows: Iterable[Fact], end: date, late: bool) -> Fact | None:
    """The value as reported in the season after `end` (the last one, so amendments count); with `late`, the first
    one filed after that instead."""
    if late:
        later = [f for f in rows if f.filed > end + timedelta(days=REPORT_DAYS)]
        return min(later, key=lambda f: (f.filed, f.accn), default=None)
    now = [f for f in rows if end < f.filed <= end + timedelta(days=REPORT_DAYS)]
    return max(now, key=lambda f: (f.filed, f.accn), default=None)


def _minus(long: Fact, short: Fact, how: str) -> Fact:
    return replace(
        long,
        val=long.val - short.val,
        start=short.end + timedelta(days=1),
        filed=max(long.filed, short.filed),
        parts=(long, short),
        formula=how,
    )


class _Concept:
    """One XBRL concept's quarters."""

    def __init__(self, periods: Periods):
        self.periods = periods
        self.by_end: dict[date, list[Period]] = defaultdict(list)
        for p in periods:
            self.by_end[p[1]].append(p)

    def shorter(self, p: Period) -> list[Period]:
        """The year-to-date periods one quarter shorter than `p`."""
        lo, hi = QUARTER_DAYS
        return [
            q
            for e, ps in self.by_end.items()
            if lo <= (p[1] - e).days <= hi
            for q in ps
            if _near(q[0], p[0], 7) and q[1] > q[0]
        ]

    def quarter(self, end: date, *, shift: int = 0, late: bool = False, less: int | None = None) -> Fact | None:
        """The quarter to `end` as reported at the time, or `shift` years later (as a comparative). `less` is the shift
        of the year to date that is taken off, when it is another one."""

        def at(p: Period, shift: int = shift) -> Fact | None:
            return _filed(self.periods[p], p[1] + timedelta(days=365 * shift), late)

        for p in self.by_end.get(end, []):
            if QUARTER_DAYS[0] <= _days(p) <= QUARTER_DAYS[1] and (f := at(p)):
                return f
        for p in sorted(self.by_end.get(end, []), key=_days):
            if not QUARTER_DAYS[1] < _days(p) <= xbrl.YEAR_DAYS[1]:
                continue
            for q in self.shorter(p):
                if (long := at(p)) and (short := at(q, shift if less is None else less)) and long.unit == short.unit:
                    return _minus(
                        long,
                        short,
                        "the year less nine months" if _days(p) > 300 else "year to date less the quarter before's",
                    )
        return None

    def before(self, end: date) -> date | None:
        """The end of the same quarter a year earlier."""
        want = _year_before(end)
        return min((e for e in self.by_end if _near(e, want)), key=lambda e: abs((e - want).days), default=None)

    def _moved(self, p: Period) -> Decimal | None:
        """How much the year before `p` changed between its own report and the one for `p`."""
        was = next(
            (q for q in self.periods if _near(q[0], _year_before(p[0])) and _near(q[1], _year_before(p[1]))), None
        )
        if was is None:
            return None
        old = _filed(self.periods[was], was[1], False)
        new = _filed(self.periods[was], p[1], False)
        return new.val / old.val if old and new and old.val > 0 else None

    def recast(self, end: date) -> bool:
        """True when the 10-K for `end` is on another basis than the 10-Q before it (a business became discontinued)."""
        for p in self.by_end.get(end, []):
            if _days(p) <= 300:
                continue
            for q in self.shorter(p):
                a, b = self._moved(p), self._moved(q)
                if a is not None and b is not None and abs(a - b) > RECAST:
                    return True
        return False


@dataclass
class Quarter:
    start: date
    end: date
    calendar: str
    filed: date
    form: str
    accn: str
    unit: str
    # item -> (value, the same quarter a year earlier, where it comes from)
    values: dict[str, tuple[float, float | None, str]] = field(default_factory=dict)


def _agree(a: Periods, b: Periods, end: date) -> bool:
    """Two concepts carry the same figures: the filer moved from one tag to the other (Cummins, 10-K against 10-Q)."""
    seen = 0
    for p in a.keys() & b.keys():
        if not 0 <= (end - p[1]).days <= 800:
            continue
        x, y = a[p][-1], b[p][-1]
        if x.unit != y.unit or abs(x.val - y.val) > abs(x.val) * SAME:
            return False
        seen += 1
    # the two contract revenue tags (with and without sales tax) are used for one another (Illinois Tool Works)
    twins = {rows[-1].concept for x in (a, b) for rows in x.values()} == xbrl.CONTRACT_REVENUE
    return seen > 0 or twins


def _pair(concepts: list[_Concept], end: date, recast: bool) -> tuple[Fact | None, Fact | None]:
    """An item's quarter and the one a year earlier, both from the first concept that has the quarter."""
    # a recast year: less the nine months as the next year's 10-Q gives them, or all from the next year's reports
    tries = ((0, 1, False), (1, 1, False)) if recast else ((0, 0, False), (0, 0, True))
    for shift, less, late in tries:
        for c in concepts:
            cur = c.quarter(end, shift=shift, late=late, less=less)
            if cur is None:
                continue
            was, prior = c.before(end), None
            if was is not None:
                # after a recast only a fourth quarter tagged as such is on the new basis, not a difference
                prior = c.quarter(was, shift=1)
                if recast and prior and prior.parts:
                    prior = None
                if prior is None and not recast and not c.recast(was):
                    prior = c.quarter(was)
            return cur, prior if prior and prior.unit == cur.unit else None
        if recast:
            continue
        # the year under one tag, the nine months under another with the same figures
        for a in concepts:
            for p in a.by_end.get(end, []):
                if _days(p) <= QUARTER_DAYS[1] or (long := _filed(a.periods[p], end, late)) is None:
                    continue
                for b in concepts:
                    if b is a or not _agree(a.periods, b.periods, end):
                        continue
                    for q in b.shorter(p):
                        short = _filed(b.periods[q], q[1], late)
                        if short and short.unit == long.unit:
                            cur = _minus(long, short, f"less {short.concept.split(':')[1]} up to the quarter before")
                            was = b.before(end) or a.before(end)
                            prior = next((x for c in (a, b) if was and (x := c.quarter(was))), None)
                            return cur, prior if prior and prior.unit == cur.unit else None
    return None, None


def _note(f: Fact) -> str:
    if f.concept.startswith("finkit:"):
        return f.formula
    name = f.concept.replace("us-gaap:", "").replace("ifrs-full:", "")
    return f"{name}, {f.formula}" if f.formula else name


def calendar_quarters(periods: list[Period]) -> list[str]:
    """The calendar quarter each fiscal quarter is compared in: the one its middle falls in, one each. Retailers with
    12- and 16-week quarters can have two middles in the same one: the later moves on."""
    out: list[str] = []
    last = -1
    for start, end in periods:
        mid = start + (end - start) / 2
        i = mid.year * 4 + (mid.month - 1) // 3
        if i == last:
            i += 1
        last = i
        out.append(f"{i // 4}Q{i % 4 + 1}")
    return out


def _misscaled(revenue: dict[date, Decimal]) -> set[date]:
    """Quarters whose revenue is about a thousand times off the ones after it (Tigo Energy tagged thousands as
    millions for three years). Read from the newest back; a real jump in sales is rarely that close to a thousand."""
    ends = sorted(revenue, reverse=True)
    out: set[date] = set()
    after = [median([revenue[e] for e in ends[:5]])] if ends else []
    for e in ends:
        ratio = revenue[e] / median(after[-4:])
        off: Decimal | int = 1
        if 200 < ratio < 5000:
            off = 1000
        elif Decimal("0.0002") < ratio < Decimal("0.005") and any(revenue[x] > 200 * revenue[e] for x in ends if x < e):
            off = Decimal("0.001")  # sales were that high before too, so this is not a company starting to sell
        if off != 1:
            out.add(e)
        after.append(revenue[e] / off)
    return out


def _total_tags(cf: dict[str, Any], flows: dict[str, list[str]], instants: dict[str, list[str]]) -> list[str]:
    """The revenue tags that carry the latest year's total, for a filer whose 10-Qs give it under another tag than its
    10-K (Sempra): `with_bank_revenue` then takes the total in the quarters too, not contract revenue only."""
    annual = xbrl.annual_items(cf, flows=flows, instants=instants).get("revenue", {})
    if not annual or not flows.get("revenues_total"):
        return []
    end = max(annual)
    values = {c: v.get(end) for c in flows["revenue"] if (v := xbrl.annual_values(cf, c, flow=True))}
    return [c for c, f in values.items() if f and f.val == annual[end].val and c not in xbrl.CONTRACT_REVENUE]


def build(
    cf: dict[str, Any],
    *,
    flows: dict[str, list[str]] | None = None,
    instants: dict[str, list[str]] | None = None,
    financial: bool = False,
) -> list[Quarter]:
    """Every fiscal quarter in a company's facts (corrected: `filings.read`), oldest first."""
    flows = flows or xbrl.FLOW_CONCEPTS | metrics.EXTRA_FLOWS
    instants = instants or xbrl.INSTANT_CONCEPTS | metrics.EXTRA_INSTANTS
    known: dict[str, _Concept] = {}

    def concept(name: str) -> _Concept:
        if name not in known:
            known[name] = _Concept(_periods(cf, name))
        return known[name]

    if total := _total_tags(cf, flows, instants):
        flows = {**flows, "revenues_total": list(dict.fromkeys([*flows.get("revenues_total", []), *total]))}
    series = {k: [c for n in names if (c := concept(n)).periods] for k, names in flows.items()}
    anchors = [c for k in ("revenue", "revenues_total", "net_interest_income", "net_income") for c in series.get(k, [])]
    sales = [c for k in ("revenue", "revenues_total") for c in series.get(k, [])]
    ends = sorted({e for c in anchors for e in c.by_end if e.year > 2005})
    now: metrics.Items = {k: {} for k in flows}
    ago: metrics.Items = {k: {} for k in flows}
    for e in ends:
        recast = any(c.recast(e) for c in sales)
        for k, cs in series.items():
            cur, prior = _pair(cs, e, recast)
            if cur:
                now[k][e] = cur
            if prior:
                ago[k][e] = prior
    for items in (now, ago):
        items.update(xbrl.with_bank_revenue(items))
        items.update(metrics.normalize(items, financial=financial))
    for k, names in instants.items():
        now[k] = {}
        for n in names:
            points: dict[date, list[Fact]] = defaultdict(list)
            for f in xbrl.facts(cf, n):
                if f.start is None:
                    points[f.end].append(f)
            for e, rows in points.items():
                if e not in now[k] and (f := _filed(rows, e, False)):
                    now[k][e] = f

    revenue = now.get("revenue", {})
    scaled = _misscaled({e: f.val for e, f in revenue.items() if f.val > 0})
    kept: list[date] = []
    for e in sorted(revenue):
        f = revenue[e]
        if f.start is None or (f.val <= 0 and f.formula):
            continue  # a year less more than the year: the two are on different bases
        if f.val == 0 and any(0 < abs((e - x).days) < 380 and r.val > 10**7 for x, r in revenue.items()):
            continue  # an empty cell tagged as zero
        if e in scaled:
            continue  # tagged in thousands instead of dollars, or the other way round
        if kept and (e - kept[-1]).days < 45:  # the same quarter under two dates
            if len([k for k in now if e in now[k]]) > len([k for k in now if kept[-1] in now[k]]):
                kept[-1] = e
            continue
        kept.append(e)

    out: list[Quarter] = []
    labels = calendar_quarters([(revenue[e].start, e) for e in kept])  # type: ignore[misc]
    for e, label in zip(kept, labels, strict=True):
        f = revenue[e]
        # the first report with the quarter's sales, even when a later one is where the figure comes from
        own = f
        while own.parts:
            own = own.parts[0]
        first = min(
            (x for p in concept(own.concept).by_end.get(e, []) for x in concept(own.concept).periods[p]),
            key=lambda x: (x.filed, x.accn),
            default=f,
        )
        q = Quarter(f.start, e, label, first.filed, first.form, first.accn, f.unit)  # type: ignore[arg-type]

        def put(item: str, cur: Fact | None, prior: Fact | None = None, q: Quarter = q) -> None:
            if cur and cur.unit == q.unit:
                same = prior and prior.unit == q.unit
                q.values[item] = (float(cur.val), float(prior.val) if same and prior else None, _note(cur))

        def flow(item: str, *keys: str, e: date = e, put: Callable[..., None] = put) -> None:
            k = next((k for k in keys if e in now.get(k, {})), None)
            if k:
                put(item, now[k][e], ago.get(k, {}).get(e))

        for item in ("revenue", "cost_of_revenue", "gross_profit", "rd_expense", "operating_income", "net_income"):
            flow(item, item)
        flow("sbc", "sbc")
        flow("operating_cash_flow", "operating_cash_flow")
        flow("depreciation", "depreciation_amortization", "depreciation_alt")
        flow("capex", "capex", "capex_alt")
        for item in ("receivables", "payables", "book_equity"):
            put(item, now[item].get(e))
        _sums(now, e, q)
        out.append(q)
    return out


def _sums(now: metrics.Items, e: date, q: Quarter) -> None:
    """Balance-sheet items made of several facts: inventory by component, cash with securities, total debt."""

    def total(item: str, facts: list[Fact]) -> None:
        facts = [f for f in facts if f.unit == q.unit]
        if facts:
            q.values[item] = (float(sum(f.val for f in facts)), None, " + ".join(_note(f) for f in facts))

    parts = lambda *ks: [f for k in ks if (f := now.get(k, {}).get(e))]  # noqa: E731
    total("inventory", parts("inventory") or parts("inventory_finished", "inventory_wip", "inventory_raw"))
    if e in now.get("cash", {}):
        total("cash", parts("cash", "marketable_securities"))
    if debt := metrics._debt(now, e):
        total("debt", debt[1])


# --------------------------------------------------------------------------- store


def store(con: sqlite3.Connection, ticker: str, quarters: list[Quarter]) -> int:
    """Replace one company's quarters, and its latest-quarter metrics. Returns the values written."""
    con.execute("DELETE FROM quarter_value WHERE ticker=?", (ticker,))
    con.execute("DELETE FROM quarter WHERE ticker=?", (ticker,))
    con.executemany(
        "INSERT INTO quarter VALUES (?,?,?,?,?,?,?,?)",
        [
            (ticker, q.end.isoformat(), q.start.isoformat(), q.calendar, q.filed.isoformat(), q.form, q.accn, q.unit)
            for q in quarters
        ],
    )
    notes = {v[2] for q in quarters for v in q.values.values()}
    con.executemany("INSERT OR IGNORE INTO quarter_source (text) VALUES (?)", [(n,) for n in sorted(notes)])
    ids = {n: con.execute("SELECT id FROM quarter_source WHERE text=?", (n,)).fetchone()[0] for n in notes}
    rows = [
        (ticker, item, q.end.isoformat(), value, prior, ids[note])
        for q in quarters
        for item, (value, prior, note) in q.values.items()
    ]
    con.executemany("INSERT INTO quarter_value VALUES (?,?,?,?,?,?)", rows)
    latest(con, ticker)
    con.commit()
    return len(rows)


def load_sec(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str] | None = None,
    *,
    progress: Callable[[str], None] = print,
) -> dict[str, str]:
    """Quarters for each ticker (every company by default) without touching its annual figures: for a database ingested
    before quarters were kept. `vce ingest` stores them too. Returns {ticker: error}."""
    from . import corrections, filings, ingest

    fixes, predecessors = corrections.load(), ingest.load_predecessors()
    if tickers is None:
        tickers = [r[0] for r in con.execute("SELECT ticker FROM company ORDER BY ticker")]
    failed: dict[str, str] = {}
    for t in tickers:
        try:
            cik = ingest.find_cik(con, client, t)
            profile = client.company_profile(cik)
            fix = fixes.get(t, corrections.Correction())
            facts = ingest.company_facts(client, cik, predecessors.get(t, []))
            facts = filings.read(client, cik, facts, profile.get("country"), fix).facts
            n = from_facts(con, t, facts, fix, financial=metrics.is_financial(profile.get("sic")))
            progress(f"{t}: {n} quarterly values")
        except EdgarError as e:
            failed[t] = str(e)
            progress(f"{t}: failed ({e})")
    return failed


def from_facts(con: sqlite3.Connection, ticker: str, facts: dict[str, Any], fix: Any, *, financial: bool) -> int:
    flows = xbrl.FLOW_CONCEPTS | metrics.EXTRA_FLOWS | fix.flows()
    return store(con, ticker, build(facts, flows=flows, financial=financial))


# --------------------------------------------------------------------------- read

Row = dict[str, tuple[float, float | None]]  # item -> (value, a year earlier)


def _v(row: Row, item: str, i: int = 0) -> float | None:
    return row[item][i] if item in row else None


def _of_revenue(row: Row, item: str, i: int = 0) -> float | None:
    rev, v = _v(row, "revenue", i), _v(row, item, i)
    return v / rev if rev and rev > 0 and v is not None else None


def _growth(row: Row) -> float | None:
    rev, prior = row.get("revenue", (None, None))
    return rev / prior - 1 if rev is not None and prior and prior > 0 else None


def _fcf_margin(row: Row) -> float | None:
    ocf, capex = _of_revenue(row, "operating_cash_flow"), _of_revenue(row, "capex")
    return ocf - abs(capex) if ocf is not None and capex is not None else None


def _capex(row: Row) -> float | None:
    v = _of_revenue(row, "capex")
    return abs(v) if v is not None else None


def _inventory_days(row: Row) -> float | None:
    inv, rev = _v(row, "inventory"), _v(row, "revenue")
    cost, gross = _v(row, "cost_of_revenue"), _v(row, "gross_profit")
    if cost is None and rev is not None and gross is not None:
        cost = rev - gross
    return inv / cost * 365 / 4 if inv is not None and cost and cost > 0 else None


def _working_capital(row: Row) -> float | None:
    ar, ap, rev = _v(row, "receivables"), _v(row, "payables"), _v(row, "revenue")
    if ar is None or ap is None or not rev or rev <= 0:
        return None
    return (ar + (_v(row, "inventory") or 0) - ap) / (4 * rev)


# The quarterly version of the annual metrics of the same name
RATIOS: dict[str, Callable[[Row], float | None]] = {
    "revenue_growth": _growth,
    "gross_margin": lambda r: _of_revenue(r, "gross_profit"),
    "operating_margin": lambda r: _of_revenue(r, "operating_income"),
    "fcf_margin": _fcf_margin,
    "capex_pct_revenue": _capex,
    "rd_pct_revenue": lambda r: _of_revenue(r, "rd_expense"),
    "sbc_pct_revenue": lambda r: _of_revenue(r, "sbc"),
    "inventory_days": _inventory_days,
    "owc_pct_revenue": _working_capital,
}


def _step(a: str, b: str) -> int:
    """Quarters from calendar quarter `a` to `b`."""
    return (int(b[:4]) - int(a[:4])) * 4 + int(b[5]) - int(a[5])


def latest(con: sqlite3.Connection, ticker: str) -> None:
    """Keep the newest quarter's growth, its change on the quarter before, and the change in operating margin on a year
    earlier as company metrics (`metrics.QUARTERLY`), so that segments, the screener and comparisons have them."""
    keys = tuple(metrics.QUARTERLY)
    con.execute(
        f"DELETE FROM observation WHERE entity_type='company' AND entity_id=? AND metric_key IN ({','.join('?' * len(keys))})",
        (ticker, *keys),
    )
    data = _load(con, [ticker]).get(ticker)
    newest = con.execute(
        "SELECT MAX(period_end) FROM observation WHERE entity_type='company' AND entity_id=? AND metric_key='revenue' "
        "AND source!='sample'",
        (ticker,),
    ).fetchone()[0]
    if not data:
        return
    q, row = data[-1]
    if newest and (date.fromisoformat(newest) - date.fromisoformat(q["period_end"])).days > 45:
        return  # it stopped reporting quarters, or its last ones could not be read
    out: dict[str, float] = {}
    if (g := _growth(row)) is not None:
        out["quarter_growth"] = g
        if (
            len(data) > 1
            and _step(data[-2][0]["calendar"], q["calendar"]) == 1
            and (p := _growth(data[-2][1])) is not None
        ):
            out["quarter_acceleration"] = g - p
    m, was = _of_revenue(row, "operating_income"), _of_revenue(row, "operating_income", 1)
    if m is not None and was is not None:
        out["quarter_margin_change"] = m - was
    con.executemany(
        """INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source, detail)
           VALUES ('company',?,?,?,?,NULL,?,?)""",
        [
            (
                ticker,
                k,
                q["period_end"],
                v,
                metrics.SEC_QUARTER,
                f"quarter to {q['period_end']} ({q['form']} filed {q['filed']})",
            )
            for k, v in out.items()
        ],
    )


def _load(
    con: sqlite3.Connection, tickers: list[str] | None = None, ctx: dict[str, Any] | None = None
) -> dict[str, list[tuple[dict[str, Any], Row]]]:
    """{ticker: [(quarter, items), ...]}, oldest first. With `ctx` (a snapshot), every company is read once."""
    if ctx is not None:
        if "quarters" not in ctx:
            ctx["quarters"] = _load(con)
        return ctx["quarters"] if tickers is None else {t: q for t in tickers if (q := ctx["quarters"].get(t))}
    where, args = "", []
    if tickers is not None:
        if not tickers:
            return {}
        where, args = f"WHERE ticker IN ({','.join('?' * len(tickers))})", tickers
    rows: dict[tuple[str, str], Row] = defaultdict(dict)
    for t, end, item, v, p in con.execute(
        f"SELECT ticker, period_end, item, value, prior FROM quarter_value {where}", args
    ):
        rows[t, end][item] = (v, p)
    out: dict[str, list[tuple[dict[str, Any], Row]]] = {}
    for q in con.execute(f"SELECT * FROM quarter {where} ORDER BY ticker, period_end", args):
        out.setdefault(q["ticker"], []).append((dict(q), rows[q["ticker"], q["period_end"]]))
    return out


def company_view(con: sqlite3.Connection, ticker: str, ctx: dict[str, Any] | None = None) -> dict[str, Any]:
    """One company's quarters as columns: `items` with the year-earlier figure of each, and `metrics` (RATIOS)."""
    row = con.execute("SELECT ticker FROM company WHERE ticker=?", (ticker.upper(),)).fetchone()
    if not row:
        raise queries.NotFound(f"company '{ticker}'")
    t = row[0]
    data = _load(con, [t], ctx).get(t, [])
    items = [i for i in ITEMS if any(i in r for _, r in data)]
    sources: dict[str, str] = {}
    if data and ctx is None:  # where the newest quarter's figures come from (left out of snapshots)
        sources = dict(
            con.execute(
                "SELECT v.item, s.text FROM quarter_value v JOIN quarter_source s ON s.id = v.source_id "
                "WHERE v.ticker=? AND v.period_end=?",
                (t, data[-1][0]["period_end"]),
            ).fetchall()
        )
    ratios = {k: [f(r) for _, r in data] for k, f in RATIOS.items()}
    return {
        "ticker": t,
        "unit": data[-1][0]["unit"] if data else None,
        "quarters": [{k: q[k] for k in ("calendar", "period_start", "period_end", "filed", "form")} for q, _ in data],
        "items": {
            i: {
                "label": ITEMS[i],
                "values": [_v(r, i) for _, r in data],
                **({"prior": [_v(r, i, 1) for _, r in data]} if i in FLOW_ITEMS else {}),
                **({"source": sources[i]} if i in sources else {}),
            }
            for i in items
        },
        "metrics": {k: v for k, v in ratios.items() if any(x is not None for x in v)},
    }


def link_view(
    con: sqlite3.Connection, link_id: str, rules: queries.Rules | None = None, ctx: dict[str, Any] | None = None
) -> dict[str, Any]:
    """A segment, industry or sector by calendar quarter: medians of RATIOS under the same rules as `queries.segment`,
    the revenue pool with like-for-like growth, and the part of companies whose growth sped up on the quarter before.

    Today's companies and shares are used throughout. Companies that report to the SEC once a year have no quarters,
    so `companies` counts those that do."""
    rules = rules or queries.Rules()
    idx = queries._index(con, queries._chain_of_link(con, link_id), ctx)
    data = queries._data(con, ctx)
    shares = idx.shares(link_id)
    cos = queries.segment(data, shares, rules)["companies"]
    core = {t for t, c in cos.items() if c["core"]}
    fx = queries.Fx(con)
    quarters = _load(con, list(shares), ctx)
    at: dict[str, dict[str, tuple[dict[str, Any], Row]]] = defaultdict(dict)  # calendar quarter -> ticker -> figures
    growth: dict[str, dict[str, float]] = defaultdict(dict)
    for t, qs in quarters.items():
        for q, r in qs:
            at[q["calendar"]][t] = (q, r)
            if (g := _growth(r)) is not None:
                growth[q["calendar"]][t] = g
    active = len(quarters)
    labels = sorted(at)
    while labels and len(at[labels[0]]) < 0.5 * active:  # the first years, with a few early filers
        labels.pop(0)
    while labels and len(at[labels[-1]]) < 0.2 * active:  # a quarter hardly anyone has reported yet
        labels.pop()
    if labels:  # no gaps, so that the axis is even
        n = _step(labels[0], labels[-1])
        first = int(labels[0][:4]) * 4 + int(labels[0][5]) - 1
        labels = [f"{(first + i) // 4}Q{(first + i) % 4 + 1}" for i in range(n + 1)]
    out: dict[str, Any] = {
        "link_id": link_id,
        "quarters": labels,
        "companies": active,
        "yearly_only": len(shares) - active,
        "coverage": [],
        "complete": [],
        "pool_usd": [],
        "growth_like_for_like": [],
        "speeding_up": [],
        "metrics": {k: {f: [] for f in ("median", "p25", "p75", "n", "mean", "rev_wmean")} for k in RATIOS},
    }
    for i, label in enumerate(labels):
        here = at.get(label, {})
        usd: dict[str, float] = {}
        now = then = 0.0
        for t, (q, r) in here.items():
            rate, _ = fx.to_usd(1.0, q["unit"], q["period_end"])
            rev, prior = r.get("revenue", (None, None))
            if rate is None or rev is None:
                continue
            usd[t] = rev * rate * shares[t]
            if prior is not None:
                now += usd[t]
                then += prior * rate * shares[t]
        out["coverage"].append(len(here) / active)
        out["complete"].append(len(here) >= 0.8 * active)
        out["pool_usd"].append(sum(usd.values()))
        out["growth_like_for_like"].append(now / then - 1 if then > 0 else None)
        was = growth.get(labels[i - 1], {}) if i else {}
        both = [t for t in growth.get(label, {}) if t in was]
        ok = len(both) >= rules.min_median
        out["speeding_up"].append(sum(growth[label][t] > was[t] for t in both) / len(both) if ok else None)
        for k, f in RATIOS.items():
            have = {t: v for t, (_, r) in here.items() if (v := f(r)) is not None}
            who = [t for t in have if t in core]
            if len(who) < rules.min_median:
                who = list(have)
            use = [have[t] for t in who]
            m = out["metrics"][k]
            m["n"].append(len(use))
            ok = len(use) >= rules.min_median
            for name, p in (("median", 0.5), ("p25", 0.25), ("p75", 0.75)):
                m[name].append(queries.quantile(use, p) if ok else None)
            av = queries.averages(use, [usd.get(t) for t in who], [None] * len(use), rules.min_median)
            for name in ("mean", "rev_wmean"):
                m[name].append(av[name] if ok else None)
    out["metrics"] = {k: m for k, m in out["metrics"].items() if any(v is not None for v in m["median"])}
    return out


# --------------------------------------------------------------------------- check


def mismatches(con: sqlite3.Connection, limit: float = 0.02) -> list[dict[str, Any]]:
    """Fiscal years whose four quarters don't add up to the year's revenue (more than `limit` off), newest first."""
    out = []
    data = _load(con)
    for t, end, year in con.execute(
        "SELECT entity_id, period_end, value FROM observation WHERE entity_type='company' AND metric_key='revenue' "
        "AND source='sec' AND value > 0 ORDER BY period_end DESC"
    ).fetchall():
        ends = [q["period_end"] for q, _ in data.get(t, [])]
        if end not in ends or (i := ends.index(end)) < 3:
            continue
        four = data[t][i - 3 : i + 1]
        if (date.fromisoformat(end) - date.fromisoformat(four[0][0]["period_start"])).days > 380:
            continue  # one of them is missing
        total = sum(r["revenue"][0] for _, r in four)
        if abs(total / year - 1) > limit:
            out.append({"ticker": t, "period_end": end, "year": year, "quarters": total})
    return out
