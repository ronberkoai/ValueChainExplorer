from conftest import company_facts
from finkit.edgar import NotFound

from vce import ingest, queries


class FakeClient:
    def __init__(self, facts):
        self.facts = facts

    def lookup_cik(self, t):
        if t not in self.facts:
            raise NotFound(f"Ticker '{t}' not found")
        return 1000 + len(t), t

    def company_profile(self, cik):
        return {
            "cik": cik,
            "sic": 3674,
            "sic_description": "Semiconductors",
            "country": "United States",
            "fiscal_year_end": "1231",
        }

    def company_facts(self, cik):
        return next(iter(self.facts.values()))

    def submissions(self, cik):
        return {}  # no filing list: companyfacts is all there is


def test_sec_values_replace_sample(con):
    cf = company_facts(
        {
            y: {
                "Revenues": 1000,
                "GrossProfit": 700,
                "OperatingIncomeLoss": 500,
                "PaymentsToAcquirePropertyPlantAndEquipment": 20,
                "AccountsReceivableNetCurrent": 100,
                "InventoryNet": 50,
                "AccountsPayableCurrent": 30,
            }
            for y in (2023, 2024)
        }
    )
    failed = ingest.ingest_sec(con, FakeClient({"NVDA": cf}), ["NVDA", "NOPE"], progress=lambda s: None)
    assert list(failed) == ["NOPE"]
    c = queries.company_view(con, "NVDA")
    assert c["metrics"]["operating_margin"] == {**c["metrics"]["operating_margin"], "value": 0.5, "source": "sec"}
    assert len(c["history"]["gross_margin"]) == 2 and c["sic"] == 3674
    assert "us-gaap:GrossProfit" in c["history"]["gross_margin"][-1]["detail"]
    assert all(h["source"] == "sec" for v in c["history"].values() for h in v)
    # reloading the sample file leaves SEC-backed companies alone
    ingest.load_sample(con, __import__("conftest").DATA / "sample" / "observations.csv")
    assert queries.company_view(con, "NVDA")["metrics"]["gross_margin"]["source"] == "sec"
