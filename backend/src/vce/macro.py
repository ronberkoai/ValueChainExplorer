"""Macro and market series: fetched from FRED and Damodaran, stored by date, read by the Markets page and the valuation.

Sources (free, no API key):
- FRED (St. Louis Fed) CSV downloads: Treasury yields, credit spreads, index levels, inflation, growth, jobs, money.
  Some series belong to third parties (S&P, ICE, CBOE...): FRED lets us show them with attribution, which the
  catalogue (`data/macro.yaml`) names, but not resell them in bulk.
- Damodaran's monthly implied equity risk premium workbook (ERPbymonth.xlsx), column "ERP (T12m)".

`vce macro` fetches every series in the catalogue; `fetch` takes an injectable `get(url) -> bytes` so tests run
offline. Values are stored as published (percent for rates and spreads); `transform: yoy` series are stored as
levels and turned into year-on-year changes when read.
"""

from __future__ import annotations

import csv
import io
import sqlite3
import urllib.request
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import yaml

FRED_CSV = "https://fred.stlouisfed.org/graph/fredgraph.csv?id={id}&cosd={start}"
ERP_XLSX = "https://pages.stern.nyu.edu/~adamodar/pc/implprem/ERPbymonth.xlsx"
ERP_SHEET = "Historical ERP"
ERP_COLUMN = "ERP (T12m)"
DEFAULT_YEARS = 10
MAX_POINTS = 400  # chart points per series; a 10-year daily series is thinned to every 7th day
PANELS = ("equity", "rates", "credit", "economy", "drivers")

Get = Callable[[str], bytes]


# --------------------------------------------------------------------------- catalogue


@dataclass(frozen=True)
class Series:
    id: str
    source: str
    label: str
    unit: str
    panel: str
    freq: str
    transform: str | None = None
    tenor: float | None = None
    bucket: str | None = None
    attribution: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {k: v for k, v in vars(self).items() if v is not None}


@dataclass
class Catalogue:
    series: dict[str, Series]
    sectors: dict[str, list[dict[str, str]]] = field(default_factory=dict)


def load_catalogue(path: str | Path) -> Catalogue:
    doc = yaml.safe_load(Path(path).read_text())
    series = {}
    for s in doc["series"]:
        item = Series(**{**s, "id": str(s["id"])})
        if item.source not in ("fred", "damodaran"):
            raise ValueError(f"{item.id}: unknown source '{item.source}'")
        if item.transform not in (None, "yoy"):
            raise ValueError(f"{item.id}: unknown transform '{item.transform}'")
        series[item.id] = item
    sectors = doc.get("sectors") or {}
    for sector, items in sectors.items():
        for it in items:
            if it["series"] not in series:
                raise ValueError(f"Sector {sector} names unknown series '{it['series']}'")
    return Catalogue(series, sectors)


# --------------------------------------------------------------------------- storage

SCHEMA = """
CREATE TABLE IF NOT EXISTS macro_observation (
  series_id TEXT NOT NULL,
  date TEXT NOT NULL,              -- ISO date the value is for (start of month for monthly series)
  value REAL NOT NULL,
  source TEXT NOT NULL,            -- 'fred' or 'damodaran'
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (series_id, date)
);
"""


def ensure(con: sqlite3.Connection) -> None:
    con.executescript(SCHEMA)


def store(con: sqlite3.Connection, series_id: str, source: str, rows: Iterable[tuple[str, float]]) -> int:
    ensure(con)
    rows = list(rows)
    con.executemany(
        "INSERT OR REPLACE INTO macro_observation (series_id, date, value, source) VALUES (?,?,?,?)",
        [(series_id, d, v, source) for d, v in rows],
    )
    con.commit()
    return len(rows)


def history(con: sqlite3.Connection, series_id: str, since: str | None = None) -> list[tuple[str, float]]:
    ensure(con)
    q = "SELECT date, value FROM macro_observation WHERE series_id = ?"
    args: list[Any] = [series_id]
    if since:
        q += " AND date >= ?"
        args.append(since)
    return [(r[0], r[1]) for r in con.execute(q + " ORDER BY date", args)]


def latest_date(con: sqlite3.Connection, series_id: str) -> str | None:
    ensure(con)
    r = con.execute("SELECT MAX(date) FROM macro_observation WHERE series_id = ?", (series_id,)).fetchone()
    return r[0]


# --------------------------------------------------------------------------- fetch


def http_get(url: str) -> bytes:
    # Python's own User-Agent: FRED's front end drops connections from user agents it doesn't know.
    with urllib.request.urlopen(url, timeout=90) as r:
        return r.read()


def parse_fred_csv(body: bytes) -> list[tuple[str, float]]:
    """FRED's fredgraph.csv: a date column, then the series; '.' or blank marks a missing value."""
    reader = csv.reader(io.StringIO(body.decode("utf-8-sig")))
    header = next(reader, None)
    if not header or len(header) < 2:
        raise ValueError("Not a FRED CSV: " + body[:80].decode("utf-8", "replace"))
    out = []
    for row in reader:
        if len(row) < 2 or not row[1].strip() or row[1].strip() == ".":
            continue
        try:
            out.append((date.fromisoformat(row[0].strip()).isoformat(), float(row[1])))
        except ValueError:
            continue
    return out


