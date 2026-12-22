"""Who a company sells to, as its latest annual report says: customer concentration, and links between companies.

US accounting rules (ASC 280-10-50-42) make a company disclose every customer above 10% of its revenue, but not name
it. Filers tag the figures in XBRL with one member per customer: `crus:AppleMember`, `nvda:CustomerOneMember`. The
companyfacts API leaves dimensional facts out, so this reads the filing's own XBRL instance, like segments.py.

Three steps, so that a better name match never needs a new download:

1. `parse`: every customer member with its share of revenue, in the filing's own words. Stored as filed, as the
   company attribute 'customers' (`vce customers`).
2. `classify`: what a member is: a named customer, an unnamed one ("Customer One"), a group ("Ten Largest
   Customers"), a government or public programme, or not a customer (a class such as "Residential").
3. `resolve`: names are matched to companies in the app through `data/customers.yaml` and exact company names, and
   written to the `customer_link` table. It runs again on every `vce load`.

A name nobody has reviewed is never guessed at: it is stored as 'unreviewed', listed by `vce customers --review`, and
not shown. These links are evidence about two named companies, unlike the hand-drawn flows between segments (flows.py).
"""

from __future__ import annotations

import json
import re
import sqlite3
import xml.etree.ElementTree as ET
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path
from typing import Any

import yaml
from finkit.edgar import EdgarClient, EdgarError

from . import config, filings, segments

NAMED, UNNAMED, GROUP, GOVERNMENT, NOT_CUSTOMER, UNREVIEWED = (
    "named",
    "unnamed",
    "group",
    "government",
    "not_customer",
    "unreviewed",
)
SHOWN = (NAMED, UNNAMED, GROUP, GOVERNMENT)

# ---------------------------------------------------------------- 1. read the filing

CUSTOMER_AXIS = "MajorCustomersAxis"
TYPE_AXIS, BENCHMARK_AXIS = "ConcentrationRiskByTypeAxis", "ConcentrationRiskByBenchmarkAxis"
CUSTOMER_TYPE = "CustomerConcentrationRiskMember"
# concentrations of something other than customers, even when tagged on the customer axis
OTHER_TYPE = re.compile(r"Supplier|Product|Labor|Workforce|Unionized|Reinsur|Lender|Investment")
PERCENT = re.compile(r"Percent")
NOT_A_SHARE = re.compile(r"Threshold|NumberOf|Criteria|Maximum|Minimum")
REVENUE_BENCHMARK = re.compile(r"Revenue|Sales")
NOT_REVENUE = re.compile(r"Receivable|Cost|Purchase|Payable|Premium|Asset")
PART_OF_REVENUE = re.compile(r"Segment|ProductLine|Services|Lease|Rights")  # benchmarks narrower than total revenue
PART_AXIS = re.compile(r"Segment|Product|Geograph|LegalEntity|ConsolidatedEntities|SalesChannel|Acquisition")
OPERATING = {(a.split(":")[-1], m) for a, m in segments.OPERATING}


def _local(name: str | None) -> str:
    return (name or "").split(":")[-1]


@dataclass
class _Context:
    years_ago: int  # 0 for the fiscal year reported on
    member: str | None  # the customer; None for the company's own total
    benchmark: str | None
    kind: str | None  # concentration type
    scope: str | None  # the part of the business the figure covers; None for the whole company


def _years_ago(end: date, period: date) -> int | None:
    """0 when `end` is the fiscal year-end `period`, 1 and 2 for the two before; else None."""
    n = round((period - end).days / 365.25)
    return n if 0 <= n <= 2 and abs((period - end).days - n * 365.25) <= 8 else None


