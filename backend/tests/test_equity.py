"""The equity model (equity.py): its arithmetic, which companies get it, and its inputs."""

import engine_cases
import numpy as np
import pandas as pd
import pytest
import test_valuation as tv
from finkit import montecarlo as mc

from vce import equity, market, scenario, valuation

INP = equity.EquityInputs(
    book=1000, base_roe=0.1, growth_y1=0.04, growth_y2_5=0.04, terminal_growth=0.04, target_roe=0.1,
    roe_convergence_year=5, cost_of_equity=0.1, terminal_cost_of_equity=0.1, shares=100,
)  # fmt: skip


def value(**over) -> float:
    return float(equity.run_equity(equity.replace(INP, **over)).value_per_share[0])


def test_earning_the_cost_of_equity_is_worth_the_equity():
    assert value() == pytest.approx(10)
    assert value(growth_y1=0.3, growth_y2_5=0.2) == pytest.approx(10)  # growth adds nothing then
    assert value(target_roe=0.15) > 10 > value(target_roe=0.05)
    assert value(target_roe=0.15, growth_y2_5=0.1) > value(target_roe=0.15)
    assert value(target_roe=0.05, growth_y2_5=0.1) < value(target_roe=0.05)


def test_value_equals_the_present_value_of_what_is_paid_out():
    # with a constant return the excess return model is the dividend discount model
    r = equity.run_equity(equity.replace(INP, base_roe=0.14, target_roe=0.14, terminal_roe=0.14))
    after = r.income[0, -1] * 1.04 - r.opening[0, -1] * 1.04 * 0.04  # year 11: income less what growth keeps
    dividends = (r.paid_out[0] * r.discount_factor[0]).sum() + after / (0.1 - 0.04) * r.discount_factor[0, -1]
    assert r.equity_value[0] == pytest.approx(dividends)
    assert r.equity_value[0] == pytest.approx(1000 * (0.14 - 0.04) / (0.1 - 0.04))  # Gordon


def test_no_value_when_growth_reaches_the_cost_of_equity():
    r = equity.run_equity(equity.replace(INP, terminal_growth=np.array([0.04, 0.1])))
    assert r.valid.tolist() == [True, False] and np.isnan(r.value_per_share[1])


def test_tornado_and_simulation_use_the_specs():
    specs = equity.default_specs({**vars(INP)})
    specs["target_roe"] = mc.Spec("Uniform", (0.05, 0.15))
    rows = equity.tornado(INP, specs)
    top = next(r for r in rows if r["input"] == "target_roe")
    assert (top["low_input"], top["high_input"]) == pytest.approx((0.06, 0.14)) and top["low_value"] < 10 < top[
        "high_value"
    ]
    sim = equity.simulate(INP, specs, 500, 1)
    assert sim.valid.all() and 5 < sim.values[sim.valid].mean() < 15


def table(**cols) -> pd.DataFrame:
    n = max(len(v) for v in cols.values())
    base = {"operating_income": [np.nan] * n}
    return pd.DataFrame(base | cols, index=pd.to_datetime([f"{2025 - n + i}-12-31" for i in range(n)]))


def test_which_model():
    bank = table(common_income=[10.0, 11.0], common_equity=[100.0, 110.0])
    assert equity.method(bank, "Banks (Regional)", 6022) == equity.EQUITY
    exchange = bank.assign(operating_income=50.0)
    assert equity.method(exchange, "Brokerage & Investment Banking", 6200) == equity.FCFF
    assert equity.method(exchange, "Insurance (Prop/Cas.)", 6331) == equity.EQUITY  # an insurer all the same
    assert equity.method(bank, "R.E.I.T.", 6798) == equity.EQUITY  # mortgages
    assert equity.method(bank, "Semiconductor", 3674) == equity.FCFF
    land = bank.assign(ffo_common=[12.0, 13.0], property_equity=[150.0, 160.0], operating_income=9.0)
    assert equity.method(land, "R.E.I.T.", 6798) == equity.FFO


def defaults(t: pd.DataFrame, kind=equity.EQUITY, ltm=False):
    row = pd.Series({"unlevered_beta": 0.5, "levered_beta": 0.8})
    return equity.defaults(t, kind, 1e6, "BNK", "Banks (Regional)", row, tv.MARKET.market, lambda d: f"FY{d.year}", ltm)


