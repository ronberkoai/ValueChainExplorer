# Value Chain Explorer

A map of the US-listed market, and a deep dive into the AI economy, backed by real financials. Start from the
market map, open any sector, industry or segment, see its key companies and economics, move along the chain, or
jump to any company with a click. The chain picker in the top bar switches between the whole market and the AI
value chain. Figures
are computed from SEC filings through [finkit](https://github.com/ronberkoai/finkit).

- **Whole market**: `backend/data/chains/market.yaml`, our own taxonomy of 11 sectors, 48 industries and 158
  segments, ordered upstream to downstream within each sector. Each segment lists SEC industry codes (SIC) and
  hand-picked tickers; `vce place market` fills it with the largest listed filers by revenue (10 per segment by
  default, about 1,350 companies). A company placed this way counts wholly in one segment.
- **AI value chain**: `backend/data/chains/ai.yaml`, built from the AI Value Chain Atlas. 6 pillars (raw materials to
  applications), 23 segments and 49 fine segments, about 209 listed companies. The atlas's deeper floors are kept
  as descriptive sub-segments with no figures. Leaders with no SEC filings (SK hynix, OpenAI...) are named only.
- **Resolution**: Coarse / Standard / Fine in the top bar (6, 23 or 49 segments).
- **Market map** (home): a treemap where area is each segment's revenue pool and colour a chosen metric's median,
  next to a ranking of the 23 segments.
- **Segment and company panels**: description and demand drivers, revenue pool, medians with the middle half, the
  company table with each company's share and exposure, sub-segments; for a company, every segment it is in.
- **Full tree**: every segment with its pool and margin, and the sub-segments below.
- **Navigation**: each view is a URL (`/chain/ai?link=s-memory-and-storage-silicon&co=MU`), so back/forward,
  bookmarks and the breadcrumb trail all work. `/` searches companies, segments, drivers and sub-segments;
  arrow keys move along the chain and Esc zooms out.

- **Company pages and valuation**: clicking a company opens its page (`/company/MSFT`) with tabs for Overview, Value
  chain, Financials (five 10-K years), Valuation and Peers. The Valuation tab runs QuickVal's Damodaran-style FCFF
  DCF (see below). Valuations can be saved in the browser (Saved valuations).

## Macro & markets

`/macro` shows equity (S&P 500, Nasdaq, VIX, implied ERP), rates (Treasury curve now, a month and a year ago, 2s10s,
real yield, Fed funds), credit (ICE BofA spreads with their range), the economy (CPI, core PCE, breakevens, GDP,
unemployment, M2) and sector drivers (oil, gas, copper, production, retail sales, sentiment, mortgages, dollar), over
6 months to 10 years. Each sector's segment panels show a strip of the 2-3 series that matter to it.

- **Sources**: FRED's keyless CSV download (fred.stlouisfed.org) and Damodaran's ERPbymonth.xlsx
  (pages.stern.nyu.edu). Third-party series (S&P, ICE, CBOE...) are shown with attribution, as FRED's terms require.
- **Catalogue**: `backend/data/macro.yaml` lists the series (panel, unit, year-on-year transform, rating bucket) and
  each sector's strip. A new series is a new line there, then `vce macro SERIES_ID`.
- **Storage**: `macro_observation` (series, date, value, source). `vce macro` fetches 10 years the first time, then
  only new values (re-reading the last 60 days, which FRED revises).
- **API**: `GET /api/macro?months=12`, `GET /api/macro/sectors/{sector_id}`.

## Valuation

The logic is QuickVal's, moved into finkit 0.3.0 (`finkit.damodaran`, `finkit.valuation`, `finkit.montecarlo`, on
top of `finkit.dcf`), so a company gets the same defaults and value in both apps.

