"""Watchlists: following, what changed since a day or the last look, and the login. Offline."""

from __future__ import annotations

from datetime import date, timedelta

import pytest
from fastapi.testclient import TestClient

from vce import auth, closes, user, watch
from vce.api import create_app

TODAY = date(2026, 12, 23)
GPUS = "f-ai-compute-silicon-gpus-asics"


@pytest.fixture
def mine():
    c = user.connect(":memory:")
    yield c
    c.close()


def test_lists_through_the_api(con, mine, tmp_path):
    c = TestClient(create_app(con, web_dist=tmp_path, mine=mine))
    (first,) = c.get("/api/watch").json()["lists"]
    assert first["name"] == user.FIRST_LIST and first["items"] == []
    base = f"/api/watch/lists/{first['id']}"
    c.put(f"{base}/company/NVDA")
    out = c.put(f"{base}/segment/{GPUS}").json()
    assert [(i["kind"], i["id"]) for i in out["lists"][0]["items"]] == [("company", "NVDA"), ("segment", GPUS)]
    assert out["lists"][0]["items"][1]["chain_id"] == "ai"
    assert c.put(f"{base}/company/NVDA").json() == out  # following twice changes nothing
    assert c.put(f"{base}/company/NOPE").status_code == 404
    assert c.put("/api/watch/lists/99/company/NVDA").status_code == 404
    new = c.post("/api/watch/lists", json={"name": "  Power  names "}).json()
    assert new["lists"][1] == {"id": new["id"], "name": "Power names", "items": []}
    assert c.post("/api/watch/lists", json={"name": "power names"}).status_code == 422
    assert c.patch(f"/api/watch/lists/{new['id']}", json={"name": "Grid"}).json()["lists"][1]["name"] == "Grid"
    assert c.patch(f"/api/watch/lists/{new['id']}", json={"name": " "}).status_code == 422
    assert len(c.delete(f"/api/watch/lists/{new['id']}").json()["lists"]) == 1
    assert c.delete(f"{base}/company/NVDA").json()["lists"][0]["items"][0]["id"] == GPUS
    got = c.get(f"{base}/changes?since=30").json()
    assert [i["name"] for i in got["items"]] == ["AI Compute Silicon (GPUs, ASICs & CPUs)"]
    assert c.get("/api/watch/lists/99/changes").status_code == 404
    assert c.get(f"{base}/changes?since=31").status_code == 422
    # a request sent by another web page
    assert c.post("/api/watch/seen", headers={"origin": "https://evil.test"}).status_code == 403
    assert c.post("/api/watch/seen", headers={"origin": "http://testserver"}).status_code == 200
    assert c.get("/api/refresh").json() == {"runs": [], "next": None, "on": False, "login": False}
    assert c.post("/api/refresh").status_code == 409


def quarter(con, ticker, end, calendar, filed, rev, prior, accn):
    con.execute("INSERT INTO quarter VALUES (?,?,?,?,?,'10-Q',?,'USD')", (ticker, end, end, calendar, filed, accn))
    con.execute("INSERT OR IGNORE INTO quarter_source VALUES (1, 'x')")
    for item, v, p in (("revenue", rev, prior), ("operating_income", rev / 2, prior / 4)):
        con.execute("INSERT INTO quarter_value VALUES (?,?,?,?,?,1)", (ticker, item, end, v, p))


def filing(con, ticker, accn, form, filed, found, items=""):
    con.execute(
        "INSERT INTO filing (ticker, accession, form, filed, found, items, url, figures) VALUES (?,?,?,?,?,?,'u','none')",
        (ticker, accn, form, filed, found, items),
    )


@pytest.fixture
def market_moves(con):
    peers = ["NVDA", "AMD", "AVGO", "INTC", "QCOM"]
    day = TODAY - timedelta(days=60)
    i = 0
    while day < TODAY:
        if day.weekday() < 5:
            px = {t: 100.0 + i * (k + 1) / 10 for k, t in enumerate(peers)}
            if day >= date(2026, 12, 17):
                px["NVDA"] *= 0.8
            closes.store_day(con, day, px, {})
            i += 1
        day += timedelta(days=1)
    quarter(con, "NVDA", "2026-07-31", "2026Q2", "2026-08-30", 150, 100, "q2")
    quarter(con, "NVDA", "2026-10-31", "2026Q3", "2026-12-18", 180, 100, "q3")
    filing(con, "NVDA", "q3", "10-Q", "2026-12-18", "2026-12-19T11:00:00+00:00")
    filing(con, "NVDA", "e1", "8-K", "2026-12-18", "2026-12-19T11:00:00+00:00", "2.02,9.01")
    filing(con, "NVDA", "e0", "8-K", "2026-11-02", "2026-12-19T11:00:00+00:00", "5.02")
    return con