def test_default_inputs():
    d = defaults(table(common_income=[10.0, 12.0, 15.0], common_equity=[100.0, 110.0, 121.0]))
    assert d["base_roe"].value == pytest.approx(15 / 115.5)
    assert d["target_roe"].value == pytest.approx(12 / 105)  # the median year
    assert d["growth_y1"].value == pytest.approx(0.1, abs=1e-3)
    assert d["beta"].value == 0.8 and d["cost_of_equity"].value is None  # linked


def test_growth_is_limited_to_what_the_return_pays_for():
    d = defaults(table(common_income=[6.0, 7.0, 13.0], common_equity=[100.0, 110.0, 200.0]))  # a merger
    assert d["growth_y1"].value == pytest.approx(d["target_roe"].value) and "limited" in d["growth_y1"].source


def test_past_losses_do_not_last_forever():
    d = defaults(table(common_income=[-30.0, -20.0, 15.0], common_equity=[100.0, 100.0, 100.0]))
    assert d["target_roe"].value == pytest.approx(0.15) and "is a loss" in d["target_roe"].source
    d = defaults(table(common_income=[-30.0, -20.0, -5.0], common_equity=[100.0, 100.0, 100.0]))
    assert d["target_roe"].value == pytest.approx(0.04 + 0.8 * 0.05)  # its cost of equity


@pytest.fixture
def made_up(con):
    for t in engine_cases.MADE_UP:
        engine_cases.load(con, t)
    return con


def test_a_bank_is_valued_from_its_filings(made_up):
    out = valuation.run(made_up, "BANK", tv.MARKET, valuation.Request(price=30, monte_carlo=True, runs=500))
    e, r = out["equity"], out["result"]
    assert out["method"] == "equity" and "cost_of_capital" not in out
    assert e["book"] == pytest.approx(1000 * 1.06**4 - 100)  # without the preferred stock
    assert e["book"] + e["pv_excess"] + e["pv_terminal"] == pytest.approx(r["equity_value"])
    assert e["sensitivity"]["values"][2][2] == pytest.approx(r["value_per_share"])
    assert out["monte_carlo"]["valid_share"] == 1 and r["upside"] == pytest.approx(r["value_per_share"] / 30 - 1)
    with pytest.raises(ValueError, match="Unknown inputs: target_margin"):
        valuation.run(made_up, "BANK", tv.MARKET, valuation.Request(overrides={"target_margin": 0.1}))


def test_a_landlord_is_valued_on_ffo(made_up):
    out = valuation.run(made_up, "LAND", tv.MARKET, valuation.Request(monte_carlo=False))
    assert out["method"] == "ffo"
    assert out["equity"]["book"] == pytest.approx(1200 + 780)
    assert out["equity"]["history"]["income"][-1] == pytest.approx(60 + 96)


def test_negative_equity_is_not_valued(made_up):
    made_up.execute("UPDATE observation SET value=-1 WHERE entity_id='BANK' AND metric_key='fin_common_equity'")
    with pytest.raises(valuation.Unavailable, match="negative"):
        valuation.run(made_up, "BANK", tv.MARKET, valuation.Request())


def test_the_scenario_table_keeps_them_apart(made_up):
    leaf = made_up.execute("SELECT link_id FROM membership LIMIT 1").fetchone()[0]
    for t in engine_cases.MADE_UP:
        made_up.execute("INSERT INTO membership (ticker, link_id) VALUES (?, ?)", (t, leaf))
        made_up.execute(
            "INSERT INTO observation (entity_type, entity_id, metric_key, period_end, value, unit, source) "
            "VALUES ('company', ?, 'price', '2025-06-30', 40, 'USD', 'massive')",
            (t,),
        )
        market.compute(made_up, t)
    got = scenario.table(made_up, tv.MARKET)
    assert not got["companies"] and got["equity"]["companies"].keys() == {"BANK", "LAND"}
    row = got["equity"]["companies"]["LAND"]
    v = dict(zip(got["equity"]["fields"], row["v"], strict=True))
    assert row["m"] == "ffo" and v["cap"] == 2000 and v["tax"] == 0 and v["book"] == pytest.approx(1980)
    assert v["revenue"] == pytest.approx(300 * 1.04**4) and "terminal_growth" not in v
