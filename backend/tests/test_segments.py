from vce import chains, db, queries, segments

XML = b"""<?xml version="1.0"?>
<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:xbrli="http://www.xbrl.org/2003/instance"
      xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:us-gaap="http://fasb.org/us-gaap/2024">
  <xbrli:context id="fy"><xbrli:entity><xbrli:identifier scheme="x">1</xbrli:identifier></xbrli:entity>
    <xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period>
  </xbrli:context>
  <xbrli:context id="cloud"><xbrli:entity><xbrli:identifier scheme="x">1</xbrli:identifier>
    <xbrli:segment><xbrldi:explicitMember dimension="us-gaap:StatementBusinessSegmentsAxis">co:CloudMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
    <xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period>
  </xbrli:context>
  <xbrli:context id="devices"><xbrli:entity><xbrli:identifier scheme="x">1</xbrli:identifier>
    <xbrli:segment><xbrldi:explicitMember dimension="us-gaap:StatementBusinessSegmentsAxis">co:DevicesSegmentMember</xbrldi:explicitMember>
    <xbrldi:explicitMember dimension="srt:ConsolidationItemsAxis">us-gaap:OperatingSegmentsMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
    <xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period>
  </xbrli:context>
  <xbrli:context id="geo"><xbrli:entity><xbrli:identifier scheme="x">1</xbrli:identifier>
    <xbrli:segment><xbrldi:explicitMember dimension="srt:StatementGeographicalAxis">country:US</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
    <xbrli:period><xbrli:startDate>2025-01-01</xbrli:startDate><xbrli:endDate>2025-12-31</xbrli:endDate></xbrli:period>
  </xbrli:context>
  <xbrli:context id="prior"><xbrli:entity><xbrli:identifier scheme="x">1</xbrli:identifier>
    <xbrli:segment><xbrldi:explicitMember dimension="us-gaap:StatementBusinessSegmentsAxis">co:CloudMember</xbrldi:explicitMember></xbrli:segment></xbrli:entity>
    <xbrli:period><xbrli:startDate>2024-01-01</xbrli:startDate><xbrli:endDate>2024-12-31</xbrli:endDate></xbrli:period>
  </xbrli:context>
  <us-gaap:Revenues contextRef="fy" unitRef="usd">1000</us-gaap:Revenues>
  <us-gaap:Revenues contextRef="cloud" unitRef="usd">600</us-gaap:Revenues>
  <us-gaap:Revenues contextRef="devices" unitRef="usd">400</us-gaap:Revenues>
  <us-gaap:Revenues contextRef="geo" unitRef="usd">700</us-gaap:Revenues>
  <us-gaap:Revenues contextRef="prior" unitRef="usd">500</us-gaap:Revenues>
</xbrl>"""


def test_parse_keeps_fiscal_year_segment_items_only():
    out = segments.parse(XML, "2025-12-31")
    assert out["concept"] == "Revenues" and out["total"] == 1000
    assert [(i["member"], i["value"]) for i in out["items"]] == [
        ("co:CloudMember", 600),
        ("co:DevicesSegmentMember", 400),
    ]
    assert out["items"][1]["label"] == "Devices"


def test_latest_annual_skips_amendments_and_quarters():
    subs = {
        "filings": {
            "recent": {
                "form": ["10-Q", "10-K/A", "10-K"],
                "accessionNumber": ["a", "b", "c"],
                "primaryDocument": ["q.htm", "a.htm", "k.htm"],
                "reportDate": ["2026-03-31", "2025-12-31", "2025-12-31"],
                "filingDate": ["2026-05-01", "2026-04-01", "2026-02-15"],
            }
        }
    }
    assert segments.latest_annual(subs)["accession"] == "c"
    assert segments.latest_annual(subs, segments.PERIODIC)["filed"] == "2026-05-01"
    assert segments.instance_name(["k_htm.xml", "k_cal.xml"], "k.htm") == "k_htm.xml"


