"""Revenue by place: reading it from XBRL (geography.py), and storing and serving it (exposure.py)."""

from datetime import date

import pytest
from conftest import DATA
from fastapi.testclient import TestClient
from test_customers import filing

from vce import exposure, geography, ingest, queries, refresh, shock, snapshot
from vce.api import create_app
from vce.geography import Item, atlas, place_of

GEO, SEG = "srt:StatementGeographicalAxis", "us-gaap:StatementBusinessSegmentsAxis"
REV = "Revenues"


def countries(*codes):
    return atlas().expand(codes)


def places(member, home="US"):
    p = place_of(member, home)
    return p and p.countries


@pytest.mark.parametrize(
    ("member", "inside", "outside"),
    [
        ("country:CN", ["CN"], []),
        ("srt:EuropeMember", ["europe"], []),
        ("co:RestOfAsiaMember", ["asia"], []),
        ("co:USAndCanadaMember", ["US", "CA"], []),
        ("us-gaap:NonUsMember", ["world"], ["US"]),
        ("co:InternationalMember", ["world"], ["US"]),
        ("co:EuropeMiddleEastAndAfricaExcludingGermanyMember", ["emea"], ["DE"]),
        ("co:ChinaIncludingHongKongMember", ["CN", "HK"], []),
        ("co:EuropeAndOtherMember", ["world"], []),  # can be anywhere
        ("stpr:TX", ["US"], []),
    ],
)
def test_a_members_name_becomes_countries(member, inside, outside):
    assert places(member) == countries(*inside) - countries(*outside)


def test_names_that_are_not_places_are_not_guessed():
    assert place_of("co:TravelRetailMember") is None
    assert place_of("co:DataCenterMember") is None


def test_domestic_and_international_follow_the_home_country():
    assert places("co:DomesticMember", "JP") == {"JP"}
    assert "US" in places("co:InternationalMember", "JP") and "JP" not in places("co:InternationalMember", "JP")


def shares(by, total, home="US"):
    items = [Item(m, place_of(m, home), v, geography.label_of(m, place_of(m, home))) for m, v in by.items()]
    got = geography.split(items, total, home)
    return got and {x.label: round(x.value, 3) for x in got[0]}


def test_split_counts_nothing_twice():
    table = {
        "country:US": 40,
        "us-gaap:NonUsMember": 60,
        "srt:EuropeMember": 25,
        "country:DE": 10,
        "srt:AsiaMember": 30,
    }
    got = shares(table, 100)
    assert got == {"United States": 0.4, "Germany": 0.1, "Rest of Europe": 0.15, "Asia": 0.3, "Other countries": 0.05}


def test_split_finds_out_whether_asia_includes_china():
    inside = {"country:US": 50, "srt:EuropeMember": 20, "srt:AsiaMember": 30, "country:CN": 10}
    beside = {"country:US": 50, "srt:EuropeMember": 20, "srt:AsiaMember": 20, "country:CN": 10}
    assert shares(inside, 100)["Rest of Asia"] == 0.2
    assert shares(beside, 100)["Asia"] == 0.2


def test_split_leaves_open_what_the_table_does_not_explain_and_rejects_nonsense():
    assert shares({"country:US": 60, "country:CN": 25}, 100)["Not broken down"] == 0.15
    assert shares({"srt:EuropeMember": 30}, 100) is None
    assert shares({"country:US": 900}, 100) is None


def test_what_is_left_inside_a_region_is_kept_when_another_part_can_be_anywhere_in_it():
    table = {"country:US": 55, "co:InternationalOperationsMember": 45, "co:EmergingMarketsMember": 10, "country:CN": 5}
    assert sum(shares(table, 100).values()) == pytest.approx(1, abs=0.002)


