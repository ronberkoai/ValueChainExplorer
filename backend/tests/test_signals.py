import json
import random

import numpy as np
import pytest
from fastapi.testclient import TestClient

from vce import chains, cli, db, flows, signals, snapshot
from vce.api import create_app

YEARS = range(2006, 2027)
N = len(YEARS) * 4  # quarters
FAST = ((200, 20), (1000, None))
KEEP = np.ones(80, bool)


@pytest.fixture(autouse=True)
def fast(monkeypatch):
    monkeypatch.setattr(signals, "ROUNDS", FAST)


def persistent(rng, n, sd=0.05, rho=0.7):
    out = np.zeros(n + 20)
    for i in range(1, n + 20):
        out[i] = rho * out[i - 1] + rng.normal(0, sd)
    return out[20:]


# ---- the test itself


def test_finds_a_lead_its_length_and_its_direction():
    rng = np.random.default_rng(1)
    x, m = persistent(rng, 80), persistent(rng, 80, 0.01)
    y = rng.normal(0, 0.02, 80)
    y[2:] += 0.8 * x[:-2]
    t = signals.lead_test(x, y, m, KEEP, 1, 0)
    assert t["quarters"] == 2 and t["p"] < 0.01 and t["r"] > 0.5
    assert min(t["halves"]) > 0 and t["skill"] > 0.2
    # the other way round, and with the sign it should not have, there is nothing
    assert signals.lead_test(y, x, m, KEEP, 1, 0)["p"] > 0.05
    assert signals.lead_test(x, -y, m, KEEP, 1, 0)["p"] > 0.5
    # an expected fall is found as such, and reported with its own sign
    down = signals.lead_test(x, -y, m, KEEP, -1, 0)
    assert down["p"] < 0.01 and down["r"] < -0.5 and max(down["halves"]) < 0
    assert down["effect"] == pytest.approx(-t["effect"])


def test_moving_together_is_not_a_lead():
    """Persistent series that share every shock correlate at all lags; the leader's own news still says nothing."""
    ps = []
    for seed in range(40):
        rng = np.random.default_rng(seed)
        shared = persistent(rng, 80)
        x, y = shared + rng.normal(0, 0.005, 80), shared + rng.normal(0, 0.005, 80)
        ps.append(signals.lead_test(x, y, persistent(rng, 80, 0.01), KEEP, 1, seed)["p"])
    assert np.mean(np.array(ps) < 0.05) <= 0.15


def test_unrelated_series_pass_about_as_often_as_they_should():
    ps = []
    for seed in range(120):
        rng = np.random.default_rng(1000 + seed)
        x, y, m = (persistent(rng, 70, rho=0.8) for _ in range(3))
        ps.append(signals.lead_test(x, y, m, np.ones(70, bool), 1, seed)["p"])
    ps = np.array(ps)
    assert np.mean(ps < 0.05) <= 0.12 and 0.3 < np.median(ps) < 0.7


def test_quarters_left_out_cannot_make_a_lead():
    rng = np.random.default_rng(3)
    x, y, m = rng.normal(0, 0.02, 80), rng.normal(0, 0.02, 80), rng.normal(0, 0.01, 80)
    x[40], y[41] = -1, -1  # one shared crash, a quarter apart
    keep = KEEP.copy()
    assert signals.lead_test(x, y, m, keep, 1, 0)["r"] > 0.8
    keep[38:50] = False
    assert abs(signals.lead_test(x, y, m, keep, 1, 0)["r"]) < 0.4


def test_false_discovery_rate():
    assert signals.false_discovery([0.01, 0.04, 0.03, 0.5]) == pytest.approx([0.04, 0.16 / 3, 0.16 / 3, 0.5])
    assert signals.false_discovery([]) == []


def test_grades_need_the_other_checks():
    t = {"p": 0.001, "q": 0.05, "halves": [0.3, 0.2], "skill": 0.1}
    assert signals.grade(t, 1) == "strong"
    assert signals.grade({**t, "q": 0.3}, 1) == "possible"
    assert signals.grade({**t, "q": 0.3, "p": 0.06}, 1) == "none"
    assert signals.grade({**t, "halves": [0.6, -0.1]}, 1) == "none"
    assert signals.grade({**t, "skill": -0.1}, 1) == "none"
    assert signals.grade({**t, "skill": None}, 1) == "none"
    assert signals.grade(t, -1) == "none"