def _context(cx: ET.Element, period: date) -> _Context | None:
    p = cx.find("xbrli:period", segments.NS)
    if p is None:
        return None
    s, e, at = (p.find(f"xbrli:{k}", segments.NS) for k in ("startDate", "endDate", "instant"))
    if at is not None and at.text:
        ago = _years_ago(date.fromisoformat(at.text.strip()[:10]), period)
    elif s is not None and e is not None and s.text and e.text:
        first, last = date.fromisoformat(s.text.strip()[:10]), date.fromisoformat(e.text.strip()[:10])
        ago = _years_ago(last, period) if 350 <= (last - first).days <= 380 else None
    else:
        return None
    if ago is None or cx.find(".//xbrldi:typedMember", segments.NS) is not None:
        return None
    dims = {
        _local(m.get("dimension")): (m.text or "").strip() for m in cx.findall(".//xbrldi:explicitMember", segments.NS)
    }
    dims = {a: m for a, m in dims.items() if (a, m) not in OPERATING}
    kind, benchmark = _local(dims.pop(TYPE_AXIS, None)) or None, _local(dims.pop(BENCHMARK_AXIS, None)) or None
    member = dims.pop(CUSTOMER_AXIS, None)
    if member is None and kind == CUSTOMER_TYPE:
        # some filers put the customer on another axis, as a member of their own (Century Aluminum: Glencore)
        own = [a for a, m in dims.items() if not PART_AXIS.search(a) and not re.match(r"(us-gaap|srt|country|ecd):", m)]
        if len(own) == 1:
            member = dims.pop(own[0])
    if "RangeAxis" in dims or (kind and OTHER_TYPE.search(kind)):
        return None
    if any(not PART_AXIS.search(a) for a in dims):
        return None  # a cut this doesn't know, such as related parties or a contract type
    if member is None and (kind or benchmark or dims):
        return None  # only the company's own total is of use without a customer
    return _Context(ago, member, benchmark, kind, ", ".join(segments.label(m) for m in dims.values()) or None)


def _basis(concept: str, cx: _Context) -> str | None:
    """What a percentage is a share of: 'revenue', 'part' (of revenue), 'receivables', or None for anything else."""
    of = cx.benchmark or ("" if concept.startswith("ConcentrationRiskPercentage") else concept)
    if re.search(r"Receivable", of) or (not of and cx.kind and "Credit" in cx.kind):
        return "receivables"
    if NOT_REVENUE.search(of) or (of and not REVENUE_BENCHMARK.search(of)):
        return None
    if not of and not cx.kind:
        return None
    return "part" if cx.scope or (cx.benchmark and PART_OF_REVENUE.search(cx.benchmark)) else "revenue"


def _number(text: str | None) -> float | None:
    try:
        return float((text or "").strip())
    except ValueError:
        return None


def parse(xml: bytes, period_end: str) -> list[dict[str, Any]]:
    """Customers in an annual report's XBRL: {member, label, share, prior, receivables, scope}, largest first.

    `share` is the customer's share of the fiscal year's revenue, as stated or else its revenue over the total;
    `prior` the same one and two years earlier (None where not given). With `scope`, the share is of that part of the
    business only. `receivables` is its share of year-end receivables, which can stand alone (share None)."""
    root = ET.fromstring(xml)
    period = date.fromisoformat(period_end)
    contexts = {cx.get("id"): c for cx in root.findall("xbrli:context", segments.NS) if (c := _context(cx, period))}
    stated: dict[tuple[str, str | None], dict[int, float]] = {}  # (member, scope) -> years ago -> share
    receivables: dict[str, float] = {}
    amounts: dict[str, dict[int, dict[str, float]]] = {}  # member -> years ago -> concept -> revenue
    totals: dict[int, dict[str, float]] = {}
    for el in root:
        cx = contexts.get(el.get("contextRef"))
        val = _number(el.text) if cx else None
        if cx is None or val is None:
            continue
        concept = _local(el.tag.split("}")[-1])
        if concept in segments.REVENUE and cx.scope is None and cx.kind in (None, CUSTOMER_TYPE):
            if cx.member is None:
                totals.setdefault(cx.years_ago, {}).setdefault(concept, val)
            elif not cx.benchmark or not NOT_REVENUE.search(cx.benchmark):
                amounts.setdefault(cx.member, {}).setdefault(cx.years_ago, {}).setdefault(concept, val)
        elif cx.member and PERCENT.search(concept) and not NOT_A_SHARE.search(concept) and val > 0:
            share = val if val <= 1 else val / 100  # a few filers tag 22 for 22%
            basis = _basis(concept, cx)
            if share > 1 or basis is None:
                continue
            if basis == "receivables":
                if cx.years_ago == 0 and cx.scope is None:
                    receivables.setdefault(cx.member, share)
            else:
                scope = None if basis == "revenue" else cx.scope or segments.label(cx.benchmark or "")
                stated.setdefault((cx.member, scope), {}).setdefault(cx.years_ago, share)
    for member, years in amounts.items():
        for ago, by_concept in years.items():
            of = totals.get(ago, {})
            for concept, val in by_concept.items():
                total = of.get(concept) or max(of.values(), default=0)
                if 0 < val <= total:
                    stated.setdefault((member, None), {}).setdefault(ago, val / total)
                    break
    out = []
    for (member, scope), by_year in stated.items():
        if scope and 0 in stated.get((member, None), {}):
            continue  # the share of the whole company says it
        if 0 not in by_year:
            continue  # a customer of earlier years only
        prior = [by_year.get(1), by_year.get(2)]
        out.append({"member": member, "scope": scope, "share": by_year[0], "prior": prior})
    seen = {x["member"] for x in out}
    out += [{"member": m, "scope": None, "share": None, "prior": [None, None]} for m in receivables if m not in seen]
    for x in out:
        x |= {"label": segments.label(x["member"]), "receivables": receivables.get(x["member"])}
    return sorted(out, key=lambda x: (-(x["share"] or 0), -(x["receivables"] or 0), x["member"]))


