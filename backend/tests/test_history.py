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


def put(con, t, period, key, value, unit=None):
    con.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company',?,?,?,?,?,'sec')",
        (t, key, period, value, unit),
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
    assert h["years"] == [2023, 2024, 2025]
    assert h["pool_usd"] == [500, 1050, 130]
    assert h["complete"] == [True, True, False]
    assert round(h["growth_like_for_like"][1], 9) == 0.1  # A-E only; BIG had no 2023 figure
    assert round(h["metrics"]["operating_margin"]["median"][1], 4) == 0.22
    assert h["metrics"]["operating_margin"]["median"][2] is None  # fewer than five companies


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


def put_src(con, t, period, key, value, source, unit=None):
    con.execute(
        "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
        "VALUES ('company',?,?,?,?,?,?)",
        (t, key, period, value, unit, source),
    )


def test_ltm_quarter_counts_52_week_ends_back():
    assert queries.ltm_quarter(["2026-09-30", "2026-10-02", "2026-10-25"]) == "Q3'26"
    assert queries.ltm_quarter(["2026-03-31"]) == "Q1'26"


def test_history_drops_sparse_early_years_and_ends_with_ltm():
    con = db.connect(":memory:")
    chains.store(con, chains.parse(DOC))
    for i, t in enumerate(["A", "B", "C", "D", "E", "BIG"]):
        put(con, t, "2024-12-31", "revenue", 100, "USD")
        put(con, t, "2025-12-31", "revenue", 110, "USD")
        put(con, t, "2025-12-31", "operating_margin", 0.1 + i / 100)
    put(con, "A", "2020-12-31", "revenue", 50, "USD")  # one long history: not a year of the segment
    put(con, "A", "2021-12-31", "revenue", 60, "USD")
    put(con, "E", "2026-09-30", "revenue", 120, "USD")  # E's FY2026 (September year-end), the only one filed yet
    for t in ("A", "B", "C", "D"):
        put_src(con, t, "2026-09-30", "revenue", 130, "sec-ltm", "USD")
        put_src(con, t, "2026-09-30", "operating_margin", 0.3, "sec-ltm")
    h = queries.link_history(con, "s")
    assert h["labels"] == ["2024", "2025", "LTM Q3'26"]
    assert h["ltm"] == [False, False, True]
    assert h["complete"] == [True, True, True]
    # LTM pool: A-D LTM 130, E's FY2026 120, BIG's FY2025 110 at half share
    assert h["pool_usd"][2] == 4 * 130 + 120 + 55
    assert h["growth_like_for_like"][2] is None
    # margins: A-D 0.3 (LTM), E 0.14 (FY2025, no newer figure), BIG 0.15
    assert round(h["metrics"]["operating_margin"]["median"][2], 4) == 0.3
    assert h["metrics"]["operating_margin"]["n"][2] == 6


def test_history_without_ltm_keeps_years_still_being_filed():
    con = db.connect(":memory:")
    chains.store(con, chains.parse(DOC))
    for t in ["A", "B", "C", "D", "E", "BIG"]:
        put(con, t, "2024-12-31", "revenue", 100, "USD")
    put(con, "A", "2025-12-31", "revenue", 100, "USD")
    h = queries.link_history(con, "s")
    assert h["labels"] == ["2024", "2025"] and h["ltm"] == [False, False]
    assert h["complete"] == [True, False]