def test_within_gives_a_range_unless_the_region_is_broken_out():
    views = atlas().views

    def of(by, view):
        return geography.within([(place_of(m), v) for m, v in by.items()], views[view])

    asia = {"country:US": 0.7, "srt:AsiaPacificMember": 0.3}
    assert of(asia, "china") == (0, 0.3, False)
    assert of(asia, "asia") == (0.3, 0.3, True)
    named = {"country:US": 0.6, "country:CN": 0.1, "co:OtherCountriesMember": 0.3}
    low, _, known = of(named, "china")
    assert (low, known) == (0.1, True)  # Hong Kong may be in the rest, but China is given
    assert of({"country:US": 1.0}, "china") == (0, 0, True)


def table(year, us, china, other):
    return [
        (REV, us + china + other, {}, year),
        (REV, us, {GEO: "country:US"}, year),
        (REV, china, {GEO: "country:CN"}, year),
        (REV, other, {GEO: "co:OtherCountriesMember"}, year),
    ]


def test_read_gives_the_years_that_have_the_same_table():
    got = geography.read(filing(*table(2025, 50, 20, 30), *table(2024, 60, 10, 30)), "2025-12-31")
    assert got["basis"] == "table"
    assert [y["period"] for y in got["years"]] == ["2025-12-31", "2024-12-31"]
    assert {i["label"]: i["share"] for i in got["years"][0]["items"]} == {
        "United States": 0.5,
        "China": 0.2,
        "Other countries": 0.3,
    }


def test_read_adds_up_segments_by_place_and_keeps_each_segments_own():
    facts = [(REV, 100, {}, 2025), (REV, 60, {SEG: "co:ChipsMember"}, 2025), (REV, 40, {SEG: "co:ToolsMember"}, 2025)]
    for seg, by in {"co:ChipsMember": (20, 40), "co:ToolsMember": (30, 10)}.items():
        facts += [(REV, v, {SEG: seg, GEO: c}, 2025) for c, v in zip(("country:US", "country:CN"), by, strict=True)]
    got = geography.read(filing(*facts), "2025-12-31")
    assert got["basis"] == "crossed"
    assert {i["label"]: i["share"] for i in got["years"][0]["items"]} == {"United States": 0.5, "China": 0.5}
    assert got["parts"]["co:ChipsMember"][0] == {
        "label": "China",
        "share": pytest.approx(2 / 3, abs=1e-4),
        "in": ["CN"],
    }


def test_read_takes_out_sales_between_regions():
    facts = [
        *table(2025, 60, 50, 0)[1:3],
        (REV, 100, {}, 2025),
        (REV, -10, {GEO: "us-gaap:GeographyEliminationsMember"}, 2025),
    ]
    items = geography.read(filing(*facts), "2025-12-31")["years"][0]["items"]
    assert {i["label"]: i["share"] for i in items} == {
        "United States": pytest.approx(60 / 110, abs=1e-4),
        "China": pytest.approx(50 / 110, abs=1e-4),
    }


def test_a_single_foreign_percentage_is_not_a_breakdown():
    concept, kind = (
        "ConcentrationRiskPercentage1",
        {"us-gaap:ConcentrationRiskByBenchmarkAxis": "us-gaap:SalesRevenueNetMember"},
    )
    assert (
        geography.read(
            filing((REV, 100, {}, 2025), (concept, 0.9, {**kind, GEO: "srt:EuropeMember"}, 2025)), "2025-12-31"
        )
        is None
    )
    us = geography.read(filing((REV, 100, {}, 2025), (concept, 0.9, {**kind, GEO: "country:US"}, 2025)), "2025-12-31")
    assert us["basis"] == "percent" and us["years"][0]["items"][0]["share"] == 0.9


def test_read_takes_the_reports_word_that_all_sales_are_at_home():
    def xml(text):
        return filing((REV, 100, {}, 2025)).replace(
            b"</xbrl>", f'<us-gaap:SegmentTextBlock contextRef="c0">{text}</us-gaap:SegmentTextBlock></xbrl>'.encode()
        )

    got = geography.read(
        xml("We have one segment. All of our revenue is generated in the United States."), "2025-12-31"
    )
    assert got["basis"] == "stated" and got["quote"].startswith("All of our revenue")
    assert (
        geography.read(
            xml("Substantially all revenue except licensing is generated in the United States."), "2025-12-31"
        )
        is None
    )


