"""Profit by reported business segment: from the filings, and as a margin for each of a company's placements.

Filed side (`vce segments`): the segment note of the latest annual report, of the one three years before it (each gives
three fiscal years) and of a newer 10-Q (for the last twelve months). Companies choose their own measure of segment profit,
so the best one that covers the company is kept (`MEASURES`), with its name.

Read side (`Margins`): a placement's `profit` in the chain YAML names the reported segments it belongs to; without it its
`members` count when they are business segments. Its operating margin is then

    the segments' filed profit / their filed revenue  +  (company margin - all segments' filed profit / company revenue)

The second part spreads what the segments' figures leave out (head office, share-based pay, amortization, and for
gross profit all operating costs) over them by revenue, so a company's segments add up to its own operating profit
whatever measure it files. Every placement says what its margin rests on (`source`):

- reported: the placement is these reported segments (its share of revenue comes from them too)
- wider: it is a part of them, so it gets the margin of the larger segment
- company: no usable segment profit; the company's own margin
- whole: the whole company is in the segment, so its own margin is the right one

Years and last twelve months that no filing gives keep the distance to the company's margin of the nearest one that does.
"""

from __future__ import annotations

import json
import re
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Iterable
from datetime import date, timedelta
from itertools import combinations
from typing import TYPE_CHECKING, Any

from finkit.edgar import EdgarClient, EdgarError

from . import filings, segments

if TYPE_CHECKING:
    from .queries import ChainIndex

KEY = "segment_profit"  # the company attribute
# best first: what is nearest to operating income
MEASURES = {
    "operating": "operating profit",
    "pretax": "pre-tax profit",
    "ebitda": "EBITDA",
    "contribution": "contribution profit",
    "net": "net profit",
    "gross": "gross profit",
}
COVERED = 0.85  # the segments with a profit must make up this much of the company's revenue
OLDER = 3  # fiscal years between the two annual reports read
NEAR = 7  # days two period ends may differ and still be the same period (52/53-week years)
SMALLEST = 0.5  # a wider segment must have at least this part of the placement's revenue to speak for it
THIN = 0.05  # below this company margin, profit says little about how its value splits

_SEGMENT = re.compile(r"(^|:)(StatementBusinessSegmentsAxis|SegmentsAxis)$")
_GEOGRAPHY = re.compile(r"(^|:)StatementGeographicalAxis$")
_HOME = {frozenset({"US", "NonUsMember"}), frozenset({"US", "NonUs"})}  # the two halves an oil major reports by
_NOT = re.compile(
    r"Percent|PerShare|NonOper|Nonoper|TaxExpense|TaxesExpense|Discontinued|DisposalGroup|Goodwill|Impairment"
    r"|IncreaseDecrease|SpecialItem|IdentifiedItems|(?<!Portion)AttributableTo(Nonredeemable|Redeemable)?Noncontrolling|ProfitLossOfAssociates|Margin$|Rate$"
)
_KINDS = [
    ("ebitda", re.compile(r"EBITDA|Ebitda|(Income|Earnings|Profit).*[Bb]efore.*Depreciation")),
    ("gross", re.compile(r"GrossProfit")),
    (
        "operating",
        re.compile(
            r"Operating(Income|Profit|Earnings)(?!Expense)|OperatingActivities$|Segment(Income|Profit|Earnings)(Loss)?$"
            r"|EBITA?($|Adj)|Ebita?($|Adj)|Before(Automotive)?Interest(And|Expense)?.*Tax|BeforeIncomeTaxesInterest"
        ),
    ),
    ("pretax", re.compile(r"(Income|Earnings|Profit).*Before(Income)?Tax|PretaxIncome|PreTaxIncome")),
    ("contribution", re.compile(r"Contribution(Profit|Margin)(Loss)?$")),
    (
        "net",
        re.compile(
            r"^(Adjusted)?(NetIncomeLoss|ProfitLoss)$|^IncomeLoss(FromContinuingOperations)?(IncludingPortion"
            r"AttributableToNoncontrollingInterest)?$"
        ),
    ),
]
# keys of members that add up others
_TOTAL = re.compile(r"^(reportable|operating|all|total)$|^(reportable|total)aggregation")


