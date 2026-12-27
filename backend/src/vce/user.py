"""What belongs to the app's one user: watchlists, when they last looked, and portfolios (`holdings.py`). A small database of its own
(`config.user_db_path`), so that a rebuilt or replaced market database leaves it alone."""

from __future__ import annotations

import json
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS watchlist (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS watch_item (
  list_id INTEGER NOT NULL REFERENCES watchlist(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('company', 'segment')),
  id TEXT NOT NULL,                -- ticker or link id
  added TEXT NOT NULL,
  PRIMARY KEY (list_id, kind, id)
);
CREATE TABLE IF NOT EXISTS setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL              -- JSON
);
CREATE TABLE IF NOT EXISTS portfolio (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  cash REAL NOT NULL DEFAULT 0     -- USD
);
CREATE TABLE IF NOT EXISTS holding (
  portfolio_id INTEGER NOT NULL REFERENCES portfolio(id) ON DELETE CASCADE,
  ticker TEXT NOT NULL,            -- as the user has it; it need not be a company of the app
  shares REAL,
  value REAL,                      -- USD, for a holding without shares or without a price here
  cost REAL,                       -- USD paid per share
  PRIMARY KEY (portfolio_id, ticker)
);
"""
FIRST_LIST = "My watchlist"
COMPANY, SEGMENT = "company", "segment"
MAX_NAME = 60


class Invalid(ValueError):
    """A change the user can put right, such as a name already taken."""


def now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds")


def connect(path: str | Path) -> sqlite3.Connection:
    if str(path) != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(path, check_same_thread=False, timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys = ON")
    con.executescript(SCHEMA)
    return con


def get(con: sqlite3.Connection, key: str) -> Any:
    r = con.execute("SELECT value FROM setting WHERE key=?", (key,)).fetchone()
    return json.loads(r[0]) if r else None


def put(con: sqlite3.Connection, key: str, value: Any) -> None:
    con.execute("INSERT OR REPLACE INTO setting VALUES (?,?)", (key, json.dumps(value)))
    con.commit()


def lists(con: sqlite3.Connection) -> list[dict[str, Any]]:
    """Every list with its items as they were added; one empty list to start with."""
    if not con.execute("SELECT 1 FROM watchlist").fetchone():
        con.execute("INSERT INTO watchlist (name) VALUES (?)", (FIRST_LIST,))
        con.commit()
    out = [{**dict(r), "items": []} for r in con.execute("SELECT id, name FROM watchlist ORDER BY id")]
    by_id = {x["id"]: x["items"] for x in out}
    for r in con.execute("SELECT list_id, kind, id, added FROM watch_item ORDER BY added, rowid"):
        by_id[r["list_id"]].append({"kind": r["kind"], "id": r["id"], "added": r["added"]})
    return out


def followed(con: sqlite3.Connection, kind: str) -> list[str]:
    return [r[0] for r in con.execute("SELECT DISTINCT id FROM watch_item WHERE kind=? ORDER BY id", (kind,))]


def _name(name: str) -> str:
    name = " ".join(name.split())
    if not name or len(name) > MAX_NAME:
        raise Invalid(f"A list needs a name of up to {MAX_NAME} characters.")
    return name


def add_list(con: sqlite3.Connection, name: str) -> int:
    try:
        with con:
            return con.execute("INSERT INTO watchlist (name) VALUES (?)", (_name(name),)).lastrowid
    except sqlite3.IntegrityError as e:
        raise Invalid("There is already a list with that name.") from e


def rename_list(con: sqlite3.Connection, list_id: int, name: str) -> bool:
    try:
        with con:
            return con.execute("UPDATE watchlist SET name=? WHERE id=?", (_name(name), list_id)).rowcount > 0
    except sqlite3.IntegrityError as e:
        raise Invalid("There is already a list with that name.") from e


def delete_list(con: sqlite3.Connection, list_id: int) -> bool:
    with con:
        return con.execute("DELETE FROM watchlist WHERE id=?", (list_id,)).rowcount > 0


def follow(con: sqlite3.Connection, list_id: int, kind: str, id_: str) -> bool:
    """False when the list doesn't exist."""
    if not con.execute("SELECT 1 FROM watchlist WHERE id=?", (list_id,)).fetchone():
        return False
    with con:
        con.execute("INSERT OR IGNORE INTO watch_item VALUES (?,?,?,?)", (list_id, kind, id_, now()))
    return True


def unfollow(con: sqlite3.Connection, list_id: int, kind: str, id_: str) -> None:
    with con:
        con.execute("DELETE FROM watch_item WHERE list_id=? AND kind=? AND id=?", (list_id, kind, id_))
