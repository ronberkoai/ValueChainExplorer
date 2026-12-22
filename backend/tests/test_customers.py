import json

import pytest

from vce import chains, customers, db, queries

HEAD = """<?xml version="1.0"?>
<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:xbrli="http://www.xbrl.org/2003/instance"
      xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:us-gaap="http://fasb.org/us-gaap/2025">"""
CUSTOMER = {"us-gaap:ConcentrationRiskByTypeAxis": "us-gaap:CustomerConcentrationRiskMember"}
SALES = {**CUSTOMER, "us-gaap:ConcentrationRiskByBenchmarkAxis": "us-gaap:SalesRevenueNetMember"}
OWED = {**CUSTOMER, "us-gaap:ConcentrationRiskByBenchmarkAxis": "us-gaap:AccountsReceivableMember"}
WHO = "srt:MajorCustomersAxis"
PCT = "ConcentrationRiskPercentage1"


def filing(*facts):
    """An XBRL instance from (concept, value, dimensions, fiscal year) facts."""
    out = [HEAD]
    for i, (concept, value, dims, year) in enumerate(facts):
        seg = "".join(f'<xbrldi:explicitMember dimension="{a}">{m}</xbrldi:explicitMember>' for a, m in dims.items())
        out.append(
            f'<xbrli:context id="c{i}"><xbrli:entity><xbrli:segment>{seg}</xbrli:segment></xbrli:entity><xbrli:period>'
            f"<xbrli:startDate>{year}-01-01</xbrli:startDate><xbrli:endDate>{year}-12-31</xbrli:endDate>"
            f"</xbrli:period></xbrli:context>"
            f'<us-gaap:{concept} contextRef="c{i}">{value}</us-gaap:{concept}>'
        )
    return "\n".join([*out, "</xbrl>"]).encode()


def read(*facts):
    return {(x["label"], x["scope"]): x for x in customers.parse(filing(*facts), "2025-12-31")}


def test_parse_reads_shares_of_revenue_with_earlier_years_and_receivables():
    apple = {WHO: "co:AppleMember"}
    out = read(
        (PCT, 0.91, {**SALES, **apple}, 2025),
        (PCT, 0.89, {**SALES, **apple}, 2024),
        (PCT, 0.83, {**SALES, **apple}, 2023),
        (PCT, 0.7, {**OWED, **apple}, 2025),
        (PCT, 22, {**SALES, WHO: "co:CustomerOneMember"}, 2025),  # tagged as 22, not 0.22
        (PCT, 0.3, {**SALES, WHO: "co:GoneMember"}, 2024),  # a customer of an earlier year only
        (PCT, 0.12, {**OWED, WHO: "co:SlowPayerMember"}, 2025),
    )
    a = out["Apple", None]
    assert (a["share"], a["prior"], a["receivables"]) == (0.91, [0.89, 0.83], 0.7)
    assert out["Customer One", None]["share"] == 0.22
    assert out["Slow Payer", None]["share"] is None and out["Slow Payer", None]["receivables"] == 0.12
    assert len(out) == 3


def test_parse_works_out_the_share_from_amounts():
    out = read(
        ("Revenues", 1000, {}, 2025),
        ("Revenues", 800, {}, 2024),
        ("Revenues", 250, {WHO: "co:BoeingMember"}, 2025),
        ("Revenues", 80, {WHO: "co:BoeingMember"}, 2024),
        ("Revenues", 90, {WHO: "co:BoeingMember", "us-gaap:StatementBusinessSegmentsAxis": "co:JetsMember"}, 2025),
    )
    assert out["Boeing", None]["share"] == 0.25 and out["Boeing", None]["prior"] == [0.1, None]
    assert len(out) == 1


def test_parse_keeps_a_share_of_one_segment_apart():
    seg = {"us-gaap:StatementBusinessSegmentsAxis": "co:DefenseSegmentMember"}
    out = read(
        (PCT, 0.91, {**SALES, **seg, WHO: "co:NavyMember"}, 2025),
        (PCT, 0.6, {**SALES, **seg, WHO: "co:ArmyMember"}, 2025),
        (PCT, 0.2, {**SALES, WHO: "co:ArmyMember"}, 2025),
    )
    assert out["Navy", "Defense"]["share"] == 0.91
    assert out["Army", None]["share"] == 0.2 and ("Army", "Defense") not in out  # the whole company's says it


