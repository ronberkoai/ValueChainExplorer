"""SQLite storage. Structure (chains, links, memberships) is separate from values (observations).

New data points never need a schema change: a metric is a row in `metric_def` and its values are rows in
`observation`, keyed by (entity_type, entity_id, metric_key, period_end).
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS chain (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS link (
  id TEXT PRIMARY KEY,
  chain_id TEXT NOT NULL REFERENCES chain(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES link(id) ON DELETE CASCADE,
  level INTEGER NOT NULL,          -- 1 coarse .. N fine
  ord INTEGER NOT NULL,            -- position along the chain within its level
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS link_chain_level ON link(chain_id, level, ord);
CREATE TABLE IF NOT EXISTS company (
  ticker TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  cik INTEGER,
  sic INTEGER,
  sic_description TEXT,
  country TEXT,
  fiscal_year_end TEXT
);
CREATE TABLE IF NOT EXISTS membership (
  ticker TEXT NOT NULL REFERENCES company(ticker) ON DELETE CASCADE,
  link_id TEXT NOT NULL REFERENCES link(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'key',
  share REAL,                      -- estimated fraction of the company's revenue from this link (NULL = unknown)
  members TEXT,                    -- JSON list of XBRL segment members that make up the share, if reported
  profit TEXT,                     -- JSON list of reported segments whose margin stands for this one (segprofit.py)
  PRIMARY KEY (ticker, link_id)
);
CREATE TABLE IF NOT EXISTS flow (
  id INTEGER PRIMARY KEY,
  chain_id TEXT NOT NULL REFERENCES chain(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL REFERENCES link(id) ON DELETE CASCADE,   -- the seller, a leaf link
  to_id TEXT NOT NULL REFERENCES link(id) ON DELETE CASCADE,     -- the buyer, a leaf link
  kind TEXT NOT NULL DEFAULT 'supply',                           -- 'supply' or 'enable' (a supporting input)
  what TEXT NOT NULL,                                            -- what moves
  via TEXT NOT NULL DEFAULT '[]',                                -- JSON list of optional mediators (leaf links)
  note TEXT
);
CREATE INDEX IF NOT EXISTS flow_chain ON flow(chain_id);
CREATE TABLE IF NOT EXISTS customer_link (   -- customers named or numbered in annual reports (customers.py)
  seller TEXT NOT NULL REFERENCES company(ticker) ON DELETE CASCADE,
  member TEXT NOT NULL,            -- the XBRL member, e.g. crus:AppleMember
  scope TEXT NOT NULL DEFAULT '',  -- the part of the business the share is of ('' = all revenue)
  kind TEXT NOT NULL,              -- named, government, unnamed ("Customer One"), group ("Ten Largest"), unreviewed
  name TEXT NOT NULL,
  buyer TEXT REFERENCES company(ticker) ON DELETE SET NULL,   -- when the customer is a company in the app
  share REAL,                      -- of the seller's revenue in the fiscal year; NULL when only receivables are given
  prior1 REAL,                     -- the same one and two fiscal years earlier
  prior2 REAL,
  receivables REAL,                -- of the seller's year-end receivables
  in_text INTEGER NOT NULL DEFAULT 0,  -- the tag hides the name, the report's text gives it (data/customers.yaml)
  period TEXT NOT NULL,            -- fiscal year end
  PRIMARY KEY (seller, member, scope)
);
CREATE INDEX IF NOT EXISTS customer_buyer ON customer_link(buyer);
CREATE TABLE IF NOT EXISTS fx_rate (
  currency TEXT NOT NULL,          -- ISO code, e.g. EUR
  year INTEGER NOT NULL,
  usd REAL NOT NULL,               -- US dollars per unit, annual average
  source TEXT NOT NULL,
  PRIMARY KEY (currency, year)
);
CREATE TABLE IF NOT EXISTS metric_def (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  short TEXT NOT NULL,
  unit TEXT NOT NULL,              -- 'ratio' (shown as %), 'amount', 'count', ...
  description TEXT NOT NULL DEFAULT '',
  higher_is_better INTEGER,        -- 1, 0 or NULL when neither
  aggregation TEXT NOT NULL DEFAULT 'median',   -- how link values roll up from companies; 'none' to skip
  visible INTEGER NOT NULL DEFAULT 1,
  axis_min REAL,                   -- display range hints for bars and tracks
  axis_max REAL,
  ord INTEGER NOT NULL DEFAULT 100,
  source TEXT NOT NULL DEFAULT 'registry'       -- 'registry' (computed) or 'manual' (entered values)
);
CREATE TABLE IF NOT EXISTS observation (
  entity_type TEXT NOT NULL,       -- 'company' or 'link'
  entity_id TEXT NOT NULL,
  metric_key TEXT NOT NULL REFERENCES metric_def(key) ON DELETE CASCADE,
  period_end TEXT NOT NULL,        -- ISO date of the fiscal year end
  value REAL,
  unit TEXT,
  source TEXT NOT NULL,            -- 'sec', 'sample', 'manual: <where>'
  detail TEXT,                     -- provenance, e.g. finkit Fact.quote() lines
  computed_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (entity_type, entity_id, metric_key, period_end)
);
CREATE TABLE IF NOT EXISTS attribute (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,             -- JSON
  PRIMARY KEY (entity_type, entity_id, key)
);
CREATE TABLE IF NOT EXISTS quarter (           -- one fiscal quarter of a company (quarters.py)
  ticker TEXT NOT NULL REFERENCES company(ticker) ON DELETE CASCADE,
  period_end TEXT NOT NULL,        -- ISO date the fiscal quarter ended
  period_start TEXT NOT NULL,
  calendar TEXT NOT NULL,          -- the calendar quarter it is compared in, e.g. 2026Q3
  filed TEXT NOT NULL,             -- when its revenue was first reported
  form TEXT NOT NULL,
  accn TEXT NOT NULL,
  unit TEXT NOT NULL,              -- reporting currency
  PRIMARY KEY (ticker, period_end)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS quarter_calendar ON quarter(calendar);
CREATE TABLE IF NOT EXISTS quarter_source (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL UNIQUE        -- XBRL concept, and how the quarter was worked out from it
);
CREATE TABLE IF NOT EXISTS quarter_value (
  ticker TEXT NOT NULL,
  item TEXT NOT NULL,              -- see ITEMS
  period_end TEXT NOT NULL,
  value REAL NOT NULL,
  prior REAL,                      -- the same quarter a year earlier, from the same reports (flows only)
  source_id INTEGER NOT NULL REFERENCES quarter_source(id),
  PRIMARY KEY (ticker, item, period_end),
  FOREIGN KEY (ticker, period_end) REFERENCES quarter(ticker, period_end) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS close_day (         -- daily closes (closes.py)
  ticker TEXT NOT NULL REFERENCES company(ticker) ON DELETE CASCADE,
  day TEXT NOT NULL,
  close REAL NOT NULL,             -- US dollars, as traded (not split-adjusted)
  PRIMARY KEY (ticker, day)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS close_fetched (
  day TEXT PRIMARY KEY,
  companies INTEGER NOT NULL       -- closes stored; 0 on a market holiday
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS signal_result (     -- which stages move first (signals.py), worked out from the quarters
  scope TEXT PRIMARY KEY,          -- a chain id, or 'customers'
  stamp TEXT NOT NULL,             -- JSON: the quarters it was made from, to tell when it is out of date
  result TEXT NOT NULL             -- JSON, as the API returns it
);
CREATE TABLE IF NOT EXISTS filing (            -- what companies filed with the SEC lately (newfilings.py)
  ticker TEXT NOT NULL REFERENCES company(ticker) ON DELETE CASCADE,
  accession TEXT NOT NULL,
  form TEXT NOT NULL,
  filed TEXT NOT NULL,             -- the day it was filed
  found TEXT NOT NULL,             -- when a refresh first saw it (UTC)
  period TEXT,                     -- the period it reports on
  items TEXT,                      -- 8-K item numbers, e.g. '2.02,9.01'; NULL until its details are read
  url TEXT NOT NULL,
  figures TEXT NOT NULL,           -- 'none' (no figures in this form), 'pending' (to be loaded) or 'loaded'
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ticker, accession)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS filing_filed ON filing(filed);
CREATE TABLE IF NOT EXISTS filing_day (        -- the SEC daily indexes read
  day TEXT PRIMARY KEY,
  filings INTEGER NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS figure_change (     -- a figure as it stood from `at` until its next row (track.py)
  kind TEXT NOT NULL,              -- 'company' or 'segment'
  id TEXT NOT NULL,
  metric TEXT NOT NULL,            -- a metric key, or 'pool_usd'
  at TEXT NOT NULL,                -- UTC
  value REAL,
  period TEXT,
  PRIMARY KEY (kind, id, metric, at)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS refresh_run (       -- scheduled and manual data refreshes (refresh.py)
  id INTEGER PRIMARY KEY,
  cause TEXT NOT NULL,             -- 'schedule', 'button' or 'command'
  started TEXT NOT NULL,           -- UTC
  finished TEXT,
  status TEXT NOT NULL,            -- 'running', 'ok', 'partial' (a step failed) or 'stopped'
  steps TEXT NOT NULL              -- JSON: [{key, label, status, text}]
);
"""


def connect(path: str | Path) -> sqlite3.Connection:
    if str(path) != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, check_same_thread=False, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    con.executescript(SCHEMA)
    _migrate(con)
    return con


def _migrate(con: sqlite3.Connection) -> None:
    """Bring databases made by older versions up to date (additive changes only)."""
    cols = {r[1] for r in con.execute("PRAGMA table_info(membership)")}
    if "share" not in cols:
        con.execute("ALTER TABLE membership ADD COLUMN share REAL")
    if "members" not in cols:
        con.execute("ALTER TABLE membership ADD COLUMN members TEXT")
    if "profit" not in cols:
        con.execute("ALTER TABLE membership ADD COLUMN profit TEXT")
    con.commit()
