"""Corrections, the latest filing's own XBRL, and the listed share count. Offline: made-up filings."""

from __future__ import annotations

from datetime import date
from decimal import Decimal

import pytest
from conftest import DATA, company_facts, fact
from finkit.edgar import NotFound
from test_ingest import FakeClient

from vce import corrections, ingest, market, metrics, valuation

ANNUAL = {"form": "20-F", "accession": "0000000000-26-000001", "primary": "a.htm", "period": "2025-12-31"}


def instance(title: str = "", shares: float = 1000e6, revenue: float = 500e6, unit: str = "TWD") -> bytes:
    return f"""<?xml version="1.0"?>
<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:iso4217="http://www.xbrl.org/2003/iso4217"
  xmlns:dei="http://xbrl.sec.gov/dei/2025" xmlns:us-gaap="http://fasb.org/us-gaap/2025">
  <context id="fy"><entity/><period><startDate>2025-01-01</startDate><endDate>2025-12-31</endDate></period></context>
  <context id="c"><entity/><period><instant>2025-12-31</instant></period></context>
  <unit id="u"><measure>iso4217:{unit}</measure></unit><unit id="sh"><measure>shares</measure></unit>
  <us-gaap:Revenues contextRef="fy" unitRef="u">{revenue:.0f}</us-gaap:Revenues>
  <us-gaap:OperatingIncomeLoss contextRef="fy" unitRef="u">{revenue / 5:.0f}</us-gaap:OperatingIncomeLoss>
  <dei:Security12bTitle contextRef="c">{title}</dei:Security12bTitle>
  <dei:EntityCommonStockSharesOutstanding contextRef="c" unitRef="sh">{shares:.0f}</dei:EntityCommonStockSharesOutstanding>
</xbrl>""".encode()


class FilingClient(FakeClient):
    """Serves one company with a filing list and the latest filing's instance."""

    def __init__(self, facts, xml=None, filing=ANNUAL, country="Taiwan"):
        super().__init__({"TSM": facts})
        self.xml, self.filing, self.country = xml, filing, country
        self.fetched = 0

    def company_profile(self, cik):
        return super().company_profile(cik) | {"country": self.country}

    def submissions(self, cik):
        f = self.filing
        recent = {
            "form": [f["form"]],
            "accessionNumber": [f["accession"]],
            "primaryDocument": [f["primary"]],
            "reportDate": [f["period"]],
            "filingDate": ["2026-02-15"],
        }
        return {"filings": {"recent": recent}}

    def get_json(self, url, cache_name=None):
        if self.xml is None:
            raise NotFound("no such filing")
        return {"directory": {"item": [{"name": "a_htm.xml"}]}}

    def get_bytes(self, url, cache_name=None):
        self.fetched += 1
        return self.xml


def years(unit="TWD", ys=(2023, 2024), **kw):
    return company_facts({y: {"Revenues": 100e6 * (y - 2020), "OperatingIncomeLoss": 50e6} | kw for y in ys}, unit=unit)


def load(con, client, fix=None, ticker="TSM"):
    client.facts = {ticker: client.facts["TSM"]}
    failed = ingest.ingest_sec(
        con, client, [ticker], progress=lambda s: None, predecessors={}, fixes={ticker: fix} if fix else {}
    )
    return failed, valuation.share_info(con, ticker)


def value(con, key, ticker="TSM"):
    r = con.execute(
        "SELECT value FROM observation WHERE entity_id=? AND metric_key=? ORDER BY period_end DESC", (ticker, key)
    ).fetchone()
    return r[0] if r else None


def test_annual_report_the_api_lacks_is_read_from_the_filing(con):
    client = FilingClient(years(), instance("American Depositary Shares, each representing five common shares"))
    failed, info = load(con, client)
    assert not failed and client.fetched == 1
    assert value(con, "revenue") == 500e6
    assert (info["ads"], info["total"], info["problem"]) == (5, 1000e6, None)
    assert info["filing"] == {"form": "20-F", "period": "2025-12-31", "filed": "2026-02-15"}
    assert value(con, metrics.SHARES_LATEST) == 200e6
    assert value(con, "fin_shares_outstanding") == 200e6


