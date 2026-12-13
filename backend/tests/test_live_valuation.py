"""Live check: value Microsoft from its real filings and Damodaran's real datasets (internet).

Run with SEC_USER_AGENT set: `uv run pytest -m live tests/test_live_valuation.py`. The `live` GitHub workflow runs it
on demand with the repository secret SEC_USER_AGENT.
"""

from __future__ import annotations

import os

import pytest
from finkit import damodaran
from finkit.edgar import EdgarClient

from vce import ingest, valuation

pytestmark = pytest.mark.live


@pytest.fixture(scope="module")
def agent():
    ua = os.environ.get("SEC_USER_AGENT")
    if not ua:
        pytest.skip("set SEC_USER_AGENT to run the live valuation check")
    return ua


@pytest.fixture(scope="module")
def market(agent, tmp_path_factory):
    folder = tmp_path_factory.mktemp("damodaran")
    damodaran.download(folder)
    return valuation.MarketCache(folder).get()


def test_microsoft_from_real_filings_and_damodaran(con, agent, market, tmp_path):
    client = EdgarClient(agent, cache_dir=tmp_path / "edgar")
    assert ingest.ingest_sec(con, client, ["MSFT"], progress=lambda s: None) == {}
    out = valuation.run(con, "MSFT", market, valuation.Request(monte_carlo=True, runs=2000))
    assert out["industry"] == "Software (System & Application)"
    assert out["result"]["valid"] and out["result"]["value_per_share"] > 0
    inputs = {i["key"]: i for i in out["inputs"]}
    assert 0 < inputs["risk_free"]["value"] < 0.1 and 0 < inputs["erp"]["value"] < 0.1
    assert inputs["revenue"]["value"] > 100_000  # $m
    assert out["monte_carlo"]["valid_share"] > 0.9
