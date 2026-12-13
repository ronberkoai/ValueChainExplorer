"""Place listed companies in a chain's segments from SEC data: industry code (SIC) plus hand-picked includes.

A segment (leaf link) can carry two attributes in the chain YAML:
- `sic`: SIC codes or ranges, e.g. "1311 1381-1389". Filers with those codes land there by default. When ranges
  overlap, the narrowest one wins.
- `include`: tickers placed there whatever their SIC code.

`assign` is pure; `fetch_universe` reads the SEC files (listed tickers, revenue frames, submissions) through finkit;
`write` puts the result back into the YAML file as each segment's `companies`.
"""

from __future__ import annotations

import re
from collections.abc import Callable, Iterable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml

EXCHANGES = ("NYSE", "Nasdaq", "CBOE", "TXSE")
SKIP_SIC = {6770, 6189}  # blank-check companies (SPACs) and asset-backed issuers
# Revenue concepts for ranking (the largest reported value wins); banks report interest income instead
RANK_CONCEPTS = (
    "Revenues",
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "RevenueFromContractWithCustomerIncludingAssessedTax",
    "SalesRevenueNet",
    "InterestAndDividendIncomeOperating",
)
TICKER_OK = re.compile(r"^[A-Z]{1,5}(-[A-Z])?$")  # common stock and share classes; no warrants, units or preferreds


@dataclass
class Company:
    ticker: str
    cik: int
    name: str
    sic: int | None = None
    revenue: float | None = None  # latest annual, USD; for ranking only


def parse_sic(spec: str) -> list[tuple[int, int]]:
    """'1311 1381-1389' -> [(1311, 1311), (1381, 1389)]."""
    out = []
    for part in str(spec).split():
        lo, _, hi = part.partition("-")
        a, b = int(lo), int(hi or lo)
        if a > b:
            raise ValueError(f"bad SIC range {part!r}")
        out.append((a, b))
    return out


def leaves(doc: dict[str, Any]) -> list[dict[str, Any]]:
    """Leaf links of a chain document, in order."""
    out: list[dict[str, Any]] = []

    def walk(nodes: list[dict[str, Any]]) -> None:
        for n in nodes:
            if n.get("children"):
                walk(n["children"])
            else:
                out.append(n)

    walk(doc["links"])
    return out


def sic_index(doc: dict[str, Any]) -> Callable[[int], str | None]:
    """A function from SIC code to the leaf id it belongs to (narrowest matching range)."""
    ranges = [
        (b - a, a, b, leaf["id"])
        for leaf in leaves(doc)
        for a, b in parse_sic((leaf.get("attributes") or {}).get("sic", ""))
    ]
    ranges.sort()

    def find(code: int) -> str | None:
        return next((lid for _, a, b, lid in ranges if a <= code <= b), None)

    return find


def includes(doc: dict[str, Any]) -> dict[str, str]:
    """{ticker: leaf id} for hand-placed tickers. A ticker may be included in one segment only."""
    out: dict[str, str] = {}
    for leaf in leaves(doc):
        for t in str((leaf.get("attributes") or {}).get("include", "")).split():
            if t in out:
                raise ValueError(f"{t} is included in both {out[t]} and {leaf['id']}")
            out[t] = leaf["id"]
    return out


def assign(doc: dict[str, Any], companies: Iterable[Company], per_leaf: int) -> tuple[dict[str, list[Company]], dict]:
    """Companies per leaf: the hand-placed ones, then the largest by revenue among those whose SIC maps there.

    Returns ({leaf id: [Company]}, report) where report counts placements and lists unmapped SIC codes."""
    find, inc = sic_index(doc), includes(doc)
    out: dict[str, list[Company]] = {leaf["id"]: [] for leaf in leaves(doc)}
    pool: dict[str, list[Company]] = {lid: [] for lid in out}
    unmapped: dict[int, int] = {}
    by_ticker = {c.ticker: c for c in companies}
    for t, lid in inc.items():
        if t in by_ticker:
            out[lid].append(by_ticker[t])
    for c in by_ticker.values():
        if c.ticker in inc or c.sic is None or c.sic in SKIP_SIC or not c.revenue or c.revenue <= 0:
            continue
        lid = find(c.sic)
        if lid:
            pool[lid].append(c)
        else:
            unmapped[c.sic] = unmapped.get(c.sic, 0) + 1
    for lid, cands in pool.items():
        cands.sort(key=lambda c: -(c.revenue or 0))
        out[lid].extend(cands[: max(0, per_leaf - len(out[lid]))])
    missing = sorted(t for t in inc if t not in by_ticker)
    report = {
        "placed": sum(len(v) for v in out.values()),
        "empty_leaves": [lid for lid, v in out.items() if not v],
        "unmapped_sic": dict(sorted(unmapped.items(), key=lambda kv: -kv[1])),
        "includes_not_found": missing,
    }
    return out, report


