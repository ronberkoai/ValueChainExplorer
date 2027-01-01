"""New SEC filings, and the figures in them.

The SEC publishes one index per day of everything filed. `scan` reads each day's once, notes what the companies in the
app filed (table `filing`) and fetches the details (8-K items, period, document) from each filer's submissions list.
Companies the user follows are looked up directly as well, because a day's index comes out only that night.
`load_figures` then reloads the companies with a new annual or quarterly report, and those never loaded.
"""

from __future__ import annotations

import re
import sqlite3
from collections.abc import Callable, Iterable
from datetime import date, timedelta
from typing import Any

from finkit.edgar import EdgarClient, EdgarError

from . import customers, exposure, filings, ingest, segments

DAYS = 30  # how far back the first scan goes
TRIES = 5  # runs that try to load a report's figures before giving up (the data check lists what failed)
INDEX = "https://www.sec.gov/Archives/edgar/daily-index"
ANNUAL = {f + s for f in segments.ANNUAL for s in ("", "/A")} | {"10-KT"}
PERIODIC = ANNUAL | {"10-Q", "10-Q/A"}
# The forms worth telling a reader about, amendments included. Left out: insiders' trades and fund holdings, and
# the offering papers that banks file by the hundred.
FORMS = {
    "10-K", "10-KT", "10-Q", "20-F", "40-F", "6-K", "8-K", "NT 10-K", "NT 10-Q", "NT 20-F", "DEF 14A", "DEFM14A", "PREM14A",
    "S-1", "S-3", "S-3ASR", "S-4", "F-1", "F-3", "F-3ASR", "F-4", "10-12B", "SC TO-T", "SC TO-I", "SC 14D9", "25", "25-NSE", "15-12B", "15-12G",
}  # fmt: skip


def wanted(form: str) -> bool:
    return form.removesuffix("/A") in FORMS


def parse_index(text: str) -> list[tuple[int, str, str, str]]:
    """(CIK, form, day filed, accession number) of every line of a master index."""
    out = []
    for line in text.splitlines():
        p = line.split("|")
        if len(p) != 5 or not p[0].strip().isdigit():
            continue
        accession = re.search(r"(\d{10}-\d{2}-\d{6})", p[4])
        d = re.sub(r"\D", "", p[3])
        if accession and len(d) == 8:
            out.append((int(p[0]), p[2].strip(), f"{d[:4]}-{d[4:6]}-{d[6:]}", accession[1]))
    return out


def _ciks(con: sqlite3.Connection, predecessors: dict[str, list[int]]) -> dict[int, list[str]]:
    """{CIK: its tickers}; Alphabet's two share classes have one CIK."""
    out: dict[int, list[str]] = {}
    for t, cik in con.execute("SELECT ticker, cik FROM company ORDER BY ticker"):
        for c in {cik, *predecessors.get(t, [])} - {None}:
            out.setdefault(c, []).append(t)
    return out


def _loaded_on(con: sqlite3.Connection, ticker: str) -> str:
    """The day the company's figures were last loaded."""
    r = con.execute(
        "SELECT MAX(computed_at) FROM observation WHERE entity_type='company' AND entity_id=? "
        "AND source IN ('sec','sec-ltm')",
        (ticker,),
    ).fetchone()
    return (r[0] or "")[:10]


def _add(con: sqlite3.Connection, ticker: str, f: dict[str, Any], found: str) -> bool:
    """Note a filing, or fill in the details of one noted before. True when it is new."""
    figures = "none"
    if f["form"] in PERIODIC:  # filed on the day of the last load: it may have come after it
        figures = "pending" if f["filed"] >= _loaded_on(con, ticker) else "loaded"
    new = con.execute(
        "INSERT OR IGNORE INTO filing (ticker, accession, form, filed, found, period, items, url, figures) "
        "VALUES (?,?,?,?,?,?,?,?,?)",
        (ticker, f["accession"], f["form"], f["filed"], found, f.get("period"), f.get("items"), f["url"], figures),
    ).rowcount
    if not new and f.get("items") is not None:
        con.execute(
            "UPDATE filing SET period=?, items=?, url=? WHERE ticker=? AND accession=?",
            (f.get("period"), f["items"], f["url"], ticker, f["accession"]),
        )
    return bool(new)