# ---- stored, rolled up and served

CHIPS, TOOLS = "co:ChipsMember", "co:ToolsMember"


def store(con, ticker, years, **x):
    geo = {
        "form": "10-K",
        "period": years[0]["period"] if years else "2025-12-31",
        "filed": "2026-02-01",
        "url": "u",
        "basis": "table" if years else None,
    }
    ingest.set_attribute(con, ticker, exposure.KEY, {**geo, "years": years, **x})


def year(period, **by):
    codes = {"us": ["US"], "china": ["CN"], "asia": ["asia_pacific"], "rest": ["world"]}
    return {
        "period": period,
        "explained": 1.0,
        "items": [{"label": k, "share": v, "in": codes[k]} for k, v in by.items()],
    }


def first_two(con):
    """Two companies of the AI chain, with revenue."""
    q = "SELECT DISTINCT m.ticker FROM membership m JOIN link l ON l.id = m.link_id WHERE l.chain_id = 'ai' ORDER BY 1 LIMIT 2"
    both = [r[0] for r in con.execute(q)]
    con.executemany(
        "INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company', ?, 'revenue', '2025-12-31', 1000, 'USD', 'sec')",
        [(t,) for t in both],
    )
    return both


def test_metrics_hold_known_shares_only(con):
    a, b = first_two(con)
    store(con, a, [year("2025-12-31", us=0.6, china=0.4), year("2024-12-31", us=0.7, china=0.3)])
    store(con, b, [year("2025-12-31", us=0.6, asia=0.4)])
    assert exposure.derive(con) == 2
    got = {
        (r[0], r[1], r[2]): r[3]
        for r in con.execute(
            "SELECT entity_id, metric_key, period_end, value FROM observation WHERE source = ?", (exposure.SOURCE,)
        )
    }
    assert got[a, "geo_china", "2025-12-31"] == 0.4 and got[a, "geo_china", "2024-12-31"] == 0.3
    assert got[b, "geo_asia", "2025-12-31"] == 0.4
    assert (b, "geo_china", "2025-12-31") not in got  # somewhere between 0 and 40%
    store(con, a, [])
    assert exposure.derive(con) == 1  # what no longer holds is gone


def test_company_page_and_chain(con):
    a, b = first_two(con)
    store(con, a, [year("2025-12-31", us=0.6, china=0.3, rest=0.1)])
    store(con, b, [])
    g = queries.company_view(con, a)["geography"]
    assert [i["area"] for i in g["years"][0]["items"]] == ["us", "china", "open"]
    order = [v["id"] for v in g["views"]]
    assert g["years"][0]["views"][order.index("china")] == 0.3
    assert g["years"][0]["views"][order.index("japan")] == [0, 0.1]
    assert exposure.of_company(con, b)["years"] == []
    out = exposure.of_chain(con, "ai")
    rows = {c["ticker"]: c for c in out["companies"]}
    assert out["read"] == 2
    assert rows[a]["views"] == g["years"][0]["views"] and "views" not in rows[b]


def test_a_placement_uses_its_own_segments_split():
    geo = {"parts": {CHIPS: year("", us=0.2, china=0.8)["items"], TOOLS: year("", us=1.0)["items"]}}
    reported = {"items": [{"member": CHIPS, "value": 75}, {"member": TOOLS, "value": 25}]}
    china = list(atlas().views).index("china")
    assert exposure._of_segments(geo, [CHIPS], reported)[china] == 0.8
    assert exposure._of_segments(geo, [CHIPS, TOOLS], reported)[china] == 0.6
    assert exposure._of_segments(geo, [CHIPS, "co:OtherMember"], reported) is None


