"""Companies that used to fail ingest with 'no annual figures found' (Exxon, Synchrony, Lithium Americas...)."""

from conftest import company_facts
from test_ingest import FakeClient

from vce import ingest, queries


class CikClient(FakeClient):
    """Facts by CIK, and tickers that map to a CIK."""

    def __init__(self, ciks: dict[str, int], by_cik: dict[int, dict]):
        super().__init__({})
        self.ciks, self.by_cik = ciks, by_cik

    def lookup_cik(self, t):
        return self.ciks[t], t

    def company_facts(self, cik):
        return self.by_cik[cik]


def quiet(s):
    return None


def test_predecessor_cik_supplies_the_annual_reports(con, tmp_path):
    old = company_facts({y: {"Revenues": 1000 + y, "OperatingIncomeLoss": 100} for y in (2023, 2024, 2025)})
    new = {"facts": {"us-gaap": {}}}  # the new holding company: no 10-K yet
    client = CikClient({"XOM": 2115436}, {2115436: new, 34088: old})
    assert ingest.ingest_sec(con, client, ["XOM"], predecessors={}, progress=quiet) == {
        "XOM": "no annual figures found"
    }
    path = tmp_path / "predecessors.yaml"
    path.write_text("XOM: [34088]  # Exxon Mobil Corp\n")
    preds = ingest.load_predecessors(path)
    assert preds == {"XOM": [34088]}
    assert ingest.ingest_sec(con, client, ["XOM"], predecessors=preds, progress=quiet) == {}
    c = queries.company_view(con, "XOM")
    assert c["metrics"]["revenue"]["value"] == 3025 and c["metrics"]["revenue"]["source"] == "sec"
    assert len(c["history"]["revenue"]) == 3


def test_bundled_predecessors_name_exxon():
    assert ingest.load_predecessors()["XOM"] == [34088]


def test_bank_without_a_revenue_tag(con):
    cf = company_facts(
        {y: {"InterestIncomeExpenseNet": 18000, "NoninterestIncome": 500, "NetIncomeLoss": 3500} for y in (2024, 2025)}
    )
    assert ingest.ingest_sec(con, CikClient({"SYF": 1}, {1: cf}), ["SYF"], predecessors={}, progress=quiet) == {}
    c = queries.company_view(con, "SYF")
    assert c["metrics"]["revenue"]["value"] == 18500
    assert "InterestIncomeExpenseNet" in c["history"]["revenue"][-1]["detail"]


def test_ifrs_net_sales(con):
    cf = company_facts({y: {"RevenueFromSaleOfGoods": 50000, "OtherRevenue": 900} for y in (2024, 2025)}, "ifrs-full")
    assert ingest.ingest_sec(con, CikClient({"NVS": 1}, {1: cf}), ["NVS"], predecessors={}, progress=quiet) == {}
    assert queries.company_view(con, "NVS")["metrics"]["revenue"]["value"] == 50000


def test_pre_revenue_company_is_stored(con):
    # Lithium Americas: a mine in construction, no revenue line at all
    cf = company_facts(
        {
            y: {"NetIncomeLoss": -80, "PaymentsToAcquirePropertyPlantAndEquipment": 700, "Depreciation": 7}
            for y in (2022, 2023, 2024, 2025)
        }
    )
    client = CikClient({"LAC": 1}, {1: cf})
    assert ingest.ingest_sec(con, client, ["LAC"], years=3, predecessors={}, progress=quiet) == {}
    c = queries.company_view(con, "LAC")
    assert c["metrics"]["capex_to_depreciation"]["value"] == 100
    assert [h["period"] for h in c["history"]["capex_to_depreciation"]] == [
        "2023-12-31",
        "2024-12-31",
        "2025-12-31",
    ]
    assert c["sic"] == 3674  # the profile is stored, so the company is no longer missing