def listed(subs: dict[str, Any], cik: int, since: str) -> list[dict[str, Any]]:
    """The filings since a day in a company's submissions list, with their details."""
    r = subs.get("filings", {}).get("recent", {})
    blank = [""] * len(r.get("form", []))
    out = []
    for form, filed, accession, period, items, doc in zip(
        r.get("form", []),
        r.get("filingDate", []),
        r.get("accessionNumber", []),
        r.get("reportDate") or blank,
        r.get("items") or blank,
        r.get("primaryDocument") or blank,
        strict=False,
    ):
        if filed >= since and wanted(form):
            url = filings.folder(cik, accession) + (doc or "")
            row = {"form": form, "filed": filed, "accession": accession, "period": period or None}
            out.append({**row, "items": items or "", "url": url})
    return out


def _index_days(client: EdgarClient, days: list[date]) -> dict[date, str]:
    """{day: URL of its master index}, for the days that have one (none on holidays, or before the SEC's night run)."""
    out = {}
    for y, q in sorted({(d.year, (d.month + 2) // 3) for d in days}):
        base = f"{INDEX}/{y}/QTR{q}/"
        try:
            names = {x["name"] for x in client.get_json(base + "index.json")["directory"]["item"]}
        except EdgarError:
            if (days[-1] - date(y, 3 * q - 2, 1)).days < 7:
                continue  # the first days of a quarter: its folder may not be there yet
            raise
        for d in days:
            if (d.year, (d.month + 2) // 3) == (y, q) and (name := f"master.{d:%Y%m%d}.idx") in names:
                out[d] = base + name
    return out


def scan(
    con: sqlite3.Connection,
    client: EdgarClient,
    today: date,
    found: str,
    follow: Iterable[str] = (),
    *,
    predecessors: dict[str, list[int]] | None = None,
    progress: Callable[[str], None] = print,
) -> tuple[int, dict[str, str]]:
    """Note every filing not seen yet. Returns how many are new, and {ticker: error} for lookups that failed (their
    filings are kept without details, which the next run asks for again)."""
    predecessors = ingest.load_predecessors() if predecessors is None else predecessors
    by_cik = _ciks(con, predecessors)
    have = {r[0] for r in con.execute("SELECT day FROM filing_day")}
    since = max(have, default=None)
    # every weekday since the last one read, or DAYS back; a gap of months after a long pause is read whole
    start = today - timedelta(days=DAYS) if since is None else min(date.fromisoformat(since), today - timedelta(days=5))
    days = [start + timedelta(days=i) for i in range((today - start).days + 1)]
    days = [d for d in days if d.weekday() < 5 and str(d) not in have]
    new = 0
    if days:
        for d, url in sorted(_index_days(client, days).items()):
            rows = parse_index(client.get_bytes(url).decode("latin-1"))
            if not rows:
                raise EdgarError(f"the SEC index of {d} could not be read")
            n = 0
            for cik, form, filed, accession in rows:
                if not wanted(form):
                    continue
                for t in by_cik.get(cik, ()):
                    f = {"form": form, "filed": filed, "accession": accession, "url": filings.folder(cik, accession)}
                    n += _add(con, t, f, found)
            con.execute("INSERT OR REPLACE INTO filing_day VALUES (?,?)", (str(d), n))
            con.commit()
            new += n
            progress(f"{d}: {n} filings")
    follow = set(follow)
    ask = follow | {r[0] for r in con.execute("SELECT DISTINCT ticker FROM filing WHERE items IS NULL")}
    since = str(today - timedelta(days=DAYS))
    oldest = con.execute("SELECT MIN(filed) FROM filing WHERE items IS NULL").fetchone()[0] or since
    failed: dict[str, str] = {}
    for cik, tickers in by_cik.items():
        if not (mine := [t for t in tickers if t in ask]):
            continue
        try:
            rows = listed(client.submissions(cik, refresh=True), cik, min(since, oldest))
        except EdgarError as e:
            failed.update(dict.fromkeys(mine, str(e)))
            continue
        for t in mine:
            here = (t, f"%/data/{cik}/%")  # not those of its earlier registrant, which has a list of its own
            q = "SELECT accession FROM filing WHERE ticker=? AND items IS NULL AND url LIKE ?"
            waiting = {r[0] for r in con.execute(q, here)}
            for f in rows:
                if f["accession"] in waiting or (t in follow and f["filed"] >= since):
                    new += _add(con, t, f, found)
            # a filing the company is only named in is not in its list: nothing more to find out
            con.execute("UPDATE filing SET items='' WHERE ticker=? AND items IS NULL AND url LIKE ?", here)
        con.commit()
    return new, failed


def pending(con: sqlite3.Connection) -> list[str]:
    """Companies with a report whose figures are not loaded, and those without any filed figure: new in the chains, or
    failed earlier and since given a CIK in data/ciks.yaml or data/predecessors.yaml."""
    waiting = {r[0] for r in con.execute("SELECT ticker FROM filing WHERE figures='pending' AND tries < ?", (TRIES,))}
    helped = ingest.load_ciks().keys() | ingest.load_predecessors().keys()
    # a company that failed can still have a filed share count, so its error says that its figures are missing
    errors = {
        r[0] for r in con.execute("SELECT entity_id FROM attribute WHERE entity_type='company' AND key='ingest_error'")
    }
    never = {
        r[0]
        for r in con.execute(
            """SELECT ticker FROM company c WHERE NOT EXISTS (SELECT 1 FROM observation o WHERE
                 o.entity_type='company' AND o.entity_id=c.ticker AND o.source IN ('sec','sec-ltm'))"""
        )
    }
    return sorted(waiting | (never - errors) | (errors & helped))


def forget(client: EdgarClient, ciks: Iterable[int]) -> None:
    """Drop the cached lists and facts of these companies: they are from before the new report."""
    if client.cache_dir:
        for cik in ciks:
            for name in (f"submissions_{cik}.json", f"facts_{cik}.json"):
                (client.cache_dir / name).unlink(missing_ok=True)


def load_figures(
    con: sqlite3.Connection,
    client: EdgarClient,
    *,
    predecessors: dict[str, list[int]] | None = None,
    progress: Callable[[str], None] = print,
) -> tuple[list[str], dict[str, str]]:
    """Reload the companies `pending` names: annual and quarterly figures, then reported segments, customers
    and revenue by place.
    Returns (companies loaded, {ticker: error})."""
    predecessors = ingest.load_predecessors() if predecessors is None else predecessors
    todo = pending(con)
    if not todo:
        return [], {}
    marks = ",".join("?" * len(ANNUAL))
    yearly = {
        r[0]
        for r in con.execute(
            f"SELECT ticker FROM filing WHERE figures='pending' AND form IN ({marks}) UNION SELECT ticker FROM company "
            "WHERE ticker NOT IN (SELECT entity_id FROM attribute WHERE entity_type='company' AND key='customers')",
            tuple(ANNUAL),
        )
    }
    reports = con.execute("SELECT ticker, accession FROM filing WHERE figures='pending'").fetchall()
    own = {r[0]: r[1] for r in con.execute("SELECT ticker, cik FROM company WHERE cik IS NOT NULL")}
    forget(client, {c for t in todo for c in (own.get(t), *predecessors.get(t, [])) if c})
    failed = ingest.ingest_sec(con, client, todo, progress=progress, predecessors=predecessors)
    done = [t for t in todo if t not in failed]
    split = set(ingest.split_tickers(con))
    # these only add to a loaded company, and some companies have nothing to add: their failures are not errors
    if tickers := [t for t in done if t in split]:
        ingest.ingest_segments(con, client, tickers, progress=progress, predecessors=predecessors)
    if tickers := [t for t in done if t in yearly]:
        customers.fetch(con, client, tickers, progress=progress, predecessors=predecessors)
        exposure.fetch(con, client, tickers, progress=progress, predecessors=predecessors)
    for t, accession in reports:
        if t in failed:
            con.execute("UPDATE filing SET tries=tries+1 WHERE ticker=? AND accession=?", (t, accession))
        elif t in done:
            con.execute("UPDATE filing SET figures='loaded' WHERE ticker=? AND accession=?", (t, accession))
    con.commit()
    return done, failed
