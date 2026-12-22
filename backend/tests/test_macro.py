"""Macro series: catalogue, FRED/Damodaran parsing, incremental fetch, derived series, the Macro page's read side, the correlation grid, live valuation inputs.

Offline: `get` is a fake that serves small CSVs; nothing calls FRED or NYU Stern.
"""

from __future__ import annotations

from datetime import date

import pandas as pd
import pytest
from fastapi.testclient import TestClient
from test_valuation import MARKET, valued  # noqa: F401  (fixture)

from vce import api, macro, valuation

CATALOGUE_YAML = """
series:
  - {id: SP500, source: fred, label: S&P 500, unit: index, panel: equity, freq: daily, attribution: S&P}
  - {id: ERP, source: damodaran, label: Implied ERP, unit: pct, panel: equity, freq: monthly, dated: start}
  - {id: DGS2, source: fred, label: 2Y Treasury, unit: pct, panel: curve, freq: daily, tenor: 2}
  - {id: DGS10, source: fred, label: 10Y Treasury, unit: pct, panel: rates, freq: daily, tenor: 10}
  - {id: BAMLC0A1CAAA, source: fred, label: AAA spread, unit: pct, panel: credit, freq: daily, bucket: AAA}
  - {id: CPIAUCSL, source: fred, label: CPI, unit: pct, panel: inflation, freq: monthly, transform: yoy}
  - {id: REAL10, source: derived, label: 10Y less CPI, unit: pct, panel: rates, freq: monthly, op: sum, of: [CPIAUCSL, DGS10], weights: [-1, 1]}
sectors:
  mk-financials:
    - {series: DGS10, why: Bond marks}
"""


def csv_body(sid: str, rows: list[tuple[str, str]]) -> bytes:
    return ("observation_date," + sid + "\n" + "".join(f"{d},{v}\n" for d, v in rows)).encode()


FRED = {
    "SP500": [("2025-12-10", "6000"), ("2026-06-10", "."), ("2026-12-10", "6600")],
    "DGS2": [("2025-12-10", "3.50"), ("2026-11-10", "3.90"), ("2026-12-10", "4.00")],
    "DGS10": [("2025-12-10", "4.00"), ("2025-12-31", "4.18"), ("2026-11-10", "4.80"), ("2026-12-10", "4.93")],
    "BAMLC0A1CAAA": [("2025-12-31", "0.40"), ("2026-12-10", "0.60")],
    "CPIAUCSL": [("2025-10-01", "300"), ("2025-11-01", "301"), ("2026-10-01", "309"), ("2026-11-01", "310.03")],
}
ERP_SHEET = pd.DataFrame(
    {
        "Start of month": pd.to_datetime(["2026-01-01", "2026-12-01", None]),
        "S&P 500": [6846, 7345, None],
        "ERP (T12m)": [0.0423, 0.0397, None],
    }
)


@pytest.fixture
def cat(tmp_path):
    p = tmp_path / "macro.yaml"
    p.write_text(CATALOGUE_YAML)
    return macro.load_catalogue(p)


@pytest.fixture
def fake_get(monkeypatch):
    calls: list[str] = []
    monkeypatch.setattr(macro, "parse_erp_xlsx", lambda body: macro.erp_rows(ERP_SHEET.copy()))

    def get(url: str) -> bytes:
        calls.append(url)
        if url == macro.ERP_XLSX:
            return b"xlsx"
        sid = url.split("id=")[1].split("&")[0]
        return csv_body(sid, FRED[sid])

    get.calls = calls  # type: ignore[attr-defined]
    return get


@pytest.fixture
def filled(con, cat, fake_get):
    failed = macro.fetch(con, cat, get=fake_get, today=date(2026, 12, 13), log=lambda s: None)
    assert failed == []
    return con


def test_catalogue_rejects_unknown_sources_and_sector_series(tmp_path):
    bad = tmp_path / "bad.yaml"
    bad.write_text("series:\n  - {id: X, source: yahoo, label: X, unit: pct, panel: rates, freq: daily}\n")
    with pytest.raises(ValueError, match="unknown source"):
        macro.load_catalogue(bad)
    bad.write_text(
        "series:\n  - {id: X, source: fred, label: X, unit: pct, panel: rates, freq: daily}\n"
        "sectors:\n  mk-x:\n    - {series: Y, why: z}\n"
    )
    with pytest.raises(ValueError, match="unknown series"):
        macro.load_catalogue(bad)
    x = "series:\n  - {id: X, source: fred, label: X, unit: pct, panel: rates, freq: daily}\n"
    d = "  - {id: D, source: derived, label: D, unit: pct, panel: rates, freq: daily, "
    for extra, message in (
        (d + "op: ratio, of: [X, D]}", "must be listed before"),
        (d + "op: ratio, of: [X]}", "a ratio takes two"),
        (d + "op: mean, of: [X]}", "unknown op"),
        ("  - {id: X, source: fred, label: X, unit: pct, panel: rates, freq: daily}", "listed twice"),
        ("  - {id: Z, source: fred, label: Z, unit: furlongs, panel: rates, freq: daily}", "unknown unit"),
    ):
        bad.write_text(x + extra + "\n")
        with pytest.raises(ValueError, match=message):
            macro.load_catalogue(bad)


