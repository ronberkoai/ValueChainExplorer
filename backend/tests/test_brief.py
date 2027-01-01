"""The weekly brief, the alerts and their emails. Offline: no email leaves."""

from __future__ import annotations

import json
import re
import smtplib
from datetime import date
from pathlib import Path

import pytest
import watch_cases
from fastapi.testclient import TestClient

from vce import brief, cloud, mail, refresh, signals, user, watch, words
from vce.api import create_app

GPUS = watch_cases.GPUS
WED, THU, SAT = "2026-12-23T12:00:00+00:00", "2026-12-24T12:00:00+00:00", "2026-12-26T12:00:00+00:00"
ENV = {"MAIL_USER": "reader@example.com", "MAIL_PASSWORD": "abcd efgh"}


@pytest.fixture
def mine():
    c = user.connect(":memory:")
    lid = user.lists(c)[0]["id"]
    for kind, id_ in (("company", "NVDA"), ("company", "GONE"), ("segment", GPUS)):
        user.follow(c, lid, kind, id_)
    yield c
    c.close()


@pytest.fixture
def con(con):
    watch_cases.fill(con)
    return con


def shown(mine):
    return brief.view(mine)["brief"]


def texts(entry):
    return " ".join(x["text"] for x in entry["lines"])


def filing(con, ticker, accession, items, day="2026-12-23"):
    con.execute(
        "INSERT INTO filing (ticker, accession, form, filed, found, items, url, figures) VALUES (?,?,'8-K',?,?,?,?,'none')",
        (ticker, accession, day, day + "T11:00:00+00:00", items, f"https://www.sec.gov/{accession}"),
    )


def lead(con, scope, a, b, latest="2026Q3", due="2026Q4", **k):
    t = {"from": a, "to": b, "signal": "buyer_capex", "leader": "down", "grade": "strong", "effect": 0.05}
    t |= {"latest": latest, "due": due, "beyond": False} | k
    row = (scope, "[]", json.dumps({"tests": [t], "untested": [], "family": {}}))
    con.execute("INSERT OR REPLACE INTO signal_result VALUES (?,?,?)", row)
    return t


def test_a_brief_covers_what_changed(con, mine):
    assert brief.run(con, mine, WED) == {"briefs": 1, "alerts": 0}  # nothing since the day before
    (issue,) = shown(mine)["issues"]
    assert (issue["from"], issue["to"], issue["close"]) == ("2026-12-16", "2026-12-23", "2026-12-22")
    by = {e["id"]: e for e in issue["items"]}
    assert set(by) == {"NVDA", GPUS}  # one no longer in the app is left out
    # the same figures as the Watchlist page
    row = next(x for x in watch.changes(con, mine, 1, "7", date(2026, 12, 23))["items"] if x["id"] == "NVDA")
    assert by["NVDA"]["change"] == row["price"]["change"] < -0.1
    text = texts(by["NVDA"])
    assert words.results(row["results"]) in text and "Share price −" in text
    assert "12-month gross margin 75%, from 70% (+5.0 points)." in text
    assert "reported" in texts(by[GPUS]) and by[GPUS]["url"] == f"/chain/ai?link={GPUS}"
    # the results stand first, and the report and press release they came in last
    assert by["NVDA"]["lines"][0]["kind"] in ("results", "price") and by["NVDA"]["lines"][-1]["kind"] == "filing"
    assert issue["top"] and issue["top"][0]["weight"] == max(x["weight"] for x in issue["top"])


def test_one_brief_a_week_and_the_next_starts_where_it_ended(con, mine):
    brief.run(con, mine, "2026-12-19T12:00:00+00:00")  # a Saturday
    assert brief.run(con, mine, WED)["briefs"] == 0
    assert shown(mine)["current"]["from"] == "2026-12-19" and len(shown(mine)["issues"]) == 1
    assert brief.run(con, mine, SAT)["briefs"] == 1 and shown(mine)["current"] is None
    assert [i["to"] for i in shown(mine)["issues"]] == ["2026-12-26", "2026-12-19"]
    # filings found before the last brief are not told again
    assert "Change of directors" not in json.dumps(shown(mine)["issues"][0])


@pytest.mark.parametrize(
    ("last", "day", "today", "is_due"),
    [
        (None, 5, "2026-12-23", True),
        ("2026-12-19", 5, "2026-12-25", False),
        ("2026-12-19", 5, "2026-12-26", True),
        ("2026-12-19", 5, "2026-12-29", True),  # no refresh ran on the day itself
        ("2026-12-26", 0, "2026-12-28", False),  # moved to Mondays: two days are no week
        ("2026-12-26", 0, "2027-01-04", True),
    ],
)
def test_when_a_brief_is_due(last, day, today, is_due):
    assert brief.due(last and {"to": last}, day, date.fromisoformat(today)) is is_due


