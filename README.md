# Value Chain Explorer

Start from a public company, see it placed in its value chain, and move along the chain or jump to any
company with a click. Every link and company shows gross margin, operating margin, capex % of revenue and
operating working capital % of revenue, computed from SEC filings through
[finkit](https://github.com/ronberkoai/finkit).

- **Chains** are YAML files in `backend/data/chains/`. The first one, semiconductors and AI compute, has three
  resolutions: 4 coarse stages, 8 standard links and 11 fine links, with 6 to 11 companies on every fine link
  (99 companies, all SEC filers).
- **Resolution**: Coarse / Standard / Fine in the top bar. Companies sit on fine links; coarser links roll them
  up, so figures always add up.
- **Navigation**: each view is a URL (`/chain/semis?level=2&link=s-fd&co=TSM`), so back/forward, bookmarks and the
  breadcrumb trail of visited pages all work.

## Run it

Needs Python 3.12+, [uv](https://docs.astral.sh/uv/) and Node 22.

```
cd backend
uv sync
uv run vce load                      # chains + bundled sample values, into backend/data/vce.sqlite3
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce ingest   # real figures from SEC filings (a few minutes)
cd ../web && npm install && npm run build && cd ../backend
uv run vce serve                     # http://127.0.0.1:8000
```

PowerShell: `$env:SEC_USER_AGENT="Your Name you@yourdomain.com"; uv run vce ingest`.

For front-end work run `uv run vce serve` and, in `web/`, `npm run dev` (Vite on :5173, proxying `/api`).

`vce ingest NVDA TSM` refreshes chosen companies only. Responses are cached for a week in `backend/data/cache/`.

### Sample values

Until `vce ingest` runs, the app shows bundled sample figures for the original 55 companies (rough approximations
typed in for layout, not taken from filings); the others show dashes. They are marked `sample` in the database and the UI shows a notice while any are on screen. A
successful ingest replaces a company's sample values.

## Data model

Structure and values are separate, so new data points never need a schema change.

| Table | Holds |
| --- | --- |
| `chain` | A value chain |
| `link` | A node of a chain at any resolution: `parent_id`, `level` (1 = coarse), `ord` along the chain |
| `company`, `membership` | Companies and the leaf links they belong to |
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

Companies that do not report an input (banks have no cost of revenue) show a dash and are left out of the median.