- **Inputs**: `vce ingest` also stores each company's base-year financials (QuickVal's annual table: revenue, EBIT,
  taxes, interest, cash, debt, leases, equity, shares) as hidden `fin_*` observations, with the XBRL tag behind each.
  `vce damodaran` downloads Damodaran's industry datasets, T-bond rate, implied ERP and ratings table into
  `backend/data/cache/damodaran` (`--refresh` each January). The Damodaran industry comes from the SIC code and can be
  changed on the tab.
- **Defaults**: growth from the last 10-K (years 2-5 capped at 15%), margin converging to the industry's, industry
  sales-to-capital, bottom-up cost of capital (relevered beta, synthetic rating), terminal growth = risk-free rate.
  Every input shows its source and can be overridden; the overrides, price, industry and distributions live in the URL
  (`/company/MSFT?tab=valuation&price=420&o=target_margin:0.4`).
- **Results**: value per share against a typed price, the bridge from cash flows to equity value, the 10-year path,
  a 10,000-run Monte Carlo (percentiles, histogram, tornado) and a WACC by terminal growth grid.
- **API**: `POST /api/companies/{ticker}/valuation` with an optional JSON body (`price`, `industry`,
  `include_operating_leases`, `overrides`, `monte_carlo`, `runs`, `specs`). 409 means no filed financials (sample
  values are never valued) or no Damodaran data yet.
- **Live market inputs**: with macro series stored (`vce macro`), the risk-free rate is the latest 10-year Treasury
  yield, the ERP is Damodaran's latest monthly implied ERP, and the synthetic rating's default spread is Damodaran's
  January spread scaled by how much the ICE BofA spread for that rating bucket has moved since. The tab says which
  were used and switches back to Damodaran's January data (`&mkt=jan`; API body `"market_inputs": "damodaran"`).
- **Limits**: there is no price feed, so the price is typed. Foreign filers are valued in their reporting currency per
  ordinary share; convert before comparing with an ADR price. Banks and insurers get a warning (FCFF does not fit).
  A static snapshot carries each company's default valuation only.
- **Live check**: the offline tests use made-up filings and Damodaran rows. `tests/test_live_valuation.py` values
  Microsoft from its real filings and Damodaran's real files; run it with `uv run pytest -m live` and SEC_USER_AGENT
  set, or from GitHub's Actions tab (workflow `live`, which needs the repository secret `SEC_USER_AGENT`).

## Accuracy rules

- **Revenue shares.** Each placement carries `share`: the fraction of the company's revenue that comes from that
  segment. Where the company's annual filing breaks revenue out by segment or product, the placement names those
  XBRL members (`members:` in the YAML) and the share is computed from the filing (`vce segments` loads it);
  a company placed wholly in one segment has share 1; otherwise `share` is an estimate and the app marks it "est.". A segment's revenue pool is the sum of
  revenue x share, in US dollars, so Microsoft adds only its Intelligent Cloud revenue to the cloud segment.
- **Core companies.** A company is core in a segment when it is a pure play there (share at least 50% of its
  revenue) or a major player (at least 15% of the segment's pool). Both thresholds are user settings (the sliders
  button in the top bar).
- **Medians.** A segment shows a median and middle half only when at least 5 companies have the metric: core
  companies when there are 5 or more of them, else all. With 1 to 4 it lists their figures without a median; with
  none it is qualitative. Figures are always company-wide, and partial players are greyed in the table.
- **Freshness and outliers.** Every figure carries its fiscal year; a latest filing more than 18 months old is
  flagged. Values far outside a metric's usual range (capex at 3x revenue) are underlined.
- **Currency.** Revenue in EUR, CAD, TWD and others is converted at annual average rates from `data/fx.yaml`.

## Run it