# ---------------------------------------------------------------- 2. what a member is

ROLE = r"(?:customer|client|distributor|pay[eo]r|reseller|wholesaler|tenant|partner|licensee|retailer|dealer|purchaser|" \
    r"counterparty|counter party|buyer|carrier|oem|operator|lessee|collaborator|channel partner|manufacturer|company)"  # fmt: skip
NUMBER = r"(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|\d+)"
ORDINAL = r"(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th))"
SIZE = r"(?:largest|major|significant|top|single|main|principal|key|large|big|biggest|individual|unnamed|other|direct|indirect)"
UNNAMED_RE = [
    # "Customer One", "Major Customer A", "Customer 1", "Top Customer One", "Customer No 2", "Customer AA"
    rf"(?:{SIZE} )*{ROLE} (?:no |number |concentration |concentration risk )?(?:{NUMBER}|{ORDINAL}|[a-z]{{1,2}}|[ivx]+)",
    # "Largest Customer", "Second Largest Customer", "One Customer", "A Customer", "Single Customer", "Major Customer"
    rf"(?:(?:one|a|the|{ORDINAL}) )?(?:{SIZE} )*(?:one |wholesale )?{ROLE}(?: concentration)?",
    rf"{ROLE} (?:{ORDINAL} )?largest",
    # "Cloud Provider A", "Commercial Payer One", "Major Wholesale Customer Two", "Unidentified Customer One"
    rf"(?:[a-z]+ ){{1,3}}(?:{ROLE}|provider) (?:{NUMBER}|[a-z])",
]
NONE_RE = re.compile(
    r"(?:no|none|non|all other|other)\b.*|.*\bcustomers? (?:class|outside)\b.*|.*\b(?:inter|intra)segment\b.*"
)
GROUP_RE = [
    rf"(?:.* )?(?:{NUMBER}) (?:.* )?{ROLE}s\b.*",  # "Ten Largest Customers", "Top Five Customers"
    rf"(?:largest |major |significant |top |principal |key |combined )+{ROLE}s(?: (?:over|above|greater|more|exceeding|aggregate|concentration|combined|total).*)?",
]


def _words(label: str) -> str:
    """'Customer1' and 'CustomerONE' as words in lower case: 'customer 1', 'customer one'."""
    x = re.sub(r"(?<=[A-Za-z])(?=\d)|(?<=\d)(?=[A-Z])", " ", label.replace("_", " ").replace("-", " "))
    return re.sub(r"\s+", " ", x).strip().lower()


SUFFIX = {
    "inc", "incorporated", "corp", "corporation", "co", "company", "companies", "ltd", "limited", "llc", "lp", "llp", "plc",
    "ag", "sa", "se", "nv", "gmbh", "spa", "ab", "asa", "oyj", "kg", "the", "group", "holdings", "holding", "and", "its",
    "subsidiaries", "subsidiary", "affiliates", "affiliate", "affiliated", "stores", "com", "de",
}  # fmt: skip


