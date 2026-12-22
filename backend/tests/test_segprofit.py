"""Profit by reported segment: reading filings, the margins placements get from it, and who uses them."""

from datetime import date

import pytest
from conftest import DATA
from test_profit import doc, put

from vce import chains, db, profit, queries, screen, segprofit, shock

SEG = "us-gaap:StatementBusinessSegmentsAxis"
OPS = ("srt:ConsolidationItemsAxis", "us-gaap:OperatingSegmentsMember")
FY = ("2025-01-01", "2025-12-31")
OI, REV, GROSS = "OperatingIncomeLoss", "Revenues", "GrossProfit"


def instance(*facts):
    """An XBRL instance from (concept, (start, end), value, segment or None, *other dimensions)."""
    cx, vals = [], []
    for n, (concept, (start, end), value, seg, *dims) in enumerate(facts):
        dims = [*([(SEG, seg)] if seg else []), *dims]
        inner = "".join(f'<xbrldi:explicitMember dimension="{a}">{m}</xbrldi:explicitMember>' for a, m in dims)
        cx.append(
            f'<xbrli:context id="c{n}"><xbrli:entity><xbrli:segment>{inner}</xbrli:segment></xbrli:entity><xbrli:period>'
            f"<xbrli:startDate>{start}</xbrli:startDate><xbrli:endDate>{end}</xbrli:endDate></xbrli:period></xbrli:context>"
        )
        vals.append(f'<g:{concept} contextRef="c{n}" unitRef="usd">{value}</g:{concept}>')
    return (
        '<xbrl xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:xbrldi="http://xbrl.org/2006/xbrldi" '
        f'xmlns:g="http://fasb.org/us-gaap/2025">{"".join(cx)}{"".join(vals)}</xbrl>'
    ).encode()


def both(period, seg, revenue, earned, concept=OI, *dims):
    return [(REV, period, revenue, seg, *dims), (concept, period, earned, seg, *dims)]


def filing(end, form="10-K"):
    return {"form": form, "period": end, "url": f"u/{end}"}


def picked(*facts, end="2025-12-31"):
    got = segprofit.pick(segprofit.read(instance(*facts))[0], date.fromisoformat(end))
    return got and (got["measure"], got["items"])


@pytest.mark.parametrize(
    ("concept", "kind"),
    [
        ("OperatingIncomeLoss", "operating"),
        ("ProfitLossFromOperatingActivities", "operating"),
        ("EarningsBeforeInterestAndTax", "operating"),
        ("IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest", "pretax"),
        ("SegmentAdjustedEBITDA", "ebitda"),
        ("AdjustedEarningsBeforeInterestTaxDepreciationAndAmortization", "ebitda"),
        ("GrossProfit", "gross"),
        ("NetIncomeLoss", "net"),
        ("IncomeLossIncludingPortionAttributableToNoncontrollingInterest", "net"),
        # not a segment's profit
        ("DepreciationDepletionAndAmortization", None),
        ("OtherOperatingIncomeExpenseNet", None),
        ("IncomeTaxExpenseBenefit", None),
        ("NetIncomeLossAttributableToNoncontrollingInterest", None),
        ("SpecialItemChargeBenefitBeforeTaxLitigation", None),
        ("OperatingProfitMargin", None),
        ("GoodwillImpairmentLoss", None),
    ],
)
def test_measure_of(concept, kind):
    assert segprofit.measure_of(concept) == kind


def test_segments_keep_their_key_when_the_tag_changes():
    key = segprofit.key_of
    assert key("amzn:AmazonWebServicesSegmentMember") == key("x:AmazonWebServicesMember") == "amazonwebservices"


def test_the_measure_nearest_to_operating_income_that_covers_the_company_wins():
    cloud, shop = both(FY, "co:CloudMember", 200, 80), both(FY, "co:ShopMember", 800, 40)
    gross = [(GROSS, FY, 120, "co:CloudMember"), (GROSS, FY, 300, "co:ShopMember")]
    total = (REV, FY, 1000, None)
    assert picked(total, *cloud, *shop, *gross) == ("operating", {"cloud": (200, 80), "shop": (800, 40)})
    # operating income of one segment only: gross profit covers both
    assert picked(total, *cloud, *shop[:1], *gross) == ("gross", {"cloud": (200, 120), "shop": (800, 300)})
    assert picked(total, *cloud) is None


