"""JSON API under /api, plus the built front end (web/dist) when present."""

from __future__ import annotations

import sqlite3
import threading
from collections.abc import Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, StrictBool, StrictInt

from . import (
    auth,
    brief,
    closes,
    config,
    db,
    exposure,
    health,
    holdings,
    macro,
    profit,
    quarters,
    queries,
    refresh,
    scenario,
    screen,
    shock,
    signals,
    user,
    valuation,
    watch,
)


class Spec(BaseModel):
    kind: str
    params: list[float]


class ValuationBody(BaseModel):
    """Everything the user can change on the Valuation tab; all optional (empty body = quickval's defaults)."""

    price: float | None = Field(None, gt=0)
    industry: str | None = None
    include_operating_leases: bool = False
    overrides: dict[str, float | None] = {}
    monte_carlo: bool = False
    runs: int = Field(10_000, ge=100, le=valuation.MAX_RUNS)
    seed: int = 42
    specs: dict[str, Spec] = {}
    market_inputs: Literal["live", "damodaran"] = "live"


class ListBody(BaseModel):
    name: str


class BriefBody(BaseModel):
    """What the brief's settings hold (brief.DEFAULTS); all optional."""

    day: StrictInt | None = None
    weekly: StrictBool | None = None
    alerts: StrictBool | None = None
    kinds: list[str] | None = None
    move: float | None = None