def test_unknown_ads_ratio_gives_no_market_cap(con):
    failed, info = load(con, FilingClient(years(), instance("American Depositary Shares")))
    assert not failed and info["problem"] == "no_ads_ratio"
    market.store_prices(con, date(2026, 3, 2), {"TSM": 100.0})
    market.compute(con, "TSM")
    assert value(con, "market_cap") is None and value(con, metrics.SHARES_LATEST) is None
    # a preferred stock's depositary shares are no ADSs
    _, info = load(con, FilingClient(years(), instance("Depositary Shares, each a 1/1000th interest in a share")))
    assert info["problem"] is None and info["ads"] == 1


def test_filing_that_cannot_be_read_is_noted(con):
    failed, info = load(con, FilingClient(years()))
    assert not failed and "could not be read" in info["notes"][0] and info["problem"] == "no_count"


def test_corrections_are_applied(con):
    fix = corrections.parse(
        {
            "TSM": {
                "shares": {"value": 900e6, "as_of": date(2025, 12, 31)},
                "ads": 3,
                "facts": [
                    {
                        "concept": "us-gaap:Revenues",
                        "unit": "TWD",
                        "start": date(2025, 1, 1),
                        "end": date(2025, 12, 31),
                        "val": 777e6,
                        "form": "20-F",
                        "filed": date(2026, 3, 1),
                    }
                ],
                "reason": "why",
            }
        }
    )["TSM"]
    load(con, FilingClient(years(), instance()), fix)
    assert value(con, "revenue") == 777e6 and value(con, metrics.SHARES_LATEST) == 300e6
    load(con, FilingClient(years(GrossProfit=20e6), instance()), corrections.Correction(revenue="us-gaap:GrossProfit"))
    assert value(con, "revenue") == 20e6 and value(con, "fin_revenue") == 20e6


def test_not_common_stock(con):
    fix = corrections.Correction(common=False, reason="Notes only")
    _, info = load(con, FilingClient(years(), instance("6.5% Notes due 2056")), fix)
    assert info["problem"] == "not_common" and value(con, metrics.SHARES_LATEST) is None


def test_ticker_dropped_from_the_sec_list_keeps_its_cik(con):
    con.execute("INSERT OR REPLACE INTO company (ticker, name, cik) VALUES ('GONE', 'Gone Inc', 77)")
    assert ingest.find_cik(con, FakeClient({}), "GONE") == 77
    with pytest.raises(NotFound):
        ingest.find_cik(con, FakeClient({}), "NEVER")
    # a new database never saw it in the list: data/ciks.yaml has it
    assert ingest.find_cik(con, FakeClient({}), "AES") == 874761


def test_new_listing_has_a_market_cap_before_its_first_annual_report(con):
    cf = {"facts": {"dei": {"EntityCommonStockSharesOutstanding": {"units": {"shares": []}}}}}
    row = fact(400e6, "2025-10-31", form="10-Q", filed="2025-11-10")
    cf["facts"]["dei"]["EntityCommonStockSharesOutstanding"]["units"]["shares"] = [row]
    market.store_prices(con, date(2025, 12, 1), {"TSM": 10.0})
    failed, _ = load(con, FakeClient({"TSM": cf}))
    assert failed == {"TSM": "no annual figures found"} and value(con, "market_cap") == 4e9
    err = con.execute("SELECT value FROM attribute WHERE entity_id='TSM' AND key='ingest_error'").fetchone()
    assert "no annual figures" in err[0]


def test_corrections_file_is_valid(con):
    fixes = corrections.load(DATA / "corrections.yaml")
    known = {r[0] for r in con.execute("SELECT ticker FROM company")}
    assert fixes["TSM"].ads == 5 and fixes["SNY"].ads == Decimal("0.5") and not fixes["ATHS"].common
    assert set(fixes) <= known
    with pytest.raises(ValueError, match="needs a reason"):
        corrections.parse({"X": {"ads": 2}})
    with pytest.raises(ValueError, match="unknown correction"):
        corrections.parse({"X": {"adss": 2, "reason": "r"}})
    with pytest.raises(ValueError, match="Quote"):
        corrections.parse({True: {"ads": 2, "reason": "r"}})