def test_shipped_catalogue_loads_and_names_real_sectors():
    import yaml

    from vce import config

    cat = macro.load_catalogue(config.macro_file())
    assert {"DGS10", "ERP", "BAMLC0A4CBBB"} <= set(cat.series)
    assert {s.bucket for s in cat.series.values() if s.bucket} == {"AAA", "AA", "A", "BBB", "BB", "B", "CCC"}
    sectors = {lk["id"] for lk in yaml.safe_load((config.chains_dir() / "market.yaml").read_text())["links"]}
    assert set(cat.sectors) <= sectors and len(cat.sectors) == len(sectors)
    # every sector has one index for the sensitivity table, and every tile a panel the page shows
    indices = [s.sector for s in cat.series.values() if s.sector]
    assert len(indices) == len(set(indices)) and set(indices) == sectors
    assert {s.panel for s in cat.series.values()} <= {*macro.PANELS, "curve", "buckets", "market", "hidden"}
    assert "NETLIQ" not in cat.fetched() and "M2LEVEL" not in cat.fetched() and "M2SL" in cat.fetched()


def test_parse_fred_csv_skips_missing_values():
    rows = macro.parse_fred_csv(csv_body("SP500", FRED["SP500"]))
    assert rows == [("2025-12-10", 6000.0), ("2026-12-10", 6600.0)]
    with pytest.raises(ValueError):
        macro.parse_fred_csv(b"<html>")


def test_erp_rows_are_percent_by_month():
    assert macro.erp_rows(ERP_SHEET.copy()) == [("2026-01-01", 4.23), ("2026-12-01", 3.97)]


def test_fetch_is_incremental_and_isolates_failures(filled, cat, fake_get):
    assert macro.history(filled, "DGS10")[-1] == ("2026-12-10", 4.93)
    assert "cosd=1999-12-01" in fake_get.calls[0]
    fake_get.calls.clear()

    def flaky(url):
        if "DGS2" in url:
            raise OSError("closed")
        return fake_get(url)

    failed = macro.fetch(filled, cat, ["DGS2", "DGS10"], get=flaky, log=lambda s: None)
    assert failed == ["DGS2"]
    assert any("id=DGS10&cosd=2026-10-11" in u for u in fake_get.calls)  # 60 days before the last stored date
    # monthly series are read whole every time (seasonal factors get revised), and a formula fetches its inputs
    fake_get.calls.clear()
    macro.fetch(filled, cat, ["REAL10"], get=fake_get, today=date(2026, 12, 13), log=lambda s: None)
    assert ["CPIAUCSL&cosd=1999-12-01", "DGS10&cosd=2026-10-11"] == [u.split("id=")[1] for u in fake_get.calls]
    with pytest.raises(ValueError, match="Unknown series"):
        macro.fetch(filled, cat, ["NOPE"], get=fake_get)


def test_yoy_and_overview(filled, cat):
    assert macro.yoy([("2025-11-01", 300.0), ("2026-10-01", 1.0), ("2026-11-01", 309.0)]) == [("2026-11-01", 3.0)]
    o = macro.overview(filled, cat, months=12)
    assert o["as_of"] == "2026-12-10"
    eq = {s["id"]: s for s in o["panels"]["equity"]}
    assert eq["SP500"]["change"] == pytest.approx(0.10) and eq["SP500"]["change_kind"] == "relative"
    assert eq["ERP"]["value"] == 3.97 and eq["ERP"]["change"] == pytest.approx(-0.26)
    cpi = o["panels"]["inflation"][0]
    assert cpi["value"] == pytest.approx(3.0) and cpi["points"][-1] == ["2026-11-01", pytest.approx(3.0)]
    ten = o["panels"]["rates"][0]
    assert ten["change"] == pytest.approx(0.93) and ten["low"] == 4.0 and ten["high"] == 4.93
    curve = o["curve"]
    assert curve["tenors"] == [2, 10] and curve["labels"] == ["2Y", "10Y"]
    assert ten["percentile"] == 100 and eq["SP500"]["percentile"] is None  # an index level has no usual range
    assert [ln["values"] for ln in curve["lines"]] == [[4.0, 4.93], [3.9, 4.8], [3.5, 4.0]]
    strip = macro.sector_strip(filled, cat, "mk-financials")
    assert strip[0]["id"] == "DGS10" and strip[0]["why"] == "Bond marks"
    assert macro.sector_strip(filled, cat, "mk-nope") == []