REP = {
    "form": "10-K",
    "period": "2025-12-31",
    "url": "u",
    "total": 1000,
    "items": [
        {"axis": "x", "member": "co:CloudMember", "label": "Cloud", "value": 600},
        {"axis": "y", "member": "co:CloudMember", "label": "Cloud", "value": 600},
        {"axis": "x", "member": "co:DevicesSegmentMember", "label": "Devices", "value": 400},
    ],
}


def test_reported_share_sums_members_once_and_falls_back_when_one_is_missing():
    share, info = queries.reported_share(REP, ["co:CloudMember"])
    assert share == 0.6 and info["source"] == "reported" and info["segments"] == ["Cloud"]
    assert queries.reported_share(REP, ["co:CloudMember", "co:DevicesSegmentMember"])[0] == 1.0
    assert queries.reported_share(REP, ["co:CloudMember", "co:Gone"]) is None
    assert queries.reported_share(None, ["co:CloudMember"]) is None


def test_chain_uses_reported_share_and_marks_sources(tmp_path):
    doc = {
        "id": "m",
        "name": "M",
        "min_companies": 1,
        "links": [
            {"id": "a", "name": "A", "companies": [{"ticker": "CO", "share": 0.5, "members": ["co:CloudMember"]}]},
            {"id": "b", "name": "B", "companies": [{"ticker": "CO", "share": 0.3}, {"ticker": "X", "share": 1}]},
        ],
    }
    con = db.connect(":memory:")
    chains.store(con, chains.parse(doc))
    idx = queries.ChainIndex(con, "m")
    assert idx.share_info[("a", "CO")]["source"] == "estimate"  # no filing data yet: the YAML estimate
    import json

    con.execute("INSERT INTO attribute VALUES ('company','CO','reported_revenue',?)", (json.dumps(REP),))
    idx = queries.ChainIndex(con, "m")
    assert idx.shares("a") == {"CO": 0.6}
    assert idx.share_sources("a") == {"CO": "reported"}
    assert idx.share_sources("b") == {"CO": "estimate", "X": "whole"}
    con.executemany(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company',?,'revenue','2025-12-31',?,'USD','sec')",
        [("CO", 1000), ("X", 100)],
    )
    b = queries.link_view(con, "b")
    assert b["pool_usd"] == 400 and b["pool_estimated_usd"] == 300  # CO's 30% is estimated; X is whole
    view = queries.company_view(con, "CO")
    by_link = {p["link_id"]: p for p in view["placements"]}
    assert by_link["a"]["share_source"] == "reported" and by_link["a"]["share_detail"]["form"] == "10-K"
    assert view["reported_revenue"]["total"] == 1000


def test_members_must_be_prefixed_names():
    import pytest

    doc = {
        "id": "m",
        "name": "M",
        "min_companies": 1,
        "links": [{"id": "a", "name": "A", "companies": [{"ticker": "CO", "members": ["Cloud"]}]}],
    }
    with pytest.raises(chains.ChainError, match="members"):
        chains.parse(doc)


def test_parse_ifrs_net_sales_and_bank_net_revenue():
    # Novartis and Sanofi tag net sales only; banks tag net revenue
    for concept in ("ifrs-full:RevenueFromSaleOfGoods", "us-gaap:RevenuesNetOfInterestExpense"):
        xml = XML.replace(b"us-gaap:Revenues ", concept.encode() + b" ").replace(
            b"</us-gaap:Revenues>", b"</" + concept.encode() + b">"
        )
        xml = xml.replace(
            b'xmlns:us-gaap="http://fasb.org/us-gaap/2024"',
            b'xmlns:us-gaap="http://fasb.org/us-gaap/2024" xmlns:ifrs-full="http://xbrl.ifrs.org/taxonomy/2024"',
        )
        out = segments.parse(xml, "2025-12-31")
        assert out["total"] == 1000 and len(out["items"]) == 2, concept