def measure_of(concept: str) -> str | None:
    """Which kind of profit an XBRL concept is, or None when it is not a segment's profit."""
    if _NOT.search(concept) or re.search(r"^Other|OtherOperating|OtherIncome|OtherNon", concept):
        return None
    return next((kind for kind, rx in _KINDS if rx.search(concept)), None)


def key_of(member: str) -> str:
    """'amzn:AmazonWebServicesSegmentMember' -> 'amazonwebservices': filers move the word Segment around and change
    prefixes between years and between tables."""
    name = re.sub(r"Member$", "", member.split(":")[-1])
    return re.sub(r"Segments?(?=$|[A-Z])", "", name).lower() or name.lower()


# ---- the filing

Period = tuple[date, date]
# (concept, variant) -> period -> segment key (None: the whole company) -> value
Facts = dict[tuple[str, str], dict[Period, dict[str | None, float]]]


def read(xml: bytes) -> tuple[Facts, dict[str, str]]:
    """Revenue and profit by segment over every period in an XBRL instance, and {segment key: label}.

    The variants keep apart figures a filing gives for a segment (`plain`), marked as operating segments (`operating`, often
    with sales to other segments; `external` without them) and split in home and abroad (`halves`, added up)."""
    root = ET.fromstring(xml)
    contexts: dict[str, tuple[Period, str, str | None, str | None]] = {}  # id -> period, variant, segment, half
    labels: dict[str, str] = {}
    for cx in root.findall("xbrli:context", segments.NS):
        p = cx.find("xbrli:period", segments.NS)
        s, e = (p.find(f"xbrli:{k}", segments.NS) if p is not None else None for k in ("startDate", "endDate"))
        if (
            s is None
            or e is None
            or not s.text
            or not e.text
            or cx.find(".//xbrldi:typedMember", segments.NS) is not None
        ):
            continue
        variant, seg, half, ok = "plain", None, None, True
        for m in cx.findall(".//xbrldi:explicitMember", segments.NS):
            axis, member = (m.get("dimension") or "").split(":")[-1], (m.text or "").strip()
            if _SEGMENT.search(axis):
                seg = member
            elif "Consolidation" in axis and re.search(r":OperatingSegments(ExcludingIntersegment\w*)?Member$", member):
                variant = "external" if "Excluding" in member else "operating"
            elif _GEOGRAPHY.search(axis):
                half = member.split(":")[-1]
            else:
                ok = False
        if not ok or (seg is None and (half or variant != "plain")):
            continue
        key = key_of(seg) if seg else None
        if seg and key:
            labels.setdefault(key, segments.label(seg))
        period = (date.fromisoformat(s.text.strip()), date.fromisoformat(e.text.strip()))
        contexts[cx.get("id") or ""] = (period, "halves" if half else variant, key, half)
    out: Facts = {}
    halves: dict[tuple[str, Period, str], dict[str, float]] = {}
    for el in root:
        cx = contexts.get(el.get("contextRef") or "")
        concept = el.tag.split("}")[-1]
        if cx is None or not el.text or not (concept in segments.REVENUE or (cx[2] and measure_of(concept))):
            continue
        if not re.search(r"(?i)^(?!.*(share|pure))", el.get("unitRef") or ""):
            continue
        try:
            value = float(el.text.strip())
        except ValueError:
            continue
        period, variant, key, half = cx
        if half and key:
            halves.setdefault((concept, period, key), {}).setdefault(half, value)
        else:
            out.setdefault((concept, variant), {}).setdefault(period, {}).setdefault(key, value)
    for (concept, period, key), by in halves.items():
        if frozenset(by) in _HOME:
            out.setdefault((concept, "halves"), {}).setdefault(period, {})[key] = sum(by.values())
    return out, labels


def _at(by: dict[Period, dict[str | None, float]], end: date, days: tuple[int, int]) -> dict[str | None, float]:
    for (s, e), got in by.items():
        if abs((e - end).days) <= NEAR and days[0] <= (e - s).days <= days[1]:
            return got
    return {}


