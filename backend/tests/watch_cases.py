"""Parity cases for the watchlist on Cloudflare (web/src/watchlocal.ts).

`build_cases()` gives the snapshot's watchlist data for a few made-up weeks, and what the backend answers for a list.
web/src/watchlocal.test.ts checks that the browser gives the same, and test_cloud.py that the committed file still matches
the backend. After a change in watch.py run `uv run python tests/watch_cases.py` from backend/ and commit the new file.
"""

from __future__ import annotations

import json
import sqlite3
from datetime import date, timedelta
from pathlib import Path
from typing import Any

from conftest import sample_db

from vce import closes, snapshot, user, watch

OUT = Path(__file__).parents[2] / "web" / "src" / "watch.cases.json"
TODAY = date(2026, 12, 23)
GPUS = "f-ai-compute-silicon-gpus-asics"
ITEMS = [("company", "NVDA"), ("segment", GPUS), ("company", "INTC"), ("company", "GONE"), ("segment", "f-gone")]
SEEN = {
    "never": None,
    "recent": {"at": "2026-12-18T20:00:00+00:00", "close": "2026-12-17"},
    "just now": {"at": "2026-12-23T12:00:00+00:00", "close": "2026-12-22"},
}
FOUND = "2026-12-19T11:00:00+00:00"


def fill(con: sqlite3.Connection) -> None:
    """Closes, quarters, filings and changed figures: made up."""
    peers = ["NVDA", "AMD", "AVGO", "INTC", "QCOM"]
    day, i = TODAY - timedelta(days=100), 0
    while day < TODAY:
        if day.weekday() < 5:
            px = {t: 100.0 + i * (k - 1) / 7 for k, t in enumerate(peers)}
            if day >= date(2026, 12, 17):
                px["NVDA"] *= 0.8
            if day > date(2026, 11, 30):
                del px["QCOM"]  # stopped trading
            closes.store_day(con, day, {t: round(c, 2) for t, c in px.items()}, {})
            i += 1
        day += timedelta(days=1)
    con.execute("INSERT OR IGNORE INTO quarter_source VALUES (1, 'x')")
    for t, end, cal, filed, rev, prior, accn in (
        ("NVDA", "2026-07-31", "2026Q2", "2026-08-30", 150, 100, "q2"),
        ("NVDA", "2026-10-31", "2026Q3", "2026-12-18", 180, 100, "q3"),
        ("AMD", "2026-06-30", "2026Q2", "2026-12-20", 90, None, "a2"),
        ("INTC", "2026-09-30", "2026Q3", "2026-10-28", 50, 60, "i3"),
    ):
        con.execute("INSERT INTO quarter VALUES (?,?,?,?,?,'10-Q',?,'USD')", (t, end, end, cal, filed, accn))
        for item, v, p in (("revenue", rev, prior), ("operating_income", rev / 2, prior and prior / 4)):
            con.execute("INSERT INTO quarter_value VALUES (?,?,?,?,?,1)", (t, item, end, v, p))
    rows = [("NVDA", "q3", "10-Q", "2026-12-18", ""), ("NVDA", "e1", "8-K", "2026-12-18", "2.02,9.01")]
    rows += [("NVDA", "e0", "8-K", "2026-11-02", "5.02"), ("AMD", "a2", "10-Q", "2026-12-20", None)]
    rows += [("INTC", f"p{i:02d}", "6-K", "2026-12-10", "") for i in range(30)]
    con.executemany(
        "INSERT INTO filing (ticker, accession, form, filed, found, items, url, figures) VALUES (?,?,?,?,?,?,'u','none')",
        [(t, a, form, filed, FOUND, items) for t, a, form, filed, items in rows],
    )
    changes = [
        ("company", "NVDA", "gross_margin", [("2026-11-01", 0.7), ("2026-12-19", 0.75)]),
        ("company", "NVDA", "operating_margin", [("2026-12-21", 0.6), ("2026-12-22", 0.5)]),
        ("company", "NVDA", "roic", [("2026-11-01", 0.7), ("2026-12-19", None)]),
        ("company", "NVDA", "capex_intensity", [("2026-11-01", 0.1), ("2026-12-01", 0.2), ("2026-12-20", 0.1)]),
        ("company", "NVDA", "rd_intensity", [("2026-11-01", 0.1)]),
        ("segment", GPUS, "pool_usd", [("2026-11-01", 3e11), ("2026-12-19", 3.5e11)]),
    ]
    for kind, id_, metric, points in changes:
        for at, v in points:
            con.execute(
                "INSERT INTO figure_change VALUES (?,?,?,?,?,'2026')", (kind, id_, metric, at + "T11:00:00+00:00", v)
            )
    con.commit()


def build_cases() -> dict[str, Any]:
    con = sample_db()
    fill(con)
    data = watch.snapshot(con, {}, TODAY)
    # only what the list needs, to keep the file small
    peers = data["watch_links"][GPUS]["core"]
    info = data["watch_info"]["all"]
    info["names"] = {GPUS: info["names"][GPUS]}
    data["watch"] = {t: c for t, c in data["watch"].items() if t in {*peers, "NVDA", "INTC"}}
    data["watch_links"] = {GPUS: data["watch_links"][GPUS]}
    cases = []
    for name, seen in SEEN.items():
        for window in ("seen", "7", "30", "90"):
            mine = user.connect(":memory:")
            lid = user.lists(mine)[0]["id"]
            for kind, id_ in ITEMS:
                user.follow(mine, lid, kind, id_)
            mine.execute("UPDATE watch_item SET added='2026-12-01T00:00:00+00:00'")
            if seen:
                user.put(mine, watch.SEEN, seen)
            case = {"name": f"{name}, {window}", "seen": seen, "window": window, "list": user.lists(mine)[0]}
            cases.append(case | {"changes": watch.changes(con, mine, lid, window, TODAY)})
            mine.close()
    con.close()
    return snapshot.rounded({"today": str(TODAY), "data": data, "cases": cases})


if __name__ == "__main__":
    OUT.write_text(json.dumps(build_cases(), separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"Wrote {OUT}")
