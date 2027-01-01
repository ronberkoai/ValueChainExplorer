"""The weekly brief and the alerts on what the user follows, worked out after each refresh.

A brief covers the time since the one before it: what the followed companies and segments filed, reported and traded at,
moves in margins and multiples, the same for their neighbours in the chain (`chain`), and what the early signals say about
them (`signals`). One is made on the chosen day of the week; `current` is the one being built up until then. Alerts are the
few events that can't wait, noted once each.

Everything is kept in the user's own database, as one setting (STATE): `shown` is what the page and the emails read, the rest
is what the next run compares with. On Cloudflare the same runs on GitHub, and `cloud.py` carries it to and from Workers KV.

- What changed comes from `watch.report`, so the brief and the Watchlist page agree.
- A company's multiples move with every close and are not in `figure_change`: each brief keeps them for the next (`marks`).
  Before there are any, they are worked back from the share price, if the company reported nothing in between.
- An alert on a margin or multiple is measured from its level at the last alert, or when first seen (`levels`), so a slow drift
  counts as much as a jump.
- Signals are read from the stored tests (signals.py), with their grade; nothing here makes a lead look surer than it is.
"""

from __future__ import annotations

import sqlite3
from collections.abc import Iterable
from datetime import date, datetime, timedelta
from typing import Any
from urllib.parse import quote
from zoneinfo import ZoneInfo

from . import closes, config, newfilings, queries, signals, user, watch, words

SETTINGS, STATE, SEEN = "brief", "brief_state", "alerts_seen"  # keys in the user's settings
KINDS = ("results", "news", "price", "margins", "multiples", "signals")
MOVES = (0.05, 0.1, 0.15)  # share price moves an alert can start from
DEFAULTS: dict[str, Any] = {
    "day": 5,
    "weekly": True,
    "alerts": True,
    "kinds": list(KINDS),
    "move": 0.1,
}  # day 0: Monday

FIRST_DAYS = 7  # covered by the first brief,
MAX_DAYS = 31  # and at most by any
MIN_DAYS = 4  # between two briefs, when the day of the week was changed
KEEP_ISSUES, KEEP_ALERTS, ALERT_DAYS = 12, 200, 60
TOP, TOP_EACH = 6, 2  # what matters most, and of one company or segment at most
MAX_FILINGS, MAX_CHAIN, MAX_SIGNALS = 5, 8, 8

MARGINS = {  # key: the change worth a line in a company's brief; an alert needs twice that
    "gross_margin": 0.01,
    "operating_margin": 0.01,
    "fcf_margin": 0.02,
    "roe": 0.01,
    "nim": 0.001,
    "efficiency_ratio": 0.01,
    "combined_ratio": 0.01,
    "loss_ratio": 0.01,
    "ffo_margin": 0.02,
}
MULTIPLES = ("ev_ebitda", "pe", "ev_revenue", "ev_ebit", "p_ffo", "pb")
ON_EQUITY = {"pe", "pb", "p_ffo"}  # these move with the share price alone; the others with enterprise value
LINE_MULTIPLE, ALERT_MULTIPLE = 0.05, 0.15
MAX_MULTIPLE = 80  # beyond it profits are close to nothing, and the multiple says little
LINE_PRICE = 0.05
LINE_EFFECT = 0.01  # growth a signal must add or take away

# How much a filing matters, 0 to 100, by 8-K item and by form
ITEM_WEIGHT = {
    **dict.fromkeys(("1.03", "4.02"), 95),
    "5.01": 85,
    "2.04": 80,
    **dict.fromkeys(("1.02", "1.05", "2.01", "2.05", "2.06", "3.01", "4.01"), 65),
    "2.02": 50,
    **dict.fromkeys(("1.01", "5.02"), 45),
}
FORM_WEIGHT = {
    **dict.fromkeys(("NT 10-K", "NT 20-F", "NT 10-Q"), 80),
    **dict.fromkeys(("DEFM14A", "PREM14A", "SC TO-T", "SC 14D9"), 75),
    **dict.fromkeys(("10-12B", "15-12B", "15-12G"), 60),
    **dict.fromkeys(("S-4", "F-4"), 40),
}
OTHER_FILING, ALERT_FILING, CHAIN_LINE = 15, 45, 45