def parse_erp_xlsx(body: bytes) -> list[tuple[str, float]]:
    """Damodaran's ERPbymonth.xlsx: start-of-month implied ERP (trailing 12-month cash yield), in percent."""
    import pandas as pd

    return erp_rows(pd.read_excel(io.BytesIO(body), sheet_name=ERP_SHEET, engine="calamine"))


def erp_rows(df: Any) -> list[tuple[str, float]]:
    """(start of month, ERP in percent) from the workbook's Historical ERP sheet as a DataFrame."""
    import pandas as pd

    df.columns = [str(c).strip() for c in df.columns]
    if ERP_COLUMN not in df.columns:
        raise ValueError(f"No '{ERP_COLUMN}' column in Damodaran's {ERP_SHEET} sheet")
    days = pd.to_datetime(df.iloc[:, 0], errors="coerce")
    values = pd.to_numeric(df[ERP_COLUMN], errors="coerce")
    return [
        (d.date().isoformat(), round(float(v) * 100, 4))
        for d, v in zip(days, values, strict=True)
        if pd.notna(d) and pd.notna(v)
    ]


def fetch(
    con: sqlite3.Connection,
    catalogue: Catalogue,
    ids: list[str] | None = None,
    get: Get = http_get,
    years: int = DEFAULT_YEARS,
    full: bool = False,
    today: date | None = None,
    log: Callable[[str], None] = print,
    workers: int = 4,
) -> list[str]:
    """Fetch series (all by default) and store them; incremental from the last stored date unless `full`.

    Returns the ids that failed.
    """
    today = today or date.today()
    wanted = ids or list(catalogue.series)
    unknown = [i for i in wanted if i not in catalogue.series]
    if unknown:
        raise ValueError("Unknown series: " + ", ".join(unknown))
    starts = {}
    for sid in wanted:  # read on this thread: the connection stays here
        last = None if full else latest_date(con, sid)
        # Re-read the last 60 days: FRED revises recent points.
        starts[sid] = (
            date.fromisoformat(last) - timedelta(days=60) if last else today.replace(year=today.year - years, day=1)
        )

    def download(sid: str) -> list[tuple[str, float]]:
        if catalogue.series[sid].source == "damodaran":
            return parse_erp_xlsx(get(ERP_XLSX))
        return parse_fred_csv(get(FRED_CSV.format(id=sid, start=starts[sid].isoformat())))

    failed = []
    # FRED takes several seconds a series, so a few downloads run at once; storing stays on this thread.
    with ThreadPoolExecutor(max_workers=workers) as pool:
        jobs = {sid: pool.submit(download, sid) for sid in wanted}
        for sid, job in jobs.items():
            try:
                rows = job.result()
                n = store(con, sid, catalogue.series[sid].source, rows)
                log(f"{sid}: {n} values, latest {rows[-1][0] if rows else 'none'}")
            except Exception as e:  # one series failing never stops the rest
                failed.append(sid)
                log(f"{sid}: failed ({e})")
    return failed


# --------------------------------------------------------------------------- read


def yoy(rows: list[tuple[str, float]]) -> list[tuple[str, float]]:
    """Year-on-year % change for monthly or quarterly levels, matched on the same month a year earlier."""
    by_date = dict(rows)
    out = []
    for d, v in rows:
        dd = date.fromisoformat(d)
        prev = by_date.get(dd.replace(year=dd.year - 1).isoformat())
        if prev:
            out.append((d, round(100 * (v / prev - 1), 3)))
    return out


def shown(con: sqlite3.Connection, s: Series, since: str | None = None) -> list[tuple[str, float]]:
    """A series as displayed: levels, or year-on-year changes for `transform: yoy`."""
    if s.transform == "yoy":
        pre = (date.fromisoformat(since) - timedelta(days=370)).isoformat() if since else None
        rows = yoy(history(con, s.id, pre))
        return [r for r in rows if not since or r[0] >= since]
    return history(con, s.id, since)


def value_on(rows: list[tuple[str, float]], day: str) -> tuple[str, float] | None:
    """The last value on or before `day`."""
    best = None
    for d, v in rows:
        if d > day:
            break
        best = (d, v)
    return best


def months_before(day: str, months: int) -> str:
    d = date.fromisoformat(day)
    y, m = divmod(d.month - 1 - months, 12)
    year, month = d.year + y, m + 1
    for dd in (d.day, 28):
        try:
            return date(year, month, dd).isoformat()
        except ValueError:
            continue
    raise AssertionError


