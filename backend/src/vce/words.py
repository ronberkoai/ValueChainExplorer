"""The wording of the brief and its emails: filings, results and figures as text. The Watchlist page has the same words in
web/src/watch.ts and format.ts; tests/test_brief.py checks that the names of filings are the same in both."""

from __future__ import annotations

from datetime import date
from typing import Any

MINUS = "−"

FORMS = {
    "10-K": "Annual report",
    "10-KT": "Annual report for a changed fiscal year",
    "20-F": "Annual report",
    "40-F": "Annual report",
    "10-Q": "Quarterly report",
    "6-K": "Report to foreign investors",
    "8-K": "Company news",
    "NT 10-K": "Annual report will be late",
    "NT 20-F": "Annual report will be late",
    "NT 10-Q": "Quarterly report will be late",
    "DEF 14A": "Proxy statement",
    "DEFM14A": "Proxy statement on a merger",
    "PREM14A": "Draft proxy statement on a merger",
    "S-1": "Registration of new securities",
    "S-3": "Registration of new securities",
    "S-3ASR": "Registration of new securities",
    "F-1": "Registration of new securities",
    "F-3": "Registration of new securities",
    "F-3ASR": "Registration of new securities",
    "S-4": "Registration of shares for a merger or exchange",
    "F-4": "Registration of shares for a merger or exchange",
    "10-12B": "Registration of a spin-off's shares",
    "SC TO-T": "Tender offer by a buyer",
    "SC TO-I": "Offer to buy back shares",
    "SC 14D9": "Reply to a tender offer",
    "25": "Security leaves the exchange",
    "25-NSE": "Security leaves the exchange",
    "15-12B": "End of SEC reporting",
    "15-12G": "End of SEC reporting",
}
# What an 8-K is about, by item number; exhibits (9.01) say nothing on their own
ITEMS = {
    "1.01": "New major agreement",
    "1.02": "Major agreement ended",
    "1.03": "Bankruptcy",
    "1.05": "Cybersecurity incident",
    "2.01": "Acquisition or sale completed",
    "2.02": "Results",
    "2.03": "New debt",
    "2.04": "Debt due early",
    "2.05": "Restructuring costs",
    "2.06": "Write-down",
    "3.01": "Listing notice",
    "3.02": "Shares sold privately",
    "3.03": "Change to shareholders' rights",
    "4.01": "Change of auditor",
    "4.02": "Past accounts not to be relied on",
    "5.01": "Change of control",
    "5.02": "Change of directors or officers",
    "5.03": "Change to the bylaws or fiscal year",
    "5.07": "Shareholder vote",
    "7.01": "Information for investors",
    "8.01": "Other events",
}


def filing_title(form: str, items: list[str]) -> str:
    base = form.removesuffix("/A")
    about = [ITEMS[i] for i in items if i in ITEMS] if base == "8-K" else []
    title = ", ".join(about) or FORMS.get(base, form)
    return f"{title} (amended)" if form.endswith("/A") else title


def pct(v: float, digits: int = 0) -> str:
    text = f"{abs(v) * 100:.{digits}f}"
    return (MINUS if v < 0 and float(text) else "") + text + "%"


def signed(v: float, digits: int = 0) -> str:
    text = pct(v, digits)
    return "+" + text if v > 0 and float(text[:-1]) else text


def points(v: float) -> str:
    """A change in a ratio: "+2.1 points"."""
    return f"{MINUS if v < 0 else '+'}{abs(v) * 100:.1f} points"


def times(v: float) -> str:
    return f"{MINUS if v < 0 else ''}{abs(v):.1f}x"


def money(v: float, unit: str = "USD") -> str:
    a = abs(v)
    d, suffix = next(((d, s) for d, s in ((1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")) if a >= d), (1, ""))
    text = f"{a / d:.{0 if a / d >= 100 else 1}f}{suffix}"
    return (MINUS if v < 0 else "") + (f"${text}" if unit == "USD" else f"{text} {unit}")


def quarter(calendar: str) -> str:
    return f"Q{calendar[5]} {calendar[:4]}"


def day(iso: str) -> str:
    d = date.fromisoformat(iso[:10])
    return f"{d.day} {d:%b}"


def span(first: str, last: str) -> str:
    """ "21 to 27 Dec", "28 Nov to 4 Dec"."""
    a, b = day(first), day(last)
    return b if a == b else f"{a.split()[0] if a.split()[1] == b.split()[1] else a} to {b}"


def results(r: dict[str, Any]) -> str:
    """ "Q3 2026: revenue $116B, +103% on a year earlier (+106% the quarter before). Operating margin 67%, from 63%." """
    text = (
        f"{quarter(r['calendar'])}: revenue {'not given' if r['revenue'] is None else money(r['revenue'], r['unit'])}"
    )
    if r["growth"] is not None:
        text += f", {signed(r['growth'])} on a year earlier"
        if r["growth_before"] is not None:
            text += f" ({signed(r['growth_before'])} the quarter before)"
    text += "."
    if r["margin"] is not None:
        text += f" Operating margin {pct(r['margin'])}"
        text += f", from {pct(r['margin_before'])}." if r["margin_before"] is not None else "."
    return text


def names(xs: list[str], n: int = 3) -> str:
    """ "A, B and 4 more"."""
    if len(xs) > n:
        return f"{', '.join(xs[:n])} and {len(xs) - n} more"
    return " and ".join([", ".join(xs[:-1]), xs[-1]]) if len(xs) > 1 else "".join(xs)