Line = dict[str, Any]  # kind, text, weight, and maybe url and good (True, False)
Item = dict[str, Any]


# --------------------------------------------------------------------------- settings


def settings(mine: sqlite3.Connection) -> dict[str, Any]:
    return {**DEFAULTS, **(user.get(mine, SETTINGS) or {})}


def change_settings(mine: sqlite3.Connection, new: dict[str, Any]) -> None:
    """Save the settings given; `cloudflare/src/brief.ts` checks them the same way."""
    s = {**settings(mine), **{k: v for k, v in new.items() if k in DEFAULTS}}
    kinds = s["kinds"] if isinstance(s["kinds"], list) else [None]
    if (
        type(s["day"]) is not int
        or not 0 <= s["day"] <= 6
        or not all(isinstance(s[k], bool) for k in ("weekly", "alerts"))
        or not set(kinds) <= set(KINDS)
        or s["move"] not in MOVES
    ):
        raise user.Invalid("These settings of the brief can't be used.")
    user.put(mine, SETTINGS, {**s, "kinds": [k for k in KINDS if k in kinds]})


def mark_seen(mine: sqlite3.Connection) -> None:
    user.put(mine, SEEN, user.now())


def view(mine: sqlite3.Connection) -> dict[str, Any]:
    """What the page shows."""
    state = user.get(mine, STATE) or {}
    return {"settings": settings(mine), "seen": user.get(mine, SEEN), "brief": state.get("shown")}


def unread(mine: sqlite3.Connection) -> int:
    seen = user.get(mine, SEEN) or ""
    return sum(a["at"] > seen for a in ((user.get(mine, STATE) or {}).get("shown") or {}).get("alerts", []))


# --------------------------------------------------------------------------- what is followed, and where it stands


def followed(mine: sqlite3.Connection) -> list[Item]:
    """Companies and segments on any list, each once, companies first."""
    out: dict[tuple[str, str], Item] = {}
    for x in user.lists(mine):
        for i in x["items"]:
            out.setdefault((i["kind"], i["id"]), dict(i))
    return sorted(out.values(), key=lambda i: i["kind"])


def _key(i: Item) -> str:
    return f"{i['kind']}:{i['id']}"


class Chains:
    """Where companies and segments sit, over all chains."""

    def __init__(self, con: sqlite3.Connection, ctx: dict[str, Any]):
        self.con, self.ctx = con, ctx
        self.data = queries._data(con, ctx)
        self.of = {r[0]: r[1] for r in con.execute("SELECT id, chain_id FROM link")}
        self.ids = [r[0] for r in con.execute("SELECT id FROM chain ORDER BY rowid")]

    def index(self, chain: str) -> queries.ChainIndex:
        return queries._index(self.con, chain, self.ctx)

    def segment_name(self, lid: str) -> str:
        return self.index(self.of[lid]).links[lid]["name"]

    def home(self, ticker: str) -> str | None:
        """The segment a company is mostly in, from a chain of its own rather than the whole market where there is one."""
        best = None
        for cid in self.ids:
            for lid, share in self.index(cid).placements(ticker):
                rank = (cid != "market", share)
                if best is None or rank > best[0]:
                    best = (rank, lid)
        return best[1] if best else None

    def url(self, kind: str, id_: str) -> str:
        if kind == user.COMPANY:
            return f"/company/{quote(id_)}"
        return f"/chain/{quote(self.of[id_])}?link={quote(id_)}" if id_ in self.of else "/watchlist"

    def figures(self, kind: str, id_: str) -> dict[str, float]:
        """The margins and multiples as they are now; never sample values."""
        keys = (*MARGINS, *MULTIPLES)
        if kind == user.COMPANY:
            vs = self.data.values.get(id_, {})
            return {
                k: v["value"] for k in keys if (v := vs.get(k)) and v["source"] != "sample" and v["value"] is not None
            }
        if id_ not in self.of:
            return {}
        ms = queries.segment(self.data, self.index(self.of[id_]).shares(id_), queries.Rules())["metrics"]
        return {k: m["value"] for k in keys if (m := ms.get(k)) and m["mode"] == "median" and not m["sample"]}


