# Value Chain Explorer

Visual explorer of the AI value chain backed by SEC financials: market map, chain view by pillar, segment and
company panels, full tree; adjustable resolution and exposure rules. README.md has setup and the data model.

## Commands
- Backend (from `backend/`): `uv sync` · tests `uv run pytest -q` · lint `uv run ruff check . && uv run ruff format .`
- Data: `uv run vce load` (chain YAML + sample values) · `SEC_USER_AGENT="Name you@domain" uv run vce ingest` (then
  `vce segments`, `vce customers`, `vce geography`) · `uv run vce damodaran` (Damodaran datasets for valuations) ·
  `MASSIVE_API_KEY=... uv run vce prices` (closes, splits, market cap, EV, multiples) · `vce quarters` (quarters alone) ·
  `vce closes` (daily closes; first run 1 h 45 min, later ones only new days) · `vce signals` (early signals, after new quarters) · `uv run vce check` (data check) ·
  `uv run vce macro` (FRED and Damodaran monthly ERP series; `backend/data/macro.yaml` lists them)
- Live: `uv run vce live` (serve + scheduled refreshes) · `vce refresh [steps]` (once: filings regions closes macro damodaran signals check brief)
- Cloudflare (from `cloudflare/`): `npm install` · `npm test` · `npm run typecheck` · `npm run dev` (README, On Cloudflare)
- Serve: `uv run vce serve` (API on :8000, plus `web/dist` when built)
- Web (from `web/`): `npm install` · dev `npm run dev` (proxies /api to :8000) · `npm test` · `npm run typecheck`

## Layout
- `backend/data/chains/market.yaml` - the whole market (sector > industry > segment); segments carry `sic` codes
  and `include` tickers (and optionally a `damodaran` industry for valuations), and `vce place market` (`place.py`) writes their companies from SEC data.
- `backend/data/chains/ai.yaml` - the AI chain (links as a tree; depth = resolution; companies on leaf links with
  a revenue `share`, and `members` when the share comes from reported segment revenue; `others` = leaders without SEC filings). `backend/data/fx.yaml` - FX rates.
- `backend/data/flows/<chain>.yaml` - who supplies whom between leaf segments (optional mediators, supporting inputs, end
  customers), loaded by `flows.py`. A new or renamed leaf needs flows too (a test checks every leaf is connected).
- `backend/src/vce/customers.py` - customers in annual reports (`vce customers`): filed figures in the company attribute `customers`, matched
  through `backend/data/customers.yaml` into the `customer_link` table on every load. Links between two named companies,
  kept apart from the hand-drawn flows; unnamed customers are never links. `web/src/Customers.tsx` is the company tab.
- `backend/src/vce/geography.py` - revenue by place from an annual report's XBRL: names to countries (`backend/data/regions.yaml`), and the reading of a table that
  adds up without double counting. `exposure.py` stores it (`vce geography`: company attribute `geography`, metrics `geo_*` for known shares only) and serves
  `/api/chains/{id}/geography`. A share is a number or a range [at least, at most]; never show a range's end as the figure. `web/src/geography.ts` rolls it up by
  segment, `Geography.tsx` is the Regions page, segment strip and company tab. Shock events use it through `region`, `by` and `pick` in `shocks.yaml`.
- `backend/data/corrections.yaml` (`corrections.py`) - values no filing gives in a usable form (ADS ratios, share counts),
  each with a reason and source, and data-check findings that were `reviewed`.
- `backend/src/vce/metrics.py` - metric registry and XBRL calculators. New data point = new `Metric` entry.
- `backend/src/vce/sectors.py` - bank, insurer and property figures (ROE, NIM, efficiency, combined and loss ratio, FFO): concepts, formulas and
  which company gets which (`applies`). A REIT with its own tag for gains, or a company a figure misleads: `corrections.yaml`
  (`property_gains`, `without`). `web/src/screen.ts` `sectorKeys` decides where they replace margins.
- `backend/src/vce/db.py` - SQLite schema; values are rows in `observation`, never new columns.
- `backend/src/vce/queries.py` - read side: revenue pools, core companies (`Rules`), medians, search.
- `backend/src/vce/ingest.py` - SEC ingest through finkit, and the sample-data loader.
- `backend/src/vce/filings.py` - one company's filed facts, corrected (currency, scale, corrections.yaml) with its share
  count; the only place that decides shares and ADS ratios.
