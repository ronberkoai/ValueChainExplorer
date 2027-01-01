"""Settings from environment variables (the app reads them; finkit never does)."""

from __future__ import annotations

import os
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]
ROOT = BACKEND.parent


def db_path() -> Path:
    return Path(os.environ.get("VCE_DB", BACKEND / "data" / "vce.sqlite3"))


def user_db_path() -> Path:
    """Watchlists and the like: kept apart from the market data, so that replacing the database keeps them."""
    return Path(os.environ.get("VCE_USER_DB", db_path().with_name("user.sqlite3")))


def chains_dir() -> Path:
    return Path(os.environ.get("VCE_CHAINS", BACKEND / "data" / "chains"))


def flows_dir() -> Path:
    return Path(os.environ.get("VCE_FLOWS", BACKEND / "data" / "flows"))


def shocks_file() -> Path:
    return Path(os.environ.get("VCE_SHOCKS", BACKEND / "data" / "shocks.yaml"))


def sample_file() -> Path:
    return BACKEND / "data" / "sample" / "observations.csv"


def predecessors_file() -> Path:
    return BACKEND / "data" / "predecessors.yaml"


def ciks_file() -> Path:
    return BACKEND / "data" / "ciks.yaml"


def corrections_file() -> Path:
    return BACKEND / "data" / "corrections.yaml"


def listings_file() -> Path:
    return BACKEND / "data" / "listings.yaml"


def customers_file() -> Path:
    return BACKEND / "data" / "customers.yaml"


def regions_file() -> Path:
    return BACKEND / "data" / "regions.yaml"


def fx_file() -> Path:
    return BACKEND / "data" / "fx.yaml"


def cache_dir() -> Path:
    return Path(os.environ.get("VCE_CACHE", BACKEND / "data" / "cache" / "edgar"))


def damodaran_dir() -> Path:
    return Path(os.environ.get("VCE_DAMODARAN", BACKEND / "data" / "cache" / "damodaran"))


def macro_file() -> Path:
    return Path(os.environ.get("VCE_MACRO", BACKEND / "data" / "macro.yaml"))


def web_dist() -> Path:
    return Path(os.environ.get("VCE_WEB_DIST", ROOT / "web" / "dist"))


def sec_user_agent() -> str | None:
    return os.environ.get("SEC_USER_AGENT")


def massive_api_key() -> str | None:
    """Key for Massive's (formerly Polygon.io) market data API, used by `vce prices`."""
    return os.environ.get("MASSIVE_API_KEY") or None


def password() -> str | None:
    """Password of the app's one user; needed when it can be reached from other devices."""
    return os.environ.get("VCE_PASSWORD") or None


def app_url() -> str | None:
    """Where the app is reached, for the links in emails."""
    site = os.environ.get("VCE_SITE")
    return os.environ.get("VCE_URL") or (f"https://{site}" if site else None)


def refresh_at() -> str:
    """Times of day of the scheduled refreshes, comma-separated, in `refresh_tz`."""
    return os.environ.get("VCE_REFRESH_AT", "07:00,18:00")


def refresh_tz() -> str:
    return os.environ.get("VCE_REFRESH_TZ", "America/New_York")
