"""Market values: closes in, market cap / net debt / EV / multiples out. Offline: a fake HTTP getter."""

from __future__ import annotations

import json
from datetime import date

import pytest
from test_ingest import FakeClient
from test_valuation import nvda_facts

from vce import ingest, market, metrics, valuation


def facts(unit: str = "USD") -> dict:
    cf = nvda_facts(unit)
    gaap = cf["facts"]["us-gaap"]
    for concept, val in (("NetIncomeLoss", 190e6), ("DepreciationDepletionAndAmortization", 40e6)):
        gaap[concept] = {"units": {unit: []}}
        for y in (2022, 2023, 2024):
            gaap[concept]["units"][unit].append(
                {
                    "val": val,
                    "start": f"{y}-01-01",
                    "end": f"{y}-12-31",
                    "form": "10-K",
                    "filed": f"{y + 1}-02-15",
                    "accn": f"0000000000-{y % 100:02d}-000001",
                    "fy": y,
                    "fp": "FY",
                }
            )
    return cf


def values(con, ticker: str) -> dict[tuple[str, str], float]:
    keys = (*metrics.MARKET,)
    return {
        (r[0], r[1]): r[2]
        for r in con.execute(
            f"SELECT metric_key, period_end, value FROM observation WHERE entity_id=? "
            f"AND metric_key IN ({','.join('?' * len(keys))})",
            (ticker, *keys),
        )
    }


@pytest.fixture
def nvda(con):
    ingest.ingest_sec(con, FakeClient({"NVDA": facts()}), ["NVDA"], progress=lambda s: None)
    return con


def test_net_debt_needs_no_price(nvda):
    v = values(nvda, "NVDA")
    assert v[("net_debt", "2024-12-31")] == pytest.approx(-100e6)  # 200 debt - 300 cash
    assert not any(k == "market_cap" for k, _ in v)


def test_market_values_at_year_ends_and_latest_close(nvda):
    assert market.store_prices(nvda, date(2024, 12, 31), {"NVDA": 50.0, "ZZZZ": 1.0}) == 1
    market.store_prices(nvda, date(2023, 11, 30), {"NVDA": 40.0})  # 31 days before FY2023 ends: close enough
    market.store_prices(nvda, date(2025, 3, 3), {"NVDA": 60.0})
    market.compute(nvda, "NVDA")
    v = values(nvda, "NVDA")
    mcap = 50.0 * 100e6  # balance-sheet shares at that year-end
    ev = mcap - 100e6
    assert v[("market_cap", "2024-12-31")] == pytest.approx(mcap)
    assert v[("enterprise_value", "2024-12-31")] == pytest.approx(ev)
    assert v[("ev_revenue", "2024-12-31")] == pytest.approx(ev / 1440e6)
    assert v[("ev_ebit", "2024-12-31")] == pytest.approx(ev / 360e6)
    assert v[("ev_ebitda", "2024-12-31")] == pytest.approx(ev / 400e6)
    assert v[("pe", "2024-12-31")] == pytest.approx(mcap / 190e6)
    assert v[("pb", "2024-12-31")] == pytest.approx(mcap / 900e6)
    assert v[("market_cap", "2023-12-31")] == pytest.approx(40.0 * 100e6)
    assert ("market_cap", "2022-12-31") not in v  # no close near that year-end
    # the latest close uses the latest cover-page share count and the latest 10-K
    assert v[("market_cap", "2025-03-03")] == pytest.approx(60.0 * 105e6)
    assert v[("net_debt", "2025-03-03")] == pytest.approx(-100e6)
    detail = nvda.execute(
        "SELECT detail, source FROM observation WHERE entity_id='NVDA' AND metric_key='ev_ebit' AND period_end='2025-03-03'"
    ).fetchone()
    assert "close 60.00 on 2025-03-03" in detail[0] and detail[1] == "massive"
    # re-running replaces rather than piles up
    n = len(values(nvda, "NVDA"))
    market.compute(nvda, "NVDA")
    assert len(values(nvda, "NVDA")) == n


def test_losses_leave_multiples_out(con):
    f = facts()
    for row in f["facts"]["us-gaap"]["NetIncomeLoss"]["units"]["USD"]:
        row["val"] = -5e6
    ingest.ingest_sec(con, FakeClient({"NVDA": f}), ["NVDA"], progress=lambda s: None)
    market.store_prices(con, date(2024, 12, 31), {"NVDA": 50.0})
    market.compute(con, "NVDA")
    v = values(con, "NVDA")
    assert ("pe", "2024-12-31") not in v and ("ev_ebit", "2024-12-31") in v