def test_transforms_skip_gaps():
    months = [(f"2025-{m:02d}-01", float(m)) for m in range(1, 13)]
    assert macro.sum12(months) == [("2025-12-01", 78.0)]
    assert macro.sum12(months[:5] + months[6:] + [("2026-01-01", 1.0)]) == []  # June missing: no full 12 months
    assert macro.diff([months[0], months[1], months[3]]) == [("2025-02-01", 1.0)]


def put(con, sid, rows):
    macro.store(con, sid, "fred", rows)


def test_derived_series_scale_and_carry_forward(con, tmp_path):
    p = tmp_path / "m.yaml"
    p.write_text("""
series:
  - {id: DEBT, source: fred, label: Debt, unit: usd_t, panel: debt, freq: quarterly, scale: 0.001}
  - {id: GDP, source: fred, label: GDP, unit: usd_t, panel: hidden, freq: quarterly, scale: 0.001}
  - {id: RATIO, source: derived, label: Debt to GDP, unit: pct, panel: debt, freq: quarterly, op: ratio, of: [DEBT, GDP]}
  - {id: USREC, source: fred, label: Recession, unit: index, panel: hidden, freq: monthly}
""")
    cat = macro.load_catalogue(p)
    put(con, "DEBT", [("2024-01-01", 30000.0), ("2025-01-01", 36000.0), ("2025-04-01", 37000.0)])
    put(con, "GDP", [("2025-01-01", 30000.0)])
    put(con, "USREC", [("2024-01-01", 1), ("2024-02-01", 1), ("2024-03-01", 0), ("2024-04-01", 1)])
    r = macro.Reader(con, cat)
    assert r.rows("DEBT")[-1] == ("2025-04-01", 37.0)
    # nothing before GDP starts; April still uses January's GDP
    assert r.rows("RATIO") == [("2025-01-01", 120.0), ("2025-04-01", pytest.approx(123.3333))]
    assert macro.recessions(r) == [["2024-01-01", "2024-02-01"], ["2024-04-01", "2024-04-01"]]


def test_period_ends_are_last_weekdays():
    assert macro.period_end("2026-12-21", "weekly") == "2026-12-25"
    assert macro.period_end("2026-12-20", "weekly") == "2026-12-18"  # a Sunday closes the week before
    assert macro.period_end("2026-05-01", "monthly") == "2026-05-29"  # May 31 is a Sunday
    assert macro.period_end("2026-12-01", "monthly") == "2026-12-31"
    assert macro.period_end("2026-07-01", "quarterly") == "2026-09-30"


def test_aligned_grid_has_finished_periods_only(filled, cat):
    a = macro.aligned(filled, cat, "monthly")
    s = {x["id"]: x for x in a["series"]}
    assert a["as_of"] == "2026-12-10" and a["periods"][-1] == "2026-11-30"  # December is not over
    assert dict(zip(a["periods"], s["DGS10"]["values"], strict=True))["2026-11-30"] == 4.8
    # Damodaran dates his ERP on the 1st: December's is the end of November, January's the end of December
    erp = dict(zip(a["periods"], s["ERP"]["values"], strict=True))
    assert erp["2026-11-30"] == 3.97 and erp["2025-12-31"] == 4.23
    assert s["SP500"]["kind"] == "price" and s["DGS10"]["kind"] == "rate"
    # monthly series can't sit on a weekly grid; days in the running week are left out
    w = macro.aligned(filled, cat, "weekly")
    assert "CPIAUCSL" not in {x["id"] for x in w["series"]} and w["periods"][-1] == "2026-11-13"
    with pytest.raises(ValueError):
        macro.aligned(filled, cat, "daily")


def test_thin_keeps_the_last_point():
    rows = [(f"2026-01-{d:02d}", float(d)) for d in range(1, 11)]
    assert macro.thin(rows, 20) == rows
    out = macro.thin(rows, 4)
    assert out[0] == rows[0] and out[-1] == rows[-1] and len(out) <= 5


def test_rating_buckets():
    assert [macro.rating_bucket(r) for r in ("Aaa/AAA", "Aa2/AA", "A3/A-", "Baa2/BBB", "B1/B+", "Caa/CCC", "D2/D")] == [
        "AAA",
        "AA",
        "A",
        "BBB",
        "B",
        "CCC",
        "CCC",
    ]


