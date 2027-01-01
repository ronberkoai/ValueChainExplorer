"""The brief and the alerts as emails, through any mail service that takes SMTP.

Settings are environment variables: MAIL_USER and MAIL_PASSWORD (for Gmail the address and an app password), and when they
differ from Gmail's MAIL_HOST, MAIL_PORT, MAIL_FROM and MAIL_TO (else MAIL_USER). Addresses, and what is followed, never go
to the output: the log of a public repository's workflow is public.
"""

from __future__ import annotations

import os
import smtplib
import sqlite3
import ssl
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from email.message import EmailMessage
from html import escape
from typing import Any

from . import brief, user, words

WEEKLY_FOR = timedelta(days=3)  # how long after it was made a brief is still worth sending,
ALERTS_FOR = timedelta(days=2)  # and an alert
MAX_SUBJECT = 110


class NotSent(RuntimeError):
    """Why no email went out, in words that give no address away."""


@dataclass(frozen=True)
class Box:
    host: str
    port: int
    user: str
    password: str
    sender: str
    to: str


def box(env: Mapping[str, str] | None = None) -> Box | None:
    """The mailbox to send with; None when email is not set up. Raises NotSent when it is set up halfway."""
    env = os.environ if env is None else env
    get = lambda k, other="": (env.get(k) or other).strip()  # noqa: E731
    name, password = get("MAIL_USER"), get("MAIL_PASSWORD")
    if not name and not password:
        return None
    if not name or not password:
        raise NotSent(f"Set {'MAIL_PASSWORD' if name else 'MAIL_USER'} too.")
    b = Box(get("MAIL_HOST", "smtp.gmail.com"), 0, name, password, get("MAIL_FROM", name), get("MAIL_TO", name))
    if "@" not in b.to or "@" not in b.sender:
        raise NotSent("MAIL_USER is not an email address, so set MAIL_FROM and MAIL_TO.")
    if not (port := get("MAIL_PORT", "465")).isdigit():
        raise NotSent("MAIL_PORT is not a number.")
    if b.host == "smtp.gmail.com":
        password = password.replace(" ", "")  # Google shows an app password in groups of four
    return Box(b.host, int(port), b.user, password, b.sender, b.to)


def send(b: Box, m: EmailMessage) -> None:
    """Hand one message to the mail service, always over an encrypted connection."""
    safe = ssl.create_default_context()
    try:
        if b.port == 465:
            server = smtplib.SMTP_SSL(b.host, b.port, timeout=60, context=safe)
        else:
            server = smtplib.SMTP(b.host, b.port, timeout=60)
        with server:
            if b.port != 465:
                server.starttls(context=safe)
            server.login(b.user, b.password)
            server.send_message(m)
    except smtplib.SMTPAuthenticationError:
        raise NotSent("The mail service refused the user name or password.") from None
    except (smtplib.SMTPRecipientsRefused, smtplib.SMTPSenderRefused):
        raise NotSent("The mail service refused the sender's or the reader's address.") from None
    except (smtplib.SMTPException, OSError) as e:  # their texts can hold addresses
        raise NotSent(f"The mail service could not be reached or refused the email ({type(e).__name__}).") from None


# --------------------------------------------------------------------------- what an email looks like

INK, MUTE, LINE, TEAL, UP, DOWN = "#0d1111", "#5b6767", "#dfe5e5", "#00736f", "#00736f", "#c2352d"
GRADES = {"strong": "Holds up in every check.", "possible": "Could be luck, so don't lean on it."}


