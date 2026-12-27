"""Keeping a running app up to date: `run` brings in what is new, `Scheduler` runs it at set times.

A refresh is a list of steps, each on its own: one that fails (a site is down, a key is missing) never stops the
others, and the next run makes up for it, however long the app was off. It asks for no more than is new: the SEC's
daily indexes say who filed, and only those companies are loaded again.

The server runs it in a process of its own (`vce refresh`), so pages stay quick and its memory is freed afterwards.
"""

from __future__ import annotations

import json
import logging
import sqlite3
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Iterable
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from datetime import time as clock
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx

from . import brief, closes, config, exposure, health, macro, mail, market, newfilings, signals, track, user

log = logging.getLogger(__name__)
OK, PARTIAL, RUNNING, STOPPED = "ok", "partial", "running", "stopped"
FAILED, SKIPPED = "failed", "skipped"
RETRY = timedelta(hours=1)  # a run that failed in part is tried again after this long,
MAX_TRIES = 3  # up to this many runs for one scheduled time
MACRO_EVERY = timedelta(hours=18)
SIGNALS_EVERY = timedelta(days=7)
DAMODARAN_DAYS = 30  # he updates most datasets each January, and corrects them now and then
HOLIDAY_RETRY = 4  # days a weekday without closes is asked for again: it may only have been too early
KEEP_RUNS = 200


class Skip(Exception):
    """A step that can't or needn't run now, and why."""


class Busy(RuntimeError):
    """Another refresh is running."""


@dataclass
class Job:
    """What the steps of one run share. Tests replace the outside world: `client`, `get`, `macro_get`, `sleep`."""

    con: sqlite3.Connection
    at: str
    today: date
    follow: list[str] = field(default_factory=list)
    mine: sqlite3.Connection | None = None  # the user's own database, for the brief
    client: Any = None
    get: Callable[..., Any] = httpx.get
    macro_get: Callable[[str], bytes] = macro.http_get
    sleep: Callable[[float], None] = time.sleep
    progress: Callable[[str], None] = print


def _names(tickers: Iterable[str], n: int = 5) -> str:
    ts = sorted(tickers)
    return ", ".join(ts[:n]) + (f" and {len(ts) - n} more" if len(ts) > n else "")


def _plural(n: int, one: str, many: str | None = None) -> str:
    return f"{n:,} {one if n == 1 else many or one + 's'}"


# --------------------------------------------------------------------------- steps


def _sec(job: Job) -> Any:
    if job.client is None:
        from finkit.edgar import EdgarClient, check_user_agent

        agent = config.sec_user_agent()
        if check_user_agent(agent):
            raise RuntimeError("Set SEC_USER_AGENT to a name and an email address, which the SEC asks for.")
        job.client = EdgarClient(agent, cache_dir=config.cache_dir())
    return job.client


def _filings(job: Job) -> str:
    client = _sec(job)
    new, no_details = newfilings.scan(job.con, client, job.today, job.at, job.follow, progress=job.progress)
    done, failed = newfilings.load_figures(job.con, client, progress=job.progress)
    text = f"{_plural(new, 'new filing')}, figures of {_plural(len(done), 'company', 'companies')} loaded"
    if failed:
        text += f"; {len(failed)} could not be loaded ({_names(failed)})"
    if no_details:
        text += f"; details of {_plural(len(no_details), 'company', 'companies')} come with the next run"
    return text + "."


def _regions(job: Job) -> str:
    """Revenue by place for companies loaded before the app read it; `filings` keeps the others current."""
    if not (todo := exposure.missing(job.con)):
        raise Skip("Every company's annual report has been read.")
    failed = exposure.fill(job.con, _sec(job), todo, progress=job.progress)
    text = f"Annual reports of {_plural(len(todo) - len(failed), 'company', 'companies')} read"
    return text + (f"; {len(failed)} could not be read ({_names(failed)})." if failed else ".")


def _closes(job: Job) -> str:
    key = config.massive_api_key()  # None: it may be added on the way out, by the network
    n = closes.load(job.con, key, job.get, job.today, sleep=job.sleep, progress=job.progress)
    job.con.execute(
        "DELETE FROM close_fetched WHERE companies=0 AND day>=?", (str(job.today - timedelta(days=HOLIDAY_RETRY)),)
    )
    job.con.commit()
    market.load_splits(job.con, key, job.get, closes.first_day(job.con, job.today), job.today, job.sleep)
    last = market.prices_from_closes(job.con)
    market.compute_all(job.con)
    closes.latest(job.con)
    return f"{_plural(n, 'new close')}, to {last}." if last else "No closes yet."


def _last_ok(con: sqlite3.Connection, key: str) -> datetime | None:
    """When a step last succeeded."""
    for started, steps in con.execute("SELECT started, steps FROM refresh_run ORDER BY id DESC"):
        if any(s["key"] == key and s["status"] == OK for s in json.loads(steps)):
            return datetime.fromisoformat(started)
    return None


def _wait(job: Job, key: str, every: timedelta, why: str) -> None:
    last = _last_ok(job.con, key)
    if last and datetime.fromisoformat(job.at) - last < every:
        raise Skip(why)