def test_nothing_followed_makes_nothing(con):
    mine = user.connect(":memory:")
    assert brief.run(con, mine, WED) == {"briefs": 0, "alerts": 0}
    assert shown(mine)["issues"] == [] and shown(mine)["current"] is None


def test_alerts_come_once(con, mine):
    brief.run(con, mine, WED)
    filing(con, "NVDA", "n1", "4.02", "2026-12-24")
    filing(con, "NVDA", "n2", "7.01", "2026-12-24")  # nothing much
    filing(con, "AMD", "n3", "4.02", "2026-12-24")  # not followed itself
    assert brief.run(con, mine, THU)["alerts"] == 1
    a = shown(mine)["alerts"][0]
    assert (a["id"], a["kind"], a["name"]) == (
        "filing:NVDA:n1",
        "news",
        con.execute("SELECT name FROM company WHERE ticker='NVDA'").fetchone()[0],
    )
    assert a["text"] == "Past accounts not to be relied on (8-K, 24 Dec)"
    assert brief.run(con, mine, THU)["alerts"] == 0 and len(shown(mine)["alerts"]) == 1


def value(con, metric, v, source="sec"):
    con.execute(
        "INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, source) "
        "VALUES ('company','NVDA',?,'2026-12-22',?,?)",
        (metric, v, source),
    )


def drifts(mine):
    return [a["text"] for a in shown(mine)["alerts"] if a["kind"] in ("margins", "multiples")]


def test_slow_drift_counts_from_the_last_alert(con, mine):
    con.execute("DELETE FROM observation WHERE entity_id='NVDA'")
    value(con, "market_cap", 1e12)
    value(con, "pe", 30.0)
    value(con, "operating_margin", 0.5)
    brief.run(con, mine, WED)
    assert drifts(mine) == []  # the first look only notes them
    value(con, "pe", 33.0)
    value(con, "operating_margin", 0.51)
    brief.run(con, mine, THU)
    assert drifts(mine) == []
    value(con, "pe", 36.0)
    value(con, "operating_margin", 0.48)
    brief.run(con, mine, "2026-12-25T12:00:00+00:00")
    assert sorted(drifts(mine)) == [
        "12-month operating margin 48%, from 50% (−2.0 points since 23 Dec).",
        "P/E 36.0x, from 30.0x (+20% since 23 Dec).",
    ]
    brief.run(con, mine, "2026-12-26T12:00:00+00:00")
    assert len(drifts(mine)) == 2
    value(con, "pe", 15.0, "sample")
    brief.run(con, mine, "2026-12-27T12:00:00+00:00")
    assert len(drifts(mine)) == 2  # made-up figures are never news


def test_multiples_without_an_earlier_brief_come_from_the_price(con):
    for k, v in (("market_cap", 90.0), ("enterprise_value", 110.0), ("pe", 18.0), ("ev_ebitda", 11.0)):
        value(con, k, v)
    con.commit()
    got = brief._implied(brief.Chains(con, {}), "NVDA", -0.1)
    assert got["pe"] == pytest.approx(20) and got["ev_ebitda"] == pytest.approx(12)
    assert brief._implied(brief.Chains(con, {}), "NVDA", None) == {}


def test_results_are_good_or_bad_only_when_clear():
    q = lambda *v: dict(zip(("growth", "growth_before", "margin", "margin_before"), v, strict=True))  # noqa: E731
    assert brief._turn(q(3.66, 3.79, 0.83, 0.45)) is True  # hardly slower, and far more profitable
    assert brief._turn(q(0.1, 0.3, 0.4, 0.2)) is None
    assert brief._turn(q(0.1, 0.3, None, None)) is False
    assert brief._turn({"growth": None, "growth_before": 0.2}) is None


def test_signals_name_both_sides_and_how_sure(con, mine):
    buyer = next(b for a, b in signals.chain_links(con, brief.Chains(con, {}).index("ai")) if a == GPUS)
    lead(con, "ai", GPUS, buyer)
    brief.run(con, mine, WED)
    (s,) = shown(mine)["issues"][0]["signals"]
    assert (
        "capital spending growth in Q3 2026 goes with revenue growth at" in s["text"]
        and "5.0 points higher" in s["text"]
    )
    assert s["grade"] == "strong" and not s["new"] and s["url"].startswith("/chain/ai/signals?pick=")
    assert not any(a["kind"] == "signals" for a in shown(mine)["alerts"])  # those known at first are no news
    lead(con, "ai", GPUS, buyer, latest="2026Q4", due="2027Q1", grade="possible", effect=-0.03)
    brief.run(con, mine, THU)
    (a,) = [a for a in shown(mine)["alerts"] if a["kind"] == "signals"]
    assert "3.0 points lower in Q1 2027" in a["text"] and a["grade"] == "possible" and a["good"] is False
    for off in ({"grade": "none"}, {"effect": None}, {"effect": 0.001}, {"due": "2026Q2"}):
        lead(con, "ai", GPUS, buyer, **off)
        assert brief.readings(brief.Chains(con, {}), brief.followed(mine), date(2026, 12, 24)) == []