def test_forecasts_use_only_what_was_known():
    """A relation that starts in the last quarter of the history can't have helped any forecast before it."""
    rng = np.random.default_rng(5)
    x, y = rng.normal(0, 1, 60), rng.normal(0, 0.1, 60)
    rows = np.stack([np.ones(60), *rng.normal(0, 1, (3, 60)), x], -1)
    y[-1] += 5 * x[-1]
    s = signals._skill(rows, y, np.arange(60), 1)
    assert s is not None and s < 0.05


# ---- from the database


def put(con, ticker, growth, start=0, filed_after=40, capex=None, stock=None):
    """Quarters with this year-on-year log growth."""
    con.execute("INSERT OR IGNORE INTO quarter_source VALUES (1, 'x')")
    for i in range(start, N):
        y, q = 2006 + i // 4, i % 4
        end = f"{y}-{('03-31', '06-30', '09-30', '12-31')[q]}"
        begin = f"{y}-{('01', '04', '07', '10')[q]}-01"
        filed = np.datetime64(end) + np.timedelta64(filed_after, "D")
        con.execute(
            "INSERT INTO quarter VALUES (?,?,?,?,?,'10-Q','a','USD')", (ticker, end, begin, f"{y}Q{q + 1}", str(filed))
        )
        rows = [("revenue", 100 * np.exp(growth[i]), 100)]
        if capex is not None:
            rows.append(("capex", -10 * np.exp(capex[i]), -10))
        if stock is not None:
            rows.append(("inventory", stock[i], None))
        con.executemany("INSERT INTO quarter_value VALUES (?,?,?,?,?,1)", [(ticker, k, end, v, p) for k, v, p in rows])


SEGMENTS = {"mine": "A", "mill": "B", "shop": "C", "farm": "D"}


@pytest.fixture
def con():
    c = db.connect(":memory:")
    leaves = [
        {"id": s, "name": s.title(), "companies": [{"ticker": f"{k}{i}", "share": 1} for i in range(6)]}
        for s, k in SEGMENTS.items()
    ]
    leaves.append({"id": "tiny", "name": "Tiny", "companies": [{"ticker": "T0", "share": 1}]})
    chains.store(
        c,
        chains.parse(
            {"id": "m", "name": "M", "min_companies": 0, "links": [{"id": "top", "name": "Top", "children": leaves}]}
        ),
    )
    doc = {
        "chain": "m",
        "flows": [
            {"from": "mine", "to": "mill", "what": "ore"},
            {"from": "mill", "to": "shop", "what": "steel"},
            {"from": "shop", "to": "mill", "what": "scrap"},
            {"from": "tiny", "to": "mill", "what": "dust"},
        ],
    }
    flows.store(c, flows.parse(doc, flows.leaf_ids(c, "m")))
    rng = np.random.default_rng(7)
    lead = persistent(rng, N, 0.06)
    series = {"mine": lead, "shop": persistent(rng, N), "farm": persistent(rng, N)}
    series["mill"] = np.r_[0, 0, 0.9 * lead[:-2]] + rng.normal(0, 0.015, N)
    for s, k in SEGMENTS.items():
        for i in range(6):
            put(c, f"{k}{i}", series[s] + rng.normal(0, 0.01, N), filed_after=40 if s != "mill" else 50)
    put(c, "T0", persistent(rng, N))
    c.commit()
    yield c
    c.close()


def test_compute_and_view(con):
    before = signals.view(con, "m")
    assert before["made"] is None and before["tests"] == []
    signals.compute(con)
    r = signals.view(con, "m")
    best = r["tests"][0]
    assert (best["from"], best["to"], best["signal"], best["grade"]) == ("mine", "mill", "seller_revenue", "strong")
    assert best["quarters"] == 2 and best["leader"] == "up"
    # two quarters after the leader's report, less the follower's ten days longer to file
    assert 185 <= best["notice"] <= 200
    assert best["start"] == "2006Q1" and best["latest"] == "2026Q4" and best["due"] == "2027Q2"
    assert len(best["x"]) == len(best["y"]) == N
    # the pandemic quarters are in the chart but not in the fit
    assert best["n"] == N - 1 - 2 - 10 - 2
    assert r["untested"] == [{"from": "tiny", "to": "mill", "why": signals.FEW}]
    fam = r["family"]
    assert fam["linked"]["seller_revenue"]["held"] >= 1
    assert fam["unlinked"]["seller_revenue"]["tests"] > 0
    assert not r["stale"] and r["made"]
    con.execute("DELETE FROM quarter WHERE ticker='T0'")
    assert signals.view(con, "m")["stale"]


