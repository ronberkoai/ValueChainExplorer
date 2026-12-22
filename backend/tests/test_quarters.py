"""Discrete fiscal quarters from 10-K and 10-Q facts, and what is read from them. Offline."""

from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest
from conftest import fact
from test_ingest import FakeClient

from vce import ingest, quarters, queries

REVENUE, CASH = "Revenues", "NetCashProvidedByUsedInOperatingActivities"
Q = [("01-01", "03-31", "05-01"), ("04-01", "06-30", "08-01"), ("07-01", "09-30", "11-01")]


def filings(years: dict[int, list[float]], concept: str = REVENUE, *, ytd_only: bool = False, prior=None) -> dict:
    """A calendar-year filer's facts for one concept: {year: four quarters}. Each 10-Q has its quarter (unless
    `ytd_only`), the year to date and both comparatives; the 10-K has the year and the year before. `prior` replaces the
    year before as the reports of a year give it: {year: four quarters}."""
    rows = []
    for y, qs in years.items():
        before = (prior or {}).get(y) or years.get(y - 1)
        for i, (start, end, filed) in enumerate(Q):
            accn = f"0000000000-{y % 100:02d}-{i + 1:06d}"
            for yy, vals in ((y, qs), (y - 1, before)):
                if not vals:
                    continue
                kw = {"form": "10-Q", "filed": f"{y}-{filed}", "accn": accn}
                if not ytd_only or i == 0:
                    rows.append(fact(vals[i], f"{yy}-{end}", f"{yy}-{start}", **kw))
                if i:
                    rows.append(fact(sum(vals[: i + 1]), f"{yy}-{end}", f"{yy}-01-01", **kw))
        kw = {"form": "10-K", "filed": f"{y + 1}-02-15", "accn": f"0000000000-{y % 100:02d}-000009"}
        rows.append(fact(sum(qs), f"{y}-12-31", f"{y}-01-01", **kw))
        if before:
            rows.append(fact(sum(before), f"{y - 1}-12-31", f"{y - 1}-01-01", **kw))
    return {"facts": {"us-gaap": {concept: {"units": {"USD": rows}}}}}


def merged(*cfs: dict) -> dict:
    out: dict = {"facts": {"us-gaap": {}}}
    for cf in cfs:
        out["facts"]["us-gaap"] |= cf["facts"]["us-gaap"]
    return out


def by_label(cf: dict) -> dict[str, quarters.Quarter]:
    return {q.calendar: q for q in quarters.build(cf)}


TWO_YEARS = {2023: [100e6, 110e6, 120e6, 150e6], 2024: [120e6, 121e6, 150e6, 165e6]}


def test_fourth_quarter_and_growth():
    got = by_label(filings(TWO_YEARS))
    assert list(got) == [f"{y}Q{i}" for y in (2023, 2024) for i in (1, 2, 3, 4)]
    assert [q.values["revenue"][0] for q in got.values()] == [v for y in TWO_YEARS.values() for v in y]
    q4 = got["2024Q4"]
    assert q4.values["revenue"][:2] == (165e6, 150e6) and "less nine months" in q4.values["revenue"][2]
    assert (q4.start, q4.end, q4.filed, q4.form) == (date(2024, 10, 1), date(2024, 12, 31), date(2025, 2, 15), "10-K")
    # the first year's comparatives are in no filing here
    assert got["2023Q1"].values["revenue"][1] is None


def test_cash_flow_reported_as_year_to_date_only():
    cf = merged(filings(TWO_YEARS), filings(TWO_YEARS, CASH, ytd_only=True))
    got = by_label(cf)
    assert [q.values["operating_cash_flow"][0] for q in got.values()] == [v for y in TWO_YEARS.values() for v in y]
    assert got["2024Q3"].values["operating_cash_flow"][1] == 120e6


def test_growth_uses_the_year_earlier_figure_from_the_same_reports():
    """A business sold in 2024: the 2024 reports show 2023 without it. The quarters stay as reported at the time."""
    cf = filings(TWO_YEARS, prior={2024: [80e6, 90e6, 100e6, 130e6]})
    got = by_label(cf)
    assert got["2023Q2"].values["revenue"][0] == 110e6
    assert got["2024Q2"].values["revenue"][:2] == (121e6, 90e6)
    assert got["2024Q4"].values["revenue"][:2] == (165e6, 130e6)