def test_neighbours_are_those_that_supply_and_buy(con, mine):
    con.execute(
        "INSERT INTO customer_link (seller, member, kind, name, buyer, period) VALUES ('AMD','m','named','NVIDIA','NVDA','2026')"
    )
    near = {(n["kind"], n["id"]): n["roles"] for n in brief.neighbours(brief.Chains(con, {}), brief.followed(mine))}
    assert near["company", "AMD"][0].startswith("Supplier of ")
    assert ("segment", GPUS) not in near and any(k == "segment" for k, _ in near)
    pairs = signals.chain_links(con, brief.Chains(con, {}).index("ai"))
    supplier = next(a for (a, b), kind in pairs.items() if b == GPUS and kind == "supply")
    assert any(r.startswith("Supplies ") for r in near["segment", supplier])


def test_settings(con, mine, tmp_path, monkeypatch):
    monkeypatch.setattr(user, "now", lambda: THU)
    filing(con, "NVDA", "n1", "4.02")
    c = TestClient(create_app(con, web_dist=tmp_path, mine=mine))
    assert c.get("/api/brief").json() == {"settings": brief.DEFAULTS, "seen": None, "brief": None}
    brief.run(con, mine, WED)
    assert c.get("/api/brief/unread").json() == {"alerts": 1}
    assert c.post("/api/brief/seen").json() == {"alerts": 0}
    out = c.put("/api/brief/settings", json={"day": 0, "kinds": ["price", "results"], "move": 0.05})
    assert out.json()["settings"] == {
        "day": 0,
        "weekly": True,
        "alerts": True,
        "kinds": ["results", "price"],
        "move": 0.05,
    }
    for bad in ({"day": 7}, {"day": True}, {"kinds": ["x"]}, {"move": 0.2}, {"weekly": "yes"}):
        assert c.put("/api/brief/settings", json=bad).status_code == 422
    assert brief.settings(mine)["day"] == 0


def test_kinds_not_chosen_give_no_alerts(con, mine):
    filing(con, "NVDA", "n1", "4.02")
    brief.change_settings(mine, {"kinds": []})
    assert brief.run(con, mine, WED)["alerts"] == 0


# --------------------------------------------------------------------------- email


class Post:
    def __init__(self, fail=False):
        self.sent, self.fail = [], fail

    def __call__(self, b, m):
        if self.fail:
            raise mail.NotSent("The mail service refused the user name or password.")
        self.sent.append(m)


def test_the_brief_goes_out_once(con, mine):
    brief.run(con, mine, WED)
    post = Post()
    assert mail.deliver(mine, "https://app.test", ENV, post, WED) == "Email sent."
    (m,) = post.sent
    assert m["To"] == m["From"] == ENV["MAIL_USER"] and m["Subject"].startswith("Weekly brief, 16 to 23 Dec: ")
    assert len(m["Subject"]) <= mail.MAX_SUBJECT
    html = m.get_body(("html",)).get_content()
    assert 'href="https://app.test/company/NVDA"' in html and 'href="https://app.test/brief"' in html
    assert "What matters most" in html and "WHAT MATTERS MOST" in m.get_body(("plain",)).get_content()
    assert mail.deliver(mine, None, ENV, post, WED) == "No email was due." and len(post.sent) == 1
    assert shown(mine)["issues"][0]["emailed"] == WED and all(a["emailed"] for a in shown(mine)["alerts"])


def test_an_email_that_fails_is_tried_again_and_shown(con, mine):
    brief.run(con, mine, WED)
    with pytest.raises(mail.NotSent):
        mail.deliver(mine, None, ENV, Post(fail=True), WED)
    assert "refused" in shown(mine)["mail"]["failed"] and shown(mine)["issues"][0]["emailed"] is None
    brief.run(con, mine, THU)
    post = Post()
    mail.deliver(mine, None, ENV, post, THU)
    assert len(post.sent) == 1 and shown(mine)["mail"] == {"ready": True, "sent": THU, "failed": None}