def norm(name: str) -> str:
    """A company name reduced to what identifies it: 'The Coca-Cola Company' and 'CocaColaCo' -> 'cocacola'."""
    x = re.sub(r"(?i)^(?:affiliates?|subsidiar(?:y|ies)) ?of ", "", segments.label(name)).lower()
    x = re.sub(r"\b([a-z])\.(?=[a-z]\b)", r"\1", x)  # n.v. -> nv., s.p.a. -> spa.
    words = re.findall(r"[a-z0-9]+", x.replace("&", " and ").replace("'", ""))
    kept = [w for w in words if w not in SUFFIX]
    return "".join(kept or words)


@dataclass
class Names:
    """data/customers.yaml: who a filed name is."""

    known: dict[str, tuple[str, str | None, str]] = field(default_factory=dict)  # norm -> (name, ticker, kind)
    worded: dict[str, str] = field(default_factory=dict)  # norm -> unnamed, group or not_customer
    # seller -> (fiscal year-end the entries were checked for, or None for any, {member: who, or None to drop it})
    by_seller: dict[str, tuple[str | None, dict[str, tuple[str, str | None, str] | None]]] = field(default_factory=dict)
    whole: set[str] = field(default_factory=set)  # sellers whose shares tagged with a segment are of all revenue

    @classmethod
    def parse(cls, doc: dict[str, Any]) -> Names:
        out = cls()

        def entry(e: dict[str, Any]) -> tuple[str, str | None, str]:
            if extra := set(e) - {"name", "ticker", "kind", "as"}:
                raise ValueError(f"customers.yaml: unknown keys {sorted(extra)} for {e.get('name')}")
            kind = e.get("kind", NAMED)
            if kind not in SHOWN or not isinstance(e.get("name"), str):
                raise ValueError(f"customers.yaml: bad entry {e}")
            return e["name"], e.get("ticker"), kind

        for e in doc.get("customers") or []:
            who = entry(e)
            for alias in [e["name"], *(e.get("as") or [])]:
                key = norm(str(alias))
                if out.known.get(key, who) != who:
                    raise ValueError(f"customers.yaml: '{alias}' is listed for {out.known[key][0]} and {who[0]}")
                out.known[key] = who
        for section, kind in (("unnamed", UNNAMED), ("groups", GROUP), ("not_customers", NOT_CUSTOMER)):
            for x in doc.get(section) or []:
                key = norm(str(x))
                if key in out.known or out.worded.get(key, kind) != kind:
                    raise ValueError(f"customers.yaml: '{x}' is listed twice, with different meanings")
                out.worded[key] = kind
        for seller, own in (doc.get("sellers") or {}).items():
            period = str(own["period"]) if own.get("period") else None
            members = {str(m): entry(e) if e else None for m, e in own["customers"].items()}
            out.by_seller[str(seller)] = (period, members)
        out.whole = {str(t) for t in doc.get("whole_company") or []}
        return out

    @classmethod
    def load(cls, path: str | Path | None = None) -> Names:
        return cls.parse(yaml.safe_load(Path(path or config.customers_file()).read_text(encoding="utf-8")) or {})


def classify(label: str) -> str | None:
    """What the words of a label say, or None when it is a name or a class of customers someone has to look up."""
    words = _words(label)
    if NONE_RE.fullmatch(words):
        return NOT_CUSTOMER
    if any(re.fullmatch(p, words) for p in GROUP_RE):
        return GROUP
    if any(re.fullmatch(p, words) for p in UNNAMED_RE):
        return UNNAMED
    return None


# ---------------------------------------------------------------- 3. match names and store the links


def company_names(con: sqlite3.Connection) -> dict[str, str]:
    """{normalised name: ticker} for the companies in the app; names that two companies share are left out."""
    out: dict[str, str] = {}
    twice = set()
    for ticker, name in con.execute("SELECT ticker, name FROM company"):
        key = norm(name)
        if out.get(key, ticker) != ticker:
            twice.add(key)
        out[key] = ticker
    return {k: t for k, t in out.items() if k not in twice}


