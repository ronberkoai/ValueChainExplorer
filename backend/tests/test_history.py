from datetime import date

from vce import chains, db, queries

DOC = {
    "id": "h",
    "name": "H",
    "min_companies": 0,
    "links": [
        {
            "id": "s",
            "name": "S",
            "children": [
                {
                    "id": "x",
                    "name": "X",
                    "companies": [{"ticker": t} for t in ("A", "B", "C", "D", "E")] + [{"ticker": "BIG", "share": 0.5}],
                },
            ],
        }
    ],
}


def put(con, t, period, key, value, unit=None, source="sec"):
    con.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company',?,?,?,?,?,?)",
        (t, key, period, value, unit, source),
    )


def test_fiscal_year_maps_early_year_ends_to_the_previous_year():
    assert queries.fiscal_year("2026-01-25") == 2025
    assert queries.fiscal_year("2026-06-30") == 2026
    assert queries.fiscal_year("2025-12-31") == 2025


def test_link_history_pool_coverage_growth_and_medians():
    con = db.connect(":memory:")
    chains.store(con, chains.parse(DOC))
    for i, t in enumerate(["A", "B", "C", "D", "E"]):
        put(con, t, "2023-12-31", "revenue", 100, "USD")
        put(con, t, "2024-12-31", "revenue", 110, "USD")
        put(con, t, "2023-12-31", "operating_margin", 0.1 + i / 100)
        put(con, t, "2024-12-31", "operating_margin", 0.2 + i / 100)
    put(con, "BIG", "2024-12-31", "revenue", 1000, "USD")  # first year on file: not in like-for-like growth
    put(con, "A", "2026-03-31", "revenue", 130, "USD")  # FY2025, filed early by one company only
    h = queries.link_history(con, "s")
    # FY2025 (one early filer) is dropped next to the latest column; no company has an LTM, so it is "Latest"
    assert h["years"][:2] == [2023, 2024] and h["labels"] == ["2023", "2024", "Latest"]
    assert h["pool_usd"] == [500, 1050, 1070]  # latest: each company's latest revenue (A's FY2025 130)
    assert h["complete"] == [True, True, True]
    assert h["growth_like_for_like"][2] is None
    assert round(h["growth_like_for_like"][1], 9) == 0.1  # A-E only; BIG had no 2023 figure
    assert round(h["metrics"]["operating_margin"]["median"][1], 4) == 0.22


def test_averages_simple_and_weighted():
    av = queries.averages([0.1, 0.2, 0.3, 0.4, 0.5], [1, 1, 1, 1, 6], [None, 2, 2, 2, 2], 4)
    assert round(av["mean"], 9) == 0.3
    assert round(av["rev_wmean"], 9) == round((0.1 + 0.2 + 0.3 + 0.4 + 3.0) / 10, 9)
    assert round(av["ev_wmean"], 9) == round((0.2 + 0.3 + 0.4 + 0.5) / 4, 9) and av["ev_n"] == 4
    # too few weights (negative EV does not count): no weighted mean
    av = queries.averages([0.1, 0.2, 0.3, 0.4, 0.5], [1] * 5, [-1, 2, None, 2, 2], 4)
    assert av["ev_wmean"] is None and av["ev_n"] == 3


def test_segment_and_history_weighted_averages():
    con = db.connect(":memory:")
    chains.store(con, chains.parse(DOC))
    margins = {"A": 0.1, "B": 0.1, "C": 0.1, "D": 0.1, "E": 0.1, "BIG": 0.4}
    for t, m in margins.items():
        rev = 1000 if t == "BIG" else 100  # BIG's segment revenue is 500 (share 0.5)
        put(con, t, "2024-12-31", "revenue", rev, "USD")
        put(con, t, "2024-12-31", "operating_margin", m)
        put(con, t, "2024-12-31", "enterprise_value", 2000 if t == "BIG" else 100, "USD")
    a = queries.link_view(con, "s")["metrics"]["operating_margin"]
    assert a["mode"] == "median" and a["n"] == 6
    assert round(a["mean"], 9) == 0.15
    assert round(a["rev_wmean"], 9) == round((5 * 100 * 0.1 + 500 * 0.4) / 1000, 9)  # 0.25
    assert round(a["ev_wmean"], 9) == round((5 * 100 * 0.1 + 1000 * 0.4) / 1500, 9)  # EV x share
    m = queries.link_history(con, "s")["metrics"]["operating_margin"]
    assert round(m["mean"][0], 9) == 0.15
    assert round(m["rev_wmean"][0], 9) == 0.25
    assert round(m["ev_wmean"][0], 9) == round(0.45 / 1.5, 9)


def test_history_starts_when_half_the_companies_report_and_ends_with_the_ltm():
    con = db.connect(":memory:")
    chains.store(con, chains.parse(DOC))
    put(con, "A", "2020-12-31", "revenue", 90, "USD")  # one early filer: no 2020 column
    for i, t in enumerate(["A", "B", "C", "D", "E"]):
        put(con, t, "2024-12-31", "revenue", 100, "USD")
        put(con, t, "2024-12-31", "operating_margin", 0.1 + i / 100)
        put(con, t, "2025-09-30", "revenue", 120, "USD", "sec-ltm")  # the last twelve months: only in the LTM
        put(con, t, "2025-09-30", "operating_margin", 0.3 + i / 100, source="sec-ltm")
    h = queries.link_history(con, "s")
    assert h["labels"] == ["2024", "LTM Q3'25"]
    assert h["pool_usd"] == [500, 600]
    assert [round(x, 4) for x in h["metrics"]["operating_margin"]["median"]] == [0.12, 0.32]


def test_ltm_label_names_the_quarter():
    assert queries.ltm_label(date(2026, 9, 30)) == "LTM Q3'26"
    assert queries.ltm_label(date(2026, 10, 25)) == "LTM Q3'26"  # 13 weeks to late October
    assert queries.ltm_label(date(2026, 1, 25)) == "LTM Q4'25"