def test_business_reclassified_between_the_third_quarter_and_the_year():
    """The 10-K is on a new basis, its year before is 20% smaller than first reported; the 10-Qs were not."""
    cf = filings({2023: [100e6] * 4, 2024: [100e6] * 4})
    rows = cf["facts"]["us-gaap"][REVENUE]["units"]["USD"]
    for r in rows:
        if r["accn"].endswith("24-000009"):
            r["val"] = 320e6  # both years, without the business
    got = by_label(cf)
    assert "2024Q4" not in got  # 320 - 300 would be 20
    # once the next year's third-quarter report gives the nine months on the new basis, the quarter can be worked out
    rows.append(fact(240e6, "2024-09-30", "2024-01-01", form="10-Q", filed="2025-11-01", accn="0000000000-25-000003"))
    assert by_label(cf)["2024Q4"].values["revenue"][0] == 80e6
    # and a fourth quarter tagged in the 10-K itself is on the 10-K's basis
    rows.append(fact(81e6, "2024-12-31", "2024-10-01", filed="2025-02-15", accn="0000000000-24-000009"))
    assert by_label(cf)["2024Q4"].values["revenue"][0] == 81e6


def test_year_tagged_as_the_fourth_quarter():
    cf = filings(TWO_YEARS)
    cf["facts"]["us-gaap"][REVENUE]["units"]["USD"].append(
        fact(556e6, "2024-12-31", "2024-10-01", filed="2025-02-15", accn="0000000000-24-000009")
    )
    assert by_label(cf)["2024Q4"].values["revenue"][0] == 165e6


def test_quarter_whose_report_is_missing():
    """No second-quarter 10-Q in the data: nine months less the third quarter less the first."""
    cf = filings(TWO_YEARS)
    units = cf["facts"]["us-gaap"][REVENUE]["units"]
    units["USD"] = [r for r in units["USD"] if r["accn"] != "0000000000-24-000002"]
    assert by_label(cf)["2024Q2"].values["revenue"][:2] == (121e6, 110e6)


def test_filer_that_changes_its_tag_for_the_year():
    """10-Qs under one tag and the 10-K under another, with the same figures in the year before (Cummins)."""
    cf = filings(TWO_YEARS)
    units = cf["facts"]["us-gaap"].pop(REVENUE)["units"]["USD"]
    contract = "RevenueFromContractWithCustomerExcludingAssessedTax"
    g = cf["facts"]["us-gaap"]
    g["SalesRevenueNet"] = {"units": {"USD": [r for r in units if not r["accn"].endswith("24-000009")]}}
    g[contract] = {"units": {"USD": [r for r in units if r["accn"].endswith("24-000009")]}}
    got = by_label(cf)["2024Q4"]
    assert got.values["revenue"][:2] == (165e6, 150e6) and "SalesRevenueNet" in got.values["revenue"][2]


def test_year_figure_tagged_wrong_in_a_later_quarterly_report():
    """Axon's 10-Q for the first quarter gives that quarter's revenue the dates of the whole year before."""
    cf = filings(TWO_YEARS)
    rows = cf["facts"]["us-gaap"][REVENUE]["units"]["USD"]
    rows.append(fact(130e6, "2024-12-31", "2024-01-01", form="10-Q", filed="2025-05-01", accn="0000000000-25-000001"))
    assert by_label(cf)["2024Q4"].values["revenue"][0] == 165e6


def test_contract_revenue_tags_with_and_without_sales_tax():
    """Illinois Tool Works: one tag in the 10-Qs, the other in the 10-K, and no period in both."""
    base = "RevenueFromContractWithCustomer{}AssessedTax"
    cf = filings(TWO_YEARS)
    rows = cf["facts"]["us-gaap"].pop(REVENUE)["units"]["USD"]
    for tag, form in (("Including", "10-Q"), ("Excluding", "10-K")):
        cf["facts"]["us-gaap"][base.format(tag)] = {"units": {"USD": [r for r in rows if r["form"] == form]}}
    assert by_label(cf)["2024Q4"].values["revenue"][0] == 165e6


def test_quarters_take_the_total_that_the_year_takes():
    """Sempra: the 10-K tags the total twice, the 10-Qs only under the utility tag; contract revenue is a part of it."""
    contracts = {y: [v * 0.9 for v in qs] for y, qs in TWO_YEARS.items()}
    cf = merged(
        filings(TWO_YEARS, "RegulatedAndUnregulatedOperatingRevenue"),
        filings(contracts, "RevenueFromContractWithCustomerExcludingAssessedTax"),
        filings(TWO_YEARS),
    )
    rows = cf["facts"]["us-gaap"][REVENUE]["units"]
    rows["USD"] = [r for r in rows["USD"] if r["form"] == "10-K"]
    assert [q.values["revenue"][0] for q in quarters.build(cf)] == [v for y in TWO_YEARS.values() for v in y]


def test_misscaled_quarters():
    days = [date(y, m, 28) for y in (2022, 2023, 2024) for m in (3, 6, 9, 12)]
    good = dict.fromkeys(days, Decimal(20_000_000))
    assert quarters._misscaled(good) == set()
    assert quarters._misscaled(good | dict.fromkeys(days[:7], Decimal(15_000_000_000))) == set(days[:7])
    assert quarters._misscaled(good | {days[5]: Decimal(20_000)}) == {days[5]}
    peak = dict.fromkeys(days[:7], Decimal(15_000_000_000)) | {days[5]: Decimal(120_000_000_000)}  # six times usual
    assert quarters._misscaled(good | peak) == set(days[:7])
    assert quarters._misscaled(good | {days[0]: Decimal(50_000)}) == set()  # a company starting to sell