- `backend/src/vce/health.py` - the data check run after each load; `web/src/DataHealth.tsx` shows it.
- `backend/src/vce/valuation.py` - company valuation: stores base-year `fin_*` financials at ingest, runs QuickVal's
  DCF and Monte Carlo through `finkit.valuation` / `finkit.montecarlo`. Valuation logic changes go in finkit, then
  in `web/src/engine.ts` (the browser copy static snapshots use) with `tests/engine_cases.py` regenerated.
- `backend/src/vce/equity.py` - the return-on-equity model for banks, insurers, lenders (`equity`) and property companies (`ffo`); `method` picks
  the model, `valuation.run` and `scenario.py` dispatch on it. `web/src/equity.ts` is its copy, checked by the same parity cases.
- `backend/src/vce/market.py` - share prices (`vce prices`) and market cap, net debt, EV and multiples.
- `backend/src/vce/quarters.py` - fiscal quarters from the filings (as first reported, `prior` = a year earlier in the same
  reports), segment view by calendar quarter; `closes.py` - daily closes, price returns against segment and S&P 500.
  `backend/data/listings.yaml`: ticker changes, and spin-offs Massive doesn't list.
  `web/src/Trends.tsx` + `trends.ts`: the company's Trends tab and a segment's Quarters / Share prices (`History.tsx`).
- `backend/src/vce/screen.py` - every company's current figures in one table (`/api/screener`); `queries.current` decides which figures are too old to use anywhere.
  `web/src/screen.ts` has the logic (filters, peer groups, percentiles, presets), `Screener.tsx` and `Compare.tsx` the pages.
  A new visible metric with a median shows up in both by itself; put it in a group in `screen.ts` (`GROUPS`).
- `backend/src/vce/scenario.py` - every company's default valuation inputs in one table (`/api/scenarios`), from `valuation.start`, and who is
  left out. `web/src/scenario.ts` has the logic (shifts, presets, calibration to today's price, implied growth and margin), `Scenarios.tsx` the page.
- `backend/src/vce/profit.py` - profit pool of every segment by period, with concentration (`/api/chains/{id}/profit`). `web/src/profit.ts` has the
  shares and the bottleneck rule, `Profit.tsx` the page; `Network.tsx` marks bottlenecks with `bn=1`.
- `backend/src/vce/segprofit.py` - profit by reported business segment (`vce segments` stores it as the company attribute `segment_profit`) and the
  operating margin of every placement from it (`Margins`, used by profit, shock, screen and the company page). `profit:` on a chain YAML company names the
  reported segments when they are not its `members`; when a company changes its segments, update both.
- `backend/data/shocks.yaml` - the shock simulator's events (which leaf segments each hits, how, by how much, why), known purchase shares and
  pass-through; a renamed leaf must be renamed here too (a test checks). `backend/src/vce/shock.py` estimates how much every segment buys from
  every other (`/api/chains/{id}/shock`); `web/src/shock.ts` spreads a shock over it, `Shock.tsx` is the page.
- `backend/src/vce/signals.py` - early signals: lead tests on every flow and named customer, simulated p-values, false discovery rate, unlinked pairs as
  the yardstick; stored in `signal_result` by `vce signals` (`/api/signals/{chain or customers}`). The signals (`SPECS`) and rules are fixed
  in advance: don't tune them to get more leads. `web/src/signals.ts` has the wording, `Signals.tsx` the page.
- `backend/src/vce/macro.py` - macro series: fetch (FRED CSV, Damodaran ERP), `macro_observation` table, transformed and
  derived series (`Reader`), Macro page read side, the grid for correlations (`aligned`), live valuation inputs (10Y,
  monthly ERP, rating-bucket spread scaling). New series = a line in `backend/data/macro.yaml`.
- `web/src/Macro.tsx` (dashboard, sector strip), `MacroCorr.tsx` (correlations), `MacroChart.tsx`, `macro.ts` (formats,
  readings), `correlate.ts` (the correlation maths: always on changes, never levels).
- `backend/src/vce/refresh.py` - refresh steps (`STEPS`), the run log, the lock that allows one at a time, `Scheduler` (runs `vce refresh` as its own
  process). `newfilings.py` - SEC daily index into table `filing`, and which companies to load again. `track.py` - figures when they change
  (`figure_change`). A new data source that should stay current = a new step.
- `backend/src/vce/user.py` - watchlists, in a database of their own (`user.sqlite3`); `watch.py` - what changed (`/api/watch/...`); `auth.py` - the login
  (`VCE_PASSWORD`) and the refusal of requests from other sites. `web/src/watch.ts` has the shared state and the wording, `Watchlist.tsx` the page,
  `Follow.tsx` the button, `Refresh.tsx` the refresh status. All of it is hidden in static snapshots.
- `backend/src/vce/holdings.py` - portfolios, in the user database (`/api/portfolio`); `cloudflare/src/holdings.ts` has the same rules: change both. Holdings are
  private: request bodies only, never in a URL, a log, KV, the snapshot or a test's real data. `web/src/portfolio.ts` works out everything about them (stages,
  customers, regions, shocks) from the other pages' data, `portfolioimport.ts` reads pasted lines and broker files, `Portfolio.tsx` is the page.
