"""JSON API under /api, plus the built front end (web/dist) when present."""

from __future__ import annotations

import sqlite3
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from . import config, db, queries


def create_app(con: sqlite3.Connection | None = None, web_dist: Path | None = None) -> FastAPI:
    con = con or db.connect(config.db_path())
    app = FastAPI(title="Value Chain Explorer", version="0.1.0")

    def guard(fn, *args):
        try:
            return fn(con, *args)
        except queries.NotFound as e:
            raise HTTPException(404, f"Not found: {e}") from e

    @app.get("/api/metrics")
    def metrics():
        return queries.metric_defs(con)

    @app.get("/api/chains")
    def chains():
        return queries.chains(con)

    @app.get("/api/chains/{chain_id}")
    def chain(chain_id: str, level: int | None = Query(None, ge=1)):
        return guard(queries.chain_view, chain_id, level)

    @app.get("/api/links/{link_id}")
    def link(link_id: str):
        return guard(queries.link_view, link_id)

    @app.get("/api/companies/{ticker}")
    def company(ticker: str):
        return guard(queries.company_view, ticker)

    @app.get("/api/search")
    def search(q: str = "", limit: int = Query(8, ge=1, le=50)):
        return queries.search(con, q, limit)

    @app.get("/api/status")
    def status():
        return queries.status(con)

    dist = web_dist if web_dist is not None else config.web_dist()
    if (dist / "index.html").exists():
        app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        def spa(path: str):
            f = dist / path
            if path and f.is_file() and dist in f.resolve().parents:
                return FileResponse(f)
            return FileResponse(dist / "index.html")  # client-side routes such as /chain/semis

    return app