# --------------------------------------------------------------------------- lines


def _filing_weight(f: dict[str, Any], has_results: bool) -> int:
    form = f["form"].removesuffix("/A")
    if f["form"] in newfilings.PERIODIC:
        return 5 if has_results else 30  # the results line tells its story
    if form == "8-K":
        w = max((ITEM_WEIGHT.get(i, OTHER_FILING) for i in f["items"]), default=OTHER_FILING)
        return 5 if has_results and w == ITEM_WEIGHT["2.02"] else w
    return FORM_WEIGHT.get(form, OTHER_FILING)


def _turn(q: dict[str, Any]) -> bool | None:
    """Whether results are good news: revenue growth and margin went the same way, or one of them stood still."""
    signs = set()
    for a, b, least in (("growth", "growth_before", 0.03), ("margin", "margin_before", 0.01)):
        now, before = q.get(a), q.get(b)
        # growth of 366% after 379% is no turn
        if None not in (now, before) and abs(now - before) >= max(least, 0.1 * abs(before)):
            signs.add(now > before)
    return signs.pop() if len(signs) == 1 else None


def _label(d: dict[str, Any], segment: bool) -> str:
    """ "12-month operating margin", as a quarter's own margin may stand next to it."""
    if d["key"] in MULTIPLES:
        return f"Median {d['short']}" if segment else d["short"]
    label = d["label"][0].lower() + d["label"][1:] if d["label"][1].islower() else d["label"]
    return f"Median 12-month {label}" if segment else f"12-month {label}"


def _margin_line(label: str, before: float, after: float, since: str = "", good_up: bool | None = True) -> Line:
    d = after - before
    fine = 1 if abs(d) < 0.02 else 0
    return {
        "kind": "margins",
        "text": f"{label} {words.pct(after, fine)}, from {words.pct(before, fine)} ({words.points(d)}{since}).",
        "weight": 35 + min(35, abs(d) * 700),
        "good": None if good_up is None else (d > 0) == good_up,
    }


def _multiple_line(label: str, before: float, after: float, since: str = "") -> Line:
    c = after / before - 1
    return {
        "kind": "multiples",
        "text": f"{label} {words.times(after)}, from {words.times(before)} ({words.signed(c)}{since}).",
        "weight": 25 + min(35, abs(c) * 120),
        "good": None,
    }


def _fair(before: float | None, after: float | None) -> bool:
    """Whether two readings of a multiple can be compared."""
    return bool(before and after and 0 < before <= MAX_MULTIPLE and 0 < after <= MAX_MULTIPLE)


def _implied(ch: Chains, ticker: str, change: float | None) -> dict[str, float]:
    """A company's multiples before its share price moved by `change`, on the same figures."""
    vs = ch.data.values.get(ticker, {})
    get = lambda k: (vs.get(k) or {}).get("value")  # noqa: E731
    cap, ev = get("market_cap"), get("enterprise_value")
    if change is None or change <= -1 or not cap:
        return {}
    then = cap / (1 + change)
    out = {}
    for k in MULTIPLES:
        if (v := get(k)) and vs[k]["source"] != "sample":
            if k in ON_EQUITY:
                out[k] = v / (1 + change)
            elif ev and ev > 0:
                out[k] = v * (ev - cap + then) / ev
    return out


def _figure_lines(ch: Chains, r: Item, before: dict[str, float]) -> list[Line]:
    """Moves in margins (as noted when they changed) and multiples (against `before`)."""
    defs = {d["key"]: d for d in ch.data.defs}
    segment = r["kind"] == user.SEGMENT
    out = []
    for f in r["figures"]:
        k = f["metric"]
        if k in MARGINS and abs(f["after"] - f["before"]) >= MARGINS[k]:
            out.append(
                _margin_line(_label(defs[k], segment), f["before"], f["after"], good_up=defs[k]["higher_is_better"])
            )
    if segment:
        before = {**{f["metric"]: f["before"] for f in r["figures"]}, **before}
    now = ch.figures(r["kind"], r["id"])
    multiples = [
        _multiple_line(_label(defs[k], segment), before[k], now[k])
        for k in MULTIPLES
        if _fair(before.get(k), now.get(k)) and abs(now[k] / before[k] - 1) >= LINE_MULTIPLE
    ]
    # several multiples of one company tell much the same story
    top = lambda ls, n: sorted(ls, key=lambda x: -x["weight"])[:n]  # noqa: E731
    return top(out, 3) + top(multiples, 2)


