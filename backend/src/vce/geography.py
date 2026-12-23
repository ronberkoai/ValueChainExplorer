"""Where a company's customers are: revenue by country and region, from its latest annual report.

US accounting rules (ASC 280-10-50-41, IFRS 8.33) ask for revenue at home, abroad, and in each country that is material. Filers
tag it in XBRL with one member per place, some standard (`country:CN`), most their own (`co:RestOfAsiaMember`), and mix levels in one
table: the United States, all foreign countries, Europe, and Germany "of which". The companyfacts API leaves these facts out, so this
reads the filing's own XBRL instance, like segments.py. Four steps:

1. `place_of`: what a member's name covers, as countries (`data/regions.yaml`): in {emea}, not {DE}.
2. `split`: the places that add up to revenue without counting anything twice. "Asia" next to "China" either includes it or not; the
   reading that matches the company's total is the right one.
3. `read`: the tables a filing can have, best one first: revenue by place; the same crossed with segments or products; business
   segments that are places; percentages; a sentence that says all of it is in the United States.
4. `within`: a region's share as a range. A company that reports "Asia 30%" has between 0 and 30% in China. A share counts as known only
   when the company breaks the region out (or the range is narrower than KNOWN).

exposure.py stores what this finds and rolls it up by company and segment. The shares are of the fiscal year, never of the last twelve
months.
"""

from __future__ import annotations

import html
import re
import xml.etree.ElementTree as ET
from collections.abc import Iterable
from dataclasses import dataclass, field, replace
from datetime import date
from functools import cache
from typing import Any

import yaml

from . import config, segments

KNOWN = 0.02  # a region's share is known when its range is at most this wide
NEAR = 0.004  # a breakdown adds up when it is this close to total revenue
OVER = 0.05  # and is still used, scaled down, when sales between regions take it this far above
ENOUGH = 0.5  # a breakdown that explains less of revenue than this is not one
FEW = 0.1  # unless it only names single countries
SMALL = 0.002  # a rest smaller than this is rounding

# ---------------------------------------------------------------- 1. places


@dataclass(frozen=True)
class Atlas:
    codes: dict[str, frozenset[str]]  # country, group or region -> countries
    names: dict[str, str]  # 'greatbritain' -> 'GB'
    parts: frozenset[str]  # parts of the United States
    views: dict[str, dict[str, Any]]
    labels: dict[str, str]  # country code -> name

    def expand(self, keys: Iterable[str]) -> frozenset[str]:
        return frozenset().union(*(self.codes[k] for k in keys))