class Page:
    """An email written once and rendered as HTML and as plain text."""

    def __init__(self, base: str | None):
        self.base = (base or "").rstrip("/")
        self.html: list[str] = []
        self.text: list[str] = []

    def link(self, url: str | None) -> str | None:
        """A full address, or None when the app's own is not known."""
        if url and url.startswith("/"):
            return self.base + url if self.base else None
        return url if url and url.startswith("https://") else None

    def a(self, text: str, url: str | None, color: str = TEAL) -> str:
        to = self.link(url)
        return f'<a href="{escape(to)}" style="color:{color}">{escape(text)}</a>' if to else escape(text)

    def title(self, text: str, sub: str) -> None:
        self.html.append(
            f'<h1 style="font-size:24px;line-height:1.2;margin:0 0 4px">{escape(text)}</h1>'
            f'<p style="margin:0 0 8px;color:{MUTE}">{escape(sub)}</p>'
        )
        self.text += [text, sub]

    def section(self, text: str, note: str = "") -> None:
        more = f'<p style="margin:0 0 4px;color:{MUTE};font-size:14px">{escape(note)}</p>' if note else ""
        self.html.append(
            f'<h2 style="font-size:18px;margin:28px 0 6px;padding-top:14px;border-top:1px solid {LINE}">{escape(text)}</h2>'
            + more
        )
        self.text += ["", text.upper(), *([note] if note else [])]

    def item(self, name: str, url: str | None, sub: str = "", change: float | None = None) -> None:
        extra = f' <span style="color:{MUTE};font-size:14px">{escape(sub)}</span>' if sub else ""
        if change is not None:
            color = UP if change > 0 else DOWN if change < 0 else MUTE
            extra += f' <b style="color:{color};white-space:nowrap">{escape(words.signed(change, 1))}</b>'
        self.html.append(f'<p style="margin:14px 0 2px"><b>{self.a(name, url, INK)}</b>{extra}</p>')
        moved = f" ({words.signed(change, 1)})" if change is not None else ""
        self.text += ["", name + (f", {sub}" if sub else "") + moved]

    def line(self, x: dict[str, Any], lead: str = "", to: str | None = None) -> None:
        mark = {True: ("▲", UP), False: ("▼", DOWN)}.get(x.get("good"))  # type: ignore[arg-type]
        arrow = f'<span style="color:{mark[1]}">{mark[0]}</span> ' if mark else ""
        head = f"<b>{self.a(lead, to, INK)}</b>: " if lead else ""
        filing = (x.get("url") or "").startswith("https://")
        body = self.a(x["text"], x["url"]) if filing else escape(x["text"])
        self.html.append(f'<p style="margin:4px 0;line-height:1.45">{arrow}{head}{body}</p>')
        self.text.append(f"- {lead + ': ' if lead else ''}{x['text']}" + (f" {x['url']}" if filing else ""))

    def small(self, text: str, url: str | None = None, link: str = "") -> None:
        more = f" {self.a(link, url)}" if self.link(url) else ""
        self.html.append(f'<p style="margin:14px 0 0;color:{MUTE};font-size:13px">{escape(text)}{more}</p>')
        self.text += ["", text + (f" {self.link(url)}" if self.link(url) else "")]

    def message(self, b: Box, subject: str) -> EmailMessage:
        m = EmailMessage()
        line = " ".join(subject.split())
        m["Subject"] = line if len(line) <= MAX_SUBJECT else line[: MAX_SUBJECT - 1].rsplit(" ", 1)[0] + "…"
        m["From"], m["To"] = b.sender, b.to
        m.set_content("\n".join(self.text).strip() + "\n")
        m.add_alternative(
            '<!doctype html><html><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
            f'<body style="margin:0;background:#fff;color:{INK};font:16px/1.5 Arial,Helvetica,sans-serif">'
            f'<div style="max-width:640px;margin:0 auto;padding:24px 16px">{"".join(self.html)}</div></body></html>',
            subtype="html",
        )
        return m


def _alerts(p: Page, alerts: list[dict[str, Any]]) -> None:
    for x in alerts:
        p.line(x, x["name"], x["to"])
        if x["kind"] == "signals":
            p.small(GRADES[x["grade"]])


