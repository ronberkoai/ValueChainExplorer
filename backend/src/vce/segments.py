"""Revenue by reported segment and by product or service, from a company's latest annual XBRL filing.

The SEC's companyfacts API leaves out dimensional facts, so this reads the filing's XBRL instance itself
(`<primary document>_htm.xml` for inline XBRL filings). It keeps revenue facts for the fiscal year that carry
exactly one dimension on a business-segment or product/service axis, plus the undimensioned total.

Chain placements can then name the members that make up a segment (`members:` in the chain YAML), and the app
uses the reported share instead of the estimate.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from collections.abc import Iterator
from datetime import date
from typing import Any

ANNUAL = ("10-K", "20-F", "40-F")  # amendments are usually Part III only, without financials
PERIODIC = (*ANNUAL, "10-Q")
NS = {"xbrli": "http://www.xbrl.org/2003/instance", "xbrldi": "http://xbrl.org/2006/xbrldi"}
# Revenue concepts, most specific first (local names, us-gaap and ifrs-full)
REVENUE = [
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "Revenues",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
    "SalesRevenueNet",
    "Revenue",
    "RevenueFromContractsWithCustomers",
    # the same fallbacks as finkit's revenue item: banks, utilities, IFRS net sales (Novartis, Sanofi)
    "RevenuesNetOfInterestExpense",
    "RegulatedAndUnregulatedOperatingRevenue",
    "RegulatedOperatingRevenue",
    "RevenueFromSaleOfGoods",
]
AXIS = re.compile(r"(SegmentsAxis|ProductOrServiceAxis|ProductsAndServicesAxis)$")
# A second dimension that only says "operating segments" (common since ASU 2023-07) is allowed
OPERATING = {
    ("srt:ConsolidationItemsAxis", "us-gaap:OperatingSegmentsMember"),
    ("srt:ConsolidationItemsAxis", "srt:OperatingSegmentsMember"),
}


def label(member: str) -> str:
    """'msft:IntelligentCloudMember' -> 'Intelligent Cloud'."""
    name = member.split(":")[-1]
    name = re.sub(r"(Segment)?Member$", "", name)
    words = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", " ", name)
    return words.replace(" And ", " and ").replace(" Of ", " of ").strip() or name


def latest_annual(submissions: dict[str, Any], forms: tuple[str, ...] = ANNUAL) -> dict[str, str] | None:
    """Form, accession number, primary document, period and filing date of the newest annual report (or of the newest
    of other `forms`)."""
    return next(reports(submissions, forms), None)


def reports(submissions: dict[str, Any], forms: tuple[str, ...] = PERIODIC) -> Iterator[dict[str, str]]:
    """The annual and quarterly reports among a company's recent filings, newest first."""
    r = submissions.get("filings", {}).get("recent", {})
    for i, form in enumerate(r.get("form", [])):
        if form in forms and r["primaryDocument"][i]:
            yield {
                "form": form,
                "accession": r["accessionNumber"][i],
                "primary": r["primaryDocument"][i],
                "period": r["reportDate"][i],
                "filed": r["filingDate"][i],
            }


def instance_name(files: list[str], primary: str) -> str | None:
    """The XBRL instance among a filing's files: the inline one first, else a lone instance document."""
    inline = re.sub(r"\.htm$", "_htm.xml", primary)
    if inline in files:
        return inline
    skip = re.compile(r"(_(cal|def|lab|pre)\.xml|FilingSummary\.xml)$")
    rest = [f for f in files if f.endswith(".xml") and not skip.search(f)]
    return rest[0] if len(rest) == 1 else None


def parse(xml: bytes, period_end: str) -> dict[str, Any] | None:
    """Revenue for the fiscal year ending `period_end`: total and single-dimension items on segment/product axes."""
    root = ET.fromstring(xml)
    end = date.fromisoformat(period_end)
    contexts: dict[str, tuple[str, str] | None] = {}  # id -> (axis, member), or None for no dimension
    for cx in root.findall("xbrli:context", NS):
        p = cx.find("xbrli:period", NS)
        s, e = p.find("xbrli:startDate", NS), p.find("xbrli:endDate", NS)
        if s is None or e is None or not s.text or not e.text:
            continue
        s_d, e_d = date.fromisoformat(s.text.strip()), date.fromisoformat(e.text.strip())
        if abs((e_d - end).days) > 7 or not 350 <= (e_d - s_d).days <= 380:
            continue
        dims = [(m.get("dimension") or "", (m.text or "").strip()) for m in cx.findall(".//xbrldi:explicitMember", NS)]
        if cx.find(".//xbrldi:typedMember", NS) is not None:
            continue
        dims = [d for d in dims if d not in OPERATING] if len(dims) == 2 else dims
        if not dims:
            if not cx.findall(".//xbrldi:explicitMember", NS):
                contexts[cx.get("id") or ""] = None
        elif len(dims) == 1 and AXIS.search(dims[0][0]):
            contexts[cx.get("id") or ""] = dims[0]
    found: dict[str, dict[tuple[str, str] | None, tuple[float, str]]] = {}
    for el in root:
        concept = el.tag.split("}")[-1]
        cid = el.get("contextRef")
        if concept not in REVENUE or cid not in contexts or el.text is None:
            continue
        try:
            val = float(el.text.strip())
        except ValueError:
            continue
        found.setdefault(concept, {}).setdefault(contexts[cid], (val, el.get("unitRef") or ""))
    # the concept that carries the total and the most items
    best = max(
        (c for c in REVENUE if c in found and None in found[c]),
        key=lambda c: (len(found[c]), -REVENUE.index(c)),
        default=None,
    )
    if best is None:
        return None
    total, unit = found[best][None]
    items = [
        {"axis": axis, "member": member, "label": label(member), "value": v}
        for key, (v, _) in found[best].items()
        if key is not None
        for axis, member in [key]
    ]
    # also members reported only under another revenue concept (some filers split product and segment tables)
    seen = {(i["axis"], i["member"]) for i in items}
    for c in REVENUE:
        for key, (v, u) in found.get(c, {}).items():
            if key is not None and key not in seen and u == unit:
                items.append({"axis": key[0], "member": key[1], "label": label(key[1]), "value": v})
                seen.add(key)
    items.sort(key=lambda i: (i["axis"], -i["value"]))
    return {"concept": best, "total": total, "unit": unit, "items": items}