def create_app(
    con: sqlite3.Connection | None = None,
    web_dist: Path | None = None,
    market: Callable[[], valuation.Market] | None = None,
    catalogue: macro.Catalogue | None = None,
    mine: sqlite3.Connection | None = None,
    password: str | None = None,
    schedule: Callable[[sqlite3.Connection, threading.Lock], refresh.Scheduler] | None = None,
) -> FastAPI:
    """`mine` holds the user's watchlists; `password` puts a login before everything; `schedule` keeps the data up to
    date while the app runs."""
    if mine is None:
        mine = user.connect(":memory:" if con else config.user_db_path())
    con = con or db.connect(config.db_path())
    cat = catalogue or macro.load_catalogue(config.macro_file())
    shocks = shock.load(config.shocks_file())
    macro.ensure(con)
    market = market or valuation.MarketCache(config.damodaran_dir()).get

    # One SQLite connection is shared by the worker threads; reads are quick, so they take turns.
    lock = threading.Lock()
    scheduler = schedule(con, lock) if schedule else None

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        if scheduler:
            scheduler.start()
        yield
        if scheduler:
            scheduler.stop()

    app = FastAPI(title="Value Chain Explorer", version="0.3.0", lifespan=lifespan)
    app.add_middleware(GZipMiddleware, minimum_size=2000, compresslevel=5)
    auth.install(app, auth.Login(password, mine) if password else None)

    def guard(fn, *args, **kw):
        try:
            with lock:
                return fn(con, *args, **kw)
        except queries.NotFound as e:
            raise HTTPException(404, f"Not found: {e}") from e
        except user.Invalid as e:
            raise HTTPException(422, str(e)) from e

    @app.get("/api/metrics")
    def metrics():
        return guard(queries.metric_defs)

    @app.get("/api/chains")
    def chains():
        return guard(queries.chains)

    def rules(pure: float, sig: float) -> queries.Rules:
        return queries.Rules(pure=pure, sig=sig)

    # pure: minimum share of a company's revenue in a segment to count as a pure play;
    # sig: or minimum share of the segment's revenue pool. Both 0..1.
    Pure = Query(0.5, ge=0.05, le=1)
    Sig = Query(0.15, ge=0.01, le=1)

    @app.get("/api/chains/{chain_id}")
    def chain(chain_id: str, pure: float = Pure, sig: float = Sig):
        return guard(queries.chain_model, chain_id, rules(pure, sig))

    # who earns the profit along the chain, by period, and how concentrated each segment is
    @app.get("/api/chains/{chain_id}/profit")
    def chain_profit(chain_id: str):
        return guard(profit.pools, chain_id)

    # each company's share of revenue by country and region, and the segments it is in
    @app.get("/api/chains/{chain_id}/geography")
    def chain_geography(chain_id: str):
        return guard(exposure.of_chain, chain_id)

    # who buys how much from whom, and the events that can hit the chain: the browser runs them
    @app.get("/api/chains/{chain_id}/shock")
    def chain_shock(chain_id: str):
        return guard(shock.base, chain_id, shocks)

    # which segments (scope: a chain id) or named customers (scope: customers) tend to move before the next
    @app.get("/api/signals/{scope}")
    def early_signals(scope: str):
        return guard(signals.view, scope)

    @app.get("/api/links/{link_id}")
    def link(link_id: str, pure: float = Pure, sig: float = Sig):
        return guard(queries.link_view, link_id, rules(pure, sig))

    @app.get("/api/links/{link_id}/history")
    def link_history(link_id: str, pure: float = Pure, sig: float = Sig):
        return guard(queries.link_history, link_id, rules(pure, sig))

    # by calendar quarter: medians, revenue pool growth, how many companies are speeding up
    @app.get("/api/links/{link_id}/quarters")
    def link_quarters(link_id: str, pure: float = Pure, sig: float = Sig):
        return guard(quarters.link_view, link_id, rules(pure, sig))

    # median share-price return through 3, 6, 12 and 24 months, next to the S&P 500
    @app.get("/api/links/{link_id}/closes")
    def link_closes(link_id: str, pure: float = Pure, sig: float = Sig):
        return guard(closes.link_view, link_id, rules(pure, sig))

    @app.get("/api/companies/{ticker}/quarters")
    def company_quarters(ticker: str):
        return guard(quarters.company_view, ticker)

    @app.get("/api/companies/{ticker}/closes")
    def company_closes(ticker: str):
        return guard(closes.company_view, ticker)

    @app.get("/api/companies/{ticker}")
    def company(ticker: str, pure: float = Pure, sig: float = Sig):
        return guard(queries.company_view, ticker, rules(pure, sig))

    @app.get("/api/search")
    def search(q: str = "", limit: int = Query(8, ge=1, le=50)):
        return guard(queries.search, q, limit)

    # every company's current figures and segments: the browser filters, ranks and compares them
    @app.get("/api/screener")
    def screener():
        return guard(screen.table)

    # every company's valuation inputs: the browser values segments under scenarios from them
    scenarios = scenario.Cache()

    @app.get("/api/scenarios")
    def scenario_table():
        try:
            m = market()
        except valuation.Unavailable as e:
            raise HTTPException(409, str(e)) from e
        with lock:
            live = macro.live_inputs(con, cat)
        return scenarios.get(con, m, live, lock)

    @app.get("/api/status")
    def status():
        return guard(queries.status)

    # months: the window the Macro page shows (changes, ranges and chart points)
    @app.get("/api/macro")
    def macro_overview(months: int = Query(12, ge=1, le=360)):
        return guard(macro.overview, cat, months)

    # every series on one weekly, monthly or quarterly grid: the browser computes the correlations from it
    @app.get("/api/macro/aligned")
    def macro_aligned(freq: Literal["weekly", "monthly", "quarterly"] = "monthly"):
        return guard(macro.aligned, cat, freq)

    @app.get("/api/macro/sectors/{sector_id}")
    def macro_sector(sector_id: str):
        return guard(macro.sector_strip, cat, sector_id)

    @app.get("/api/health")
    def data_health():
        return guard(health.latest)

    # ---- watchlists: every change answers with all lists, so the browser never has to guess

    def answer(ok: bool = True):
        if not ok:
            raise HTTPException(404, "Not found: that list")
        return guard(watch.lists, mine)

    @app.get("/api/watch")
    def watchlists():
        return answer()

    @app.post("/api/watch/lists")
    def new_list(body: ListBody):
        return {"id": guard(lambda _: user.add_list(mine, body.name)), **answer()}

    @app.patch("/api/watch/lists/{list_id}")
    def rename_list(list_id: int, body: ListBody):
        return answer(guard(lambda _: user.rename_list(mine, list_id, body.name)))

    @app.delete("/api/watch/lists/{list_id}")
    def delete_list(list_id: int):
        return answer(guard(lambda _: user.delete_list(mine, list_id)))

    @app.put("/api/watch/lists/{list_id}/{kind}/{item}")
    def follow(list_id: int, kind: Literal["company", "segment"], item: str):
        table, key = ("company", "ticker") if kind == user.COMPANY else ("link", "id")
        if not guard(lambda c: c.execute(f"SELECT 1 FROM {table} WHERE {key}=?", (item,)).fetchone()):
            raise HTTPException(404, f"Not found: {kind} '{item}'")
        return answer(guard(lambda _: user.follow(mine, list_id, kind, item)))

    @app.delete("/api/watch/lists/{list_id}/{kind}/{item}")
    def unfollow(list_id: int, kind: Literal["company", "segment"], item: str):
        guard(lambda _: user.unfollow(mine, list_id, kind, item))
        return answer()

    @app.get("/api/watch/lists/{list_id}/changes")
    def watch_changes(list_id: int, since: Literal["seen", "7", "30", "90"] = "seen"):
        return guard(watch.changes, mine, list_id, since)

    @app.post("/api/watch/seen")
    def mark_seen():
        guard(watch.mark_seen, mine)
        return answer()

    # ---- portfolios: what is held comes in the body, never in the address, which servers log

    def held(ok: bool = True, **more):
        if not ok:
            raise HTTPException(404, "Not found: that portfolio")
        body = {**more, "portfolios": guard(lambda _: holdings.portfolios(mine))}
        return JSONResponse(body, headers={"Cache-Control": "no-store"})

    @app.get("/api/portfolio")
    def portfolios():
        return held()

    @app.post("/api/portfolio")
    def new_portfolio(body: dict[str, Any]):
        return held(id=guard(lambda _: holdings.add(mine, body.get("name"))))

    @app.patch("/api/portfolio/{pid}")
    def change_portfolio(pid: int, body: dict[str, Any]):
        return held(guard(lambda _: holdings.change(mine, pid, body)))

    @app.delete("/api/portfolio/{pid}")
    def delete_portfolio(pid: int):
        return held(guard(lambda _: holdings.delete(mine, pid)))

    # ---- the weekly brief and the alerts, made by the last step of each refresh

    @app.get("/api/brief")
    def the_brief():
        return guard(lambda _: brief.view(mine))

    @app.get("/api/brief/unread")
    def unread_alerts():
        return {"alerts": guard(lambda _: brief.unread(mine))}

    @app.put("/api/brief/settings")
    def brief_settings(body: BriefBody):
        guard(lambda _: brief.change_settings(mine, body.model_dump(exclude_none=True)))
        return the_brief()

    @app.post("/api/brief/seen")
    def alerts_seen():
        guard(lambda _: brief.mark_seen(mine))
        return unread_alerts()

    # ---- refreshes of the data

    @app.get("/api/refresh")
    def refreshes():
        return {
            "runs": guard(refresh.runs),
            "next": scheduler.next() if scheduler else None,
            "on": bool(scheduler),
            "login": bool(password),
        }

    @app.post("/api/refresh", status_code=202)
    def refresh_now():
        if not scheduler:
            raise HTTPException(409, "This server doesn't refresh its data. Start it with: vce live")
        if not scheduler.trigger("button"):
            raise HTTPException(409, "A refresh is already running.")
        return {"started": True}

    @app.post("/api/companies/{ticker}/valuation")
    def value_company(ticker: str, body: ValuationBody | None = None):
        b = body or ValuationBody()
        req = valuation.Request(
            price=b.price,
            industry=b.industry,
            include_operating_leases=b.include_operating_leases,
            overrides=b.overrides,
            monte_carlo=b.monte_carlo,
            runs=b.runs,
            seed=b.seed,
            specs={k: s.model_dump() for k, s in b.specs.items()},
            market_inputs=b.market_inputs,
        )
        try:
            m = market()
            with lock:
                return valuation.run(con, ticker, m, req, macro.live_inputs(con, cat))
        except LookupError as e:
            raise HTTPException(404, f"Not found: company '{ticker}'") from e
        except valuation.Unavailable as e:
            raise HTTPException(409, str(e)) from e
        except ValueError as e:
            raise HTTPException(422, str(e)) from e

    dist = web_dist if web_dist is not None else config.web_dist()
    if (dist / "index.html").exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            f = dist / path
            if path and f.is_file() and dist in f.resolve().parents:
                return FileResponse(f)
            return FileResponse(dist / "index.html")  # client-side routes such as /chain/ai

    return app