def test_parse_leaves_out_what_is_not_a_customers_share():
    supplier = {"us-gaap:ConcentrationRiskByTypeAxis": "us-gaap:SupplierConcentrationRiskMember"}
    costs = {**CUSTOMER, "us-gaap:ConcentrationRiskByBenchmarkAxis": "us-gaap:CostOfGoodsTotalMember"}
    out = read(
        (PCT, 0.4, {**supplier, WHO: "co:VendorMember"}, 2025),
        (PCT, 0.4, {**costs, WHO: "co:MillMember"}, 2025),
        (PCT, 0.1, SALES, 2025),  # "customers above 10%": a threshold, not a customer
        (PCT, 0.1, {**SALES, WHO: "co:AnyMember", "srt:RangeAxis": "srt:MinimumMember"}, 2025),
        (PCT, 0.6, {**SALES, "srt:StatementGeographicalAxis": "country:US"}, 2025),
        ("ConcentrationRiskThresholdPercentage", 0.1, {**SALES, WHO: "co:AnyMember"}, 2025),
    )
    assert out == {}


def test_parse_accepts_a_customer_named_on_another_axis():
    out = read((PCT, 0.54, {**SALES, "srt:CounterpartyNameAxis": "co:GlencoreMember"}, 2025))
    assert out["Glencore", None]["share"] == 0.54


@pytest.mark.parametrize(
    ("label", "kind"),
    [
        ("Customer One", "unnamed"),
        ("Customer ONE", "unnamed"),
        ("Customer1", "unnamed"),
        ("Major Customer A", "unnamed"),
        ("Second Largest Customer", "unnamed"),
        ("Distributor2", "unnamed"),
        ("Cloud Provider A", "unnamed"),
        ("Commercial Payer Two", "unnamed"),
        ("Ten Largest Customers", "group"),
        ("Top Five Customers", "group"),
        ("No Single Customer", "not_customer"),
        ("Other Customers", "not_customer"),
        ("Apple", None),
        ("Florida Blue", None),
        ("Residential", None),
    ],
)
def test_classify(label, kind):
    assert customers.classify(label) == kind


def test_norm_reduces_a_name_to_what_identifies_it():
    same = ["The Coca-Cola Company", "Coca Cola Co", "CocaColaCompany"]
    assert {customers.norm(x) for x in same} == {"cocacola"}
    assert customers.norm("Affiliates of McKesson Corporation") == customers.norm("MCKESSON CORP")
    assert customers.norm("Eni S.p.A.") == "eni"


NAMES = customers.Names.parse(
    {
        "customers": [
            {"name": "Apple", "ticker": "AAPL", "as": ["Apple Computer"]},
            {"name": "U.S. government", "kind": "government", "as": ["US Government"]},
            {"name": "Glencore"},
        ],
        "not_customers": ["Residential"],
        "sellers": {
            "CHIP": {"customers": {"XMember": {"name": "Apple", "ticker": "AAPL"}, "AppleMember": None}},
            "OLD": {"period": "2024-12-31", "customers": {"CustomerAMember": {"name": "Apple", "ticker": "AAPL"}}},
        },
        "whole_company": ["OLD"],
    }
)


def test_names_refuses_a_name_that_means_two_things():
    with pytest.raises(ValueError, match="listed for"):
        customers.Names.parse({"customers": [{"name": "A", "as": ["X"]}, {"name": "B", "as": ["X"]}]})
    with pytest.raises(ValueError, match="listed twice"):
        customers.Names.parse({"customers": [{"name": "A"}], "not_customers": ["A"]})


def item(member, share, scope=None, receivables=None):
    from vce.segments import label

    return {"member": member, "label": label(member), "scope": scope, "share": share, "prior": [None, None],
            "receivables": receivables}  # fmt: skip


@pytest.fixture
def con():
    con = db.connect(":memory:")
    leaf = lambda i, cos: {"id": i, "name": i.upper(), "companies": cos}  # noqa: E731
    doc = {
        "id": "t",
        "name": "T",
        "links": [
            {
                "id": "top",
                "name": "Top",
                "children": [
                    leaf("chips", [{"ticker": "CIRR", "name": "Cirrus"}, {"ticker": "CHIP", "name": "Chip Inc"}]),
                    leaf("phones", [{"ticker": "AAPL", "name": "Apple Inc.", "share": 0.7}]),
                    leaf("apps", [{"ticker": "AAPL", "name": "Apple Inc.", "share": 0.3}]),
                ],
            }
        ],
    }
    chains.store(con, chains.parse(doc, min_companies=0))
    filed = {
        "CIRR": [item("c:AppleMember", 0.91), item("c:AppleComputerMember", 0.5), item("c:MysteryLlcMember", 0.2),
                 item("c:ResidentialMember", 0.1), item("c:GlencoreMember", 0.3)],
        "CHIP": [item("x:AppleMember", 0.4), item("x:XMember", 0.6, "Audio"), item("x:CustomerOneMember", 0.22)],
    }  # fmt: skip
    for t, items in filed.items():
        value = {"form": "10-K", "period": "2025-12-31", "filed": "2026-02-01", "url": "u", "items": items}
        con.execute("INSERT INTO attribute VALUES ('company', ?, 'customers', ?)", (t, json.dumps(value)))
    con.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company', 'CIRR', 'revenue', '2025-12-31', 2000, 'USD', 'sec')"
    )
    customers.resolve(con, NAMES)
    return con