def _parts(items: dict[str, tuple[float, float]]) -> dict[str, tuple[float, float]]:
    """Segments without those that only add up others: by name, or because both figures are the sum of some others'."""
    items = {k: v for k, v in items.items() if len(items) == 1 or not _TOTAL.search(k)}
    if len(items) > 12:
        return items
    for k, (rev, prof) in sorted(items.items(), key=lambda x: -abs(x[1][0])):
        rest = [v for o, v in items.items() if o != k and v[0]]
        near = max(abs(rev) * 1e-3, 1.0)
        if rev and any(
            abs(sum(v[0] for v in c) - rev) <= near and abs(sum(v[1] for v in c) - prof) <= near
            for n in range(2, len(rest) + 1)
            for c in combinations(rest, n)
        ):
            return _parts({o: v for o, v in items.items() if o != k})
    return items


def _total(facts: Facts, end: date, days: tuple[int, int]) -> float | None:
    totals = [v for (c, _), by in facts.items() if c in segments.REVENUE and (v := _at(by, end, days).get(None))]
    return max(totals, default=None)


ANNUAL_DAYS = (350, 380)


def pick(facts: Facts, end: date, days: tuple[int, int] = ANNUAL_DAYS) -> dict[str, Any] | None:
    """The best segment profit for the period ending `end`: {measure, concept, variant, revenue, total, items}, where items is
    {segment: (revenue, profit)}. None when no measure covers enough of the company."""
    total = _total(facts, end, days)
    revenues = [
        (name, {k: v for k, v in _at(by, end, days).items() if k is not None})
        for name, by in facts.items()
        if name[0] in segments.REVENUE
    ]
    best: tuple[Any, dict[str, Any]] | None = None
    for name, by in facts.items():
        kind = measure_of(name[0])
        profit = {k: v for k, v in _at(by, end, days).items() if k is not None}
        if kind is None or name[0] in segments.REVENUE or not profit:
            continue
        for rev_name, rev in revenues:
            both = _parts({k: (rev[k], profit[k]) for k in profit if rev.get(k)})
            size = sum(r for r, _ in both.values())
            base = total or size
            if len(both) < 2 or base <= 0 or size < COVERED * base:
                continue
            rank = (
                -list(MEASURES).index(kind),
                name[0] == "OperatingIncomeLoss",
                len(both),
                -round(abs(size / base - 1), 3),  # without sales between segments, when the filing gives that
                -len(name[0]),
            )
            if best is None or rank > best[0]:
                best = (
                    rank,
                    {
                        "measure": kind,
                        "concept": name[0],
                        "variant": name[1],
                        "revenue": list(rev_name),
                        "total": base,
                        "items": both,
                    },
                )
    return best[1] if best else None


def last_twelve_months(annual: Facts, fy: dict[str, Any], fy_end: date, quarter: Facts, end: date) -> dict | None:
    """The segments over the twelve months to `end`: the fiscal year, plus the year to date, less the same part of the year
    before, both from the 10-Q. None unless the 10-Q has every segment in the annual report's own measure."""
    names = {"revenue": tuple(fy["revenue"]), "profit": (fy["concept"], fy["variant"])}
    ytd = (end - fy_end).days
    days = (ytd - 10, ytd + 10)
    before = end - timedelta(days=365)

    def change(name: tuple[str, str], key: str | None) -> float | None:
        by = quarter.get(name, {})
        now, then = _at(by, end, days).get(key), _at(by, before, days).get(key)
        return None if now is None or then is None else now - then

    items = {}
    for k, (rev, prof) in fy["items"].items():
        a, b = change(names["revenue"], k), change(names["profit"], k)
        if a is None or b is None or rev + a <= 0:
            return None
        items[k] = (rev + a, prof + b)
    now, then = _total(quarter, end, days), _total(quarter, before, days)
    size = sum(r for r, _ in items.values())
    total = fy["total"] + now - then if now and then else size
    return {**fy, "total": total, "items": items} if size >= COVERED * total else None