def test_foreign_filers_in_dollars_per_ads(con):
    ingest.ingest_sec(con, FakeClient({"TSM": facts("TWD")}), ["TSM"], progress=lambda s: None)
    market.store_prices(con, date(2024, 12, 31), {"TSM": 200.0})
    market.compute(con, "TSM")
    v = values(con, "TSM")
    twd = con.execute("SELECT usd FROM fx_rate WHERE currency='TWD' AND year=2024").fetchone()[0]
    cap = 200.0 * 100e6 / 5  # one ADS is 5 shares (corrections.yaml)
    assert v[("market_cap", "2024-12-31")] == pytest.approx(cap)
    assert v[("ev_revenue", "2024-12-31")] == pytest.approx((cap - 100e6 * twd) / (1440e6 * twd))
    unit, detail = con.execute(
        "SELECT unit, detail FROM observation WHERE entity_id='TSM' AND metric_key='market_cap'"
    ).fetchone()
    assert unit == "USD" and "20.0M ADSs of 5 shares" in detail and "TWD at" in detail
    assert {
        r[0] for r in con.execute("SELECT unit FROM observation WHERE entity_id='TSM' AND metric_key='net_debt'")
    } == {"TWD"}


def split(ticker, day, a, b, kind="forward_split"):
    return {"ticker": ticker, "execution_date": day, "split_from": a, "split_to": b, "adjustment_type": kind}


def test_splits_since_the_share_count(nvda):
    pages = {
        None: {"results": [split("NVDA", "2025-02-10", 1, 4), split("ZZZZ", "2025-02-10", 1, 2)], "next_url": "PAGE2"},
        "PAGE2": {
            "results": [
                split("NVDA", "2025-01-10", 1, 10),  # before the cover page's date: already in the count
                split("NVDA", "2025-02-20", 1000, 1226),  # a spin-off's price adjustment
            ]
        },
    }
    pages[None]["next_url"] = market.API_BASE + "/page2"
    urls = []

    def get(url, params, headers, timeout):
        urls.append(url)
        return FakeResponse(pages["PAGE2" if url.endswith("page2") else None])

    assert market.load_splits(nvda, "k", get, date(2024, 1, 1), date(2025, 3, 3)) == 2
    assert len(urls) == 2
    market.store_prices(nvda, date(2025, 3, 3), {"NVDA": 15.0})
    market.compute(nvda, "NVDA")
    assert values(nvda, "NVDA")[("market_cap", "2025-03-03")] == pytest.approx(15.0 * 4 * 105e6)
    assert valuation.load_table(nvda, "NVDA")[1] == pytest.approx(420e6)


def test_splits_under_an_earlier_ticker_and_unlisted_spin_offs(nvda):
    day = date(2025, 2, 1)
    rules = {"NVDA": market.Listing(day, "OLDN", (("2025-02-20", 1.5),))}
    results = [
        split("OLDN", "2025-01-15", 10, 1),
        split("OLDN", "2025-02-01", 5, 1),  # the day of the new name
        split("OLDN", "2025-02-15", 3, 1),  # by then another company's
        split("NVDA", "2025-01-20", 7, 1),  # still another company's
        split("NVDA", "2025-02-10", 1, 4),
    ]
    get = lambda *a, **k: FakeResponse({"results": results})  # noqa: E731
    market.load_splits(nvda, "k", get, date(2024, 1, 1), date(2025, 3, 3), changed=rules)
    q = "SELECT key, value FROM attribute WHERE entity_id='NVDA' AND key IN ('splits','spin_offs') ORDER BY key"
    got = {k: json.loads(v) for k, v in nvda.execute(q)}
    assert got["spin_offs"] == [["2025-02-20", 1.5]]
    assert got["splits"] == [["2025-01-15", 0.1], ["2025-02-01", 0.2], ["2025-02-10", 4]]


def test_year_end_with_the_latest_count_is_taken_back_before_splits(con):
    f = facts()
    del f["facts"]["us-gaap"]["CommonStockSharesOutstanding"]  # no count at year-ends: the latest one is stored
    ingest.ingest_sec(con, FakeClient({"NVDA": f}), ["NVDA"], progress=lambda s: None)
    ingest.set_attribute(con, "NVDA", "splits", [["2025-01-10", 5.0]])  # before the cover page of 2025-02-01
    market.store_prices(con, date(2024, 12, 31), {"NVDA": 50.0})
    market.compute(con, "NVDA")
    assert values(con, "NVDA")[("market_cap", "2024-12-31")] == pytest.approx(50.0 * 105e6 / 5)


def test_closes_of_a_ticker_s_earlier_owner_are_ignored(nvda):
    market.store_prices(nvda, date(2024, 12, 31), {"NVDA": 5.0})  # another company's
    market.store_prices(nvda, date(2025, 5, 30), {"NVDA": 60.0})
    market.compute(nvda, "NVDA")
    assert {end for k, end in values(nvda, "NVDA") if k == "market_cap"} == {"2025-05-30"}


def test_up_c_units(nvda):
    info = {"problem": None, "ads": 1, "total": 105e6, "listed": 42e6, "units": True, "as_of": "2025-02-01"}
    ingest.set_attribute(nvda, "NVDA", "shares", info)
    nvda.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company','NVDA','fin_minority_interests','2024-12-31',70e6,'USD','sec')"
    )
    market.store_prices(nvda, date(2025, 3, 3), {"NVDA": 60.0})
    market.compute(nvda, "NVDA")
    v = values(nvda, "NVDA")
    cap = 60.0 * 105e6
    assert v[("market_cap", "2025-03-03")] == pytest.approx(cap)
    assert v[("enterprise_value", "2025-03-03")] == pytest.approx(cap - 100e6)  # not + 70M: the units are in the cap
    assert v[("pe", "2025-03-03")] == pytest.approx(60.0 * 42e6 / 190e6)  # net income is the listed shares'


