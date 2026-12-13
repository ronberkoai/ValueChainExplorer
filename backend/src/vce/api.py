"""JSON API under /api, plus the built front end (web/dist) when present."""

from __future__ import annotations

import sqlite3
import threading
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import config, db, queries


def create_app(con: sqlite3.Connection | None = None, web_dist: Path | None = None) -> FastAPI:
    con = con or db.connect(config.db_path())
    app = FastAPI(title="Value Chain Explorer", version="0.2.0")

    # One SQLite connection is shared by the worker threads; reads are quick, so they take turns.
    lock = threading.Lock()

    def guard(fn, *args, **kw):
        try:
            with lock:
                return fn(con, *args, **kw)
        except queries.NotFound as e:
            raise HTTPException(404, f"Not found: {e}") from e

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

    @app.get("/api/links/{link_id}")
    def link(link_id: str, pure: float = Pure, sig: float = Sig):
        return guard(queries.link_view, link_id, rules(pure, sig))

    @app.get("/api/companies/{ticker}")
    def company(ticker: str, pure: float = Pure, sig: float = Sig):
        return guard(queries.company_view, ticker, rules(pure, sig))

    @app.get("/api/search")
    def search(q: str = "", limit: int = Query(8, ge=1, le=50)):
        return guard(queries.search, q, limit)

    @app.get("/api/status")
    def status():
        return guard(queries.status)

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