def weekly(b: Box, i: dict[str, Any], alerts: list[dict[str, Any]], base: str | None) -> EmailMessage:
    """One brief, opened by the alerts not sent yet."""
    p = Page(base)
    span = words.span(i["from"], i["to"])
    sub = span + (f". Prices to {words.day(i['close'])}" if i["close"] else "")
    if i["market"] is not None:
        sub += f"; S&P 500 {words.signed(i['market'], 1)}"
    p.title("Weekly brief", sub + ".")
    if alerts:
        p.section("New since the last refresh")
        _alerts(p, alerts)
    if i["top"]:
        p.section("What matters most")
        for x in i["top"]:
            p.line(x, x["name"], x["to"])
    else:
        p.small("A quiet week: nothing you follow had news that stands out.")
    if i["items"]:
        p.section("What you follow")
        for e in i["items"]:
            p.item(e["name"], e["url"], e["id"] if e["kind"] == user.COMPANY else e["chain"], e["change"])
            for x in e["lines"]:
                p.line(x)
    if i["quiet"]:
        p.small(f"No news from {words.names([e['name'] for e in i['quiet']], 12)}.")
    if i["chain"]:
        p.section("Up and down the chain", "Suppliers and customers of what you follow, those with real news only.")
        for e in i["chain"]:
            p.item(e["name"], e["url"], e["role"], e["change"])
            for x in e["lines"]:
                p.line(x)
    if i["signals"]:
        p.section(
            "Early signals", "What companies earlier in the chain reported, and what tended to follow it in the past."
        )
        for x in i["signals"]:
            p.line({**x, "text": f"{'New. ' if x['new'] else ''}{x['text']} {GRADES[x['grade']]}"})
    p.small("Figures from SEC filings, closes without dividends.", "/brief", "Open the brief, or change its settings")
    lead = f": {i['top'][0]['name']}: {i['top'][0]['text']}" if i["top"] else ": a quiet week"
    return p.message(b, f"Weekly brief, {span}{lead}")


def alerting(b: Box, alerts: list[dict[str, Any]], base: str | None) -> EmailMessage:
    p = Page(base)
    n = len(alerts)
    p.title("1 alert" if n == 1 else f"{n} alerts", "On the companies and segments you follow.")
    _alerts(p, alerts)
    p.small("Figures from SEC filings, closes without dividends.", "/brief", "Open the brief, or change its settings")
    first = f"{alerts[0]['name']}: {alerts[0]['text']}"
    return p.message(b, first if n == 1 else f"{n} alerts. {first}")


# --------------------------------------------------------------------------- sending


def deliver(
    mine: sqlite3.Connection,
    base: str | None = None,
    env: Mapping[str, str] | None = None,
    post: Callable[[Box, EmailMessage], None] = send,
    at: str | None = None,
) -> str:
    """Send what is due: the newest brief, or else the new alerts. Notes in the user's database what went out, and what went
    wrong, which the page shows. Returns a line for the log; raises NotSent when an email was due and failed."""
    state = user.get(mine, brief.STATE) or {}
    shown = state.get("shown")
    if not shown:
        return "No brief yet."
    at = at or user.now()
    chosen, now = brief.settings(mine), datetime.fromisoformat(at)
    fresh = lambda t, limit: now - datetime.fromisoformat(t) <= limit  # noqa: E731
    issue = next(iter(shown["issues"]), None)
    if not (chosen["weekly"] and issue and not issue["emailed"] and fresh(issue["made"], WEEKLY_FOR)):
        issue = None
    alerts = [a for a in shown["alerts"] if chosen["alerts"] and not a["emailed"] and fresh(a["at"], ALERTS_FOR)]
    note = shown["mail"] = {"ready": False, "sent": shown.get("mail", {}).get("sent"), "failed": None}
    try:
        b = box(env)
        if b is None:
            return "Email is not set up."
        note["ready"] = True
        if not issue and not alerts:
            return "No email was due."
        post(b, weekly(b, issue, alerts, base) if issue else alerting(b, alerts, base))
        note["sent"] = at
        if issue:
            issue["emailed"] = at
        for a in alerts:
            a["emailed"] = True
        return "Email sent."
    except NotSent as e:
        note["failed"] = str(e)
        raise
    finally:
        user.put(mine, brief.STATE, state)