def test_changes_in_a_window(market_moves, mine):
    con = market_moves
    lid = user.lists(mine)[0]["id"]
    user.follow(mine, lid, "company", "NVDA")
    user.follow(mine, lid, "segment", GPUS)
    user.follow(mine, lid, "company", "GONE")
    out = watch.changes(con, mine, lid, "7", TODAY)
    co, seg, gone = out["items"]
    assert co["price"]["day"] == "2026-12-22" and -0.21 < co["price"]["change"] < -0.19
    assert co["price"]["big"]["day"] == "2026-12-17"
    assert [f["accession"] for f in co["filings"]] == ["q3", "e1"] and co["filings"][1]["items"] == ["2.02", "9.01"]
    r = co["results"]
    assert (r["growth"], r["growth_before"]) == (pytest.approx(0.8), pytest.approx(0.5))
    assert (r["margin"], r["margin_before"]) == (0.5, 0.25)
    assert seg["price"]["n"] >= 5 and seg["down"][0]["ticker"] == "NVDA" and len(seg["up"]) == 3
    assert [x["ticker"] for x in seg["reported"]] == ["NVDA"] and seg["filing_count"] == 1
    assert gone["name"] is None
    assert watch.changes(con, mine, lid, "90", TODAY)["items"][0]["filing_count"] == 3


def test_changes_since_the_last_look(market_moves, mine):
    con = market_moves
    lid = user.lists(mine)[0]["id"]
    user.follow(mine, lid, "company", "NVDA")
    user.put(mine, watch.SEEN, {"at": "2026-12-18T20:00:00+00:00", "close": "2026-12-17"})
    out = watch.changes(con, mine, lid, "seen", TODAY)
    # filed before the look, but only found after it: new, and so are the results in it
    assert out["marked"] and out["items"][0]["filing_count"] == 3 and out["items"][0]["results"]
    assert watch.lists(con, mine)["new"] == 3
    watch.mark_seen(con, mine)
    co = watch.changes(con, mine, lid, "seen", TODAY)["items"][0]
    assert co["filings"] == [] and co["results"] is None and co["price"]["change"] is None
    assert watch.lists(con, mine)["new"] == 0


def test_login(con, mine, tmp_path):
    (tmp_path / "assets").mkdir()
    (tmp_path / "index.html").write_text("app")
    app = create_app(con, web_dist=tmp_path, mine=mine, password="correct horse")
    c = TestClient(app, follow_redirects=False)
    assert c.get("/healthz").status_code == 200
    assert c.get("/api/watch").status_code == 401 and c.get("/openapi.json").status_code == 303
    r = c.get("/company/NVDA?tab=trends")
    assert r.status_code == 303 and r.headers["location"] == "/login?next=%2Fcompany%2FNVDA%3Ftab%3Dtrends"
    assert c.post("/login", data={"password": "wrong"}).status_code == 401
    r = c.post(r.headers["location"], data={"password": "correct horse"})
    assert r.headers["location"] == "/company/NVDA?tab=trends" and "HttpOnly" in r.headers["set-cookie"]
    assert c.get("/").text == "app" and c.get("/api/watch").status_code == 200
    old = c.cookies[auth.COOKIE]
    # another password logs every device out; a changed or outdated token is worth nothing
    assert not auth.Login("other", mine).valid(old)
    same = auth.Login("correct horse", mine)
    assert same.valid(old) and not same.valid("9" + old) and not same.valid("²." + "a") and not same.valid("é.é")
    assert not auth.Login("correct horse", mine, lambda: 9e9).valid(old)
    c.post("/logout")
    assert c.get("/api/watch").status_code == 401


def test_login_stops_guessing(con, mine, tmp_path):
    c = TestClient(create_app(con, web_dist=tmp_path, mine=mine, password="x"), follow_redirects=False)
    assert [c.post("/login", data={"password": "no"}).status_code for _ in range(auth.TRIES)] == [401] * auth.TRIES
    assert c.post("/login", data={"password": "x"}).status_code == 429


@pytest.mark.parametrize("bad", ["https://evil.test", "//evil.test", "/\\evil.test", "/login?next=/", "/a\nb", ""])
def test_login_never_leads_to_another_site(bad):
    assert auth.safe_next(bad) == "/"