def test_resolve_matches_names_and_keeps_unknown_ones_out_of_sight(con):
    rows = {(r["seller"], r["member"]): dict(r) for r in con.execute("SELECT * FROM customer_link")}
    apple = rows["CIRR", "c:AppleMember"]
    assert (apple["kind"], apple["buyer"], apple["share"]) == ("named", "AAPL", 0.91)
    assert ("CIRR", "c:AppleComputerMember") not in rows  # the same customer again: the larger figure, not the sum
    assert ("CIRR", "c:ResidentialMember") not in rows and ("CHIP", "x:AppleMember") not in rows
    assert rows["CIRR", "c:GlencoreMember"]["buyer"] is None  # named, but not a company here
    assert rows["CHIP", "x:XMember"]["buyer"] == "AAPL"  # this seller's own entry
    assert [r["seller"] for r in customers.unreviewed(con)] == ["CIRR"]
    assert customers.resolve(con, NAMES) == {"named": 3, "unnamed": 1, "unreviewed": 1}


def test_a_name_read_in_one_report_does_not_carry_over_to_the_next(con):
    who = lambda period: customers.identify(  # noqa: E731
        "OLD", period, item("o:CustomerAMember", 0.3), NAMES, {}, {"AAPL": "Apple Inc."}
    )
    assert who("2024-12-31") == ("named", "Apple", "AAPL")
    assert who("2025-12-31") == ("unnamed", "Customer A", None)


def test_a_segment_tag_is_dropped_for_filers_whose_share_is_of_all_revenue(con):
    con.execute("INSERT INTO company (ticker, name) VALUES ('OLD', 'Old Co')")
    value = {"form": "10-K", "period": "2024-12-31", "filed": "2025-02-01", "url": "u",
             "items": [item("o:CustomerAMember", 0.3, "Chips")]}  # fmt: skip
    con.execute("INSERT INTO attribute VALUES ('company', 'OLD', 'customers', ?)", (json.dumps(value),))
    customers.resolve(con, NAMES)
    row = con.execute("SELECT * FROM customer_link WHERE seller = 'OLD'").fetchone()
    assert (row["scope"], row["buyer"], row["in_text"]) == ("", "AAPL", 1)


def test_the_bundled_names_are_consistent():
    names = customers.Names.load()
    assert names.known[customers.norm("Wal Mart Stores Inc")][1] == "WMT"
    two = customers.identify("NVDA", "2026-01-25", item("n:CustomerTwoMember", 0.14), names, {}, {})
    assert two == ("unnamed", "Customer Two", None)  # not the group "Two Customer"
    assert names.by_seller["SYM"][1]["CustomerAMember"][1] == "WMT"


def test_company_view_shows_both_sides(con):
    c = queries.company_view(con, "CIRR")["customers"]
    assert c["top"] == 0.91 and [x["name"] for x in c["customers"]] == ["Apple", "Glencore"]
    a = queries.company_view(con, "AAPL")["customers"]
    assert a["filing"] is None and a["top"] is None
    assert [(s["seller"], s["sales_usd"]) for s in a["suppliers"]] == [("CIRR", 1820), ("CHIP", None)]
    chip = queries.company_view(con, "CHIP")["customers"]
    assert chip["top"] == 0.22  # Apple's 60% is of one segment only


def test_chain_model_draws_links_between_main_segments(con):
    c = queries.chain_model(con, "t")["customers"]
    assert [(x["seller"], x["from"], x["buyer"], x["to"], x["share"], x["scope"]) for x in c["links"]] == [
        ("CIRR", "chips", "AAPL", "phones", 0.91, ""),
        ("CHIP", "chips", "AAPL", "phones", 0.6, "Audio"),
    ]
    assert [(x["seller"], x["name"], x["kind"]) for x in c["others"]] == [
        ("CIRR", "Glencore", "named"),
        ("CHIP", "Customer One", "unnamed"),
    ]


def test_reloading_a_chain_keeps_what_was_filed(con):
    n = con.execute("SELECT COUNT(*) FROM customer_link").fetchone()[0]
    chains.store(con, chains.parse({"id": "u", "name": "U", "links": [{"id": "z", "name": "Z"}]}, min_companies=0))
    assert con.execute("SELECT COUNT(*) FROM customer_link").fetchone()[0] == n