- `backend/src/vce/brief.py` - the weekly brief and the alerts (last refresh step; `vce cloud brief` on GitHub): built on `watch.report`, kept as one user
  setting (`brief_state`), thresholds and weights at the top. `words.py` has the wording (filing names as in `watch.ts`, a test checks), `mail.py` the emails
  (SMTP, `MAIL_*`). `web/src/Brief.tsx` + `brief.ts` the page, `cloudflare/src/brief.ts` its settings. Never print what is followed: the Actions log is public.
- `cloudflare/` - the Worker of the app on Cloudflare: login (`login.ts`, as `auth.py`), watchlists (`lists.ts`, as `user.py`), refresh status. The pages are
  the static build in mode `cloud` (`OWN` in `static.ts`: the user's own app, not a shared snapshot) with `vce snapshot --live`. `cloud.py` keeps the
  database in Workers KV between the runs of `.github/workflows/publish.yml`. `web/src/watchlocal.ts` is the browser's copy of `watch.py`: change both
  and regenerate `tests/watch_cases.py`.
- `Dockerfile`, `compose.yaml`, `.env.example` - the live app on a server (README, Live app).
- `web/src/shell.tsx` - top bar, trail, settings; `MarketMap.tsx`, `Explorer.tsx` (chain view), `Tree.tsx`.
  `flows.ts` (roll-up, routes, layout of the network), `FlowStrip.tsx` (before/after strip), `Network.tsx`, `Hex.tsx`.
  `Company.tsx` (company page tabs), `Valuation.tsx` + `valuation.ts` (Valuation tab), `Saved.tsx`.
  Page state lives in the URL. `trail.ts` - breadcrumb history.

## Rules
- SEC access goes through finkit (pinned in `backend/pyproject.toml`); add missing XBRL concepts in
  `metrics.EXTRA_*` first, then upstream them to finkit with a release.
- Medians need at least 5 companies with the metric; fewer shows figures only. A company's shares must not add up
  to more than 1 (`chains.parse` enforces it). Quote tickers YAML reads as booleans (ON).
- Sample values are marked `source = 'sample'` and the UI says so; never present them as filed figures.
- Every logic change gets an offline test; tests never call EDGAR (mark live ones `live`).
- Valuations use today's market inputs by default when macro series are stored (`market_inputs`); `engine.ts` mirrors it.
- Never read, print or commit `.env`, `SEC_USER_AGENT` or `MASSIVE_API_KEY` values.

## Working rules (cost)
- One thread per feature: take new feature requests in a fresh thread (ask the coordinator for one) rather than in
  a long-running thread. A new thread gets its context from this file, README.md, the code, git history and the
  coordinator's brief.
- Data refreshes are their own task: don't run `vce ingest`, `vce prices` or a database copy as part of a feature
  unless the feature needs new data. The shared database is `/mnt/project-files/data/vce.sqlite3`.
- Don't rebuild or republish the preview unless asked; open the PR and offer the preview in one line.
