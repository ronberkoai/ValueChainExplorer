import pytest
import yaml

from vce import chains, place
from vce.place import Company

DOC = {
    "id": "x",
    "name": "X",
    "min_companies": 0,
    "links": [
        {
            "id": "a",
            "name": "A",
            "children": [
                {"id": "wide", "name": "Wide", "attributes": {"sic": "3500-3599"}, "companies": []},
                {"id": "narrow", "name": "Narrow", "attributes": {"sic": "3559"}, "companies": []},
                {"id": "hand", "name": "Hand", "attributes": {"include": "ZZ"}, "companies": []},
            ],
        }
    ],
}


def test_parse_sic():
    assert place.parse_sic("1311 1381-1389") == [(1311, 1311), (1381, 1389)]
    with pytest.raises(ValueError):
        place.parse_sic("20-10")


def test_narrowest_range_wins_and_includes_override_sic():
    cos = [
        Company("BIG", 1, "Big", 3559, 900),
        Company("MID", 2, "Mid", 3559, 500),
        Company("SMALL", 3, "Small", 3559, 100),
        Company("PUMP", 4, "Pump", 3561, 300),
        Company("ZZ", 5, "Zed", 3559, 50),  # included by hand elsewhere
        Company("NOREV", 6, "No revenue", 3561, None),
        Company("ODD", 7, "Odd", 9999, 10),
    ]
    out, report = place.assign(DOC, cos, per_leaf=2)
    assert [c.ticker for c in out["narrow"]] == ["BIG", "MID"]
    assert [c.ticker for c in out["wide"]] == ["PUMP"]
    assert [c.ticker for c in out["hand"]] == ["ZZ"]
    assert report["unmapped_sic"] == {9999: 1} and report["placed"] == 4


def test_ticker_included_twice_is_an_error():
    doc = yaml.safe_load(yaml.safe_dump(DOC))
    doc["links"][0]["children"][0]["attributes"]["include"] = "ZZ"
    with pytest.raises(ValueError, match="ZZ"):
        place.includes(doc)


def test_listed_keeps_common_stock_on_main_exchanges_once_per_company():
    f = {
        "fields": ["cik", "name", "ticker", "exchange"],
        "data": [
            [1, "Berkshire", "BRK-B", "NYSE"],
            [1, "Berkshire", "BRK-A", "NYSE"],
            [2, "Warrant Co", "WCO-WT", "Nasdaq"],
            [3, "OTC Co", "OTCC", "OTC"],
            [4, "Fine", "fine", "Nasdaq"],
        ],
    }
    assert [c.ticker for c in place.listed(f)] == ["BRK-B", "FINE"]


def test_frame_revenue_takes_largest_concept_and_latest_year():
    frames = {
        2024: [{"data": [{"cik": 1, "val": 50}, {"cik": 2, "val": 7}]}],
        2025: [{"data": [{"cik": 1, "val": 60}]}, {"data": [{"cik": 1, "val": 80}]}],
    }
    assert place.frame_revenue(frames) == {1: 80.0, 2: 7.0}


def test_write_keeps_header_and_parses_as_a_chain(tmp_path):
    p = tmp_path / "x.yaml"
    p.write_text("# header\n" + yaml.safe_dump(DOC, sort_keys=False))
    place.write(p, {"narrow": [Company("ON", 1, "onsemi")], "hand": [Company("ZZ", 2, "Zed")]})
    text = p.read_text()
    assert text.startswith("# header\n") and "ticker: 'ON'" in text
    ch = chains.parse(yaml.safe_load(text))
    assert {c["ticker"] for link in ch.links for c in link["companies"]} == {"ON", "ZZ"}


def test_market_yaml_structure():
    doc = yaml.safe_load(open(chains.__file__.replace("src/vce/chains.py", "data/chains/market.yaml")).read())
    ch = chains.parse(doc)
    assert [sum(1 for link in ch.links if link["level"] == n) for n in (1, 2, 3)] == [11, 48, 158]
    place.includes(doc)  # no ticker included twice
    find = place.sic_index(doc)
    assert find(1311) == "ms-exploration-and-production" and find(3674) == "ms-semiconductors"