def identify(
    seller: str, period: str, item: dict[str, Any], names: Names, listed: dict[str, str], tickers: dict[str, str]
) -> tuple[str, str, str | None]:
    """(kind, name to show, ticker in the app) for one filed customer."""
    checked, own = names.by_seller.get(seller, (None, {}))
    if checked not in (None, period):
        own = {}  # "Customer A" can be someone else in the next report
    label = item["label"]
    member = _local(item["member"])
    if member in own:
        who = own[member]
        if who is None:
            return NOT_CUSTOMER, label, None
    else:
        key = norm(label)
        who = names.known.get(key)
        if who is None and (kind := names.worded.get(key) or classify(label)):
            return kind, label, None
        if who is None and key in listed:
            who = (tickers[listed[key]], listed[key], NAMED)
        if who is None:
            return UNREVIEWED, label, None
    name, ticker, kind = who
    return kind, name, ticker if ticker in tickers else None


def resolve(con: sqlite3.Connection, names: Names | None = None) -> dict[str, int]:
    """Rebuild `customer_link` from the stored filings' customers. Returns {kind: links}."""
    names = names or Names.load()
    listed = company_names(con)
    tickers = {t: n for t, n in con.execute("SELECT ticker, name FROM company")}
    counts: dict[str, int] = {}
    con.execute("DELETE FROM customer_link")
    for seller, value in con.execute(
        "SELECT entity_id, value FROM attribute WHERE entity_type = 'company' AND key = 'customers'"
    ).fetchall():
        filed = json.loads(value)
        rows: dict[tuple[str, str | None], dict[str, Any]] = {}
        for item in filed["items"]:
            kind, name, buyer = identify(seller, filed["period"], item, names, listed, tickers)
            if seller in names.whole:
                item = {**item, "scope": None}
            if kind == NOT_CUSTOMER or buyer == seller:
                continue
            # one customer tagged twice (a parent and its subsidiary): the larger figure, never the sum
            key = (name if kind in (NAMED, GOVERNMENT) else item["member"], item["scope"])
            if key not in rows or (item["share"] or 0) > (rows[key]["share"] or 0):
                in_text = kind == NAMED and classify(item["label"]) is not None
                rows[key] = {**item, "kind": kind, "name": name, "buyer": buyer, "in_text": in_text}
        for r in rows.values():
            counts[r["kind"]] = counts.get(r["kind"], 0) + 1
            con.execute(
                "INSERT INTO customer_link (seller, member, scope, kind, name, buyer, share, prior1, prior2, receivables, "
                "in_text, period) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (seller, r["member"], r["scope"] or "", r["kind"], r["name"], r["buyer"], r["share"], *r["prior"],
                 r["receivables"], r["in_text"], filed["period"]),
            )  # fmt: skip
    con.commit()
    return counts


def fetch(
    con: sqlite3.Connection,
    client: EdgarClient,
    tickers: list[str] | None = None,
    *,
    progress: Callable[[str], None] = print,
    predecessors: dict[str, list[int]] | None = None,
    workers: int = 6,
) -> dict[str, str]:
    """Store the customers in each company's latest annual report (company attribute 'customers'), then match them.

    The client's rate limit holds across the workers. Returns {ticker: error} for reports that could not be read; what
    an earlier run stored for those is kept."""
    from . import ingest  # imported here: queries reads this module, and ingest's modules read queries

    if predecessors is None:
        predecessors = ingest.load_predecessors()
    if tickers is None:
        tickers = [r[0] for r in con.execute("SELECT ticker FROM company ORDER BY ticker")]
    ciks: dict[str, int] = {}
    failed: dict[str, str] = {}
    for t in tickers:
        try:
            ciks[t] = ingest.find_cik(con, client, t)
        except EdgarError as e:
            failed[t] = str(e)

    def read(t: str) -> dict[str, Any]:
        for cik in [ciks[t], *predecessors.get(t, [])]:
            if filing := segments.latest_annual(client.submissions(cik)):
                items = parse(filings.read_instance(client, cik, filing), filing["period"])
                return {**filing, "url": filings.folder(cik, filing["accession"]) + filing["primary"], "items": items}
        raise EdgarError("no annual report listed")

    def attempt(t: str) -> tuple[str, dict[str, Any] | str]:
        try:
            return t, read(t)
        except (EdgarError, ET.ParseError, KeyError, ValueError) as e:
            return t, str(e)

    with ThreadPoolExecutor(workers) as pool:
        for t, got in pool.map(attempt, ciks):
            if isinstance(got, str):
                failed[t] = got
                progress(f"{t}: failed ({got})")
                continue
            ingest.set_attribute(con, t, "customers", got)
            con.commit()
            if got["items"]:
                progress(f"{t}: {len(got['items'])} customers ({got['form']} {got['period']})")
    resolve(con)
    return failed