def test_dotted_tickers_match(con):
    con.execute("INSERT OR IGNORE INTO company (ticker, name) VALUES ('BRK-B', 'Berkshire')")
    assert market.store_prices(con, date(2024, 12, 31), {"BRK.B": 450.0}) == 1


class FakeResponse:
    status_code = 200

    def __init__(self, data, status=200):
        self.data = data
        self.status_code = status

    def raise_for_status(self):
        pass

    def json(self):
        return self.data


def test_fetch_steps_back_over_closed_days():
    calls = []

    def get(url, params, headers, timeout):
        calls.append((url, params, headers))
        day = url.rsplit("/", 1)[1]
        rows = [{"T": "NVDA", "c": 130.5}, {"T": "X"}] if day == "2026-12-11" else []
        return FakeResponse({"results": rows, "status": "OK"})

    day, closes = market.last_trading_close(date(2026, 12, 13), "k", get)  # a Sunday
    assert day == date(2026, 12, 11) and closes == {"NVDA": 130.5}
    assert [c[0].rsplit("/", 1)[1] for c in calls] == ["2026-12-13", "2026-12-12", "2026-12-11"]
    assert calls[0][0].startswith("https://api.massive.com/v2/aggs/grouped/locale/us/market/stocks/")
    assert calls[0][1] == {"adjusted": "false"} and calls[0][2] == {"Authorization": "Bearer k"}


def test_month_ends():
    assert market.month_ends(date(2026, 3, 15), 3) == [date(2026, 2, 28), date(2026, 1, 31), date(2025, 12, 31)]


def test_multiples_are_median_metrics(con):
    defs = {r[0]: (r[1], r[2]) for r in con.execute("SELECT key, aggregation, visible FROM metric_def")}
    assert defs["ev_ebitda"] == ("median", 1) and defs["market_cap"] == ("none", 1) and defs["price"] == ("none", 0)


def test_without_a_key_no_header_is_sent_and_refusals_are_clear():
    seen = []

    def get(url, params, headers, timeout):
        seen.append(headers)
        return FakeResponse({}, status=401)

    with pytest.raises(PermissionError, match="MASSIVE_API_KEY"):
        market.fetch_day(date(2026, 12, 11), None, get)
    assert seen == [{}]


def test_rate_limits_are_waited_out():
    answers = [FakeResponse({}, status=429), FakeResponse({"results": [{"T": "KO", "c": 70.0}]})]
    waits = []
    closes = market.fetch_day(date(2026, 12, 11), "k", lambda *a, **k: answers.pop(0), sleep=waits.append)
    assert closes == {"KO": 70.0} and waits == [15]


def test_snapshot_keeps_10k_figures_and_closes_on_company_pages(nvda):
    from vce import snapshot

    market.store_prices(nvda, date(2024, 12, 31), {"NVDA": 50.0})
    market.compute(nvda, "NVDA")
    c = snapshot.build(nvda)["companies"]["NVDA"]
    assert c["history"]["fin_revenue"] and c["history"]["market_cap"]
    assert len(c["history"]["price"]) == 1  # the latest close only
    assert "fin_revenue" not in c["metrics"]


def test_snapshot_rounds_and_drops_provenance():
    from vce import snapshot

    assert snapshot.rounded({"a": [0.09600000000000002, 3266857245370.32, float("nan")], "b": 2}) == {
        "a": [0.096, 3266857000000.0, None],
        "b": 2,
    }
    assert snapshot._slim({"value": 1.0, "unit": None, "detail": "x", "source": "sec"}) == {
        "value": 1.0,
        "source": "sec",
    }


def test_cover_page_shares_stand_in_when_no_balance_sheet_count(con):
    f = facts()
    del f["facts"]["us-gaap"]["CommonStockSharesOutstanding"]
    ingest.ingest_sec(con, FakeClient({"NVDA": f}), ["NVDA"], progress=lambda s: None)
    market.store_prices(con, date(2023, 12, 29), {"NVDA": 40.0})
    market.compute(con, "NVDA")
    assert values(con, "NVDA")[("market_cap", "2023-12-31")] == pytest.approx(40.0 * 105e6)


def test_multiples_of_banks_and_property_companies():
    """No net debt needed; earnings and equity are the common shareholders'."""
    bank = {"net_income": 12.0, "common_income": 10.0, "book_equity": 120.0, "common_equity": 100.0}
    got = market._row_values(bank, 2.0, 60.0)
    assert (got["pe"], got["pb"]) == (12, pytest.approx(1.2)) and "enterprise_value" not in got and "p_ffo" not in got
    assert market._row_values({"ffo_common": 8.0}, 2.0, 60.0)["p_ffo"] == 15
    assert "p_ffo" not in market._row_values({"ffo_common": -8.0}, 2.0, 60.0)
