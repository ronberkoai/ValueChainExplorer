from __future__ import annotations

from pathlib import Path

import pytest

from vce import chains, db, flows, ingest

DATA = Path(__file__).resolve().parents[1] / "data"


def fact(val, end, start=None, form="10-K", filed=None, accn="0000000000-25-000001"):
    d = {"val": val, "end": end, "form": form, "filed": filed or end[:4] + "-12-31", "accn": accn}
    if start:
        d["start"] = start
    return d


def company_facts(years: dict[int, dict[str, float]], taxonomy: str = "us-gaap", unit: str = "USD") -> dict:
    """Minimal XBRL companyfacts JSON: {year: {concept: value}}; flows span the calendar year."""
    out: dict = {"facts": {taxonomy: {}}}
    flows_hint = (
        "Revenue",
        "Profit",
        "Cost",
        "Income",
        "Payments",
        "Purchase",
        "Expense",
        "Compensation",
        "NetCash",
        "Depreciation",
    )
    for y, concepts in years.items():
        for concept, val in concepts.items():
            is_flow = any(h in concept for h in flows_hint)
            f = fact(
                val,
                f"{y}-12-31",
                f"{y}-01-01" if is_flow else None,
                filed=f"{y + 1}-02-15",
                accn=f"0000000000-{y % 100:02d}-000001",
            )
            out["facts"][taxonomy].setdefault(concept, {"units": {unit: []}})["units"][unit].append(f)
    return out


def sample_db():
    c = db.connect(":memory:")
    for ch in chains.load_dir(DATA / "chains"):
        chains.store(c, ch)
    flows.load_dir(c, DATA / "flows")
    chains.load_fx(c, DATA / "fx.yaml")
    ingest.load_sample(c, DATA / "sample" / "observations.csv")
    return c


@pytest.fixture
def con():
    c = sample_db()
    yield c
    c.close()