# ---------------------------------------------------------------- 4. read side


def _single(r: dict[str, Any]) -> bool:
    return r["kind"] in (NAMED, UNNAMED, GOVERNMENT) and r["share"] is not None and not r["scope"]


def of_company(con: sqlite3.Connection, ticker: str, fx: Any) -> dict[str, Any] | None:
    """What the company's own report says about its customers, and the companies whose reports name it as theirs.

    None when its report has not been read and nobody names it. `fx` converts sellers' revenue to dollars (queries.Fx)."""
    row = con.execute(
        "SELECT value FROM attribute WHERE entity_type = 'company' AND entity_id = ? AND key = 'customers'", (ticker,)
    ).fetchone()
    filed = json.loads(row[0]) if row else None
    cols = "member, scope, kind, name, buyer, share, prior1, prior2, receivables, in_text"
    rows = [
        dict(r)
        for r in con.execute(
            f"SELECT {cols} FROM customer_link WHERE seller = ? AND kind <> ? "
            "ORDER BY kind = 'group', scope <> '', COALESCE(share, 0) DESC, COALESCE(receivables, 0) DESC, name",
            (ticker, UNREVIEWED),
        )
    ]
    suppliers = []
    for r in con.execute(
        "SELECT cl.seller, c.name, cl.scope, cl.share, cl.prior1, cl.receivables, cl.period, o.value AS revenue, o.unit "
        "FROM customer_link cl JOIN company c ON c.ticker = cl.seller LEFT JOIN observation o ON "
        "o.entity_type = 'company' AND o.entity_id = cl.seller AND o.metric_key = 'revenue' AND o.period_end = cl.period "
        "WHERE cl.buyer = ? ORDER BY COALESCE(cl.share, 0) DESC, cl.seller",
        (ticker,),
    ):
        s = dict(r)
        revenue, unit = s.pop("revenue"), s.pop("unit")
        usd = fx.to_usd(revenue, unit, s["period"])[0] if revenue and s["share"] and not s["scope"] else None
        suppliers.append({**s, "sales_usd": usd * s["share"] if usd else None})
    if filed is None and not suppliers:
        return None
    return {
        "filing": {k: filed[k] for k in ("form", "period", "filed", "url")} if filed else None,
        "customers": rows,
        "top": max((r["share"] for r in rows if _single(r)), default=None),
        "suppliers": suppliers,
    }


def of_chain(
    con: sqlite3.Connection, placements: dict[str, list[tuple[str, float]]], names: dict[str, str]
) -> dict[str, Any]:
    """Customer links between a chain's companies, each drawn between the leaf segments where the two companies earn
    most in this chain, and the largest customer of every company whose filing doesn't lead to another company here.

    `placements` is {ticker: [(leaf, share of revenue)]}."""
    home = {t: max(ps, key=lambda p: p[1])[0] for t, ps in placements.items()}
    links, others = [], {}
    for r in con.execute(
        "SELECT seller, buyer, name, kind, scope, share, receivables, period FROM customer_link "
        "WHERE kind IN ('named', 'government', 'unnamed') AND share IS NOT NULL ORDER BY share DESC, seller"
    ):
        seller, buyer = r["seller"], r["buyer"]
        if seller not in home:
            continue
        base = {"seller": seller, "seller_name": names.get(seller, seller), "from": home[seller], "share": r["share"],
                "scope": r["scope"], "period": r["period"]}  # fmt: skip
        if buyer in home:
            links.append({**base, "buyer": buyer, "buyer_name": names.get(buyer, buyer), "to": home[buyer]})
        elif not r["scope"]:
            others.setdefault(seller, {**base, "name": r["name"], "kind": r["kind"], "buyer": buyer})
    return {"links": links, "others": list(others.values())}


def unreviewed(con: sqlite3.Connection) -> list[dict[str, Any]]:
    """Filed names that data/customers.yaml doesn't cover yet, the largest shares first."""
    return [
        dict(r)
        for r in con.execute(
            "SELECT seller, member, name, share, receivables, scope FROM customer_link WHERE kind = ? "
            "ORDER BY COALESCE(share, 0) DESC, seller",
            (UNREVIEWED,),
        )
    ]