def _squash(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def parse_atlas(doc: dict[str, Any]) -> Atlas:
    codes: dict[str, frozenset[str]] = {}
    names: dict[str, str] = {}
    labels: dict[str, str] = {}

    def name(text: str, key: str) -> None:
        if names.setdefault(_squash(text), key) != key:
            raise ValueError(f"regions.yaml: '{text}' is listed for {names[_squash(text)]} and {key}")

    for group, rows in doc["countries"].items():
        codes[group] = frozenset(rows)
        for code, spelled in rows.items():
            codes[code] = frozenset({code})
            labels[code] = (
                next(n for n in spelled if n != "north sea").title().replace(" Of ", " of ").replace(" And ", " and ")
            )
            for n in spelled:
                name(n, code)
    for key, r in doc["regions"].items():
        codes[key] = frozenset().union(*(codes[k] for k in r["in"]))
        for n in r["names"]:
            name(n, key)
    parts = frozenset(_squash(p) for p in doc["us_parts"])
    views = {}
    for key, v in doc["views"].items():
        inside = frozenset().union(*(codes[k] for k in v["in"]))
        views[key] = {
            "name": v["name"],
            "in": inside,
            "with": frozenset(v.get("with") or []),
            "core": frozenset(v["core"]),
        }
        if not views[key]["core"] <= inside:
            raise ValueError(f"regions.yaml: the core of view {key} is not inside it")
    return Atlas(codes, names, parts, views, labels)


@cache
def atlas() -> Atlas:
    return parse_atlas(yaml.safe_load(config.regions_file().read_text(encoding="utf-8")))


@dataclass(frozen=True)
class Place:
    """Countries as `into` less `out` (codes or region keys); `rest` when the name says it leaves out what is listed next to it."""

    into: tuple[str, ...]
    out: tuple[str, ...] = ()
    rest: bool = False
    part: bool = False  # a state, city or region of the United States

    @property
    def countries(self) -> frozenset[str]:
        return _countries(self.into, self.out)

    def less(self, others: Iterable[Place]) -> Place:
        """This place without the others: how they are written stays readable, and what doesn't overlap is left out."""
        out = set(self.out)
        for p in others:
            if p.countries & self.countries:
                out |= {p.into[0]} if len(p.into) == 1 and not p.out else p.countries
        return replace(self, out=tuple(sorted(out)))


@cache
def _countries(into: tuple[str, ...], out: tuple[str, ...]) -> frozenset[str]:
    return atlas().expand(into) - atlas().expand(out)


WORLD = Place(("world",), rest=True)
_BUT = {
    "excluding",
    "excl",
    "except",
    "exclusive",
    "otherthan",
    "outside",
    "outsideof",
    "non",
    "ex",
    "exceptfor",
    "notin",
    "excludes",
}
_REST = {"other", "others", "rest", "restof", "remaining", "remainder", "allother", "additional"}
_HERE = {"domestic", "countryofdomicile", "countriesofdomicile"}
_AWAY = {"international", "foreign", "nondomestic", "abroad", "overseas", "export", "exports", "offshore"}
# words that say nothing about where; a name with any other word is not understood
_PLAIN = set(
    "and the of or in to for by as from all total region regions regional country countries nation nations continent continents state states "
    "area areas location locations place places group groups groupsofcountries zone zones market markets market destination customer customers "
    "geographic geographical geography geographies geographically geographicdistribution distribution sales revenue revenues net operations operation business businesses segment "
    "segments segmentt reportable nonreportable components member domain entity wide disclosure on individually identified immaterial material not separately "
    "disclosed mentioned above listed principally including includes incl inclusive developed developing emerging mature growth high established companies "
    "company unallocated corporate each specified territories territory those than with 1 2 one two three four five six eliminations elimination intersegment "
    "netting coal metro metropolitan standard statistical bay strip larger property unspecified various primary reporting ifrs parent subsidiaries subsidiary".split()
)


@cache
def _vocabulary() -> dict[str, str]:
    a = atlas()
    words = {w: "plain" for w in _PLAIN} | {w: "but" for w in _BUT} | {w: "rest" for w in _REST}
    words |= {w: "home" for w in _HERE} | {w: "away" for w in _AWAY}
    words |= {w: "part" for w in a.parts}
    return words | {w: "place" for w in a.names}


@cache
def _words(name: str) -> tuple[tuple[str, str], ...] | None:
    """A name without spaces cut into known words, as few as possible: 'usandcanada' -> us, and, canada. None when it can't be."""
    vocabulary = _vocabulary()
    best: list[tuple[int, tuple[tuple[str, str], ...]] | None] = [(0, ())] + [None] * len(name)
    for end in range(1, len(name) + 1):
        for start in range(max(0, end - 40), end):
            before, word = best[start], name[start:end]
            if before is None or word not in vocabulary:
                continue
            if best[end] is None or before[0] + 1 < best[end][0]:
                best[end] = (before[0] + 1, (*before[1], (word, vocabulary[word])))
    return best[-1][1] if best[-1] else None


def place_of(member: str, home: str = "US") -> Place | None:
    """What an XBRL member covers, or None when its name is not a place. `home` is what "domestic" and "international" refer to."""
    prefix, _, name = member.rpartition(":")
    a = atlas()
    if prefix == "country":
        code = {"PR": "US", "GU": "US", "VI": "US"}.get(name, name)
        return Place((code,)) if code in a.labels else WORLD
    if prefix == "stpr":
        return Place(("US",), part=True)
    name = re.sub(r"(Member|Domain)$", "", re.sub(r"(?i)^(us-gaap|srt)", "", name))
    # "Atlanta GA Area", "Tampa FL"
    words = _words(_squash(name)) or _words(_squash(re.sub(r"(?<=[a-z])[A-Z]{2,6}(MetroArea|Area)?$", "", name)))
    if not words:
        return None
    into: list[str] = []
    out: list[str] = []
    but = rest = away = False
    before = ""
    for n, (word, kind) in enumerate(words):
        if kind == "but":
            but = True
        elif kind == "place":
            (out if but else into).append(a.names[word])
        elif kind == "part":
            (out if but else into).append("US")
            rest = rest or word.endswith("states")
        elif kind == "home":
            (out if but else into).append(home)
        elif kind == "away":
            away = True
        elif kind == "rest":
            rest = True
            # "Europe and other" is not "Europe other": it can be anywhere
            if (
                into
                and not but
                and before == "and"
                and n >= len(words) - 2
                and not any(k == "place" for _, k in words[n:])
            ):
                into = ["world"]
        before = word
    if away and into and not but and "offshore" not in dict(words):
        into = []  # "Mexico and international", "United States exports"
    if not into:
        if not (out or away or rest or any(w in _PLACELESS for w, _ in words)):
            return None
        into = ["world"]
        rest = rest or not (out or away)
        if away:
            out.append(home)
    out = [o for o in out if a.codes[o] & a.expand(into)]
    into = ["world"] if "world" in into else into
    part = into == ["US"] * len(into) and any(kind == "part" for _, kind in words) and not out
    found = Place(tuple(dict.fromkeys(into)), tuple(sorted(set(out))), rest and not part, part)
    return found if found.countries else None


_PLACELESS = {
    "countries",
    "regions",
    "emerging",
    "developed",
    "mature",
    "growth",
    "eliminations",
    "unallocated",
    "total",
    "geographic",
    "geographical",
}


# ---------------------------------------------------------------- 2. what adds up


@dataclass(frozen=True)
class Item:
    member: str
    place: Place
    value: float  # revenue, later its share of the total
    label: str = ""


def split(items: list[Item], total: float, home: str = "US") -> tuple[list[Item], float] | None:
    """The items as shares of `total` without double counting, and the part of the total they explain.

    Finds the places that together are the total, then what each of them contains, and so on; whatever a wider place has left becomes
    an item of its own. Of several ways to add up, the one that uses most of the table wins. None when nothing sensible adds up."""
    items = [i for i in items if i.value > 0]
    if total <= 0 or not items:
        return None
    whole = [i for i in items if i.place.countries == atlas().codes["world"] and abs(i.value / total - 1) <= NEAR]
    if len(items) > len(whole):
        items = [i for i in items if i not in whole]
    items = _at_home(_once(_parts_of_home(items)), total, home)
    own = atlas().codes[home]
    top = _cover(items, total, own)
    size = sum(items[n].value for n in top) / total
    # a table of a few countries can stop there; one that covers the world but not the revenue is about something else
    few = all(len(items[n].place.countries) == 1 for n in top)
    if not (FEW if few else ENOUGH) <= size <= 1 + OVER:
        return None
    if size < 0.98 and any(items[n].place.part for n in top):
        return None  # a few of its states say little about the United States
    out = _open(items, top, own, SMALL * total)
    scale = total * max(1.0, size)
    shares = [replace(x, value=x.value / scale) for x in out]
    if size < 1 - NEAR:
        shares.append(Item("", WORLD, 1 - size, "Not broken down"))
    # a place next to narrower ones, or a rest next to anything, leaves them out
    exact = []
    for n, x in enumerate(shares):
        wide = x.place.countries
        near = [
            y.place
            for m, y in enumerate(shares)
            if m != n and y.place.countries < wide and not (y.place.rest and y.place.into == x.place.into)
        ]
        if x.place.rest or x.place.into == ("world",):
            near += [
                y.place for m, y in enumerate(shares) if m != n and not y.place.rest and y.place.into != ("world",)
            ]
        less = x.place.less(near)
        label = "Other countries" if x.label == "Outside the United States" and less != x.place else x.label
        exact.append(replace(x, place=less, label=label) if less.countries else x)
    return sorted(exact, key=lambda x: (x.place.into == ("world",), -x.value)), min(size, 1.0)


def _reach(x: Item, own: frozenset[str]) -> frozenset[str]:
    """What an item can be about: "other countries" are countries abroad."""
    everywhere = atlas().codes["world"]
    return x.place.countries - own if x.place.rest and x.place.countries == everywhere else x.place.countries


def _clash(x: Item, y: Item) -> bool:
    """Whether two places can't stand side by side: they share most of one of them. (North and Latin America share only Mexico.)"""
    a, b = x.place, y.place
    if a.rest and b.rest:
        return False
    if a.rest or b.rest:
        rest, plain = (a, b) if a.rest else (b, a)
        return rest.countries <= plain.countries
    both = len(a.countries & b.countries)
    return both > 0.5 * min(len(a.countries), len(b.countries))


STEPS = 20_000  # the most combinations looked at in one table


def _cover(items: list[Item], total: float, own: frozenset[str], exact: bool = False) -> list[int]:
    """The items that together are `total`, else those that come closest without going over (none of these when `exact`)."""
    order = sorted(range(len(items)), key=lambda n: -items[n].value)
    clash = {(a, b): _clash(items[a], items[b]) for a in order for b in order}

    def sums(strict: bool) -> tuple[Any, list[int]] | None:
        best: tuple[Any, list[int]] | None = None
        steps = 0
        rest = [0.0] * (len(order) + 1)
        for k in range(len(order) - 1, -1, -1):
            rest[k] = rest[k + 1] + items[order[k]].value

        def weigh(chosen: list[int], size: float) -> None:
            nonlocal best
            off = abs(size / total - 1)
            if off <= NEAR:
                # how much of the table is used, here or inside what is chosen
                used = sum(
                    any(
                        n == m or (_reach(items[n], own) <= items[m].place.countries and not items[m].place.rest)
                        for m in chosen
                    )
                    for n in order
                )
                rank = (2, off <= NEAR / 8, used, len(chosen), -off)
            else:
                rank = (
                    (1, False, 0, 0, -off)
                    if size <= total or (size <= total * (1 + OVER) and len(chosen) == len(order))
                    else (0, False, 0, 0, -off)
                )
            if best is None or rank > best[0]:
                best = (rank, chosen[:])

        def go(k: int, chosen: list[int], size: float) -> None:
            nonlocal steps
            steps += 1
            if steps > STEPS or size > total * (1 + OVER):
                return
            if k == len(order):
                weigh(chosen, size)
                return
            if best and best[0][0] == 2 and size + rest[k] < total * (1 - NEAR):
                return
            n = order[k]
            if not strict or not any(clash[n, m] for m in chosen):
                chosen.append(n)
                go(k + 1, chosen, size + items[n].value)
                chosen.pop()
            go(k + 1, chosen, size)

        go(0, [], 0.0)
        return best

    strict = sums(True)
    if strict and strict[0][0] == 2:
        return strict[1]
    # "Asia" next to "China" can be Asia without China
    loose = sums(False) if len(order) <= 14 else None
    if loose and loose[0][0] == 2:
        return loose[1]
    return strict[1] if strict and strict[0][0] == 1 and not exact else []


def _open(items: list[Item], top: list[int], own: frozenset[str], small: float) -> list[Item]:
    """The chosen items, each replaced by the ones inside it and what is left of it."""
    out: list[Item] = []
    left = [n for n in range(len(items)) if n not in top]
    for n in sorted(top, key=lambda n: len(items[n].place.countries)):
        x = items[n]
        here = x.place.countries
        if x.place.rest:
            here = here.difference(*(items[m].place.countries for m in top if m != n and not items[m].place.rest))
        inside = [
            m
            for m in left
            if _reach(items[m], own) < here
            or (_reach(items[m], own) <= here and items[m].place.rest and not x.place.rest)
        ]
        kids = [items[m] for m in inside]
        chosen = _cover(kids, x.value, own, exact=x.place.rest) if kids else []
        if not chosen or sum(kids[k].value for k in chosen) > x.value * 1.01:
            out.append(x)
            continue
        for m in inside:
            left.remove(m)
        got = _open(kids, chosen, own, small)
        # "other" inside Asia is other Asia
        out += [
            replace(y, place=replace(x.place, rest=True), label=f"Rest of {x.label}")
            if y.place.rest and x.place.countries < y.place.countries
            else y
            for y in got
        ]
        rest = x.value - sum(kids[k].value for k in chosen)
        if rest > small:
            # "emerging markets" inside "international" can be anywhere in it, and so can what is left
            place = replace(x.place.less(p for k in chosen if not (p := kids[k].place).rest), rest=True)
            if place.countries:
                out.append(
                    Item(
                        x.member,
                        place,
                        rest,
                        "Other countries" if x.label == "Outside the United States" else f"Rest of {x.label}",
                    )
                )
    return out


def _parts_of_home(items: list[Item]) -> list[Item]:
    """States and cities as one United States, or nothing when the table has the country itself."""
    parts = [x for x in items if x.place.part]
    if not parts:
        return items
    others = [x for x in items if not x.place.part]
    if any(x.place.into == ("US",) for x in others):
        return others
    return [*others, Item("country:US", Place(("US",), part=True), sum(x.value for x in parts), "United States")]


def _at_home(items: list[Item], total: float, home: str) -> list[Item]:
    """The home country added when a table only has what is sold abroad."""
    own = atlas().codes[home]
    abroad = [x for x in items if not x.place.rest and x.place.countries == atlas().codes["world"] - own]
    if len(abroad) != 1 or any(x.place.countries & own for x in items) or abroad[0].value > total:
        return items
    return [*items, Item(f"country:{home}", Place((home,)), total - abroad[0].value, atlas().labels[home])]


def _once(items: list[Item]) -> list[Item]:
    """The same place tagged twice (a country's code and the filer's own member for it) counts once."""
    out: list[Item] = []
    for x in items:
        if x.place.rest or not any(y.place == x.place and abs(y.value - x.value) <= 1e-3 * x.value for y in out):
            out.append(x)
    return out


# ---------------------------------------------------------------- 4. a region's share


def within(items: Iterable[tuple[Place, float]], view: dict[str, Any]) -> tuple[float, float, bool]:
    """(at least, at most, known) share of revenue in a region."""
    low = high = 0.0
    seen: set[str] = set()
    for place, share in items:
        here = place.countries
        if here & view["in"] and here <= view["in"] | view["with"]:
            low += share
            high += share
            seen |= here
        elif here & view["in"]:
            high += share
    return min(low, 1.0), min(high, 1.0), high - low <= KNOWN or view["core"] <= seen


# ---------------------------------------------------------------- 3. read the filing

AXIS = re.compile(
    r"(Geographical(Areas)?Axis|GeographicDistributionAxis|RegionReportingInformationByRegionAxis|RegionalAxis|CountriesAxis)$"
)
ELSEWHERE = re.compile(
    r"(?i)other|rest|remaining|international|foreign|world"
)  # segments for what the named places leave
PART_AXIS = re.compile(r"(SegmentsAxis|ProductOrServiceAxis|ProductsAndServicesAxis)$")
PERCENT = re.compile(r"^ConcentrationRiskPercentage|Percent\w*(Revenue|Sales)|(Revenue|Sales)\w*Percent")
NOT_PERCENT = re.compile(
    r"Change|Increase|Decrease|Growth|Threshold|Tax|Cost|Expense|Royalt|Reserve|Allowance|Rebate|Discount|Volume"
)
OWN_REVENUE = re.compile(r"Revenue|Sales")  # a filer's own concept, used only when it adds up to the company's revenue
NOT_REVENUE = re.compile(
    r"Cost|Expense|Tax|Percent|Deferred|Change|Increase|Decrease|Reserves|Proceeds|Gain|Asset|Interest|Discontinued|ProForma|Receivable|Number|Return|Allowance|Impairment|Rate"
)
TYPE_AXIS, BENCHMARK_AXIS = "ConcentrationRiskByTypeAxis", "ConcentrationRiskByBenchmarkAxis"
# what a breakdown rests on, best first
BASES = {
    "table": "Revenue by place, as filed",
    "crossed": "Revenue by place within each segment or product, added up",
    "segments": "Business segments that are places",
    "percent": "Percentages of revenue by place, as filed",
    "stated": "The report says so in words",
}


def _local(name: str | None) -> str:
    return (name or "").split(":")[-1]


@dataclass
class _Facts:
    """Revenue facts of one fiscal year, by where their dimensions put them."""

    totals: dict[str, float] = field(default_factory=dict)  # concept -> company total
    table: dict[str, dict[str, float]] = field(default_factory=dict)  # concept -> place -> revenue
    crossed: dict[tuple[str, str], dict[tuple[str, str], float]] = field(
        default_factory=dict
    )  # concept, axis -> place, part
    parts: dict[tuple[str, str], dict[str, float]] = field(default_factory=dict)  # concept, axis -> segment or product
    percent: dict[str, dict[str, float]] = field(default_factory=dict)  # concept -> place -> share


def _facts(root: ET.Element, period: date) -> dict[int, _Facts]:
    """{years before the report's fiscal year: facts} for up to three years."""
    from .customers import _years_ago

    contexts: dict[str, tuple[int, dict[str, str]]] = {}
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
        first, last = date.fromisoformat(s.text.strip()[:10]), date.fromisoformat(e.text.strip()[:10])
        ago = _years_ago(last, period) if 350 <= (last - first).days <= 380 else None
        if ago is None:
            continue
        dims = {}
        for m in cx.findall(".//xbrldi:explicitMember", segments.NS):
            axis, member = m.get("dimension") or "", (m.text or "").strip()
            if "Consolidation" in axis and re.search(
                r":(OperatingSegments\w*|ReportableSegment\w*|ReportableGeographical\w*)Member$", member
            ):
                continue
            dims[axis] = member
        contexts[cx.get("id") or ""] = (ago, dims)
    out: dict[int, _Facts] = {}
    for el in root:
        ctx = contexts.get(el.get("contextRef") or "")
        concept = _local(el.tag.split("}")[-1])
        if (
            ctx and not PERCENT.search(concept) and any(AXIS.search(a) for a in ctx[1])
        ):  # "geographic concentration" says nothing more
            ctx = (
                ctx[0],
                {
                    a: m
                    for a, m in ctx[1].items()
                    if not (a.endswith(TYPE_AXIS) or (a.endswith(BENCHMARK_AXIS) and "Revenue" in m))
                },
            )
        revenue = concept in segments.REVENUE or bool(OWN_REVENUE.search(concept) and not NOT_REVENUE.search(concept))
        if ctx is None or not el.text or not (revenue or (PERCENT.search(concept) and not NOT_PERCENT.search(concept))):
            continue
        try:
            value = float(el.text.strip())
        except ValueError:
            continue
        year, dims = out.setdefault(ctx[0], _Facts()), ctx[1]
        places = [a for a in dims if AXIS.search(a)]
        rest = [a for a in dims if a not in places]
        if not revenue:
            kind, benchmark = (
                next((_local(dims[a]) for a in rest if a.endswith(x)), None) for x in (TYPE_AXIS, BENCHMARK_AXIS)
            )
            ok = all(a.endswith((TYPE_AXIS, BENCHMARK_AXIS)) for a in rest)
            of_sales = re.search(
                r"Revenue|Sales|PremiumsWritten|WrittenPremiums", benchmark or concept
            ) and not re.search(r"ProductLine|Receivable|Cost|Accounts", benchmark or "")
            if (
                len(places) == 1
                and ok
                and of_sales
                and not re.search(r"Supplier|Credit|Labor", kind or "")
                and 0 < value
            ):
                year.percent.setdefault(concept, {}).setdefault(dims[places[0]], value if value <= 1 else value / 100)
        elif not re.search(r"(?i)^(?!.*(share|pure))", el.get("unitRef") or ""):
            continue
        elif not dims:
            year.totals.setdefault(concept, value)
        elif len(places) == 1 and not rest:
            year.table.setdefault(concept, {}).setdefault(dims[places[0]], value)
        elif len(places) == 1 and len(rest) == 1 and PART_AXIS.search(rest[0]):
            year.crossed.setdefault((concept, rest[0]), {}).setdefault((dims[places[0]], dims[rest[0]]), value)
        elif not places and len(rest) == 1 and PART_AXIS.search(rest[0]):
            year.parts.setdefault((concept, rest[0]), {}).setdefault(dims[rest[0]], value)
    return out


def label_of(member: str, place: Place) -> str:
    """The filer's own words, made readable; a country's plain name."""
    if len(place.into) == 1 and not place.out and place.into[0] in atlas().labels:
        return "Rest of the United States" if place.rest else atlas().labels[place.into[0]]
    if place.into == ("world",) and place.out == ("US",):
        return "Other countries" if place.rest else "Outside the United States"
    text = segments.label(re.sub(r"Domain$", "Member", member))
    text = re.sub(r"(?i)^segment geographical groups of countries.*", "Group of countries", text)
    text = " ".join(_spaced(word) for word in text.split())
    text = re.sub(r"\s+(Region|Segment|Domain|\d)$", "", text).replace(" The ", " the ")
    text = re.sub(r"(?i)^(other|rest of the|rest of) (countries|world)$", lambda m: m[0].capitalize(), text)
    return {"Emea": "EMEA", "Apac": "APAC"}.get(text, text) or "Other"


def _spaced(word: str) -> str:
    """'Eastand' -> 'East and': words that a filer's member name runs together."""
    word = re.sub(r"(?i)^(rest|outside)of$", r"\1 of", word)
    if _squash(word) in _vocabulary() or not (words := _words(_squash(word))) or len(words) < 2:
        return word
    return " ".join(w if w in ("and", "of", "the", "in", "for", "or", "to") else w.capitalize() for w, _ in words)


def _items(by: dict[str, float], home: str) -> list[Item] | None:
    """The places in a table; None without any. What is not a place ("travel retail") stays part of what the table leaves open."""
    out = [
        Item(member, place, value, label_of(member, place))
        for member, value in by.items()
        if (place := place_of(member, home))
    ]
    return out or None


def _total(f: _Facts, concept: str) -> float | None:
    """The company's revenue: in the table's own concept, else the first there is."""
    return f.totals.get(concept) or next((f.totals[c] for c in segments.REVENUE if f.totals.get(c)), None)


Found = tuple[str, str, list[Item], float]  # basis, concept, shares, part of revenue explained


def _candidates(f: _Facts, home: str) -> list[Found]:
    out: list[Found] = []

    def add(basis: str, concept: str, by: dict[str, float], total: float | None, enough: float = 0.0) -> None:
        items = _items(by, home) if total else None
        # against the total of its own concept, or of another one (contract revenue next to all revenue) when that fits better
        bases = {total, *(v for c, v in f.totals.items() if c in segments.REVENUE)} if basis != "percent" else {total}
        # sales between regions are taken out in a line of their own: the places add up to more
        if basis == "table" and total and (less := sum(v for m, v in by.items() if v < 0 and "limination" in m)):
            bases.add(total - less)
        for base in bases:
            if (
                items
                and base
                and abs(base / total - 1) < 0.25
                and (got := split(items, base, home))
                and got[1] >= enough
            ):
                out.append((basis, concept, *got))

    for concept, by in f.table.items():
        add("table", concept, by, _total(f, concept), 0.0 if concept in segments.REVENUE else 0.9)
    for (concept, _), by in f.crossed.items():
        summed: dict[str, float] = {}
        for (place, _), value in by.items():
            summed[place] = summed.get(place, 0.0) + value
        add("crossed", concept, summed, _total(f, concept), 0.7)
    for (concept, axis), by in f.parts.items():
        if "Segment" in axis:
            places = {m: v for m, v in by.items() if (p := place_of(m, home)) and p.into != ("world",)}
            if len(places) >= 2:
                rest = {
                    m: v for m, v in by.items() if m not in places and ELSEWHERE.search(_local(m)) and place_of(m, home)
                }
                add("segments", concept, places | rest, _total(f, concept), 0.9)
    for concept, by in f.percent.items():
        # one foreign country's share alone is as often a share of sales abroad
        at_home = any((p := place_of(m, home)) and home in p.countries for m in by)
        if (
            len(by) == 1
            and (p := place_of(next(iter(by)), home))
            and p.countries not in (atlas().codes[home], atlas().codes["world"] - atlas().codes[home])
        ):
            continue
        add("percent", concept, by, 1.0, 0.0 if at_home else 0.7)
    return out


def _detail(items: list[Item]) -> float:
    """How closely the places are pinned down: 1 when every dollar is in a single country."""
    return sum(x.value / (1 + 0.1 * (len(x.place.countries) - 1)) for x in items)


def _best(found: list[Found]) -> Found | None:
    """The breakdown to use. Percentages are second choice: a report can give one of its parts' revenue without saying so in the tag."""
    order = list(BASES)
    return max(
        found,
        key=lambda x: (
            x[3] >= 0.98 and x[0] != "percent",
            x[3] >= 0.9,
            round(_detail(x[2]), 2),
            -order.index(x[0]),
            x[3],
        ),
        default=None,
    )


def _refine(best: Found, others: list[Found]) -> Found:
    """Add single countries that only another table of the filing gives, taken out of the wider place they are in."""
    items = list(best[2])
    for _, _, more, _ in others:
        changed = list(items)
        for x in more:
            c = x.place.countries
            if x.place.rest or not x.label or not (len(c) == 1 or c <= atlas().codes["greater_china"]):
                continue
            hosts = [n for n, y in enumerate(changed) if c < y.place.countries]
            if len(hosts) != 1 or any(y.place.countries & c for n, y in enumerate(changed) if n not in hosts):
                continue
            n, host = hosts[0], changed[hosts[0]]
            if x.value > host.value * 1.001:
                changed = items  # these are shares of something else
                break
            left = host.value - x.value
            label = host.label if host.place.rest else f"Rest of {host.label}"
            label = "Other countries" if label.endswith("Outside the United States") else label
            rest = replace(host, value=left, place=replace(host.place.less([x.place]), rest=True), label=label)
            changed[n : n + 1] = [x, *([rest] if left > SMALL and rest.place.countries else [])]
        items = changed
    return best[0], best[1], items, best[3]


def _pack(items: list[Item]) -> list[dict[str, Any]]:
    ordered: list[Item] = []
    for x in items:
        twin = next((n for n, y in enumerate(ordered) if y.place.into == x.place.into and y.label == x.label), None)
        if twin is None:
            ordered.append(x)
        else:
            y = ordered[twin]
            both = replace(x.place, out=tuple(o for o in x.place.out if o in y.place.out))
            ordered[twin] = replace(x, value=x.value + y.value, place=both)
    ordered.sort(key=lambda x: (x.place.into == ("world",), -x.value))
    return [
        {
            "label": x.label,
            "share": round(x.value, 5),
            "in": list(x.place.into),
            **({"not": list(x.place.out)} if x.place.out else {}),
        }
        for x in ordered
    ]


def _by_part(f: _Facts, home: str) -> dict[str, list[dict[str, Any]]]:
    """{segment or product: its own revenue by place}, where the filing crosses the two."""
    out: dict[str, tuple[float, list[dict[str, Any]]]] = {}
    for (concept, axis), by in f.crossed.items():
        members = {part for _, part in by}
        for part in members:
            total = f.parts.get((concept, axis), {}).get(part)
            items = _items({place: v for (place, p), v in by.items() if p == part}, home)
            if total and items and (got := split(items, total, home)) and got[1] >= 0.9:
                detail = _detail(got[0])
                if part not in out or detail > out[part][0]:
                    out[part] = (detail, _pack(got[0]))
    return {k: v for k, (_, v) in sorted(out.items())}


_ALL = r"(?:all|substantially all|virtually all|nearly all|essentially all|entirely|solely|exclusively|100%)"
_SALES = r"(?:revenues?|sales|premiums?|customers|clients|patients|business)"
_US = r"(?:the\s+(?:continental\s+)?(?:United\s+States|U\.\s?S\.)|(?:the\s+)?U\.S\.)"
STATED = [
    re.compile(
        rf"\b{_ALL}\b(?: of)?[^.;]{{0,60}}\b{_SALES}\b[^.;]{{0,90}}\b(?:in|within|from|throughout|inside)\s+{_US}(?!\s*(?:dollar|and|or|Treasur|govern|federal|GAAP|\w+ dollar))",
        re.I,
    ),
    re.compile(
        rf"\b{_SALES}\b[^.;]{{0,60}}\b{_ALL}\b[^.;]{{0,60}}\b(?:in|within|from|throughout|inside)\s+{_US}(?!\s*(?:dollar|and|or|Treasur|govern|federal|GAAP|\w+ dollar))",
        re.I,
    ),
]
NOT_STATED = re.compile(
    r"\b(?:not|except|other than|segment|excluding|if|may|could|receivables?|taxes|taxable|manufactur\w+|suppliers?|franchise\w*|certain|portion|outside|foreign|international|Canada|Mexico|Europe)\b",
    re.I,
)


def stated(root: ET.Element) -> str | None:
    """The sentence in the notes that says all revenue is from the United States, if there is one."""
    for el in root:
        tag = el.tag.split("}")[-1]
        if not tag.endswith("TextBlock") or not el.text or not re.search(r"United\s+States|U\.S\.", el.text):
            continue
        text = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", html.unescape(el.text))))
        for sentence in re.split(r"(?<=[a-z0-9)]\.)\s+(?=[A-Z])", text):
            if len(sentence) < 600 and any(p.search(sentence) for p in STATED) and not NOT_STATED.search(sentence):
                return sentence.strip()
    return None


def read(xml: bytes, period_end: str, form: str = "10-K") -> dict[str, Any] | None:
    """A company's revenue by place from an annual report's XBRL, or None when it has none:
    {basis, years: [{period, explained, items: [{label, share, in, not}]}], parts, quote}, newest year first."""
    root = ET.fromstring(xml)
    period = date.fromisoformat(period_end)
    home = "US"
    if form != "10-K":
        code = next((el.text.strip() for el in root if el.tag.endswith("}EntityAddressCountry") and el.text), None)
        home = code if code in atlas().labels else "US"
    facts = _facts(root, period)
    years, first = [], None
    for ago in range(3):
        found = _candidates(facts.get(ago, _Facts()), home)
        if first:  # the same table as in the latest year, so the years compare
            found = [x for x in found if x[:2] == first]
        best = _best(found)
        if best is None:
            if ago == 0:
                break
            continue
        first = first or best[:2]
        if ago == 0:
            others = [x for x in _candidates(facts[0], home) if x is not best]
            best = _refine(best, others)
            refined = {x[:2] for x in others}
        else:
            best = _refine(best, [x for x in _candidates(facts[ago], home) if x[:2] in refined and x[:2] != first])
        end = period.replace(year=period.year - ago, day=min(period.day, 28) if period.month == 2 else period.day)
        years.append({"period": end.isoformat(), "explained": round(best[3], 4), "items": _pack(best[2])})
    if years and first:
        out: dict[str, Any] = {"basis": first[0], "years": years}
        if parts := _by_part(facts[0], home):
            out["parts"] = parts
        return out
    if form == "10-K" and (quote := stated(root)):
        return {
            "basis": "stated",
            "quote": quote,
            "years": [
                {
                    "period": period_end,
                    "explained": 1.0,
                    "items": [{"label": "United States", "share": 1.0, "in": ["US"]}],
                }
            ],
        }
    return None