def test_calendar_quarters_of_a_retailer():
    """Costco: three quarters of 12 weeks and one of 16. Two have their middle in the first calendar quarter."""
    ends = [date(2024, 9, 1), date(2024, 11, 24), date(2025, 2, 16), date(2025, 5, 11), date(2025, 8, 31)]
    spans = [(date.fromordinal(a.toordinal() + 1), b) for a, b in zip(ends, ends[1:], strict=False)]
    assert quarters.calendar_quarters(spans) == ["2024Q4", "2025Q1", "2025Q2", "2025Q3"]


def scaled(k: float) -> dict:
    return merged(
        filings({y: [v * k for v in qs] for y, qs in TWO_YEARS.items()}),
        filings({y: [v * k / 5 for v in qs] for y, qs in TWO_YEARS.items()}, "OperatingIncomeLoss"),
    )


@pytest.fixture
def loaded(con):
    link = con.execute(
        "SELECT link_id FROM membership GROUP BY link_id HAVING COUNT(*) >= 8 ORDER BY link_id LIMIT 1"
    ).fetchone()[0]
    tickers = [r[0] for r in con.execute("SELECT ticker FROM membership WHERE link_id=? ORDER BY ticker", (link,))][:6]
    for i, t in enumerate(tickers):
        ingest.ingest_sec(con, FakeClient({t: scaled(1 + i)}), [t], progress=lambda s: None)
    return con, link, tickers


def test_company_view_and_latest_metrics(loaded):
    con, _, (t, *_) = loaded
    v = quarters.company_view(con, t.lower())
    assert v["unit"] == "USD" and len(v["quarters"]) == 8 and v["quarters"][-1]["calendar"] == "2024Q4"
    assert v["metrics"]["revenue_growth"][-1] == pytest.approx(0.1)
    assert v["metrics"]["operating_margin"][-1] == pytest.approx(0.2)
    assert v["items"]["revenue"]["prior"][-1] == 150e6 and "less nine months" in v["items"]["revenue"]["source"]
    ms = queries.company_view(con, t)["metrics"]
    assert ms["quarter_growth"]["value"] == pytest.approx(0.1) and ms["quarter_growth"]["source"] == "sec-quarter"
    assert ms["quarter_acceleration"]["value"] == pytest.approx(0.1 - 0.25)
    assert ms["quarter_margin_change"]["value"] == pytest.approx(0)
    with pytest.raises(queries.NotFound):
        quarters.company_view(con, "NOPE")


def test_link_view(loaded):
    con, link, tickers = loaded
    v = quarters.link_view(con, link)
    assert v["companies"] == 6 and v["quarters"] == [f"{y}Q{i}" for y in (2023, 2024) for i in (1, 2, 3, 4)]
    assert v["growth_like_for_like"][:4] == [None] * 4 and v["growth_like_for_like"][-1] == pytest.approx(0.1)
    g = v["metrics"]["revenue_growth"]
    assert g["median"][-1] == pytest.approx(0.1) and g["n"][-1] == 6 and g["median"][0] is None
    assert v["speeding_up"][-1] == 0 and v["speeding_up"][6] == 1  # growth: 20%, 10%, 25%, 10%
    # a quarter only one company has reported is not shown yet
    con.execute(
        "INSERT INTO quarter SELECT ticker, '2025-03-31', '2025-01-01', '2025Q1', '2025-05-01', '10-Q', accn, unit "
        "FROM quarter WHERE ticker=? AND calendar='2024Q4'",
        (tickers[0],),
    )
    assert quarters.link_view(con, link)["quarters"][-1] == "2024Q4"
    # shared context, as the snapshot uses it, gives the same answer
    assert quarters.link_view(con, link, ctx={}) == quarters.link_view(con, link)


def test_quarters_are_not_in_the_yearly_history(loaded):
    con, link, _ = loaded
    assert not {"quarter_growth", "return_3m"} & queries.link_history(con, link)["metrics"].keys()


def test_mismatches_between_quarters_and_years(loaded):
    con, _, (t, *_) = loaded
    assert quarters.mismatches(con) == []
    con.execute(
        "UPDATE quarter_value SET value=value*2 WHERE ticker=? AND item='revenue' AND period_end='2024-12-31'", (t,)
    )
    assert [(m["ticker"], m["period_end"]) for m in quarters.mismatches(con)] == [(t, "2024-12-31")]


def test_reloading_replaces_quarters(loaded):
    con, _, (t, *_) = loaded
    before = con.execute("SELECT COUNT(*) FROM quarter_value").fetchone()[0]
    ingest.ingest_sec(con, FakeClient({t: scaled(3)}), [t], progress=lambda s: None)
    assert con.execute("SELECT COUNT(*) FROM quarter_value").fetchone()[0] == before
