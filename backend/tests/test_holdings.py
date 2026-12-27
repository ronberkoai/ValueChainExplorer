"""Portfolios: storing holdings, and keeping them out of addresses. The maths is in web/src/portfolio.ts. Offline."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from vce import user
from vce.api import create_app


@pytest.fixture
def client(con, tmp_path):
    mine = user.connect(tmp_path / "user.sqlite3")
    yield TestClient(create_app(con, web_dist=tmp_path, mine=mine))
    mine.close()


def test_portfolios_through_the_api(client):
    assert client.get("/api/portfolio").json() == {"portfolios": []}
    made = client.post("/api/portfolio", json={"name": "  Long  term "}).json()
    assert made["portfolios"] == [{"id": made["id"], "name": "Long term", "cash": 0, "holdings": []}]
    path = f"/api/portfolio/{made['id']}"
    r = client.patch(
        path,
        json={"cash": 500, "set": [{"ticker": "NVDA", "shares": 10, "cost": 90}, {"ticker": "SPY", "value": 1000}]},
    )
    assert r.headers["cache-control"] == "no-store"
    (p,) = r.json()["portfolios"]
    assert p["cash"] == 500 and p["holdings"] == [
        {"ticker": "NVDA", "shares": 10, "value": None, "cost": 90},
        {"ticker": "SPY", "shares": None, "value": 1000, "cost": None},
    ]
    # one holding changes in place, one goes
    (p,) = client.patch(path, json={"set": [{"ticker": "NVDA", "shares": 12}], "remove": ["SPY"]}).json()["portfolios"]
    assert p["holdings"] == [{"ticker": "NVDA", "shares": 12, "value": None, "cost": None}] and p["cash"] == 500
    (p,) = client.patch(path, json={"replace": True, "set": [{"ticker": "BRK-B", "shares": 1}]}).json()["portfolios"]
    assert [h["ticker"] for h in p["holdings"]] == ["BRK-B"]
    assert client.post("/api/portfolio", json={"name": "LONG term"}).status_code == 422
    assert client.delete(path).json() == {"portfolios": []}
    assert client.delete(path).status_code == client.patch(path, json={}).status_code == 404


@pytest.mark.parametrize(
    "body",
    [
        {"set": [{"ticker": "NVDA"}]},
        {"set": [{"ticker": "nvda", "shares": 1}]},
        {"set": [{"ticker": "<b>", "shares": 1}]},
        {"set": [{"ticker": "NVDA", "shares": -1}]},
        {"set": [{"ticker": "NVDA", "shares": True}]},
        {"set": [{"ticker": "NVDA", "shares": "1"}]},
        {"set": ["NVDA"]},
        {"set": "NVDA"},
        {"cash": -1},
        {"name": " "},
        {"set": [{"ticker": f"T{i}", "shares": 1} for i in range(1001)]},
    ],
)
def test_a_refused_change_changes_nothing(client, body):
    pid = client.post("/api/portfolio", json={"name": "P"}).json()["id"]
    client.patch(f"/api/portfolio/{pid}", json={"set": [{"ticker": "AMD", "shares": 3}]})
    before = client.get("/api/portfolio").json()
    r = client.patch(f"/api/portfolio/{pid}", json={"replace": True, "cash": 7, **body})
    assert r.status_code == 422 and isinstance(r.json()["detail"], str)
    assert client.get("/api/portfolio").json() == before