def _macro(job: Job) -> str:
    _wait(job, "macro", MACRO_EVERY, "Already loaded today.")
    macro.ensure(job.con)
    cat = macro.load_catalogue(config.macro_file())
    failed = macro.fetch(job.con, cat, get=job.macro_get, today=job.today, log=job.progress)
    total = len(cat.fetched())
    if len(failed) == total:
        raise RuntimeError("No series could be loaded.")
    return f"{total - len(failed)} of {total} series" + (f"; failed: {_names(failed)}" if failed else "") + "."


def _damodaran(job: Job) -> str:
    from finkit import damodaran

    folder = config.damodaran_dir()
    vintage = None if damodaran.missing_files(folder) else damodaran.data_vintage(folder)
    if vintage and (job.today - vintage).days < DAMODARAN_DAYS:
        raise Skip(f"Loaded on {vintage}; asked for again every {DAMODARAN_DAYS} days.")
    # into a folder of its own first: a download that breaks off must not leave half of the old data and half of the new
    fresh = folder.with_name(folder.name + ".new")
    damodaran.download(fresh, force=True)
    damodaran.load_industries(fresh)
    damodaran.load_market(fresh)
    folder.mkdir(parents=True, exist_ok=True)
    for name in damodaran.FILES:
        (fresh / name).replace(folder / name)
    return "Industry averages and ratings loaded."


def _signals(job: Job) -> str:
    if not job.con.execute("SELECT 1 FROM quarter LIMIT 1").fetchone():
        raise Skip("No quarters yet.")
    made = job.con.execute("SELECT stamp FROM signal_result LIMIT 1").fetchone()
    if made and json.loads(made[0]) == signals._stamp(job.con):
        raise Skip("No new quarters.")
    if made:
        _wait(job, "signals", SIGNALS_EVERY, "Tested again once a week.")
    signals.compute(job.con, workers=1)
    return "Tested again with the new quarters."


def _check(job: Job) -> str:
    """Compare figures with the last run's, and check every company."""
    n = track.record(job.con, user.now())
    rep = health.store(job.con, job.today)
    errors = sum(f["severity"] == health.ERROR for f in rep["findings"])
    return f"{_plural(n, 'figure')} changed; the data check has {_plural(errors, 'error')}."


def _brief(job: Job) -> str:
    if job.mine is None:
        raise Skip("Not asked for.")
    new = brief.run(job.con, job.mine)
    text = f"{_plural(new['briefs'], 'new brief')}, {_plural(new['alerts'], 'new alert')}. "
    return text + mail.deliver(
        job.mine, config.app_url()
    )  # one that can't be sent fails the step, so it is tried again


STEPS: list[tuple[str, str, Callable[[Job], str]]] = [
    ("filings", "SEC filings", _filings),
    ("regions", "Revenue by region", _regions),
    ("closes", "Share prices", _closes),
    ("macro", "Macro series", _macro),
    ("damodaran", "Damodaran's datasets", _damodaran),
    ("signals", "Early signals", _signals),
    ("check", "What changed, and the data check", _check),
    ("brief", "Weekly brief and alerts", _brief),  # after `check`, which notes the changes it reads
]


# --------------------------------------------------------------------------- a run


def _db_file(con: sqlite3.Connection) -> str:
    return con.execute("PRAGMA database_list").fetchone()["file"]


@contextmanager
def _only_one(con: sqlite3.Connection, wait: float = 0):
    """Hold the lock that says a refresh is running. The system frees it when the process ends, however it ends."""
    path = _db_file(con)
    if not path:  # in memory: nobody else can use it
        yield
        return
    lock = sqlite3.connect(path + ".refresh-lock", timeout=wait, isolation_level=None)
    try:
        try:
            lock.execute("BEGIN EXCLUSIVE")
        except sqlite3.OperationalError as e:
            raise Busy("A refresh is already running.") from e
        yield
    finally:
        lock.close()


def is_running(con: sqlite3.Connection) -> bool:
    try:
        with _only_one(con):
            return False
    except Busy:
        return True


def _error(e: Exception) -> str:
    if isinstance(e, httpx.HTTPError):
        return f"No answer from the site ({type(e).__name__})."
    text = " ".join(str(e).split()) or type(e).__name__
    return text[:300]


