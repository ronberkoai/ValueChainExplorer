"""Macro and market series: fetched from FRED and Damodaran, stored by date, read by the Macro page and the valuation.

Sources (free, no API key):
- FRED (St. Louis Fed) CSV downloads: Treasury yields, credit spreads, index levels, inflation, growth, jobs, money.
  Some series belong to third parties (S&P, ICE, CBOE...): FRED lets us show them with attribution, which the
  catalogue (`data/macro.yaml`) names, but not resell them in bulk.
- Damodaran's monthly implied equity risk premium workbook (ERPbymonth.xlsx), column "ERP (T12m)".

`vce macro` fetches every series in the catalogue; `fetch` takes an injectable `get(url) -> bytes` so tests run
offline. Values are stored as published; `transform`, `scale` and `source: derived` series are worked out when read
(`Reader`), so a formula can change without fetching again.

`aligned` puts every series on one weekly, monthly or quarterly grid for the correlation analysis, which the browser
computes from it (`web/src/correlate.ts`).
"""

from __future__ import annotations

import csv
import io
import sqlite3
import urllib.request
from bisect import bisect_right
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
DEFAULT_YEARS = 27  # back to 2000, where most daily series on FRED have values
MAX_POINTS = 400  # chart points per series; a 10-year daily series is thinned to every 7th day
PANELS = ("equity", "sectors", "rates", "inflation", "growth", "consumer", "money", "debt", "credit", "commodities")
UNITS = ("pct", "pt", "index", "usd", "usd_t", "k", "fx")
TRANSFORMS = (None, "yoy", "diff", "sum12")
FREQS = {"weekly": ("daily", "weekly"), "monthly": ("daily", "weekly", "monthly"), "quarterly": None}  # None: all
RECESSIONS = "USREC"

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
    kind: str = "rate"
    transform: str | None = None
    scale: float | None = None
    base: str | None = None
    op: str | None = None
    of: tuple[str, ...] = ()
    weights: tuple[float, ...] = ()
    dated: str | None = None
    tenor: float | None = None
    bucket: str | None = None
    sector: str | None = None
    attribution: str | None = None

    @property
    def stored(self) -> str:
        """The stored series this one reads (another entry's when `base` is set)."""
        return self.base or self.id

    def as_dict(self) -> dict[str, Any]:
        hidden = ("scale", "op", "weights", "dated")
        out = {k: v for k, v in vars(self).items() if v not in (None, ()) and k not in hidden}
        if self.of:
            out["of"] = list(self.of)
        return out


@dataclass
class Catalogue:
    series: dict[str, Series]
    sectors: dict[str, list[dict[str, str]]] = field(default_factory=dict)

    def fetched(self) -> list[str]:
        """The series that are downloaded; the others are read from them."""
        return [s.id for s in self.series.values() if s.source != "derived" and not s.base]


def load_catalogue(path: str | Path) -> Catalogue:
    doc = yaml.safe_load(Path(path).read_text(encoding="utf-8"))
    series: dict[str, Series] = {}
    for s in doc["series"]:
        s = {**s, "id": str(s["id"]), "of": tuple(s.get("of", ())), "weights": tuple(s.get("weights", ()))}
        s.setdefault("kind", "rate" if s["unit"] in ("pct", "pt") else "price")
        item = Series(**s)
        if item.id in series:
            raise ValueError(f"{item.id}: listed twice")
        for value, allowed, what in (
            (item.source, ("fred", "damodaran", "derived"), "source"),
            (item.transform, TRANSFORMS, "transform"),
            (item.unit, UNITS, "unit"),
            (item.kind, ("rate", "price"), "kind"),
            (item.dated, (None, "start"), "dated"),
        ):
            if value not in allowed:
                raise ValueError(f"{item.id}: unknown {what} '{value}'")
        # derived series read entries above them, so a formula can never refer to itself
        for ref in (*item.of, *([item.base] if item.base else [])):
            if ref not in series:
                raise ValueError(f"{item.id}: '{ref}' must be listed before it")
        if item.source == "derived":
            if item.op not in ("ratio", "sum"):
                raise ValueError(f"{item.id}: unknown op '{item.op}'")
            if item.op == "ratio" and len(item.of) != 2 or item.op == "sum" and len(item.weights) != len(item.of):
                raise ValueError(f"{item.id}: a ratio takes two series, a sum one weight per series")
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
) WITHOUT ROWID;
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


def inputs(catalogue: Catalogue, sid: str) -> list[str]:
    """The downloaded series that `sid` is read from: itself, its base, or its formula's inputs."""
    s = catalogue.series[sid]
    if s.source == "derived":
        return [i for ref in s.of for i in inputs(catalogue, ref)]
    return [s.stored]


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
    wanted = ids or catalogue.fetched()
    unknown = [i for i in wanted if i not in catalogue.series]
    if unknown:
        raise ValueError("Unknown series: " + ", ".join(unknown))
    if ids:  # asking for a computed series fetches what it is computed from
        wanted = list(dict.fromkeys(i for sid in ids for i in inputs(catalogue, sid)))
    starts = {}
    for sid in wanted:  # read on this thread: the connection stays here
        # Daily and weekly series re-read their last 60 days, because recent points get revised. Monthly and quarterly
        # ones are read whole each time: agencies revise years of history (seasonal factors, GDP benchmarks).
        frequent = catalogue.series[sid].freq in ("daily", "weekly")
        last = latest_date(con, sid) if frequent and not full else None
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


