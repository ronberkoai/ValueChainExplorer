"""One company's SEC data, made ready to use: facts, wrong-scale figures put right, and its share count.

EDGAR's companyfacts is the base. The latest filing's own XBRL instance is read as well when companyfacts can't be
enough: a share count by class, an ADS ratio, or a report the API has not taken in.
"""

from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from collections import Counter
from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from typing import Any

from finkit import instance, xbrl
from finkit import shares as sh
from finkit.edgar import EdgarClient, EdgarError

from . import sectors, segments
from .corrections import Correction

DOMESTIC = (None, "US", "United States")
RECENT_YEARS = 4
MIN_FACTS = 100  # a report with fewer facts in companyfacts has not been taken in
DEPOSITARY = re.compile(r"american depositary|\bADSs?\b|\bADRs?\b", re.I)  # not US banks' preferred "depositary shares"
# Why a company gets no market cap (`Filed.shares["problem"]`)
NOT_COMMON, NO_RATIO, NO_COUNT = "not_common", "no_ads_ratio", "no_count"


@dataclass
class Filed:
    facts: dict[str, Any]
    count: sh.ShareCount | None
    ads: Decimal  # ordinary shares per listed share (1 unless an ADS is listed)
    shares: dict[str, Any]  # how the count was made, kept as the company attribute 'shares'
    fixes: list[xbrl.ScaleFix] = field(default_factory=list)

    def listed(self, n: Decimal | None) -> Decimal | None:
        """A count of ordinary shares in listed shares: what the share price is the price of."""
        return n / self.ads if n is not None else None

    def at(self, end: date) -> Decimal | None:
        """Listed shares at a past fiscal year-end."""
        return self.listed(sh.shares_at(self.facts, end, self.count)) if self.count else None


def folder(cik: int, accession: str) -> str:
    return f"https://www.sec.gov/Archives/edgar/data/{cik}/{accession.replace('-', '')}/"


def read_instance(client: EdgarClient, cik: int, filing: dict[str, str]) -> bytes:
    """A filing's XBRL instance document."""
    url = folder(cik, filing["accession"])
    index = client.get_json(url + "index.json", cache_name=f"index_{filing['accession']}.json")
    name = segments.instance_name([x["name"] for x in index["directory"]["item"]], filing["primary"])
    if not name:
        raise EdgarError("no XBRL instance in the filing")
    return client.get_bytes(url + name, cache_name=f"instance_{filing['accession']}.xml")


def _facts_by_filing(cf: dict[str, Any]) -> Counter[str]:
    """How many facts companyfacts has from each filing."""
    return Counter(
        r.get("accn", "")
        for concepts in cf.get("facts", {}).values()
        for body in concepts.values()
        for rows in body.get("units", {}).values()
        for r in rows
    )


def _needs_cover(cf: dict[str, Any], latest: dict[str, str], country: str | None) -> bool:
    if latest["form"] in ("20-F", "40-F") or country not in DOMESTIC:
        return True  # the listed security may be an ADS
    n = sh.share_count(cf)
    if n is None or n.source != "cover":
        return True
    # a filer that starts to tag its share classes leaves the last count without one behind
    return (date.fromisoformat(latest["period"]) - n.as_of).days > 120


def read(client: EdgarClient, cik: int, facts: dict[str, Any], country: str | None, fix: Correction) -> Filed:
    """Complete and correct a company's facts, and count its listed shares."""
    subs = client.submissions(cik)
    notes: list[str] = []

    def xml(filing: dict[str, str]) -> bytes | None:
        try:
            return read_instance(client, cik, filing)
        except (EdgarError, ET.ParseError, KeyError, ValueError) as e:
            notes.append(f"{filing['form']} {filing['accession']} could not be read: {e}")
            return None

    latest = segments.latest_annual(subs, segments.PERIODIC)
    docs: dict[str, bytes | None] = {}
    # the latest annual report, and every report of the last RECENT_YEARS, that the API has not taken in
    since = f"{date.today().year - RECENT_YEARS}-01-01"
    have = _facts_by_filing(facts)
    for f in (segments.latest_annual(subs), *(f for f in segments.reports(subs) if f["filed"] >= since)):
        if f and f["accession"] not in docs and have[f["accession"]] < MIN_FACTS:
            doc = docs[f["accession"]] = xml(f)
            if doc:
                own = instance.company_facts(doc, form=f["form"], filed=f["filed"], accn=f["accession"])
                facts = xbrl.merge_facts(facts, own)
    facts, fixes = xbrl.fix_scale(xbrl.one_currency(facts))
    facts = fix.apply(facts)

    if fix.property_gains:
        for f in {x["accession"]: x for x in (segments.latest_annual(subs), latest) if x}.values():
            accn = f["accession"]
            if accn not in docs:
                docs[accn] = xml(f)
            if doc := docs[accn]:
                own = sectors.own_gains(doc, fix.property_gains, form=f["form"], filed=f["filed"], accn=accn)
                facts = xbrl.merge_facts(facts, own)

    cover: list[instance.CoverClass] = []
    if latest and _needs_cover(facts, latest, country):
        accn = latest["accession"]
        if doc := docs[accn] if accn in docs else xml(latest):
            cover = instance.cover(doc)

    if fix.shares:
        count = sh.ShareCount(fix.shares[0], fix.shares[0], fix.shares[1], "corrections.yaml")
    else:
        count = sh.share_count(facts, cover, class_ratios=fix.class_ratios, exclude=fix.exclude, basis=fix.basis)
    ads = fix.ads or instance.cover_ads_ratio(cover)
    titles = [c.title for c in cover if c.title and not instance.PREFERRED.search(c.title)]
    problem = None
    if not fix.common:
        problem = NOT_COMMON
    elif ads is None and any(DEPOSITARY.search(t) for t in titles):
        problem = NO_RATIO
    elif count is None:
        problem = NO_COUNT
    ads = ads or Decimal(1)
    info: dict[str, Any] = {"problem": problem, "ads": float(ads), "notes": notes}
    if latest:
        info["filing"] = {k: latest[k] for k in ("form", "period", "filed")}
    if count:
        info |= {
            "total": float(count.total),
            "listed": float(count.listed),
            "units": count.units,
            "as_of": count.as_of.isoformat(),
            "source": count.source,
            "detail": count.note,
        }
    return Filed(facts, None if problem else count, ads, info, fixes)