class Client:
    def submissions(self, cik):
        return {
            "filings": {
                "recent": {
                    "form": ["10-K"], "accessionNumber": ["0-1"], "primaryDocument": ["a.htm"], "reportDate": ["2025-12-31"], "filingDate": ["2026-02-01"],
                }
            }
        }  # fmt: skip


def test_fetch_stores_and_keeps_going_after_a_bad_report(con, monkeypatch):
    a, b = first_two(con)
    monkeypatch.setattr(ingest, "find_cik", lambda con, client, t: {a: 1, b: 2}[t])
    monkeypatch.setattr(
        exposure.filings,
        "read_instance",
        lambda client, cik, f: filing(*table(2025, 50, 20, 30)) if cik == 1 else b"<broken",
    )
    failed = exposure.fetch(con, Client(), [a, b], progress=lambda s: None, predecessors={})
    assert list(failed) == [b]
    assert exposure.load(con)[a]["basis"] == "table"
    assert (
        con.execute("SELECT value FROM observation WHERE entity_id=? AND metric_key='geo_china'", (a,)).fetchone()[0]
        == 0.2
    )


def test_refresh_fills_in_what_an_older_database_lacks_and_gives_up_on_bad_reports(con, monkeypatch):
    a, b = first_two(con)
    con.executemany(
        "INSERT OR REPLACE INTO observation (entity_type, entity_id, metric_key, period_end, value, source) "
        "VALUES ('company', ?, 'revenue', '2025-12-31', 1, 'sec')",
        [(a,), (b,)],
    )
    asked = []

    def read(client, cik, f):
        asked.append(cik)
        return filing(*table(2025, 50, 20, 30)) if cik == 1 else b"<broken"

    monkeypatch.setattr(ingest, "find_cik", lambda con, client, t: {a: 1, b: 2}[t])
    monkeypatch.setattr(ingest, "load_predecessors", dict)
    monkeypatch.setattr(exposure.filings, "read_instance", read)
    job = refresh.Job(con, "2026-12-27T12:00:00+00:00", date(2026, 12, 27), client=Client(), progress=lambda s: None)
    assert exposure.missing(con) == sorted([a, b])  # not the companies with sample values only
    assert refresh._regions(job) == f"Annual reports of 1 company read; 1 could not be read ({b})."
    for _ in range(exposure.TRIES - 1):
        assert exposure.missing(con) == [b]
        refresh._regions(job)
    with pytest.raises(refresh.Skip):
        refresh._regions(job)
    assert sorted(asked) == [1] + [2] * exposure.TRIES


# ---- shocks in one region


def test_shock_events_about_a_region_are_checked():
    hit = {"at": "x", "kind": "demand", "per": 1, "why": "w", "region": "china"}
    e = {
        "id": "e",
        "name": "E",
        "group": "G",
        "unit": "pct",
        "default": 0,
        "min": -1,
        "max": 0,
        "step": 0.1,
        "text": "",
        "hits": {"m": [hit]},
    }
    assert shock.parse({"events": [e]}).events[0]["hits"]["m"][0]["region"] == "china"
    for bad in ({"region": "mars"}, {"kind": "cost"}, {"by": "us"}):
        with pytest.raises(shock.ShockError):
            shock.parse({"events": [{**e, "hits": {"m": [{**hit, **bad}]}}]})
    with pytest.raises(shock.ShockError):
        shock.parse({"events": [{**e, "pick": "mars"}]})
    real = {x["id"]: x for x in shock.load(DATA / "shocks.yaml").events}
    assert real["region"]["pick"] == "china" and all(h["region"] == "china" for h in real["export-ban"]["hits"]["ai"])


def test_api_and_snapshot_have_it(con, tmp_path):
    c = TestClient(create_app(con, web_dist=tmp_path))
    got = c.get("/api/chains/ai/geography").json()
    assert got["id"] == "ai" and [v["id"] for v in got["views"]] == list(atlas().views)
    assert c.get("/api/chains/nope/geography").status_code == 404
    assert {"geographies", "watch_links"} <= {k for keys, _ in snapshot.SPLIT.values() for k in keys}