Rows = list[tuple[str, float]]


def yoy(rows: Rows) -> Rows:
    """Year-on-year % change for monthly or quarterly levels, matched on the same month a year earlier."""
    by_date = dict(rows)
    out = []
    for d, v in rows:
        prev = by_date.get(f"{int(d[:4]) - 1}{d[4:]}")
        if prev:
            out.append((d, round(100 * (v / prev - 1), 3)))
    return out


def _month(d: str) -> int:
    return int(d[:4]) * 12 + int(d[5:7]) - 1


def diff(rows: Rows) -> Rows:
    """Change on the month before; a month after a gap has none."""
    return [(d, v - pv) for (pd_, pv), (d, v) in zip(rows, rows[1:], strict=False) if _month(d) - _month(pd_) == 1]


def sum12(rows: Rows) -> Rows:
    """Trailing 12-month sum of a monthly flow, where all 12 months are there."""
    out = []
    for i in range(11, len(rows)):
        win = rows[i - 11 : i + 1]
        if _month(win[-1][0]) - _month(win[0][0]) == 11:
            out.append((win[-1][0], sum(v for _, v in win)))
    return out


MAX_AGE = 200  # days a formula may carry an input forward (a quarter, plus its publication lag)


class Reader:
    """Series as displayed (transformed, scaled or derived), each read from the database once."""

    def __init__(self, con: sqlite3.Connection, catalogue: Catalogue):
        ensure(con)
        self.con, self.catalogue = con, catalogue
        self._rows: dict[str, Rows] = {}

    def rows(self, sid: str) -> Rows:
        if sid not in self._rows:
            s = self.catalogue.series[sid]
            self._rows[sid] = self._derive(s) if s.source == "derived" else self._read(s)
        return self._rows[sid]

    def _read(self, s: Series) -> Rows:
        rows = history(self.con, s.stored)
        if s.transform:
            rows = {"yoy": yoy, "diff": diff, "sum12": sum12}[s.transform](rows)
        return [(d, v * s.scale) for d, v in rows] if s.scale else rows

    def _derive(self, s: Series) -> Rows:
        """A formula on the dates of its first input, with the latest value of the others on each date."""
        first, *others = [self.rows(i) for i in s.of]
        dates = [[d for d, _ in o] for o in others]
        out = []
        for d, v in first:
            oldest = (date.fromisoformat(d) - timedelta(days=MAX_AGE)).isoformat()
            vals = [v]
            for ds, o in zip(dates, others, strict=True):
                i = bisect_right(ds, d) - 1
                if i < 0 or ds[i] < oldest:
                    break
                vals.append(o[i][1])
            if len(vals) != len(s.of) or s.op == "ratio" and not vals[1]:
                continue
            x = 100 * vals[0] / vals[1] if s.op == "ratio" else sum(w * a for w, a in zip(s.weights, vals, strict=True))
            out.append((d, round(x, 4)))
        return out


def value_on(rows: Rows, day: str) -> tuple[str, float] | None:
    """The last value on or before `day`."""
    i = bisect_right(rows, day, key=lambda r: r[0])
    return rows[i - 1] if i else None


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


def _summary(reader: Reader, s: Series, months: int, points: bool) -> dict[str, Any] | None:
    rows = reader.rows(s.id)
    if not rows:
        return None
    last_d, last_v = rows[-1]
    start = months_before(last_d, months)
    window = [r for r in rows if r[0] >= start]
    then = value_on(rows, start)
    if then is None and window[0][0] <= months_before(start, -2):
        then = window[0]  # starts within two months of the window; a younger series shows no change over it
    out: dict[str, Any] = {
        **s.as_dict(),
        "date": last_d,
        "value": last_v,
        "from": rows[0][0],
        "change": None,
        "change_kind": "relative" if s.kind == "price" else "points",
        "low": min(v for _, v in window),
        "high": max(v for _, v in window),
        # where today sits in the whole stored history: only for series that move in a range, not for price levels
        "percentile": round(100 * sum(v <= last_v for _, v in rows) / len(rows)) if s.kind == "rate" else None,
    }
    if then and then[0] != last_d:
        if s.kind == "rate":
            out["change"] = last_v - then[1]
        elif then[1]:
            out["change"] = last_v / then[1] - 1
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


def overview(
    con: sqlite3.Connection, catalogue: Catalogue, months: int = 12, reader: Reader | None = None
) -> dict[str, Any]:
    """Everything the Macro page shows for a window of `months`: panels of series, the yield curve, freshness."""
    reader = reader or Reader(con, catalogue)
    panels: dict[str, list[dict[str, Any]]] = {p: [] for p in PANELS}
    for s in catalogue.series.values():
        if s.panel in panels:
            item = _summary(reader, s, months, points=True)
            if item:
                panels[s.panel].append(item)
    return {
        "months": months,
        "as_of": _as_of(reader),
        "panels": panels,
        "curve": curve(reader),
        "recessions": recessions(reader),
        "fetched_at": _fetched_at(con),
    }


