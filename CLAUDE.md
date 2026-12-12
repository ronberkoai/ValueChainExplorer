# Value Chain Explorer

Visual explorer of public-company value chains: start from a company, see it in its chain with each link's key
companies and economics, move along the chain, change its resolution. README.md has setup and the data model.

## Commands
- Backend (from `backend/`): `uv sync` · tests `uv run pytest -q` · lint `uv run ruff check . && uv run ruff format .`
- Data: `uv run vce load` (chain YAML + sample values) · `SEC_USER_AGENT="Name you@domain" uv run vce ingest`
- Serve: `uv run vce serve` (API on :8000, plus `web/dist` when built)
- Web (from `web/`): `npm install` · dev `npm run dev` (proxies /api to :8000) · `npm test` · `npm run typecheck`

## Layout
- `backend/data/chains/*.yaml` - chain definitions (links as a tree; depth = resolution; companies on leaf links).
- `backend/src/vce/metrics.py` - metric registry and XBRL calculators. New data point = new `Metric` entry.
- `backend/src/vce/db.py` - SQLite schema; values are rows in `observation`, never new columns.
- `backend/src/vce/queries.py` - read side and link aggregation (median and middle half of key companies).
- `backend/src/vce/ingest.py` - SEC ingest through finkit, and the sample-data loader.
- `web/src/Explorer.tsx` - main view; page state lives in the URL. `trail.ts` - breadcrumb history.

## Rules
- SEC access goes through finkit (pinned in `backend/pyproject.toml`); add missing XBRL concepts in
  `metrics.EXTRA_*` first, then upstream them to finkit with a release.
- Every leaf link lists at least 5 key companies; `chains.parse` enforces it. Quote tickers YAML reads as booleans (ON).
- Sample values are marked `source = 'sample'` and the UI says so; never present them as filed figures.
- Every logic change gets an offline test; tests never call EDGAR (mark live ones `live`).
- Never read, print or commit `.env` or `SEC_USER_AGENT` values.