def _market(con: sqlite3.Connection, s: watch.Since) -> float | None:
    """The S&P 500's move since then, to the last close the companies have."""
    index, last = closes._index_series(con), closes.newest(con)
    start = s["close"] or s["day"]
    if not index or not last or last <= start:
        return None
    a, b = closes.base(index, start), closes.base(index, last)
    return b / a - 1 if a and b else None


def _against(change: float, market: float | None) -> tuple[str, float]:
    """How the wider market did, as text, and the move beyond it: a day when everything rises says little about anyone."""
    return ("", abs(change)) if market is None else (f" (S&P 500 {words.signed(market, 1)})", abs(change - market))


def _company_lines(ch: Chains, r: Item, marks: dict[str, float] | None, market: float | None) -> list[Line]:
    t, out = r["id"], []
    if r["results"]:
        q = r["results"]
        turn = abs(q["growth"] - q["growth_before"]) if None not in (q["growth"], q["growth_before"]) else 0
        line = {"kind": "results", "text": words.results(q), "weight": 60 + min(25, turn * 100), "good": _turn(q)}
        out.append({**line, "url": f"/company/{quote(t)}?tab=trends", "calendar": q["calendar"]})
    p = r["price"]
    if p and p["change"] is not None and abs(p["change"]) >= LINE_PRICE:
        versus, beyond = _against(p["change"], market)
        text = f"Share price {words.signed(p['change'], 1)}, to ${p['close']:,.2f}{versus}"
        if p["big"]:
            text += f"; largest day {words.signed(p['big']['change'], 1)} on {words.day(p['big']['day'])}"
        weight = 40 + min(50, beyond * 200)
        out.append({"kind": "price", "text": text + ".", "weight": weight, "good": p["change"] > 0})
    before = marks if marks is not None else {} if r["results"] else _implied(ch, t, p and p["change"])
    out += _figure_lines(ch, r, before)
    filed = sorted(r["filings"], key=lambda f: -_filing_weight(f, bool(r["results"])))
    for f in filed[:MAX_FILINGS]:
        out.append(
            {
                "kind": "filing",
                "text": f"{words.filing_title(f['form'], f['items'])} ({f['form']}, {words.day(f['filed'])})",
                "weight": _filing_weight(f, bool(r["results"])),
                "url": f["url"],
                "accession": f["accession"],
                "results": "2.02" in f["items"],
            }
        )
    if (more := r["filing_count"] - MAX_FILINGS) > 0:
        text = f"{more} more {'filing' if more == 1 else 'filings'}"
        out.append({"kind": "filing", "text": text, "weight": 0, "url": f"/company/{quote(t)}"})
    return out


