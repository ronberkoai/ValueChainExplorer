"""The data check: one made-up company per finding."""

from __future__ import annotations

import json
from datetime import date

import pytest

from vce import cli, corrections, db, health, metrics, snapshot

TODAY = date(2026, 12, 22)
LAST = "2026-12-11"


@pytest.fixture
def mini():
    con = db.connect(":memory:")
    metrics.sync_registry(con)
    con.execute("INSERT INTO fx_rate VALUES ('EUR', 2025, 1.1, 'test')")
    yield con
    con.close()


def company(con, t, *, revenue=(1e9, 1.1e9), unit="USD", end=2025, cap=2e9, shares=(100e6, 100e6), price=20.0, **attrs):
    con.execute("INSERT INTO company (ticker, name) VALUES (?, ?)", (t, f"{t} Inc"))
    rows = []
    for i, v in enumerate(reversed(revenue)):
        rows += [(k, f"{end - i}-12-31", v, unit, "sec") for k in ("revenue", "fin_revenue")]
    if shares:
        rows += [
            ("fin_shares_outstanding", f"{end}-12-31", shares[0], None, "sec"),
            (metrics.SHARES_LATEST, f"{end}-12-31", shares[1], None, "sec"),
        ]
    if price:
        rows.append((metrics.PRICE, attrs.pop("price_day", LAST), price, "USD", "massive"))
    if cap:
        rows.append(("market_cap", LAST, cap, "USD", "massive"))
    con.executemany(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company', ?, ?, ?, ?, ?, ?)",
        [(t, *r) for r in rows],
    )
    info = {"problem": None, "ads": 1, "as_of": "2026-10-20"} | attrs.pop("info", {})
    for k, v in {"shares": info, **attrs}.items():
        con.execute("INSERT INTO attribute VALUES ('company', ?, ?, ?)", (t, k, json.dumps(v)))


def found(con, fixes=None):
    return {(f["ticker"], f["check"]): f["text"] for f in health.check(con, TODAY, fixes or {})}


def test_sound_company_has_no_finding(mini):
    company(mini, "OK")
    company(mini, "EU", unit="EUR")
    assert found(mini) == {}


def test_errors(mini):
    company(mini, "OK")
    company(mini, "OLD", end=2020)
    company(mini, "NOREV", revenue=())
    company(mini, "FAIL", ingest_error="no annual figures found")
    company(mini, "KRW", unit="KRW")
    company(mini, "NOPRICE", price=None, cap=None)
    company(mini, "ADS", cap=None, info={"problem": "no_ads_ratio"})
    company(mini, "COUNT", cap=None, info={"problem": "no_count"})
    got = found(mini)
    assert set(got) == {
        ("OLD", "stale_revenue"),
        ("NOREV", "no_revenue"),
        ("FAIL", "ingest_failed"),
        ("KRW", "currency"),
        ("NOPRICE", "no_market_cap"),
        ("ADS", "no_market_cap"),
        ("COUNT", "no_market_cap"),
    }
    assert "2020-12-31" in got[("OLD", "stale_revenue")]
    assert "how many ordinary shares" in got[("ADS", "no_market_cap")]


def test_findings_to_review(mini):
    company(mini, "OK")
    company(mini, "LOW", cap=10e6)
    company(mini, "HIGH", cap=500e9)
    company(mini, "MORE", shares=(100e6, 900e6))
    company(mini, "SPLIT", shares=(100e6, 900e6), splits=[["2026-05-01", 9.0]])
    company(mini, "JUMP", revenue=(1e8, 9e8))
    company(mini, "GONE", price_day="2026-11-15")
    company(mini, "LATE", info={"filing": {"form": "10-Q", "period": "2026-09-30", "filed": "2026-11-05"}})
    mini.execute("DELETE FROM observation WHERE entity_id='GONE' AND metric_key='market_cap'")
    mini.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company','GONE','market_cap','2026-11-15',2e9,'USD','massive')"
    )
    got = found(mini)
    assert set(got) == {
        ("LOW", "market_cap_low"),
        ("HIGH", "market_cap_high"),
        ("MORE", "shares_jump"),
        ("JUMP", "revenue_jump"),
        ("GONE", "stale_price"),
        ("LATE", "behind"),
    }
    assert got[("LOW", "market_cap_low")] == "Market cap $10M on revenue of $1.1B."


def test_split_like_move_matters_only_until_splits_are_loaded(mini):
    company(mini, "S")
    mini.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company','S','price','2026-11-30',200,'USD','massive')"
    )
    assert set(found(mini)) == {("S", "split")}
    mini.execute("INSERT INTO attribute VALUES ('dataset','all','splits','\"2026-12-22\"')")
    assert found(mini) == {}


def test_notes(mini):
    fix = [{"form": "10-K", "filed": f"202{y}-03-01", "concept": "us-gaap:Revenues", "factor": 1000.0} for y in (5, 6)]
    company(mini, "T", scale_fixes=fix)
    company(mini, "PREF", cap=None, info={"problem": "not_common"})
    company(mini, "R", cap=10e6)
    fixes = corrections.parse(
        {
            "T": {"ads": 5, "reason": "1 ADS = 5 shares", "source": "20-F"},
            "PREF": {"common": False, "reason": "Only notes are listed"},
            "R": {"reviewed": {"market_cap_low": "It is a distributor."}},
        }
    )
    rows = health.check(mini, TODAY, fixes)
    got = {(f["ticker"], f["check"]): f for f in rows}
    assert set(got) == {("T", "scale_fixed"), ("T", "corrected"), ("PREF", "not_common"), ("R", "reviewed")}
    assert got[("T", "scale_fixed")]["text"] == (
        "Revenues was 1,000 times too high in 2 filings, last in the 10-K filed on 2026-03-01."
    )
    assert got[("T", "corrected")]["source"] == "20-F" and {f["severity"] for f in rows} == {"note"}


def test_report_marks_what_is_new(mini):
    company(mini, "OLD", end=2020)
    first = health.store(mini, TODAY, {})
    assert not any(f.get("new") for f in first["findings"]) and health.load(mini) == first
    mini.execute("DELETE FROM observation WHERE entity_id='OLD'")
    mini.execute("DELETE FROM company WHERE ticker='OLD'")
    company(mini, "NOREV", revenue=())
    rep = health.store(mini, TODAY, {})
    assert [f["ticker"] for f in rep["findings"] if f.get("new")] == ["NOREV"] and rep["resolved"] == 1
    assert (rep["companies"], rep["with_market_cap"], rep["last_price"]) == (1, 1, LAST)
    assert "1 errors" in health.summary(rep) and "1 new, 1 gone" in health.summary(rep)


def test_snapshot_has_the_report(con):
    files = snapshot.split(snapshot.build(con))
    assert files["h00.json"]["health"]["report"]["checks"] and "health" not in files["core.json"]


def test_check_command(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("VCE_DB", str(tmp_path / "x.sqlite3"))
    con = db.connect(tmp_path / "x.sqlite3")
    metrics.sync_registry(con)
    company(con, "NOREV", revenue=())
    con.commit()
    con.close()
    cli.main(["check"])
    assert "NOREV    No revenue" in capsys.readouterr().out
    with pytest.raises(SystemExit):
        cli.main(["check", "--strict"])