def test_operating_segments_halves_and_subtotals():
    home, away = (("srt:StatementGeographicalAxis", m) for m in ("country:US", "us-gaap:NonUsMember"))
    got = picked(
        (REV, FY, 1000, None),
        *both(FY, "co:UpMember", 100, 20, OI, OPS, home),
        *both(FY, "co:UpMember", 200, 50, OI, OPS, away),
        *both(FY, "co:DownMember", 300, 10, OI, OPS, home),
        *both(FY, "co:DownMember", 400, 5, OI, OPS, away),
    )
    assert got == ("operating", {"up": (300, 70), "down": (700, 15)})
    got = picked(
        (REV, FY, 1000, None),
        *both(FY, "co:AMember", 300, 30),
        *both(FY, "co:BMember", 200, 40),
        *both(FY, "co:ABMember", 500, 70),  # the sum of the two
        *both(FY, "co:CMember", 500, 10),
        *both(FY, "us-gaap:ReportableSegmentsMember", 1000, 80),
    )
    assert set(got[1]) == {"a", "b", "c"}


def two(period, cloud, shop):
    return [
        (REV, period, cloud[0] + shop[0], None),
        *both(period, "co:CloudMember", *cloud),
        *both(period, "co:ShopMember", *shop),
    ]


def test_build_years_and_last_twelve_months():
    y24, y23, y22 = ((f"{y}-01-01", f"{y}-12-31") for y in (2024, 2023, 2022))
    new = instance(*two(FY, (200, 80), (800, 40)), *two(y24, (100, 30), (700, 35)))
    old = instance(*two(y24, (1, 1), (1, 1)), *two(y23, (50, 5), (600, 30)), *two(y22, (20, -5), (500, 20)))
    half, before = ("2026-01-01", "2026-06-30"), ("2025-01-01", "2025-06-30")
    q = instance(*two(half, (150, 70), (400, 20)), *two(before, (90, 35), (380, 18)))
    got = segprofit.build([(filing("2025-12-31"), new), (filing("2023-12-31"), old)], (filing("2026-06-30", "10-Q"), q))
    assert [(p["kind"], p["period"][:4]) for p in got] == [("ltm", "2026")] + [
        ("fy", str(y)) for y in (2025, 2024, 2023, 2022)
    ]
    cloud = {p["period"][:4]: next((i["revenue"], i["profit"]) for i in p["items"] if i["key"] == "cloud") for p in got}
    assert cloud["2026"] == (200 + 150 - 90, 80 + 70 - 35)
    assert cloud["2024"] == (100, 30)  # the newer filing wins
    assert got[0]["total"] == 1000 + 550 - 470 and got[0]["url"] == "u/2026-06-30"
    # a 10-Q with other segments gives no twelve months rather than wrong ones
    other = instance(*two(half, (150, 70), (400, 20)))
    assert segprofit.build([(filing("2025-12-31"), new)], (filing("2026-06-30", "10-Q"), other))[0]["kind"] == "fy"


# ---- margins of placements


def period(end, kind="fy", **segs):
    items = [{"key": k, "label": k.title(), "revenue": r, "profit": p} for k, (r, p) in segs.items()]
    total = sum(i["revenue"] for i in items)
    return {"period": end, "kind": kind, "form": "10-K", "url": "u", "measure": "operating", "concept": OI, "total": total,
            "items": items}  # fmt: skip


@pytest.fixture
def con():
    c = db.connect(":memory:")
    d = doc("m", ("cloud", [("A", 0.2), ("PURE", 1)]), ("ads", [("A", 0.1)]), ("shop", [("A", 0.6)]))
    cloud, ads, _ = (x["companies"][0] for x in d["links"][0]["children"])
    cloud["profit"], ads["profit"] = ["co:CloudMember"], ["co:ShopSegmentMember"]
    chains.store(c, chains.parse(d))
    # company margin 10%: its segments earn 12% of revenue before 2% of head office costs
    put(c, "A", "2024-12-31", 1000, 0.1)
    put(c, "A", "2025-12-31", 1000, 0.1)
    put(c, "PURE", "2025-12-31", 100, 0.5)
    segprofit.store(c, "A", [period("2025-12-31", cloud=(200, 80), shop=(800, 40))])
    yield c
    c.close()


def margins(con):
    return segprofit.Margins(con, queries.ChainIndex(con, "m"))


def test_a_segment_has_its_filed_margin_less_its_part_of_unallocated_costs(con):
    m = margins(con)
    assert m.margin("cloud", "A", 0.1, "2025-12-31") == pytest.approx(80 / 200 - 0.02)
    assert m.margin("ads", "A", 0.1, "2025-12-31") == pytest.approx(40 / 800 - 0.02)
    # together they are the company's own profit
    assert 200 * m.margin("cloud", "A", 0.1, "2025-12-31") + 800 * m.margin(
        "ads", "A", 0.1, "2025-12-31"
    ) == pytest.approx(100)
    assert m.margin("shop", "A", 0.1, "2025-12-31") == 0.1  # nothing named: company-wide
    assert {k: v["source"] for k, v in m.info.items()} == {
        ("cloud", "A"): "wider", ("ads", "A"): "wider", ("shop", "A"): "company", ("cloud", "PURE"): "whole",
    }  # fmt: skip
    # a year no filing gives keeps the distance to the company
    assert m.margin("cloud", "A", 0.05, "2020-12-31") == pytest.approx(0.05 + 0.28)


