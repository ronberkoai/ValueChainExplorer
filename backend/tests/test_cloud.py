"""The app on Cloudflare: its watchlist data, and its database kept in Workers KV. Offline."""

from __future__ import annotations

import json
import re

import httpx
import pytest
import watch_cases

from vce import cloud, db, snapshot, user


def test_browser_cases_match_the_backend():
    built = json.loads(json.dumps(watch_cases.build_cases()))
    assert json.loads(watch_cases.OUT.read_text(encoding="utf-8")) == built, "run: uv run python tests/watch_cases.py"


def test_live_snapshot_has_watchlists_and_sources(con):
    con.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source, detail) "
        "VALUES ('company','NVDA','gross_margin','2026-01-31',0.7,NULL,'sec','GrossProfit, 10-K')"
    )
    shared, live = snapshot.build(con), snapshot.build(con, live=True)
    assert "watch" not in shared and "GrossProfit" not in json.dumps(shared["companies"]["NVDA"])
    assert "GrossProfit" in json.dumps(live["companies"]["NVDA"])
    files = snapshot.split(live)
    assert "watch" not in files["core.json"] and "all" in files["f00.json"]["watch_info"]
    assert files["core.json"]["split"]["watch"] == {"group": "w", "shards": 32}


class Cloudflare:
    """Workers KV, in memory."""

    def __init__(self):
        self.spaces: dict[str, str] = {"other": "0"}
        self.values: dict[str, bytes] = {}

    def __call__(self, method, url, headers, timeout, params=None, json=None, content=None):
        assert headers["Authorization"] == "Bearer tok"
        if url.endswith("/namespaces"):
            if method == "POST":
                self.spaces[json["title"]] = "ns1"
                return httpx.Response(200, json={"result": {"id": "ns1"}})
            return httpx.Response(200, json={"result": [{"title": t, "id": i} for t, i in self.spaces.items()]})
        key = re.search(r"/accounts/acc/storage/kv/namespaces/ns1/values/(.+)$", url)[1]
        if method == "PUT":
            assert len(content) <= 25 * 1024 * 1024
            self.values[key] = content
        elif method == "DELETE":
            del self.values[key]
        elif key not in self.values:
            return httpx.Response(404)
        else:
            return httpx.Response(200, content=self.values[key])
        return httpx.Response(200, json={"result": None})


@pytest.fixture
def cf():
    return Cloudflare()


def test_the_database_survives_between_runs(cf, tmp_path, monkeypatch):
    monkeypatch.setattr(cloud, "CHUNK", 500)
    kv = cloud.KV("acc", "tok", cf)
    assert cloud.KV("acc", "tok", cf).id == kv.id == "ns1"  # made once
    path, dam = tmp_path / "a" / "vce.sqlite3", tmp_path / "a" / "dam"
    assert "Nothing stored" in cloud.pull(kv, path, dam) and not path.exists()
    path.parent.mkdir()
    con = db.connect(path)
    dam.mkdir()
    (dam / "betas.xls").write_bytes(b"beta")
    for i in range(4):
        con.execute("INSERT INTO close_fetched VALUES (?,1)", (f"2026-12-0{i + 1}",))
        con.commit()
        cloud.push(kv, con, dam)
    state = json.loads(cf.values["state"])
    assert len(state["copies"]) == 2 and len(state["copies"][0]["keys"]) > 1
    # what is no longer named is gone
    assert {k for k in cf.values if k != "state"} == {k for c in state["copies"] for k in c["keys"]}
    to = tmp_path / "b" / "vce.sqlite3"
    cloud.pull(kv, to, tmp_path / "b" / "dam")
    assert db.connect(to).execute("SELECT COUNT(*) FROM close_fetched").fetchone()[0] == 4
    assert (tmp_path / "b" / "dam" / "betas.xls").read_bytes() == b"beta"
    # a missing part stops the run, rather than starting over and storing that
    del cf.values[state["copies"][0]["keys"][1]]
    with pytest.raises(cloud.CloudError, match="incomplete"):
        cloud.pull(kv, tmp_path / "c.sqlite3", dam)
    assert not (tmp_path / "c.sqlite3").exists()


def test_what_the_app_shows_of_a_run(cf):
    kv, con = cloud.KV("acc", "tok", cf), db.connect(":memory:")
    cloud.started(kv, "schedule")
    cloud.started(kv, "schedule")
    (r,) = kv.json("refresh")["runs"]
    assert (r["id"], r["status"], r["finished"]) == (1, "running", None)
    cloud.failed(kv)
    assert kv.json("refresh")["runs"][0]["status"] == "stopped"
    con.execute("INSERT INTO refresh_run (cause, started, finished, status, steps) VALUES ('button','a','b','ok','[]')")
    cloud.finished(kv, con)
    assert kv.json("refresh")["runs"][0]["status"] == "ok"


def test_followed_companies_reach_the_refresh(cf):
    kv, mine = cloud.KV("acc", "tok", cf), user.connect(":memory:")
    cloud.follow(kv, mine)
    cf.values["follow"] = b'["NVDA","AMD"]'
    cloud.follow(kv, mine)
    assert user.followed(mine, "company") == ["AMD", "NVDA"]


def test_errors_say_what_is_wrong_without_the_token():
    def refuse(*a, **k):
        return httpx.Response(403, json={"errors": [{"message": "Authentication error"}]})

    with pytest.raises(cloud.CloudError, match="403.*Authentication error"):
        cloud.KV("acc", "tok", refuse)

    def down(*a, **k):
        raise httpx.ConnectError("tok")

    with pytest.raises(cloud.CloudError, match="No answer") as e:
        cloud.KV("acc", "tok", down)
    assert "tok" not in str(e.value)