def test_only_what_was_asked_for_is_sent(con, mine):
    filing(con, "NVDA", "n1", "4.02")
    brief.run(con, mine, WED)
    post = Post()
    assert mail.deliver(mine, None, {}, post, WED) == "Email is not set up."
    brief.change_settings(mine, {"weekly": False})
    mail.deliver(mine, None, ENV, post, WED)
    assert post.sent[0]["Subject"].endswith("Past accounts not to be relied on (8-K, 23 Dec)")
    brief.change_settings(mine, {"alerts": False, "weekly": True})
    mail.deliver(mine, None, ENV, post, "2026-12-28T12:00:00+00:00")  # by now the brief is old
    assert len(post.sent) == 1


def test_names_from_filings_are_escaped(con, mine):
    con.execute("UPDATE company SET name='<b>&\nBcc: x@example.com' WHERE ticker='NVDA'")
    brief.run(con, mine, WED)
    post = Post()
    mail.deliver(mine, "https://app.test", ENV, post, WED)
    assert "<b>&\n" not in post.sent[0].get_body(("html",)).get_content() and post.sent[0]["Bcc"] is None


def test_mail_settings():
    assert mail.box({}) is None
    b = mail.box(ENV)
    assert (b.host, b.port, b.password, b.to) == ("smtp.gmail.com", 465, "abcdefgh", "reader@example.com")
    other = {"MAIL_USER": "resend", "MAIL_PASSWORD": "k y", "MAIL_HOST": "smtp.resend.com"}
    with pytest.raises(mail.NotSent, match="MAIL_TO"):
        mail.box(other)
    b = mail.box(other | {"MAIL_FROM": "a@example.com", "MAIL_TO": "b@example.com", "MAIL_PORT": "587"})
    assert (b.port, b.password, b.sender, b.to) == (587, "k y", "a@example.com", "b@example.com")
    with pytest.raises(mail.NotSent, match="MAIL_PASSWORD"):
        mail.box({"MAIL_USER": "x@example.com"})


def test_mail_errors_give_no_address_away(monkeypatch):
    class Refuses:
        def __init__(self, *a, **k): ...
        def __enter__(self):
            return self

        def __exit__(self, *a): ...
        def login(self, *a):
            raise smtplib.SMTPAuthenticationError(535, b"reader@example.com not accepted")

    monkeypatch.setattr(smtplib, "SMTP_SSL", Refuses)
    with pytest.raises(mail.NotSent) as e:
        mail.send(mail.box(ENV), None)
    assert "@" not in str(e.value)


# --------------------------------------------------------------------------- where it runs


def test_the_last_step_of_a_refresh(con, mine):
    con.execute("DELETE FROM refresh_run")
    job = refresh.Job(con, WED, date(2026, 12, 23), progress=lambda s: None)
    step = [s for s in refresh.STEPS if s[0] == "brief"]
    assert step == refresh.STEPS[-1:]
    refresh.run(job, steps=step)
    assert refresh.runs(con)[0]["steps"][0]["status"] == refresh.SKIPPED
    job.mine = mine
    refresh.run(job, steps=step)
    assert refresh.runs(con)[0]["steps"][0]["status"] == refresh.OK and shown(mine)["issues"]


class KV(dict):
    def json(self, key):
        return json.loads(self[key]) if key in self else None

    def put(self, key, value):
        self[key] = value


def test_on_github_the_brief_lives_in_kv_and_the_log_names_nothing(con, monkeypatch):
    for k, v in ENV.items():
        monkeypatch.setenv(k, v)
    kv = KV(follow=b'["NVDA"]')  # what the Worker wrote before it noted everything
    assert cloud.make_brief(kv, con, Post(), WED) == "Email sent."
    assert [e["id"] for e in kv.json("brief")["shown"]["issues"][0]["items"]] == ["NVDA"]
    noted = {
        "items": [["company", "INTC"], ["segment", GPUS]],
        "brief": {**brief.DEFAULTS, "day": 2},
        "url": "https://app.test",
    }
    kv = KV(mine=json.dumps(noted).encode())
    text = cloud.make_brief(kv, con, Post(fail=True), WED)
    assert text.startswith("::warning::") and "INTC" not in text and "@" not in text
    state = kv.json("brief")
    assert state["shown"]["mail"]["failed"] and state["shown"]["issues"][0]["emailed"] is None
    post = Post()
    cloud.make_brief(kv, con, post, WED)
    assert "https://app.test/brief" in post.sent[0].get_body(("plain",)).get_content()


def test_filings_have_the_same_names_on_every_page():
    ts = (Path(__file__).parents[2] / "web" / "src" / "watch.ts").read_text(encoding="utf-8")
    for name, here in (("FORMS", words.FORMS), ("ITEMS", words.ITEMS)):
        block = re.search(rf"const {name}: Record<string, string> = {{(.+?)\n}};", ts, re.S)[1]
        there = dict(re.findall(r'^\s+"?([^":]+)"?: "(.+)",$', block, re.M))
        assert there == here