def test_a_two_way_link_is_tested_once_each_way(con):
    signals.compute(con)
    pairs = [
        (t["from"], t["to"]) if t["leader"] == "up" else (t["to"], t["from"]) for t in signals.view(con, "m")["tests"]
    ]
    assert pairs.count(("mill", "shop")) == 1 and pairs.count(("shop", "mill")) == 1


def test_results_do_not_depend_on_workers_or_run(con):
    a = signals.compute(con)["m"]["tests"]
    b = signals.compute(con, workers=2)["m"]["tests"]
    assert a == b


def test_companies_on_both_sides_are_left_out():
    a, b = (["P", "Q", "R", "S", "T", "U"],) * 2, (["U", "V", "W", "X", "Y", "Z"],) * 2
    up, down = signals._sides(a, b)
    assert "U" not in up.tickers and "U" not in down.tickers and len(up.tickers) == 5


def test_series_from_filings(con):
    grow = np.full(N, 0.1)
    con.execute("INSERT INTO company (ticker, name) VALUES ('Z', 'Zed')")
    put(con, "Z", grow, start=8, capex=np.full(N, 0.2), stock=[100 * np.exp(0.075 * i) for i in range(N)])
    s = signals.Series(con)
    assert s.of["revenue"]["Z"][8] == pytest.approx(0.1) and np.isnan(s.of["revenue"]["Z"][7])
    assert s.of["capex"]["Z"][-1] == pytest.approx(0.2)  # either sign of capex
    # stock up 0.3 on a year earlier, sales 0.1; the first year has nothing to compare with
    assert s.of["inventory"]["Z"][-1] == pytest.approx(0.2) and np.isnan(s.of["inventory"]["Z"][11])
    assert np.isnan(s.median("revenue", ["Z", "A0", "A1", "A2"])).all()  # under five companies: no median
    assert [signals._label(s.first + i) for i in np.flatnonzero(~s.keep)[[0, -1]]] == ["2020Q1", "2022Q2"]


def test_customer_links(con):
    con.execute(
        "INSERT INTO customer_link (seller, member, kind, name, buyer, share, period) "
        "VALUES ('A0','x:M','named','Mill','B0',0.4,'2025-12-31'), ('T0','x:N','unnamed','Customer A',NULL,0.4,'2025-12-31')"
    )
    signals.compute(con)
    r = signals.view(con, "customers")
    assert {(t["from"], t["to"]) for t in r["tests"]} == {("A0", "B0")}
    assert r["names"].keys() == {"A0", "B0"}


def test_a_seller_that_stopped_reporting_has_no_current_reading(con):
    con.execute("DELETE FROM quarter WHERE ticker='A0' AND calendar > '2024Q1'")
    con.execute(
        "INSERT INTO customer_link (seller, member, kind, name, buyer, share, period) "
        "VALUES ('A0','x:M','named','Mill','B0',0.4,'2023-12-31')"
    )
    signals.compute(con)
    tests = signals.view(con, "customers")["tests"]
    assert tests and all(t["effect"] is None and t["latest"] == "2024Q1" for t in tests)


def test_api_snapshot_and_command(con, monkeypatch, capsys, tmp_path):
    api = TestClient(create_app(con, web_dist=tmp_path))
    assert api.get("/api/signals/nope").status_code == 404
    assert api.get("/api/signals/m").json()["made"] is None
    monkeypatch.setattr(db, "connect", lambda path: con)
    cli.main(["signals", "--workers", "1"])
    assert "m: " in capsys.readouterr().out
    got = api.get("/api/signals/m").json()
    snap = snapshot.build(con)["signals"]
    assert snap.keys() == {"m", "customers"} and snap["m"]["tests"][0]["p"] == got["tests"][0]["p"]
    assert json.dumps(got, allow_nan=False)


def test_empty_database():
    c = db.connect(":memory:")
    assert signals.compute(c).keys() == {"customers"}
    assert signals.view(c, "customers")["tests"] == []


def test_unlinked_sample_is_repeatable():
    assert signals._pick(random.Random(1), list(range(50)), 5) == signals._pick(random.Random(1), list(range(50)), 5)
