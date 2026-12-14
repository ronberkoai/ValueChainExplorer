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