def _period(got: dict[str, Any], labels: dict[str, str], end: date, kind: str, source: dict[str, str]) -> dict:
    return {
        "period": end.isoformat(),
        "kind": kind,
        "form": source["form"],
        "url": source["url"],
        "measure": got["measure"],
        "concept": got["concept"],
        "total": got["total"],
        "items": [
            {"key": k, "label": labels.get(k, k), "revenue": r, "profit": p}
            for k, (r, p) in sorted(got["items"].items(), key=lambda x: -x[1][0])
        ],
    }


def build(docs: list[tuple[dict[str, str], bytes]], quarter: tuple[dict[str, str], bytes] | None) -> list[dict]:
    """Segment profit by period, newest first, from annual reports (newest first) and a 10-Q newer than them."""
    out: dict[str, dict] = {}
    ltm = None
    for n, (filing, xml) in enumerate(docs):
        facts, labels = read(xml)
        end = date.fromisoformat(filing["period"])
        ends = {e for by in facts.values() for s, e in by if ANNUAL_DAYS[0] <= (e - s).days <= ANNUAL_DAYS[1]}
        for e in sorted(ends, reverse=True):
            if e > end + timedelta(days=NEAR) or any(abs((date.fromisoformat(p) - e).days) <= 45 for p in out):
                continue
            if got := pick(facts, e):
                out[e.isoformat()] = _period(got, labels, e, "fy", filing)
        if n == 0 and quarter and (fy := pick(facts, end)):
            q_end = date.fromisoformat(quarter[0]["period"])
            if got := last_twelve_months(facts, fy, end, read(quarter[1])[0], q_end):
                ltm = _period(got, labels, q_end, "ltm", quarter[0])
    return [*([ltm] if ltm else []), *(out[p] for p in sorted(out, reverse=True))]


def fetch(client: EdgarClient, cik: int, annual: dict[str, str]) -> list[dict]:
    """Segment profit from a company's filings; `annual` is its latest annual report."""
    subs = client.submissions(cik)
    end = date.fromisoformat(annual["period"])
    older = [
        f
        for f in segments.reports(subs, segments.ANNUAL)
        if f["period"] and 0.8 < (end - date.fromisoformat(f["period"])).days / 365.25 <= OLDER + 0.2
    ]
    docs = []
    for f in (annual, *sorted(older, key=lambda f: f["period"])[:1]):
        try:
            source = {**f, "url": filings.folder(cik, f["accession"]) + f["primary"]}
            docs.append((source, filings.read_instance(client, cik, f)))
        except (EdgarError, KeyError):
            if f is annual:
                raise
    latest = segments.latest_annual(subs, segments.PERIODIC)
    quarter = None
    if latest and latest["form"] == "10-Q" and latest["period"] > annual["period"]:
        try:
            source = {**latest, "url": filings.folder(cik, latest["accession"]) + latest["primary"]}
            quarter = (source, filings.read_instance(client, cik, latest))
        except (EdgarError, KeyError):
            pass  # the annual figures stand on their own
    return build(docs, quarter)


def store(con: sqlite3.Connection, ticker: str, periods: list[dict]) -> None:
    con.execute("DELETE FROM attribute WHERE entity_type='company' AND entity_id=? AND key=?", (ticker, KEY))
    if periods:
        con.execute("INSERT INTO attribute VALUES ('company',?,?,?)", (ticker, KEY, json.dumps({"periods": periods})))


def load(con: sqlite3.Connection, tickers: Iterable[str]) -> dict[str, list[dict]]:
    """{ticker: periods}, newest first, for those with segment profit on file."""
    tickers = list(tickers)
    marks = ",".join("?" * len(tickers))
    return {
        r[0]: json.loads(r[1])["periods"]
        for r in con.execute(
            f"SELECT entity_id, value FROM attribute WHERE entity_type='company' AND key='{KEY}' "
            f"AND entity_id IN ({marks})",
            tickers,
        )
    }


# ---- margins of placements


def _of(period: dict, keys: list[str]) -> tuple[float, float] | None:
    """(revenue, profit) of some segments in a period, or None when one is missing."""
    by = {i["key"]: i for i in period["items"]}
    if not keys or any(k not in by for k in keys):
        return None
    return sum(by[k]["revenue"] for k in keys), sum(by[k]["profit"] for k in keys)


