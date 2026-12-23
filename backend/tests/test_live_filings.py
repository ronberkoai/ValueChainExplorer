"""Live check of the SEC's daily index and submissions list, which the offline tests replace with made-up ones."""

from __future__ import annotations

import os
from datetime import date

import pytest
from finkit.edgar import EdgarClient

from vce import newfilings

pytestmark = pytest.mark.live


def test_new_filings_from_the_real_daily_index(con, tmp_path):
    agent = os.environ.get("SEC_USER_AGENT")
    if not agent:
        pytest.skip("set SEC_USER_AGENT")
    client = EdgarClient(agent, cache_dir=tmp_path)
    con.execute("UPDATE company SET cik=NULL")
    for t, cik in (("JPM", 19617), ("MSFT", 789019), ("NVDA", 1045810), ("WMT", 104169), ("F", 37996)):
        con.execute("UPDATE company SET cik=? WHERE ticker=?", (cik, t))
    new, failed = newfilings.scan(con, client, date.today(), "now", ["MSFT"], predecessors={})
    days = con.execute("SELECT COUNT(*) FROM filing_day").fetchone()[0]
    assert days >= 15 and new > 0 and failed == {}
    rows = [dict(r) for r in con.execute("SELECT * FROM filing")]
    assert all(r["items"] is not None and r["url"].startswith("https://www.sec.gov/Archives/") for r in rows)
    events = [r for r in rows if r["form"] == "8-K"]
    assert events and all(r["items"] for r in events) and all(r["url"].endswith(".htm") for r in events)