def _segment_lines(ch: Chains, r: Item, marks: dict[str, float] | None, market: float | None) -> list[Line]:
    out = []
    p = r["price"]
    if p and abs(p["change"]) >= LINE_PRICE / 2:
        versus, beyond = _against(p["change"], market)
        text = f"Median share price {words.signed(p['change'], 1)} over {p['n']} companies{versus}"
        ends = (("up", r["up"]), ("down", r["down"]))
        text += "".join(f"; {way} most: {m[0]['name']} {words.signed(m[0]['change'])}" for way, m in ends if m) + "."
        weight = 40 + min(45, beyond * 350)
        out.append({"kind": "price", "text": text, "weight": weight, "good": p["change"] > 0})
    if len(r["reported"]) == 1:
        (x,) = r["reported"]
        text = f"{x['name']} reported"
        if x["growth"] is not None:
            text += f": revenue {words.signed(x['growth'])} on a year earlier"
            if x["growth_before"] is not None:
                text += f" ({words.signed(x['growth_before'])} the quarter before)"
        out.append({"kind": "results", "text": text + ".", "weight": 45, "good": _turn(x)})
    elif n := len(r["reported"]):
        text = f"{n} of {r['companies']} companies reported: {words.names([x['name'] for x in r['reported']])}."
        turns = [x for x in r["reported"] if None not in (x["growth"], x["growth_before"])]
        up = [x["name"] for x in turns if x["growth"] > x["growth_before"]]
        down = [x["name"] for x in turns if x["growth"] < x["growth_before"]]
        if up:
            text += f" Revenue growth picked up at {words.names(up)}."
        if down:
            text += f" It slowed at {words.names(down)}." if up else f" Revenue growth slowed at {words.names(down)}."
        good = None if len(up) == len(down) else len(up) > len(down)
        out.append({"kind": "results", "text": text, "weight": 40 + min(30, 5 * n), "good": good})
    return out + _figure_lines(ch, r, marks or {})


def _entry(ch: Chains, r: Item, marks: dict[str, float] | None, market: float | None) -> Item:
    lines = (_company_lines if r["kind"] == user.COMPANY else _segment_lines)(ch, r, marks, market)
    out = {"kind": r["kind"], "id": r["id"], "name": r["name"], "url": ch.url(r["kind"], r["id"])}
    if r["kind"] == user.SEGMENT:
        out["chain"] = r["chain"]
    change = r["price"] and r["price"]["change"]
    return out | {"change": change, "lines": sorted(lines, key=lambda x: -x["weight"])}


# --------------------------------------------------------------------------- along the chain


def neighbours(ch: Chains, items: list[Item]) -> list[Item]:
    """Direct suppliers and customers of what is followed, in the chains and in the filings, with what each is (`role`)."""
    here = {(i["kind"], i["id"]) for i in items}
    out: dict[tuple[str, str], Item] = {}

    def add(kind: str, id_: str, role: str) -> None:
        if (kind, id_) not in here:
            roles = out.setdefault((kind, id_), {"kind": kind, "id": id_, "added": "", "roles": []})["roles"]
            if role not in roles:
                roles.append(role)

    around: dict[str, str] = {}  # segment -> what to call it
    for i in items:
        if i["kind"] == user.SEGMENT and i["id"] in ch.of:
            around[i["id"]] = ch.segment_name(i["id"])
    for i in items:
        name = ch.data.names.get(i["id"])
        if i["kind"] != user.COMPANY or not name:
            continue
        if (home := ch.home(i["id"])) and home not in around:
            around[home] = f"{ch.segment_name(home)} ({name})"
        for seller, buyer in ch.con.execute(
            "SELECT DISTINCT seller, buyer FROM customer_link WHERE kind='named' AND buyer IS NOT NULL AND buyer != seller "
            "AND ? IN (seller, buyer) ORDER BY seller, buyer",
            (i["id"],),
        ):
            other, role = (buyer, "Customer") if seller == i["id"] else (seller, "Supplier")
            add(user.COMPANY, other, f"{role} of {name}")
    for cid in dict.fromkeys(ch.of[lid] for lid in around):
        for (a, b), kind in signals.chain_links(ch.con, ch.index(cid)).items():
            if kind == "supply":
                if b in around:
                    add(user.SEGMENT, a, f"Supplies {around[b]}")
                if a in around:
                    add(user.SEGMENT, b, f"Buys from {around[a]}")
    return list(out.values())


def _chain(ch: Chains, items: list[Item], s: watch.Since, market: float | None) -> list[Item]:
    """The neighbours with real news."""
    near = neighbours(ch, items)
    out = []
    for i, r in zip(near, watch.report(ch.con, near, s, ch.ctx), strict=True):
        if r["name"] is None:
            continue
        e = _entry(ch, r, None, market)
        e["lines"] = [x for x in e["lines"] if x["weight"] >= CHAIN_LINE][:2]
        if e["lines"]:
            out.append({**e, "role": words.names(i["roles"], 2)})
    return sorted(out, key=lambda e: -e["lines"][0]["weight"])[:MAX_CHAIN]