def _as_of(reader: Reader) -> str | None:
    daily = [s.id for s in reader.catalogue.series.values() if s.freq == "daily" and s.source != "derived"]
    return max((rows[-1][0] for rows in map(reader.rows, daily) if rows), default=None)


def recessions(reader: Reader) -> list[list[str]]:
    """[first month, last month] of each NBER recession in the stored history."""
    out: list[list[str]] = []
    if RECESSIONS not in reader.catalogue.series:
        return out
    before = 0.0
    for d, v in reader.rows(RECESSIONS):
        if v and before:
            out[-1][1] = d
        elif v:
            out.append([d, d])
        before = v
    return out


def curve(reader: Reader, day: str | None = None) -> dict[str, Any] | None:
    """Treasury curve on a day (latest by default) and 1 month and 1 year before it."""
    tenors = sorted((s for s in reader.catalogue.series.values() if s.tenor is not None), key=lambda s: s.tenor or 0)
    data = {s.id: reader.rows(s.id) for s in tenors}
    ten = next((s.id for s in tenors if s.tenor == 10), tenors[-1].id if tenors else None)
    if not ten or not data.get(ten):
        return None
    day = day or data[ten][-1][0]

    def at(d: str) -> list[float | None]:
        return [p[1] if (p := value_on(data[s.id], d)) else None for s in tenors]

    when = [("today", day), ("month", months_before(day, 1)), ("year", months_before(day, 12))]
    return {
        "tenors": [s.tenor for s in tenors],
        "labels": [s.label.replace(" Treasury", "") for s in tenors],
        "lines": [{"key": k, "date": d, "values": at(d)} for k, d in when],
    }


def sector_strip(
    con: sqlite3.Connection, catalogue: Catalogue, sector_id: str, reader: Reader | None = None
) -> list[dict[str, Any]]:
    reader = reader or Reader(con, catalogue)
    out = []
    for it in catalogue.sectors.get(sector_id, []):
        item = _summary(reader, catalogue.series[it["series"]], 12, points=False)
        if item:
            out.append({**item, "why": it["why"]})
    return out


# --------------------------------------------------------------------------- one grid for the correlations


def period_end(d: str, freq: str) -> str:
    """The last weekday of the week, month or quarter holding a date. Weeks run Monday to Sunday."""
    day = date.fromisoformat(d)
    if freq == "weekly":
        return (day + timedelta(days=4 - day.weekday())).isoformat()
    month = day.month if freq == "monthly" else (day.month - 1) // 3 * 3 + 3
    last = date(day.year + month // 12, month % 12 + 1, 1) - timedelta(days=1)
    return (last - timedelta(days=max(0, last.weekday() - 4))).isoformat()


def aligned(
    con: sqlite3.Connection, catalogue: Catalogue, freq: str = "monthly", reader: Reader | None = None
) -> dict[str, Any]:
    """Every series on one grid: its last value in each week, month or quarter, null where it has none.

    Only finished periods are kept, so a half-done month never counts as a month's move. A series published less
    often than the grid is left out (no filling forward: that would invent periods without a change). Series dated
    at the start of the month they describe the start of (`dated: start`) belong to the month before.
    """
    if freq not in FREQS:
        raise ValueError(f"freq must be one of {', '.join(FREQS)}")
    reader = reader or Reader(con, catalogue)
    as_of = _as_of(reader)
    by_series: dict[str, dict[str, float]] = {}
    ends: dict[str, str] = {}  # date -> its period's end; most dates repeat across series
    for s in catalogue.series.values():
        if s.panel == "hidden" or FREQS[freq] and s.freq not in FREQS[freq]:
            continue
        got: dict[str, float] = {}
        for d, v in reader.rows(s.id):
            if s.dated == "start":
                d = (date.fromisoformat(d) - timedelta(days=1)).isoformat()
            end = ends.get(d) or ends.setdefault(d, period_end(d, freq))
            if as_of and end <= as_of:
                got[end] = v
        if got:
            by_series[s.id] = got
    periods = sorted({p for got in by_series.values() for p in got})
    keep = ("id", "label", "unit", "kind", "panel", "freq", "transform", "sector")
    return {
        "freq": freq,
        "as_of": as_of,
        "periods": periods,
        "recessions": recessions(reader),
        "series": [
            {
                **{k: v for k, v in catalogue.series[sid].as_dict().items() if k in keep},
                "values": [None if (v := got.get(p)) is None else float(f"{v:.6g}") for p in periods],
            }
            for sid, got in by_series.items()
        ],
    }


def snapshot(con: sqlite3.Connection, catalogue: Catalogue, windows: Iterable[int]) -> dict[str, Any]:
    """What a static snapshot needs for the Macro page: each window's overview, and each correlation grid."""
    reader = Reader(con, catalogue)
    out: dict[str, Any] = {str(m): overview(con, catalogue, m, reader) for m in windows}
    out.update({f: aligned(con, catalogue, f, reader) for f in FREQS})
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