def _average(period: dict) -> float:
    return sum(i["profit"] for i in period["items"]) / period["total"]


def _near(a: str, b: str) -> int:
    return abs((date.fromisoformat(a) - date.fromisoformat(b)).days)


class Margins:
    """Operating margins of one chain's placements. `margin` takes the company's own margin for the period and moves it by
    the segment's distance to the company."""

    def __init__(self, con: sqlite3.Connection, idx: ChainIndex):
        self.idx = idx
        self.info: dict[tuple[str, str], dict[str, Any]] = {}  # (leaf, ticker) -> source and what was filed
        self.gaps: dict[tuple[str, str], dict[str, tuple[str, float]]] = {}  # -> {period: (kind, distance)}
        named = {k: v for k, v in idx.profit_members.items() if v}
        filed = load(con, sorted({t for _, t in named}))
        for leaf, members in idx.members.items():
            for t, share in members:
                own = share >= 0.995
                self.info[leaf, t] = {"source": "whole" if own else "company"}
                periods = filed.get(t)
                if own or not periods or (leaf, t) not in named:
                    continue
                keys = sorted({key_of(m) for m in named[leaf, t]})
                gaps, latest = {}, None
                for p in periods:
                    got = _of(p, keys)
                    if not got or got[0] <= 0:
                        continue
                    if latest is None and got[0] / p["total"] < SMALLEST * share:
                        break
                    latest = latest or (p, got)
                    gaps[p["period"]] = (p["kind"], got[1] / got[0] - _average(p))
                if not gaps or latest is None:
                    continue
                self.gaps[leaf, t] = gaps
                p, (rev, prof) = latest
                labels = {i["key"]: i["label"] for i in p["items"]}
                same = idx.share_info[leaf, t]["source"] == "reported" and keys == sorted(
                    {key_of(m) for m in idx.revenue_members[leaf, t]}
                )
                self.info[leaf, t] = {
                    "source": "reported" if same else "wider",
                    "segments": [labels[k] for k in keys],
                    "measure": MEASURES[p["measure"]],
                    "filed_margin": prof / rev,
                    "unallocated": _average(p),  # all segments' filed profit over the company's revenue
                    **{k: p[k] for k in ("kind", "form", "period", "url")},
                }

    def margin(self, leaf: str, ticker: str, own: float | None, period: str | None) -> float | None:
        """The placement's margin in the period, given the company's own."""
        gaps = self.gaps.get((leaf, ticker))
        if own is None or not gaps or period is None:
            return own
        return own + gaps[min(gaps, key=lambda p: (_near(p, period), p))][1]

    def split(self, link_id: str) -> dict[str, list[tuple[str, float]]]:
        """{ticker: [(leaf, share)]} for a link at any level."""
        out: dict[str, list[tuple[str, float]]] = {}
        for leaf in self.idx.leaves(link_id):
            for t, s in self.idx.members.get(leaf, []):
                out.setdefault(t, []).append((leaf, s))
        return out


def worth(m: Margins, own: dict[str, tuple[float | None, str | None]]) -> dict[str, dict[str, float]]:
    """{ticker: {leaf: part of the company's value}} where that is better split by profit than by revenue.

    `own` is each company's latest margin and its period. Only placements with a segment margin are moved, and only when the company
    and the segment both earn enough for a share of profit to mean something; the others keep their revenue share. All of a
    company's parts stay within its whole."""
    out: dict[str, dict[str, float]] = {}
    for leaf, t in m.gaps:
        margin, period = own.get(t, (None, None))
        part = m.margin(leaf, t, margin, period)
        if margin is None or part is None or margin < THIN or part <= 0:
            continue
        share = dict(m.idx.members[leaf])[t]
        out.setdefault(t, {})[leaf] = share * part / margin
    for t, moved in out.items():
        rest = sum(s for leaf, ms in m.idx.members.items() for x, s in ms if x == t and leaf not in moved)
        room, total = max(0.0, 1 - rest), sum(moved.values())
        if total > room:
            out[t] = {leaf: w * room / total for leaf, w in moved.items()}
    return out
