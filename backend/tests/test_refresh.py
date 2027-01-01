"""Keeping the data up to date: new filings from the SEC's daily index, the steps of a run, and the schedule. Offline."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest
from conftest import company_facts
from finkit.edgar import EdgarError
from test_ingest import FakeClient

from vce import closes, db, ingest, market, newfilings, queries, refresh, track

TODAY = date(2026, 12, 23)  # a Wednesday
NOW = "2026-12-23T12:00:00+00:00"
NVDA, OTHER = 1004, 77
quiet = {"progress": lambda s: None}


def facts(rev, years=(2024, 2025)):
    return company_facts({y: {"Revenues": rev * (y - 2020), "OperatingIncomeLoss": rev} for y in years})


class Sec(FakeClient):
    """The SEC for one company: daily indexes, its filing list and its facts."""

    cache_dir = None

    def __init__(self, days, filings, cf=None):
        super().__init__({"NVDA": cf or facts(1000)})
        self.days, self.filings, self.asked, self.down = days, filings, [], False

    def get_json(self, url, **kw):
        if not url.endswith("/2026/QTR4/index.json"):
            raise EdgarError("HTTP 404")  # a filing's own files
        return {"directory": {"item": [{"name": f"master.{d.replace('-', '')}.idx"} for d in self.days]}}

    def get_bytes(self, url, **kw):
        d = url.rsplit(".", 2)[1]
        rows = self.days[f"{d[:4]}-{d[4:6]}-{d[6:]}"]
        head = "Description: Daily Index\n\nCIK|Company Name|Form Type|Date Filed|File Name\n-----\n"
        lines = "\n".join(f"{c}|A NAME|{f}|{d}|edgar/data/{c}/{a}.txt" for c, f, a in rows)
        return (head + lines).encode()

    def submissions(self, cik, refresh=False):
        if refresh:
            self.asked.append(cik)
        if self.down:
            raise EdgarError("HTTP 503")
        keys = ("form", "filingDate", "accessionNumber", "reportDate", "items", "primaryDocument")
        return {"filings": {"recent": {k: [f[i] for f in self.filings] for i, k in enumerate(keys)}}}


@pytest.fixture
def one(con):
    con.execute("UPDATE company SET cik=NULL")
    con.execute("UPDATE company SET cik=? WHERE ticker='NVDA'", (NVDA,))
    # every company counts as loaded, some days ago
    con.execute("UPDATE observation SET source='sec', computed_at='2026-12-20 00:00:00'")
    con.execute(
        "INSERT OR IGNORE INTO observation (entity_type, entity_id, metric_key, period_end, value, source, computed_at) "
        "SELECT 'company', ticker, 'gross_margin', '2025-12-31', 0.5, 'sec', '2026-12-20 00:00:00' FROM company"
    )
    con.commit()
    return con


A = [f"0001045810-26-00000{i}" for i in range(6)]
DAYS = {
    "2026-12-18": [(NVDA, "10-Q", A[0]), (OTHER, "10-K", "0000000077-26-000001")],
    "2026-12-21": [(NVDA, "8-K", A[1]), (NVDA, "4", A[2])],
    "2026-12-22": [(NVDA, "10-Q", A[3])],
}
FILINGS = [
    ("8-K", "2026-12-23", A[4], "2026-12-23", "5.02", "today.htm"),
    ("10-Q", "2026-12-22", A[3], "2026-11-30", "", "q3.htm"),
    ("8-K", "2026-12-21", A[1], "2026-12-21", "2.02,9.01", "ex.htm"),
    ("10-Q", "2026-12-18", A[0], "2026-08-31", "", "q2.htm"),
]


def scan(con, sec, follow=(), today=TODAY, found=NOW):
    return newfilings.scan(con, sec, today, found, follow, predecessors={}, **quiet)


def test_scan_notes_only_wanted_forms_of_known_companies(one):
    sec = Sec(DAYS, FILINGS)
    assert scan(one, sec) == (3, {})
    rows = {r["accession"]: dict(r) for r in one.execute("SELECT * FROM filing")}
    assert set(rows) == {A[0], A[1], A[3]}  # no insider trade, no other company
    assert rows[A[1]]["items"] == "2.02,9.01" and rows[A[1]]["figures"] == "none"
    assert rows[A[1]]["url"] == f"https://www.sec.gov/Archives/edgar/data/{NVDA}/{A[1].replace('-', '')}/ex.htm"
    # the first report came before the company was last loaded, the second after
    assert rows[A[0]]["figures"] == "loaded" and rows[A[3]]["figures"] == "pending"
    assert newfilings.pending(one) == ["NVDA"]
    sec.asked.clear()
    assert scan(one, sec) == (0, {}) and sec.asked == []  # each day is read once, details are asked for once


def test_followed_company_is_looked_up_the_same_day(one):
    sec = Sec(DAYS, FILINGS)
    assert scan(one, sec, follow=["NVDA"])[0] == 4
    assert one.execute("SELECT form FROM filing WHERE accession=?", (A[4],)).fetchone()[0] == "8-K"
    # when its index comes out later, it is the same filing, first found earlier
    sec.days = DAYS | {"2026-12-23": [(NVDA, "8-K", A[4])]}
    assert scan(one, sec, today=TODAY + timedelta(days=1), found="later")[0] == 0
    assert one.execute("SELECT found FROM filing WHERE accession=?", (A[4],)).fetchone()[0] == NOW


def test_filings_without_details_are_asked_for_again(one):
    sec = Sec(DAYS, FILINGS)
    sec.down = True
    new, failed = scan(one, sec)
    assert new == 3 and list(failed) == ["NVDA"]
    sec.down = False
    assert scan(one, sec) == (0, {})
    assert one.execute("SELECT items FROM filing WHERE accession=?", (A[1],)).fetchone()[0] == "2.02,9.01"


def test_a_broken_index_is_not_taken_for_an_empty_day(one):
    sec = Sec(DAYS, FILINGS)
    sec.get_bytes = lambda url, **kw: b"<html>Try again later</html>"
    with pytest.raises(EdgarError):
        scan(one, sec)
    assert one.execute("SELECT COUNT(*) FROM filing_day").fetchone()[0] == 0


def test_new_report_reloads_the_company_only(one):
    sec = Sec(DAYS, FILINGS, facts(500))
    scan(one, sec)
    done, failed = newfilings.load_figures(one, sec, predecessors={}, **quiet)
    assert done == ["NVDA"] and failed == {}
    assert queries.company_view(one, "NVDA")["metrics"]["revenue"]["value"] == 2500
    assert newfilings.pending(one) == []


def test_a_report_that_cannot_be_loaded_is_given_up_after_some_runs(one, monkeypatch):
    sec = Sec(DAYS, FILINGS)
    scan(one, sec)
    monkeypatch.setattr(ingest, "ingest_sec", lambda con, client, todo, **kw: dict.fromkeys(todo, "no"))
    for _ in range(newfilings.TRIES):
        assert newfilings.load_figures(one, sec, predecessors={}, **quiet) == ([], {"NVDA": "no"})
    assert newfilings.pending(one) == []


def test_company_never_loaded_is_pending(one):
    one.execute("DELETE FROM observation WHERE entity_id IN ('AMD', 'MU')")
    ingest.set_attribute(one, "MU", "ingest_error", "no annual figures found")
    assert newfilings.pending(one) == ["AMD"]


def test_failed_company_is_tried_again_once_its_cik_is_known(one, monkeypatch):
    # its filed share count stays, as for a company that moved to a registrant without an annual report (BEP)
    ingest.set_attribute(one, "AMD", "ingest_error", "no annual figures found")
    assert newfilings.pending(one) == []
    monkeypatch.setattr(ingest, "load_ciks", lambda: {"AMD": 2488})
    assert newfilings.pending(one) == ["AMD"]


def test_new_quarter_folder_may_be_missing(one):
    class NewYear(Sec):
        def get_json(self, url, **kw):
            if "/2027/" in url:
                raise EdgarError("HTTP 403")
            return super().get_json(url, **kw)

    sec = NewYear(DAYS, FILINGS)
    assert scan(one, sec, today=date(2027, 1, 4))[0] == 3
    with pytest.raises(EdgarError):
        scan(one, sec, today=date(2027, 1, 15))


def test_prices_follow_the_daily_closes(con):
    market.store_prices(con, date(2026, 11, 30), {"NVDA": 90.0, "MU": 40.0})
    market.store_prices(con, date(2026, 12, 11), {"NVDA": 95.0, "MU": 41.0})
    for day, got in [("2026-11-30", {"NVDA": 90.0}), ("2026-12-21", {"NVDA": 99.0}), ("2026-12-22", {"NVDA": 100.0})]:
        closes.store_day(con, date.fromisoformat(day), got, {})
    closes.store_day(con, date(2026, 12, 25), {}, {})
    assert market.prices_from_closes(con) == "2026-12-22"
    q = "SELECT period_end, value FROM observation WHERE metric_key='price' AND entity_id=? ORDER BY 1"
    assert [tuple(r) for r in con.execute(q, ("NVDA",))] == [("2026-11-30", 90.0), ("2026-12-22", 100.0)]
    assert [tuple(r) for r in con.execute(q, ("MU",))] == [
        ("2026-11-30", 40.0),
        ("2026-12-11", 41.0),
    ]  # stopped trading


def test_figures_are_noted_when_they_change(con):
    con.execute("UPDATE observation SET source='sec'")
    first = track.record(con, "2026-12-01T00:00:00+00:00")
    assert first > 100 and track.record(con, "2026-12-02T00:00:00+00:00") == 0
    con.execute("UPDATE observation SET value=0.9 WHERE entity_id='NVDA' AND metric_key='operating_margin'")
    assert track.record(con, "2026-12-03T00:00:00+00:00") >= 1
    (c,) = track.changes(con, "company", "NVDA", "2026-12-02T12:00:00+00:00")
    assert c["metric"] == "operating_margin" and c["after"] == 0.9 and c["before"] != 0.9 and "from" not in c
    (c,) = track.changes(con, "company", "NVDA", "2026-11-01T00:00:00+00:00")
    assert c["from"] == "2026-12-01T00:00:00+00:00"  # nothing is known from before
    assert track.changes(con, "company", "NVDA", "2026-12-03T00:00:00+00:00") == []
    con.execute("DELETE FROM observation WHERE entity_id='NVDA' AND metric_key='operating_margin'")
    track.record(con, "2026-12-04T00:00:00+00:00")
    assert track.changes(con, "company", "NVDA", "2026-12-02T12:00:00+00:00") == []  # gone, not a change to nothing


# ---- runs


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setenv("VCE_CACHE", str(tmp_path / "cache"))
    c = db.connect(tmp_path / "vce.sqlite3")
    yield c
    c.close()


def job(con, at=NOW):
    return refresh.Job(con, at, TODAY, **quiet)


def steps(**fns):
    return [(k, k.title(), f) for k, f in fns.items()]


def boom(_):
    raise RuntimeError("the site is down")


def skip(_):
    raise refresh.Skip("not today")


def test_a_failing_step_does_not_stop_the_rest(store):
    ran = []
    todo = steps(a=boom, b=skip, c=lambda j: ran.append(1) or "done")
    assert refresh.run(job(store), "button", todo) == "partial" and ran == [1]
    (r,) = refresh.runs(store)
    assert r["cause"] == "button" and r["finished"]
    assert [(s["status"], s["text"]) for s in r["steps"]] == [
        ("failed", "the site is down"),
        ("skipped", "not today"),
        ("ok", "done"),
    ]


def test_one_run_at_a_time_and_a_cut_off_run_shows_as_stopped(store):
    second = db.connect(refresh._db_file(store))
    seen = []

    def inside(_):
        seen.append(refresh.is_running(second))
        seen.append(refresh.runs(second)[0]["status"])
        return ""

    refresh.run(job(store), steps=steps(a=inside))
    assert seen == [True, "running"] and not refresh.is_running(second)
    store.execute("UPDATE refresh_run SET status='running', finished=NULL")
    store.commit()
    assert refresh.runs(second)[0]["status"] == "stopped"
    second.close()


def test_missing_sec_name_and_massive_key_are_reported(store, monkeypatch):
    monkeypatch.delenv("SEC_USER_AGENT", raising=False)
    monkeypatch.delenv("MASSIVE_API_KEY", raising=False)

    class No:
        status_code = 401

    j = job(store)
    j.get, j.sleep = lambda *a, **k: No(), lambda s: None
    refresh.run(j, steps=[s for s in refresh.STEPS if s[0] in ("filings", "closes")])
    texts = [s["text"] for s in refresh.runs(store)[0]["steps"]]
    assert "SEC_USER_AGENT" in texts[0] and "MASSIVE_API_KEY" in texts[1]


def test_a_weekday_without_closes_is_asked_for_again(con):
    con.execute("INSERT INTO close_fetched VALUES ('2026-12-10', 0), ('2026-12-22', 0)")

    class Empty:
        status_code = 200

        def raise_for_status(self):
            pass

        def json(self):
            return {"results": []}

    j = refresh.Job(con, NOW, TODAY, get=lambda *a, **k: Empty(), sleep=lambda s: None, **quiet)
    refresh._closes(j)
    have = {r[0] for r in con.execute("SELECT day FROM close_fetched")}
    assert "2026-12-10" in have and "2026-12-22" not in have


# ---- the schedule

NY, TIMES = ZoneInfo("America/New_York"), [time(7), time(18)]


def at(text):
    return datetime.fromisoformat(text).replace(tzinfo=NY).astimezone(UTC)


def run_at(started, status="ok", finished=None):
    return {"started": at(started).isoformat(), "finished": at(finished or started).isoformat(), "status": status}


def test_schedule():
    assert refresh.parse_times("18:00, 07:00") == TIMES
    with pytest.raises(ValueError):
        refresh.parse_times("7 o'clock")
    now = at("2026-12-23T09:00")
    assert refresh.slot(now, TIMES, NY) == at("2026-12-23T07:00")
    assert refresh.slot(now, TIMES, NY, ahead=True) == at("2026-12-23T18:00")
    assert refresh.slot(at("2026-12-23T06:00"), TIMES, NY) == at("2026-12-22T18:00")
    # over the change to summer time, 7:00 stays 7:00
    assert refresh.slot(at("2026-03-08T08:00"), TIMES, NY) == at("2026-03-08T07:00")

    def due(runs, now=now):
        return refresh.due(runs, now, TIMES, NY)

    assert due([]) and due([run_at("2026-12-22T18:00")])  # never ran, or missed a time while the computer was off
    assert not due([run_at("2026-12-23T07:00")])
    assert not due([run_at("2026-12-22T18:00", "running")])
    assert due([run_at("2026-12-23T07:00", "partial")]) and due([run_at("2026-12-23T07:00", "stopped")])
    assert not due([run_at("2026-12-23T08:30", "partial")])  # wait an hour,
    assert not due([run_at("2026-12-23T07:00", "partial")] * refresh.MAX_TRIES)  # and not for ever


def test_scheduler_starts_the_command_once(store, tmp_path):
    import sys
    import threading

    out = tmp_path / "ran"
    code = f"import sys, time; open({str(out)!r}, 'a').write(sys.argv[1]); time.sleep(5)"
    s = refresh.Scheduler(store, threading.Lock(), TIMES, NY, [sys.executable, "-c", code])
    assert s.trigger("button") and not s.trigger("button")
    s.stop()
    assert s._child.wait(5) != 0
    assert datetime.fromisoformat(s.next()) > datetime.now(UTC)


def test_steps_are_stored_as_json(store):
    refresh.run(job(store), steps=steps(a=lambda j: "x"))
    assert json.loads(sqlite3.connect(refresh._db_file(store)).execute("SELECT steps FROM refresh_run").fetchone()[0])