def _summary(con: sqlite3.Connection, s: Series, months: int, points: bool) -> dict[str, Any] | None:
    rows = shown(con, s)
    if not rows:
        return None
    last_d, last_v = rows[-1]
    start = months_before(last_d, months)
    window = [r for r in rows if r[0] >= start]
    then = value_on(rows, start) or (window[0] if window else None)
    out: dict[str, Any] = {
        **s.as_dict(),
        "date": last_d,
        "value": last_v,
        "change": None,
        "change_kind": "relative" if s.unit in ("index", "usd") and s.transform is None else "points",
        "low": min(v for _, v in window) if window else None,
        "high": max(v for _, v in window) if window else None,
    }
    if then and then[0] != last_d:
        out["change"] = (last_v / then[1] - 1) if out["change_kind"] == "relative" and then[1] else last_v - then[1]
    if points:
        out["points"] = [[d, v] for d, v in thin(window, MAX_POINTS)]
    return out


def thin(rows: list[tuple[str, float]], n: int) -> list[tuple[str, float]]:
    """At most about n evenly spaced rows for a chart, always keeping the last."""
    if len(rows) <= n:
        return rows
    step = -(-len(rows) // n)
    kept = rows[::step]
    return kept if kept[-1] == rows[-1] else [*kept, rows[-1]]


def overview(con: sqlite3.Connection, catalogue: Catalogue, months: int = 12) -> dict[str, Any]:
    """Everything the Markets page shows for a window of `months`: panels of series, the yield curve, freshness."""
    panels: dict[str, list[dict[str, Any]]] = {p: [] for p in PANELS}
    for s in catalogue.series.values():
        if s.panel in panels:
            item = _summary(con, s, months, points=True)
            if item:
                panels[s.panel].append(item)
    latest = [it["date"] for p in panels.values() for it in p if it["freq"] == "daily"]
    return {
        "months": months,
        "as_of": max(latest) if latest else None,
        "panels": panels,
        "curve": curve(con, catalogue),
        "fetched_at": _fetched_at(con),
    }


def curve(con: sqlite3.Connection, catalogue: Catalogue, day: str | None = None) -> dict[str, Any] | None:
    """Treasury curve on a day (latest by default) and 1 month and 1 year before it."""
    tenors = sorted((s for s in catalogue.series.values() if s.tenor is not None), key=lambda s: s.tenor or 0)
    data = {s.id: history(con, s.id) for s in tenors}
    ten = next((s.id for s in tenors if s.tenor == 10), tenors[-1].id if tenors else None)
    if not ten or not data.get(ten):
        return None
    day = day or data[ten][-1][0]

    def at(d: str) -> list[float | None]:
        out = []
        for s in tenors:
            p = value_on(data[s.id], d)
            out.append(p[1] if p else None)
        return out

    when = [("today", day), ("month", months_before(day, 1)), ("year", months_before(day, 12))]
    return {
        "tenors": [s.tenor for s in tenors],
        "labels": [s.label.replace(" Treasury", "") for s in tenors],
        "lines": [{"key": k, "date": d, "values": at(d)} for k, d in when],
    }


def sector_strip(con: sqlite3.Connection, catalogue: Catalogue, sector_id: str) -> list[dict[str, Any]]:
    out = []
    for it in catalogue.sectors.get(sector_id, []):
        item = _summary(con, catalogue.series[it["series"]], 12, points=True)
        if item:
            out.append({**item, "why": it["why"]})
    return out


def _fetched_at(con: sqlite3.Connection) -> str | None:
    ensure(con)
    return con.execute("SELECT MAX(fetched_at) FROM macro_observation").fetchone()[0]


# --------------------------------------------------------------------------- valuation inputs


@dataclass(frozen=True)
class Live:
    """Market-wide valuation inputs from stored series: decimals, with the date of each value."""

    risk_free: tuple[str, float] | None
    erp: tuple[str, float] | None
    spreads: dict[str, list[tuple[str, float]]]  # rating bucket -> history of its ICE BofA spread (percent)

    def spread_scale(self, bucket: str, since: str) -> tuple[float, str, float, str, float] | None:
        """(scale, base date, base spread, today's date, today's spread) for a bucket against a base date."""
        rows = self.spreads.get(bucket)
        if not rows:
            return None
        base = value_on(rows, since) or next(((d, v) for d, v in rows if d >= since), None)
        now = rows[-1]
        if not base or base[1] <= 0 or base[0] == now[0]:
            return None
        return now[1] / base[1], base[0], base[1], now[0], now[1]


def live_inputs(con: sqlite3.Connection, catalogue: Catalogue) -> Live:
    ten = history(con, "DGS10")
    erp = history(con, "ERP")
    buckets = {s.bucket: history(con, s.id) for s in catalogue.series.values() if s.bucket}
    return Live(
        risk_free=(ten[-1][0], ten[-1][1] / 100) if ten else None,
        erp=(erp[-1][0], erp[-1][1] / 100) if erp else None,
        spreads={b: rows for b, rows in buckets.items() if rows},
    )


def rating_bucket(rating: str) -> str | None:
    """'Aa2/AA' -> 'AA', 'B1/B+' -> 'B', 'Caa/CCC' or 'D2/D' -> 'CCC' (the ICE BofA buckets)."""
    sp = rating.split("/")[-1].strip().upper().rstrip("+-")
    if sp in ("AAA", "AA", "A", "BBB", "BB", "B"):
        return sp
    if sp.startswith("C") or sp.startswith("D"):
        return "CCC"
    return None