Needs Python 3.12+, [uv](https://docs.astral.sh/uv/) and Node 22.

```
cd backend
uv sync
uv run vce load                      # chains + bundled sample values, into backend/data/vce.sqlite3
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce ingest   # real figures from SEC filings (a few minutes)
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce segments # revenue by reported segment, for the shares
# to re-place the whole-market companies (rewrites market.yaml's companies; review the diff):
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce place market --per-segment 10
uv run vce damodaran                 # Damodaran's datasets for valuations
uv run vce macro                     # macro and market series (FRED, Damodaran's monthly ERP); re-run to update
cd ../web && npm install && npm run build && cd ../backend
uv run vce serve                     # http://127.0.0.1:8000
```

PowerShell: `$env:SEC_USER_AGENT="Your Name you@yourdomain.com"; uv run vce ingest`.

**Static build** (no server, e.g. to share a snapshot): `uv run vce snapshot ../web/public-snapshot.json`, then in
`web/` run `npm run build:static` and copy the JSON to `web/dist-static/data.json`. The folder opens anywhere;
exposure settings are fixed at the defaults there.

For front-end work run `uv run vce serve` and, in `web/`, `npm run dev` (Vite on :5173, proxying `/api`).

`vce ingest NVDA TSM` refreshes chosen companies only. Responses are cached for a week in `backend/data/cache/`.

### Sample values

Until `vce ingest` runs, the app shows bundled sample margins for 55 companies (rough approximations typed in for
layout, not taken from filings); the others show dashes, and revenue pools stay empty. They are marked `sample` in the database and the UI shows a notice while any are on screen. A
successful ingest replaces a company's sample values.

## Data model

Structure and values are separate, so new data points never need a schema change.

| Table | Holds |
| --- | --- |
| `chain` | A value chain |
| `link` | A node of a chain at any resolution: `parent_id`, `level` (1 = coarse), `ord` along the chain |
| `company`, `membership` | Companies and the leaf links they belong to, with their revenue `share` there |
| `fx_rate` | Annual average exchange rates to US dollars |
| `metric_def` | The metric registry: label, unit, aggregation rule, display range |
| `observation` | Every value: entity (company or link), metric, fiscal year end, value, source, provenance |
| `attribute` | Free-form facts (JSON) for links and companies |

### Adding a data point

- **Computed from filings**: add a `Metric` with a calculator to `REGISTRY` in `backend/src/vce/metrics.py`
  (and any XBRL concepts it needs to `EXTRA_FLOWS` / `EXTRA_INSTANTS`), then `vce load && vce ingest`. Ratio
  metrics marked visible appear in the cards, tables and company panel automatically.
- **Entered by hand** (say a market size from a report): define it under `metrics:` in the chain YAML and put
  values under `data:` on a link or company:

```yaml
metrics:
  - {key: market_size, label: Market size, unit: amount}
links:
  - id: f-fd
    data:
      market_size: {value: 150e9, period: 2025-12-31, source: "Industry report 2025"}
```

A value entered for a link wins over the median of its companies.

### Metrics

| Metric | Formula | Link figure |
| --- | --- | --- |
| Gross margin | (Revenue - cost of revenue) / revenue | Median of key companies, middle half as the band |
| Operating margin | Operating income / revenue | Same |
| Capex % of revenue | Purchases of PP&E / revenue | Same |
| Operating working capital % of revenue | (Receivables + inventory - payables) at year end / revenue | Same |
| Revenue growth | Revenue / prior fiscal year revenue - 1 | Same |
| R&D % of revenue | R&D expense / revenue | Semis, models, applications |
| Inventory days | Year-end inventory / cost of revenue x 365 | Semis |
| Free cash flow margin | (Operating cash flow - capex) / revenue | Models, applications |
| Stock compensation % of revenue | Share-based compensation / revenue | Models, applications |
| Return on invested capital | Operating income x (1 - tax rate) / (debt + equity - cash) | Materials, energy, data centers |
| Net debt / EBITDA | (Debt - cash - short-term investments) / (operating income + D&A) | Materials, energy |
| Capex / depreciation | Capex / depreciation and amortization | Data centers |

Each pillar lists its extra metrics under `attributes.metrics` in the chain YAML. Revenue is the larger of
contract revenue and total revenue, so lessors (tower and data center REITs) count their rental income.

Companies that do not report an input (utilities have no cost of revenue) show a dash and are left out of the median.