def test_live_inputs_replace_damodaran_defaults(valued, cat, fake_get):  # noqa: F811
    macro.fetch(valued, cat, get=fake_get, today=date(2026, 12, 13), log=lambda s: None)
    live = macro.live_inputs(valued, cat)
    assert live.risk_free == ("2026-12-10", pytest.approx(0.0493)) and live.erp == ("2026-12-01", pytest.approx(0.0397))

    out = valuation.run(valued, "NVDA", MARKET, valuation.Request(), live)
    inputs = {i["key"]: i for i in out["inputs"]}
    assert inputs["risk_free"]["value"] == pytest.approx(0.0493) and "DGS10" in inputs["risk_free"]["source"]
    assert inputs["erp"]["value"] == pytest.approx(0.0397)
    # NVDA's fixture coverage is 25x -> AAA: Damodaran's 0.40% x (0.60 / 0.40) from Dec 31 (his January data)
    assert inputs["default_spread"]["value"] == pytest.approx(0.006)
    assert inputs["terminal_growth"]["value"] == pytest.approx(0.0493)  # linked to the live risk-free rate
    m = out["market_inputs"]
    assert m["mode"] == "live" and m["used"]["default_spread"]["bucket"] == "AAA"
    assert m["used"]["risk_free"]["damodaran"] == 0.04

    jan = valuation.run(valued, "NVDA", MARKET, valuation.Request(market_inputs="damodaran"), live)
    assert {i["key"]: i for i in jan["inputs"]}["risk_free"]["value"] == 0.04 and jan["market_inputs"][
        "mode"
    ] == "damodaran"
    assert jan["result"]["value_per_share"] != out["result"]["value_per_share"]
    # overrides still win over live values
    typed = valuation.run(valued, "NVDA", MARKET, valuation.Request(overrides={"risk_free": 0.03}), live)
    assert {i["key"]: i for i in typed["inputs"]}["risk_free"]["value"] == 0.03
    with pytest.raises(ValueError):
        valuation.run(valued, "NVDA", MARKET, valuation.Request(market_inputs="nope"), live)


def test_no_macro_data_falls_back_to_damodaran(valued, cat):  # noqa: F811
    live = macro.live_inputs(valued, cat)
    out = valuation.run(valued, "NVDA", MARKET, valuation.Request(), live)
    assert out["market_inputs"]["mode"] == "damodaran" and not out["market_inputs"]["live_available"]
    assert {i["key"]: i for i in out["inputs"]}["risk_free"]["value"] == 0.04


def test_api_macro_endpoints(filled, cat, tmp_path):
    c = TestClient(api.create_app(filled, web_dist=tmp_path, market=lambda: MARKET, catalogue=cat))
    o = c.get("/api/macro?months=6").json()
    assert o["months"] == 6 and o["panels"]["rates"][0]["id"] == "DGS10"
    assert c.get("/api/macro?months=0").status_code == 422
    assert c.get("/api/macro/aligned").json()["periods"][-1] == "2026-11-30"
    assert c.get("/api/macro/aligned?freq=daily").status_code == 422
    assert c.get("/api/macro/sectors/mk-financials").json()[0]["id"] == "DGS10"


def test_api_valuation_takes_market_inputs(valued, cat, fake_get, tmp_path):  # noqa: F811
    macro.fetch(valued, cat, get=fake_get, today=date(2026, 12, 13), log=lambda s: None)
    c = TestClient(api.create_app(valued, web_dist=tmp_path, market=lambda: MARKET, catalogue=cat))
    live = c.post("/api/companies/NVDA/valuation", json={}).json()
    jan = c.post("/api/companies/NVDA/valuation", json={"market_inputs": "damodaran"}).json()
    assert live["market_inputs"]["mode"] == "live" and jan["market_inputs"]["mode"] == "damodaran"
    assert c.post("/api/companies/NVDA/valuation", json={"market_inputs": "x"}).status_code == 422


def test_snapshot_carries_macro(filled, cat):
    from vce import snapshot

    data = snapshot.build(filled, None, cat)
    assert set(data["macro"]) == {str(m) for m in snapshot.MACRO_WINDOWS} | set(macro.FREQS)
    assert data["macro"]["12"]["panels"]["rates"][0]["value"] == 4.93
    assert data["macro_sectors"]["mk-financials"][0]["id"] == "DGS10"


def test_snapshot_bases_carry_live_and_january_inputs(valued, cat, fake_get):  # noqa: F811
    macro.fetch(valued, cat, get=fake_get, today=date(2026, 12, 13), log=lambda s: None)
    b = valuation.base(valued, "NVDA", MARKET, macro.live_inputs(valued, cat))
    assert {i["key"]: i["default"] for i in b["inputs"]}["risk_free"] == 0.04
    assert b["live"]["inputs"]["risk_free"]["default"] == pytest.approx(0.0493)
    assert set(b["live"]["used"]) == {"risk_free", "erp", "default_spread"}
    assert "live" not in valuation.base(valued, "NVDA", MARKET)


def test_a_series_younger_than_the_window_has_no_change(filled, cat):
    o = macro.overview(filled, cat, months=60)
    assert next(s for s in o["panels"]["equity"] if s["id"] == "SP500")["change"] is None
