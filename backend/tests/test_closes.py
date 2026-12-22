"""Daily closes: loading, adjustment for splits and spin-offs, returns and segment medians. Offline."""

from __future__ import annotations

import json
from datetime import date, timedelta

import pytest

from vce import closes, macro

TODAY = date(2026, 12, 22)


class Response:
    def __init__(self, results, status=200):
        self.status_code, self.results = status, results

    def raise_for_status(self):
        pass

    def json(self):
        return {"results": self.results}


def test_load_fetches_only_missing_days(con):
    asked, slept = [], []

    def get(url, params, headers, timeout):
        day = url.rsplit("/", 1)[1]
        asked.append(day)
        assert params["adjusted"] == "false"
        if day == "2026-11-24":
            return Response([], 403)  # older than the plan covers
        return Response([] if day == "2026-12-10" else [{"T": "NVDA", "c": 100.0}, {"T": "ZZZZ", "c": 1.0}])

    kw = {"months": 1, "sleep": slept.append, "progress": lambda s: None}
    n = closes.load(con, "k", get, TODAY, **kw)
    assert asked[0] == "2026-11-23" and asked[-1] == "2026-12-21"
    assert n == len(asked) - 2 and len(slept) == len(asked) - 1 and slept[0] >= 12
    assert closes.newest(con) == "2026-12-21"
    asked.clear()
    closes.load(con, "k", get, TODAY + timedelta(days=1), **kw)
    assert asked == ["2026-11-24", "2026-12-22"]  # a holiday is not asked for again, a refused day is


def test_no_access_at_all_is_an_error(con):
    with pytest.raises(PermissionError):
        closes.load(con, "k", lambda *a, **k: Response([], 403), TODAY, months=1, sleep=lambda s: None)


def fill(con, ticker, price, days=750, end=date(2026, 12, 21)):
    """A close for every weekday; `price(i)` of the i-th day before the end."""
    for i in range(days):
        d = end - timedelta(days=i)
        if d.weekday() < 5:
            con.execute("INSERT OR REPLACE INTO close_day VALUES (?,?,?)", (ticker, str(d), price(i)))
            con.execute("INSERT OR REPLACE INTO close_fetched VALUES (?,?)", (str(d), 1))


def test_months_before():
    assert closes.months_before(date(2026, 3, 31), 1) == date(2026, 2, 28)
    assert closes.months_before(date(2026, 12, 21), 24) == date(2024, 12, 21)


def test_splits_and_spin_offs_are_adjusted(con):
    fill(con, "NVDA", lambda i: 10.0 if i < 30 else 100.0)  # ten for one 30 days ago, otherwise flat
    split = str(date(2026, 12, 21) - timedelta(days=29))
    con.execute("INSERT INTO attribute VALUES ('company','NVDA','splits',?)", (json.dumps([[split, 10]]),))
    v = closes.company_view(con, "NVDA")
    assert set(v["closes"]) == {10.0} and v["returns"] == {"3": 0, "6": 0, "12": 0, "24": 0}
    assert v["adjusted"] == [[split, 10]] and v["volatility"] == 0
    fill(con, "AMD", lambda i: 80.0 if i < 30 else 100.0)
    con.execute("INSERT INTO attribute VALUES ('company','AMD','spin_offs',?)", (json.dumps([[split, 1.25]]),))
    assert closes.company_view(con, "AMD")["returns"]["3"] == pytest.approx(0)


def test_returns_need_the_whole_window_and_a_live_share(con):
    fill(con, "NVDA", lambda i: 200.0 - i, days=130)
    r = closes.company_view(con, "NVDA")["returns"]
    assert set(r) == {"3"}  # listed four months ago
    assert r["3"] == pytest.approx(200 / (200 - 91) - 1)
    fill(con, "AMD", lambda i: 50.0, days=400, end=date(2026, 11, 20))
    gone = closes.company_view(con, "AMD")
    assert gone["stopped"] and gone["returns"] == {}
    assert closes.latest(con) == 1
    row = con.execute("SELECT entity_id, period_end FROM observation WHERE metric_key='return_3m'").fetchone()
    assert tuple(row) == ("NVDA", "2026-12-21")


def test_link_view_is_the_median_company_against_the_index(con):
    link = con.execute(
        "SELECT link_id FROM membership GROUP BY link_id HAVING COUNT(*) >= 8 ORDER BY link_id"
    ).fetchone()[0]
    tickers = [r[0] for r in con.execute("SELECT ticker FROM membership WHERE link_id=? ORDER BY ticker", (link,))][:6]
    for k, t in enumerate(tickers[:5]):
        fill(con, t, lambda i, k=k: 100.0 + (k * 10 if i == 0 else 0), days=400)
    assert closes.link_view(con, link)["windows"].keys() == {"3", "6", "12"}  # none of them has two years
    fill(con, tickers[5], lambda i: 1000.0, days=40)  # too new to be in a line
    macro.store(con, "SP500", "fred", [("2025-01-02", 5000.0), ("2026-09-21", 6000.0), ("2026-12-21", 6600.0)])
    v = closes.link_view(con, link)
    w = v["windows"]["3"]
    assert w["n"] == 5 and w["median"][0] == 0 and w["median"][-1] == pytest.approx(0.2)
    assert (w["p25"][-1], w["p75"][-1]) == (pytest.approx(0.1), pytest.approx(0.3))
    assert w["days"][0] == "2026-09-21" and w["market"][-1] == pytest.approx(0.1)
    year = v["windows"]["12"]
    assert year["days"][-1] == "2026-12-21" and len(year["days"]) < 60  # weekly
    assert closes.link_view(con, link, ctx={}) == v


def test_volatility_with_less_than_a_year_of_closes():
    up_down = [100.0 if i % 2 else 101.0 for i in range(100)]
    assert closes.volatility(up_down) == pytest.approx(0.158, abs=0.002)
    assert closes.volatility([50.0] * 400 + up_down * 3) == pytest.approx(closes.volatility(up_down), rel=0.01)
    assert closes.volatility(up_down[:40]) is None