# --------------------------------------------------------------------------- early signals

READS = {
    "seller_revenue": "revenue growth",
    "buyer_revenue": "revenue growth",
    "buyer_capex": "capital spending growth",
    "buyer_inventory": "inventory growth",
}


def _quarter_end(calendar: str) -> date:
    i = signals._i(calendar) + 1
    return date(i // 4, i % 4 * 3 + 1, 1) - timedelta(days=1)


def readings(ch: Chains, items: list[Item], today: date) -> list[Item]:
    """What the leads found say about the followed companies and segments, surest first. A company is also read through the
    segment it is mostly in. Only leads that passed, whose forecast quarter has not been reported yet."""
    segments: dict[str, list[str]] = {}  # segment -> what is followed there (keys)
    own: dict[str, str] = {}
    for i in items:
        if i["kind"] == user.SEGMENT and i["id"] in ch.of:
            segments.setdefault(i["id"], []).append(_key(i))
        elif i["kind"] == user.COMPANY and i["id"] in ch.data.names:
            own[i["id"]] = _key(i)
            if home := ch.home(i["id"]):
                for x in ch.index(ch.of[home]).path(home):
                    segments.setdefault(x["id"], []).append(_key(i))
    direct = {i["id"] for i in items}
    out = []
    scopes = [*dict.fromkeys(ch.of[lid] for lid in segments), *([signals.CUSTOMERS] if own else [])]
    for scope in scopes:
        customers = scope == signals.CUSTOMERS
        name = ch.data.names.__getitem__ if customers else ch.segment_name
        for t in signals.view(ch.con, scope)["tests"]:
            if t["grade"] == "none" or t["effect"] is None or abs(t["effect"]) < LINE_EFFECT:
                continue
            if _quarter_end(t["due"]) + timedelta(days=45) < today:
                continue
            leader, follower = (t["from"], t["to"]) if t["leader"] == "up" else (t["to"], t["from"])
            if customers:
                about = [own[x] for x in (follower, leader) if x in own]
            else:
                about = [*segments.get(follower, []), *(segments.get(leader, []) if leader in direct else [])]
            known = ch.data.names if customers else ch.of
            if not about or leader not in known or follower not in known:
                continue
            up = t["effect"] > 0
            text = (
                f"{name(leader)}: {READS[t['signal']]} in {words.quarter(t['latest'])} goes with revenue growth at "
                f"{name(follower)} about {abs(t['effect']) * 100:.1f} points {'higher' if up else 'lower'} in "
                f"{words.quarter(t['due'])} than an average reading would."
            )
            if t["beyond"]:
                text += " The reading is outside the range seen before, so the size is a stretch."
            pick = quote(f"{t['from']}>{t['to']}:{t['signal']}", safe="")
            page = f"/chain/{ch.ids[0]}/signals?v=customers&" if customers else f"/chain/{quote(scope)}/signals?"
            out.append(
                {
                    "key": f"{t['from']}>{t['to']}:{t['signal']}:{t['latest']}",
                    "about": list(dict.fromkeys(about)),
                    "names": [name(follower), name(leader)],
                    "text": text,
                    "grade": t["grade"],
                    "good": up,
                    "url": f"{page}pick={pick}",
                    "weight": (60 if t["grade"] == "strong" else 35) + min(20, abs(t["effect"]) * 100),
                }
            )
    return sorted(out, key=lambda x: (-x["weight"], x["key"]))


# --------------------------------------------------------------------------- a brief


def _since(state: dict[str, Any], today: date) -> watch.Since:
    """The end of the brief before, or some days ago."""
    last = next(iter((state.get("shown") or {}).get("issues", [])), None)
    if last and (today - date.fromisoformat(last["to"])).days <= MAX_DAYS:
        return {"at": last["made"], "day": last["to"], "close": last["close"], "seen": True}
    day = str(today - timedelta(days=FIRST_DAYS))
    return {"at": day + "T00:00:00+00:00", "day": day, "close": None, "seen": False}


def build(ch: Chains, items: list[Item], state: dict[str, Any], at: str, today: date) -> dict[str, Any]:
    s = _since(state, today)
    marks = state.get("marks", {}) if s["seen"] else {}
    market = _market(ch.con, s)
    entries, quiet = [], []
    for r in watch.report(ch.con, items, s, ch.ctx):
        if r["name"] is None:
            continue
        e = _entry(ch, r, marks.get(_key(r)), market)
        (entries if e["lines"] else quiet).append(e)
    entries.sort(key=lambda e: -e["lines"][0]["weight"])
    old = set(state.get("told", []))
    said = [{**x, "new": s["seen"] and x["key"] not in old} for x in readings(ch, items, today)]
    said.sort(key=lambda x: not x["new"])
    top = [
        {"name": e["name"], "to": e["url"], **{k: x.get(k) for k in ("kind", "text", "url", "good", "weight")}}
        for e in entries
        for x in e["lines"][:TOP_EACH]
        if x["weight"] >= ALERT_FILING
    ]
    # the surest new signal is worth a place; a lead that could be luck is not
    top += [
        {
            "name": "Early signal",
            "to": x["url"],
            "kind": "signals",
            **{k: x[k] for k in ("text", "url", "good", "weight")},
        }
        for x in said[:1]
        if x["new"] and x["grade"] == "strong"
    ]
    return {
        "from": s["day"],
        "to": str(today),
        "made": at,
        "close": closes.newest(ch.con),
        "market": market,
        "top": sorted(top, key=lambda x: -x["weight"])[:TOP],
        "items": entries,
        "quiet": [{k: e[k] for k in ("kind", "id", "name", "url", "change")} for e in quiet],
        "chain": _chain(ch, items, s, market),
        "signals": said[:MAX_SIGNALS],
        "more_signals": max(0, len(said) - MAX_SIGNALS),
    }


def due(last: dict[str, Any] | None, day: int, today: date) -> bool:
    """Whether a brief is to be made: the first at once, then one on each chosen day of the week, or as soon after as a
    refresh runs."""
    if last is None:
        return True
    latest = today - timedelta(days=(today.weekday() - day) % 7)
    return (latest - date.fromisoformat(last["to"])).days >= MIN_DAYS


# --------------------------------------------------------------------------- alerts


def _drift(ch: Chains, i: Item, name: str, levels: dict[str, list[Any]], today: date) -> list[tuple[str, Line]]:
    """Margins and multiples that moved far from their level at the last alert; `levels` is brought up to date."""
    defs = {d["key"]: d for d in ch.data.defs}
    segment = i["kind"] == user.SEGMENT
    found: dict[str, list[Line]] = {"margins": [], "multiples": []}
    for k, now in ch.figures(i["kind"], i["id"]).items():
        if k not in levels:
            levels[k] = [now, str(today)]
            continue
        before, day = levels[k]
        since = f" since {words.day(day)}"
        label = _label(defs[k], segment)
        if k in MARGINS:
            # a median over many companies moves less
            if abs(now - before) < MARGINS[k] * (1 if segment else 2):
                continue
            line = _margin_line(label, before, now, since, defs[k]["higher_is_better"])
        elif not _fair(before, now):
            levels[k] = [now, str(today)]
            continue
        elif abs(now / before - 1) < ALERT_MULTIPLE * (2 / 3 if segment else 1):
            continue
        else:
            line = _multiple_line(label, before, now, since)
        levels[k] = [now, str(today)]
        found[line["kind"]].append(line)
    out = []
    for kind, lines in found.items():
        if lines:
            lines.sort(key=lambda x: -x["weight"])
            out.append((f"{kind}:{_key(i)}:{today}", {**lines[0], "text": " ".join(x["text"] for x in lines[:2])}))
    return out


def _news(r: Item, e: Item, move: float, close: str | None) -> Iterable[tuple[str, Line]]:
    """The lines of a company or segment since the last run that are worth an alert."""
    company = r["kind"] == user.COMPANY
    for x in e["lines"]:
        if x["kind"] == "results" and company:
            yield f"results:{r['id']}:{x['calendar']}", x
        elif x["kind"] == "filing" and x["weight"] >= ALERT_FILING:
            yield f"filing:{r['id']}:{x['accession']}", {**x, "kind": "results" if x["results"] else "news"}
        elif x["kind"] == "price" and abs(r["price"]["change"]) >= (move if company else move / 2):
            yield f"price:{_key(r)}:{close}", x


def alerts(
    ch: Chains, items: list[Item], state: dict[str, Any], chosen: dict[str, Any], at: str, today: date
) -> list[Item]:
    """What happened since the last run that can't wait for the brief. Notes in `state` what the next run compares with."""
    if state.get("at"):
        s = {"at": state["at"], "day": state["at"][:10], "close": state.get("close"), "seen": True}
    else:
        day = str(today - timedelta(days=1))
        s = {"at": day + "T00:00:00+00:00", "day": day, "close": None, "seen": False}
    levels, known = state.get("levels", {}), state.get("known", {})
    said = readings(ch, items, today)
    state["levels"], state["known"] = {}, {}
    out, close, market = [], closes.newest(ch.con), _market(ch.con, s)
    for i, r in zip(items, watch.report(ch.con, items, s, ch.ctx), strict=True):
        if r["name"] is None:
            continue
        key, e = _key(i), _entry(ch, r, {}, market)
        mine = [x for x in said if key in x["about"]]
        new = [x for x in mine if key in known and x["key"] not in known[key]]  # at first all are taken as known
        state["known"][key] = [x["key"] for x in mine]
        state["levels"][key] = dict(levels.get(key, {}))
        found = [*_news(r, e, chosen["move"], close), *_drift(ch, i, r["name"], state["levels"][key], today)]
        found += [(f"signals:{x['key']}", {**x, "kind": "signals"}) for x in new]
        for id_, x in found:
            if x["kind"] in chosen["kinds"]:
                who = {"name": r["name"], "to": e["url"]}
                line = {k: x.get(k) for k in ("kind", "text", "url", "good", "grade", "weight")}
                out.append({"id": id_, "at": at, **who, **line, "emailed": False})
    state["at"], state["close"] = at, close
    return sorted({x["id"]: x for x in out}.values(), key=lambda x: -x["weight"])


# --------------------------------------------------------------------------- a run


def run(con: sqlite3.Connection, mine: sqlite3.Connection, at: str | None = None) -> dict[str, int]:
    """Bring the brief and the alerts up to date after a refresh. Returns how many of each are new."""
    at = at or user.now()
    today = datetime.fromisoformat(at).astimezone(ZoneInfo(config.refresh_tz())).date()
    state = user.get(mine, STATE) or {}
    shown = state.setdefault("shown", {"issues": [], "alerts": [], "mail": {"ready": False}})
    items = followed(mine)
    chosen = settings(mine)
    ch = Chains(con, {})
    made = 0
    if not any(ch.data.names.get(i["id"]) or i["id"] in ch.of for i in items):
        shown["current"] = None
        state["at"], state["close"] = at, closes.newest(con)
        new = []
    else:
        new = alerts(ch, items, state, chosen, at, today)
        brief = build(ch, items, state, at, today)
        if due(next(iter(shown["issues"]), None), chosen["day"], today):
            shown["issues"] = [{**brief, "emailed": None}, *shown["issues"]][:KEEP_ISSUES]
            state["marks"] = {_key(i): ch.figures(i["kind"], i["id"]) for i in items}
            state["told"] = [x["key"] for x in readings(ch, items, today)]
            shown["current"] = None  # starts again with the next run
            made = 1
        else:
            shown["current"] = brief
    old = str(today - timedelta(days=ALERT_DAYS))
    have = {x["id"] for x in shown["alerts"]}
    new = [x for x in new if x["id"] not in have]
    shown["alerts"] = [*new, *(x for x in shown["alerts"] if x["at"] >= old)][:KEEP_ALERTS]
    shown["at"] = at
    user.put(mine, STATE, state)
    return {"briefs": made, "alerts": len(new)}