def test_reported_when_the_revenue_share_is_from_the_same_segments(con):
    import json

    con.execute("UPDATE membership SET members = profit, profit = NULL WHERE link_id = 'cloud' AND ticker = 'A'")
    rep = {"form": "10-K", "period": "2025-12-31", "url": "u", "total": 1000,
           "items": [{"axis": SEG, "member": "co:CloudMember", "label": "Cloud", "value": 200}]}  # fmt: skip
    con.execute("INSERT INTO attribute VALUES ('company','A','reported_revenue',?)", (json.dumps(rep),))
    assert margins(con).info["cloud", "A"]["source"] == "reported"
    con.execute("UPDATE membership SET profit = '[]' WHERE link_id = 'cloud' AND ticker = 'A'")  # opted out
    assert margins(con).info["cloud", "A"]["source"] == "company"


def test_a_segment_much_smaller_than_the_placement_does_not_speak_for_it(con):
    segprofit.store(con, "A", [period("2025-12-31", cloud=(50, 40), shop=(950, 40))])
    assert margins(con).info["cloud", "A"]["source"] == "company"


def test_profit_pool_uses_and_labels_them(con):
    st = profit.pools(con, "m")["stages"]
    a = next(c for c in st["cloud"]["top"] if c["ticker"] == "A")
    assert a["profit"][-1] == pytest.approx(200 * 0.38) and a["margin"] == pytest.approx(0.38)
    assert a["company_margin"] == 0.1 and a["source"] == "wider" and a["filed"][0]["segments"] == ["Cloud"]
    assert st["cloud"]["wider_usd"] == pytest.approx(76) and st["cloud"]["split_usd"] == 0
    top = st["m-top"]
    assert top["split_usd"] == pytest.approx(60) and top["wider_usd"] == pytest.approx(76 + 3)
    assert top["profit"][-1] == pytest.approx(sum(st[x]["profit"][-1] for x in ("cloud", "ads", "shop")))
    assert next(c for c in top["top"] if c["ticker"] == "A")["source"] == "mixed"


def test_market_value_splits_by_profit_within_the_whole(con):
    own = {"A": (0.1, "2025-12-31")}
    w = segprofit.worth(margins(con), own)["A"]
    assert w["ads"] / w["cloud"] == pytest.approx(0.1 * 0.03 / (0.2 * 0.38)) and "shop" not in w
    assert w["ads"] + w["cloud"] == pytest.approx(0.4)  # 0.6 is in the shop, by revenue
    assert segprofit.worth(margins(con), {"A": (0.01, "2025-12-31")}) == {}  # too thin to split by
    segprofit.store(con, "A", [period("2025-12-31", cloud=(200, -80), shop=(800, 200))])
    assert "cloud" not in segprofit.worth(margins(con), own)["A"]  # a loss: by revenue
    row = next(c for c in screen.table(con)["companies"] if c["ticker"] == "A")
    assert set(row["worth"]) == {"ads"}


def test_shock_and_company_page(con):
    got = shock.base(con, "m", shock.parse({}))
    a = next(c for c in got["companies"] if c["ticker"] == "A")
    assert a["margins"] == {"cloud": pytest.approx(0.38), "ads": pytest.approx(0.03)}
    assert got["nodes"]["ads"]["margin"] == pytest.approx(0.03)
    view = queries.company_view(con, "A")
    by = {p["link_id"]: p for p in view["placements"]}
    assert by["cloud"]["margin"] == pytest.approx(0.38) and by["cloud"]["margin_detail"]["filed_margin"] == 0.4
    assert view["segment_profit"][0]["period"] == "2025-12-31"


def test_chain_file_names():
    d = doc("m", ("a", [("A", 0.5)]))
    co = d["links"][0]["children"][0]["companies"][0]
    chains.parse({**d, "links": d["links"]})
    co["profit"] = ["Cloud"]
    with pytest.raises(chains.ChainError, match="profit must be"):
        chains.parse(d)
    co["profit"] = []
    chains.parse(d)


def test_the_chains_name_segments_only_for_companies_split_over_them():
    named = 0
    for ch in chains.load_dir(DATA / "chains"):
        for link in ch.links:
            for c in link["companies"]:
                if c.get("profit"):
                    named += 1
                    assert c.get("share", 1) < 1, (ch.id, link["id"], c["ticker"])
    assert named > 80