def run(job: Job, cause: str = "command", steps: list[tuple[str, str, Callable[[Job], str]]] | None = None) -> str:
    """Run every step and keep a record of the run. Returns its status."""
    con = job.con
    with _only_one(con, wait=3):  # `is_running` holds it for a moment too
        con.execute("UPDATE refresh_run SET status=? WHERE status=?", (STOPPED, RUNNING))  # cut off, say by a restart
        con.execute(
            "DELETE FROM refresh_run WHERE id <= (SELECT MAX(id) FROM refresh_run) - ?", (KEEP_RUNS,)
        )  # the log stays short
        rid = con.execute(
            "INSERT INTO refresh_run (cause, started, status, steps) VALUES (?,?,?,'[]')", (cause, job.at, RUNNING)
        ).lastrowid
        con.commit()
        checked = health.load(con)
        if track.empty(con):
            track.record(con, job.at)  # what the figures were before the first refresh
        done: list[dict[str, Any]] = []

        def note(status: str) -> None:
            con.execute("UPDATE refresh_run SET status=?, steps=? WHERE id=?", (status, json.dumps(done), rid))
            con.commit()

        for key, label, fn in steps or STEPS:
            done.append({"key": key, "label": label, "status": RUNNING, "text": ""})
            note(RUNNING)
            if key == "check" and checked:  # loading checks too: compare with the report from before this run
                con.execute(
                    "INSERT OR REPLACE INTO attribute VALUES ('dataset','all','health',?)", (json.dumps(checked),)
                )
            try:
                status, text = OK, fn(job)
            except Skip as e:
                status, text = SKIPPED, str(e)
            except Exception as e:  # one step failing never stops the rest
                log.exception("Refresh step %s failed", key)
                con.rollback()
                status, text = FAILED, _error(e)
            done[-1] |= {"status": status, "text": text}
            job.progress(f"{label}: {status}. {text}")
        status = PARTIAL if any(s["status"] == FAILED for s in done) else OK
        con.execute("UPDATE refresh_run SET finished=? WHERE id=?", (user.now(), rid))
        note(status)
    _prune(config.cache_dir())
    return status


def _prune(folder: Path, days: int = 8) -> None:
    """Delete the SEC answers that are too old to be used again (finkit keeps them for a week)."""
    if folder.is_dir():
        old = time.time() - days * 86400
        for f in folder.iterdir():
            if f.is_file() and f.stat().st_mtime < old:
                f.unlink(missing_ok=True)


def runs(con: sqlite3.Connection, n: int = 10) -> list[dict[str, Any]]:
    """The latest runs, newest first."""
    busy = is_running(con)
    out = []
    for r in con.execute("SELECT * FROM refresh_run ORDER BY id DESC LIMIT ?", (n,)):
        row = {**dict(r), "steps": json.loads(r["steps"])}
        if row["status"] == RUNNING and not busy:
            row["status"] = STOPPED
        out.append(row)
    return out


# --------------------------------------------------------------------------- the schedule


def parse_times(text: str) -> list[clock]:
    try:
        return sorted({clock.fromisoformat(x.strip()) for x in text.split(",") if x.strip()})
    except ValueError as e:
        raise ValueError(f"VCE_REFRESH_AT: '{text}' is not a list of times such as 07:00,18:00") from e


def slot(now: datetime, times: list[clock], tz: ZoneInfo, ahead: bool = False) -> datetime | None:
    """The last scheduled time up to `now`, or the next one after it (UTC)."""
    day = now.astimezone(tz).date()
    all_ = [
        datetime.combine(day + timedelta(days=i), t, tz).astimezone(UTC) for i in (-1, 0, 1) for t in times if times
    ]
    return (
        min((x for x in all_ if x > now), default=None) if ahead else max((x for x in all_ if x <= now), default=None)
    )


def due(last: list[dict[str, Any]], now: datetime, times: list[clock], tz: ZoneInfo) -> bool:
    """Whether to start a run: none since the last scheduled time, or that one was cut off or failed in part."""
    at = slot(now, times, tz)
    if at is None or (last and last[0]["status"] == RUNNING):
        return False
    since = [r for r in last if datetime.fromisoformat(r["started"]) >= at]
    if not since:
        return True
    r = since[0]
    ended = datetime.fromisoformat(r["finished"] or r["started"])
    return r["status"] in (PARTIAL, STOPPED) and len(since) < MAX_TRIES and now - ended >= RETRY


class Scheduler:
    """Starts a refresh at the set times, and when the app starts after missing one."""

    def __init__(
        self,
        con: sqlite3.Connection,
        lock: Any,
        times: list[clock],
        tz: ZoneInfo,
        command: list[str] | None = None,
        poll: float = 30,
    ):
        self.con, self.lock, self.times, self.tz, self.poll = con, lock, times, tz, poll
        self.command = command or [sys.executable, "-m", "vce.cli", "refresh", "--cause"]
        self._child: subprocess.Popen | None = None
        self._stop = threading.Event()
        self._starting = threading.Lock()
        self._thread = threading.Thread(target=self._loop, name="refresh-schedule", daemon=True)

    def start(self) -> None:
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._child and self._child.poll() is None:
            self._child.terminate()

    def next(self) -> str | None:
        n = slot(datetime.now(UTC), self.times, self.tz, ahead=True)
        return n.isoformat(timespec="seconds") if n else None

    def trigger(self, cause: str) -> bool:
        """Start a refresh now; False when one is running."""
        with self._starting:
            if self._child and self._child.poll() is None:
                return False
            with self.lock:
                if is_running(self.con):
                    return False
            self._child = subprocess.Popen([*self.command, cause])
            return True

    def _loop(self) -> None:
        while not self._stop.is_set():
            try:
                with self.lock:
                    go = due(runs(self.con), datetime.now(UTC), self.times, self.tz)
                if go:
                    self.trigger("schedule")
            except Exception:  # a locked database, say: look again at the next turn
                log.exception("The refresh schedule could not be read")
            self._stop.wait(self.poll)