def listed(exchange_file: dict[str, Any]) -> list[Company]:
    """Common stock listed on a US exchange (NYSE, Nasdaq, Cboe, Texas), one ticker per company, from SEC's company_tickers_exchange.json."""
    f = exchange_file["fields"]
    seen: set[int] = set()
    out = []
    for row in exchange_file["data"]:
        r = dict(zip(f, row, strict=False))
        t = str(r["ticker"]).upper()
        if r.get("exchange") not in EXCHANGES or not TICKER_OK.match(t) or r["cik"] in seen:
            continue
        seen.add(r["cik"])
        out.append(Company(t, int(r["cik"]), r["name"]))
    return out


def frame_revenue(frames_by_year: dict[int, list[dict[str, Any]]]) -> dict[int, float]:
    """{cik: revenue} from SEC XBRL frames: the largest concept within a year, the latest year a company has."""
    out: dict[int, float] = {}
    for _, frames in sorted(frames_by_year.items()):
        year: dict[int, float] = {}
        for fr in frames:
            for d in fr.get("data", []):
                year[d["cik"]] = max(year.get(d["cik"], 0.0), float(d["val"]))
        out.update(year)
    return out


def write(path: str | Path, placed: dict[str, list[Company]]) -> None:
    """Write companies into the chain YAML, keeping its header comment."""
    text = Path(path).read_text()
    header = "".join(line for line in text.splitlines(keepends=True) if line.startswith("#"))
    doc = yaml.safe_load(text)
    for leaf in leaves(doc):
        leaf["companies"] = [{"ticker": c.ticker, "name": c.name} for c in placed.get(leaf["id"], [])]
    yaml.SafeDumper.ignore_aliases = lambda *a: True
    out = yaml.safe_dump(doc, sort_keys=False, allow_unicode=True, width=118)
    # YAML 1.1 reads these tickers as booleans unless quoted
    out = re.sub(r"ticker: (ON|OFF|NO|YES|Y|N|TRUE|FALSE)\n", r"ticker: '\1'\n", out)
    Path(path).write_text(header + out)


def fetch_universe(client: Any, doc: dict[str, Any], *, min_revenue: float, progress=print) -> list[Company]:
    """Listed companies with SIC code and revenue: those above `min_revenue`, plus every hand-placed ticker."""
    cos = listed(
        client.get_json(
            "https://www.sec.gov/files/company_tickers_exchange.json", cache_name="company_tickers_exchange.json"
        )
    )
    frames: dict[int, list[dict[str, Any]]] = {}
    for year in (2024, 2025):
        for concept in RANK_CONCEPTS:
            url = f"https://data.sec.gov/api/xbrl/frames/us-gaap/{concept}/USD/CY{year}.json"
            try:
                frames.setdefault(year, []).append(client.get_json(url, cache_name=f"frames_{concept}_CY{year}.json"))
            except Exception as e:  # a missing frame only narrows the ranking
                progress(f"frame {concept} CY{year}: {e}")
    rev = frame_revenue(frames)
    inc = includes(doc)
    keep = [c for c in cos if rev.get(c.cik, 0) >= min_revenue or c.ticker in inc]
    progress(f"{len(cos)} listed companies; {len(keep)} to classify")
    for i, c in enumerate(keep, 1):
        c.revenue = rev.get(c.cik)
        try:
            c.sic = int(client.submissions(c.cik).get("sic") or 0) or None
        except Exception as e:
            progress(f"{c.ticker}: {e}")
        if i % 250 == 0:
            progress(f"  {i}/{len(keep)}")
    return keep
