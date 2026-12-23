"""Hand-checked corrections for what a filing's tags leave out or get wrong (data/corrections.yaml)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import date
from decimal import Decimal
from pathlib import Path
from typing import Any

from finkit import xbrl

from . import config


@dataclass(frozen=True)
class Correction:
    ads: Decimal | None = None  # ordinary shares per listed ADS
    class_ratios: dict[str, Decimal] = field(default_factory=dict)
    exclude: tuple[str, ...] = ()
    basis: str | None = None
    shares: tuple[Decimal, date] | None = None
    revenue: str | None = None
    facts: tuple[dict[str, Any], ...] = ()
    common: bool = True
    property_gains: tuple[str, ...] = ()  # a REIT's own concepts for gains on property (sectors.own_gains)
    without: tuple[str, ...] = ()  # metrics whose definition doesn't fit the company
    reviewed: dict[str, str] = field(default_factory=dict)  # data-health check -> why it is no error
    note: str = ""  # unusual, but as filed
    reason: str = ""
    source: str = ""

    def flows(self) -> dict[str, list[str]]:
        """The flow concepts to read revenue from, in place of finkit's lists."""
        return {"revenue": [self.revenue], "revenues_total": []} if self.revenue else {}

    def apply(self, cf: dict[str, Any]) -> dict[str, Any]:
        """Company facts with the corrected values added."""
        if not self.facts:
            return cf
        extra: dict[str, Any] = {}
        for f in self.facts:
            ns, name = f["concept"].split(":")
            row = {k: str(v) if isinstance(v, date) else v for k, v in f.items() if k not in ("concept", "unit")}
            extra.setdefault(ns, {}).setdefault(name, {"units": {}})["units"].setdefault(f["unit"], []).append(row)
        return xbrl.merge_facts(cf, {"facts": extra})


KEYS = {*Correction.__dataclass_fields__}


def parse(doc: dict[str, Any]) -> dict[str, Correction]:
    out = {}
    for ticker, c in doc.items():
        if not isinstance(ticker, str):
            raise ValueError(f"Quote the ticker {ticker!r}: YAML reads it as {type(ticker).__name__}")
        if unknown := set(c) - KEYS:
            raise ValueError(f"{ticker}: unknown correction {', '.join(sorted(unknown))}")
        if set(c) - {"reviewed", "note"} and not c.get("reason"):
            raise ValueError(f"{ticker}: a correction needs a reason")
        shares = c.get("shares")
        out[ticker] = Correction(
            ads=Decimal(str(c["ads"])) if "ads" in c else None,
            class_ratios={k: Decimal(str(v)) for k, v in c.get("class_ratios", {}).items()},
            exclude=tuple(c.get("exclude", ())),
            basis=c.get("basis"),
            shares=(Decimal(str(shares["value"])), shares["as_of"]) if shares else None,
            revenue=c.get("revenue"),
            facts=tuple(c.get("facts", ())),
            common=c.get("common", True),
            property_gains=tuple(c.get("property_gains", ())),
            without=tuple(c.get("without", ())),
            reviewed=c.get("reviewed", {}),
            note=c.get("note", ""),
            reason=c.get("reason", ""),
            source=c.get("source", ""),
        )
    return out


def load(path: str | Path | None = None) -> dict[str, Correction]:
    import yaml

    p = Path(path) if path is not None else config.corrections_file()
    return parse(yaml.safe_load(p.read_text(encoding="utf-8")) or {}) if p.exists() else {}
