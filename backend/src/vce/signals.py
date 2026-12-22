"""Early signals: does one stage of a value chain tend to move before the next, and is that more than luck?

Every link between two segments (flows.py, at each resolution) and every customer named in a filing is put through the
same few tests (SPECS), fixed in advance, each with the direction it should have. A test asks a forecaster's question:

    growth of the follower h quarters from now ~ its growth now and a quarter ago + the market's growth now + the signal now

so a signal only counts for what the follower's own past and the wider economy don't already say. The best of h = 1..HORIZON
is kept, and the p-value allows for that choice: it is the share of simulated histories, with the same persistence and
the same shared shocks but no lead, whose best lag looks at least as good.

- Series are medians of year-on-year growth over a segment's companies (`value` against `prior`, as first reported), by
  calendar quarter, with at least MIN_COMPANIES. Companies in both segments of a link are left out of both.
- Quarters in PANDEMIC are neither forecast nor used as a signal: one shock that hit all segments within months, and its rebound a
  year later, would otherwise produce most of the leads.
- Many links are tried, so some pass by chance. `q` is the false discovery rate over all tests of a family
  (Benjamini-Hochberg). Pairs of segments with no link between them go through the same tests (`unlinked`): if those
  lead as often, the leads there are come from the wider economy, and the link itself says nothing.
- Grades: "strong" survives the false discovery rate and "possible" only p < P_POSSIBLE; both must also point the same way
  in each half of the history and have improved forecasts made with the data of the time (`skill`).

`vce signals` computes everything (a minute or two) into `signal_result`; pages only read it.
"""

from __future__ import annotations

import json
import random
import sqlite3
import zlib
from collections.abc import Iterable
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
from datetime import date
from typing import Any

import numpy as np

from . import quarters, queries

HORIZON = 4  # quarters ahead
MIN_COMPANIES = 5  # behind a segment's median, as everywhere
MIN_QUARTERS = 32  # both series, without a gap
MIN_FITTED = 24  # forecasts a year ahead with neither end in the pandemic
PANDEMIC = ("2020Q1", "2022Q2")  # the shock and its year-on-year echo
FDR = 0.10
P_POSSIBLE = 0.05
UNLINKED = 1200  # pairs without a link, tested for comparison
ROUNDS = ((400, 40), (5000, 25), (40000, None))  # simulations; go on only while fewer than this many beat the data
CHUNK = 5000
LAGS = np.array((1, 2, 4, 5))  # year-on-year growth overlaps for four quarters
CUSTOMERS = "customers"  # the family of links between two companies

Array = np.ndarray


@dataclass(frozen=True)
class Spec:
    key: str
    series: str
    leader: str  # "up": the seller moves first; "down": the buyer
    sign: int  # the direction it should have


# The follower is always the other side's revenue growth
SPECS = (
    Spec("seller_revenue", "revenue", "up", 1),
    Spec("buyer_revenue", "revenue", "down", 1),
    Spec("buyer_capex", "capex", "down", 1),  # the nearest thing in the filings to orders
    Spec("buyer_inventory", "inventory", "down", -1),  # stock growing faster than sales: orders get cut
)
FEW = "fewer than 5 companies with quarterly figures on one side"
SHORT = "less than 8 years of quarters in common"
SHORT_CO = "less than 8 years of quarters in common, or no quarterly figures"


def _i(calendar: str) -> int:
    return int(calendar[:4]) * 4 + int(calendar[5]) - 1


def _label(i: int) -> str:
    return f"{i // 4}Q{i % 4 + 1}"


# --------------------------------------------------------------------------- the test


def _usable(keep: Array, h: int) -> Array:
    """Which forecasts count, by the quarter made (from the second on): neither that nor the one forecast is left out."""
    return keep[1 : len(keep) - h] & keep[1 + h :]


def _partial(x: Array, y: Array, m: Array, h: int, use: Array) -> tuple[Array, int]:
    """Correlation of x now with y in h quarters, given y now and before and m now, over the forecasts in `use`.
    Each row of x, y and m is a history. Also the sample size."""
    n = y.shape[1]
    z = np.stack(
        [
            np.ones((len(y), n - 1 - h)),
            y[:, 1 : n - h],
            y[:, : n - h - 1],
            m[:, 1 : n - h],
            x[:, 1 : n - h],
            y[:, 1 + h :],
        ],
        -1,
    )[:, use]
    g = np.swapaxes(z, 1, 2) @ z
    a = g[:, :4, :4] + 1e-10 * np.eye(4)
    e = g[:, 4:, 4:] - g[:, 4:, :4] @ np.linalg.solve(a, g[:, :4, 4:])
    d = np.sqrt(np.maximum(e[:, 0, 0] * e[:, 1, 1], 1e-30))
    return np.clip(e[:, 0, 1] / d, -0.9999, 0.9999), z.shape[1]


def _scores(x: Array, y: Array, m: Array, keep: Array) -> tuple[Array, Array]:
    """(correlations, t-statistics) by history and horizon."""
    rs, ts = [], []
    for h in range(1, HORIZON + 1):
        r, n = _partial(x, y, m, h, _usable(keep, h))
        rs.append(r)
        ts.append(r * np.sqrt((n - 5) / (1 - r * r)))
    return np.stack(rs, -1), np.stack(ts, -1)


class _NoLead:
    """Histories in which x never leads y: each follows its own past and the market's, and x also y's, with the shocks
    of a quarter drawn together, so that what the two share at the same time stays."""

    def __init__(self, x: Array, y: Array, m: Array, keep: Array):
        self.start, self.n = (m, y, x), len(y)
        p = self.p = int(LAGS.max())
        past = lambda s, lags: np.stack([s[p - k : self.n - k] for k in lags], -1)  # noqa: E731
        one, k = np.ones((self.n - p, 1)), keep[p:]
        rows = (
            np.hstack([one, past(m, LAGS)]),
            np.hstack([one, past(y, LAGS), past(m, (1,))]),
            np.hstack([one, past(x, LAGS), past(y, (1,)), past(m, (1,))]),
        )
        self.coef, shocks = [], []
        for d, s in zip(rows, self.start, strict=True):
            c = np.linalg.lstsq(d[k], s[p:][k], rcond=None)[0]
            e = s[p:][k] - d[k] @ c
            self.coef.append(c)
            shocks.append((e - e.mean()) * np.sqrt(len(e) / (len(e) - d.shape[1])))
        self.shocks = np.stack(shocks, -1)

    def draw(self, count: int, rng: np.random.Generator) -> tuple[Array, Array, Array]:
        p, (cm, cy, cx) = self.p, self.coef
        e = self.shocks[rng.integers(0, len(self.shocks), (count, self.n - p))]
        m, y, x = (np.empty((count, self.n)) for _ in range(3))
        for a, s in zip((m, y, x), self.start, strict=True):
            a[:, :p] = s[:p]
        for t in range(p, self.n):
            at, s = t - LAGS, e[:, t - p]
            m[:, t] = cm[0] + m[:, at] @ cm[1:] + s[:, 0]
            y[:, t] = cy[0] + y[:, at] @ cy[1:5] + cy[5] * m[:, t - 1] + s[:, 1]
            x[:, t] = cx[0] + x[:, at] @ cx[1:5] + cx[5] * y[:, t - 1] + cx[6] * m[:, t - 1] + s[:, 2]
        return tuple(np.clip(a, -5, 5) for a in (x, y, m))  # type: ignore[return-value]


def _skill(rows: Array, target: Array, when: Array, h: int) -> float | None:
    """How much the signal cut the squared error of forecasts over the second half of the history, each made only with
    outcomes known by then. `rows`: constant, y now, y before, m now, x now; `when`: the quarter forecast."""
    base = full = 0.0
    done = 0
    for i in range(len(rows) // 2, len(rows)):
        known = when <= when[i] - h
        if known.sum() < 12:
            continue
        for cols in (4, 5):
            c = np.linalg.lstsq(rows[known][:, :cols], target[known], rcond=None)[0]
            err = (target[i] - rows[i, :cols] @ c) ** 2
            if cols == 4:
                base += err
            else:
                full += err
        done += 1
    return 1 - full / base if done >= 8 and base > 0 else None


def lead_test(x: Array, y: Array, m: Array, keep: Array, sign: int, seed: int) -> dict[str, Any]:
    """Does x move before y? Full series without gaps; `keep` marks the quarters that count."""
    x = sign * x
    rs, ts = _scores(x[None], y[None], m[None], keep)
    best = int(ts[0].argmax())
    h, top = best + 1, float(ts[0, best])
    null, rng = _NoLead(x, y, m, keep), np.random.default_rng(seed)
    beat = drawn = 0
    for count, enough in ROUNDS:
        for _ in range(0, count, CHUNK):
            n = min(count, CHUNK)
            beat += int((_scores(*null.draw(n, rng), keep)[1].max(-1) >= top).sum())
            drawn += n
        if enough is None or beat >= enough:
            break
    n = len(y)
    when = np.arange(1 + h, n)[_usable(keep, h)]
    now = when - h
    rows = np.stack([np.ones(len(when)), y[now], y[now - 1], m[now], x[now]], -1)
    halves = []
    for half in np.array_split(np.arange(len(when)), 2):
        mask = np.zeros(n - 1 - h, bool)
        mask[now[half] - 1] = True
        halves.append(sign * float(_partial(x[None], y[None], m[None], h, mask)[0][0]))
    beta = float(np.linalg.lstsq(rows, y[when], rcond=None)[0][4])
    return {
        "quarters": h,
        "r": sign * float(rs[0, best]),
        "lags": [sign * float(r) for r in rs[0]],
        "p": (beat + 1) / (drawn + 1),
        "n": len(when),
        "halves": halves,
        "skill": _skill(rows, y[when], when, h),
        # what the latest reading adds to the follower's growth against an average reading
        "effect": beta * float(x[-1] - x[now].mean()),
        "beyond": bool(x[-1] > x[now].max() or x[-1] < x[now].min()),  # a reading the fit has not seen
    }


def false_discovery(ps: list[float]) -> list[float]:
    """Benjamini-Hochberg q-values: the expected share of flukes among the tests at least as good as each."""
    order = sorted(range(len(ps)), key=lambda i: ps[i], reverse=True)
    out, low = [1.0] * len(ps), 1.0
    for rank, i in zip(range(len(ps), 0, -1), order, strict=True):
        low = min(low, ps[i] * len(ps) / rank)
        out[i] = low
    return out


def _holds(t: dict[str, Any], sign: int) -> bool:
    """The checks beside the p-value: same direction in both halves, and better forecasts."""
    return bool(all(sign * r > 0 for r in t["halves"]) and (t["skill"] or 0) > 0)


def grade(t: dict[str, Any], sign: int) -> str:
    if _holds(t, sign):
        if t["q"] <= FDR:
            return "strong"
        if t["p"] < P_POSSIBLE:
            return "possible"
    return "none"


# --------------------------------------------------------------------------- the series


class Series:
    """Every company's quarterly growth series, on one grid of calendar quarters."""

    def __init__(self, con: sqlite3.Connection):
        data = quarters._load(con)
        spans = [_i(q["calendar"]) for qs in data.values() for q, _ in qs]
        self.first = min(spans, default=0)
        self.n = max(spans, default=0) - self.first + 1
        shape = lambda: np.full(self.n, np.nan)  # noqa: E731
        self.of: dict[str, dict[str, Array]] = {k: {} for k in ("revenue", "capex", "inventory")}
        self.filed: dict[str, Array] = {}
        for t, qs in data.items():
            rev, capex, stock, filed = shape(), shape(), shape(), shape()
            for q, row in qs:
                k = _i(q["calendar"]) - self.first
                filed[k] = date.fromisoformat(q["filed"]).toordinal()
                rev[k] = self._log(row.get("revenue"))
                capex[k] = self._log(row.get("capex"))
                if (v := row.get("inventory")) and v[0] > 0:
                    stock[k] = np.log(v[0])
            build = shape()
            build[4:] = stock[4:] - stock[:-4] - rev[4:]
            self.filed[t] = filed
            for key, s in (("revenue", rev), ("capex", capex), ("inventory", build)):
                self.of[key][t] = np.clip(s, -1.5, 1.5)
        self.market = self.median("revenue", list(data))
        span = np.arange(self.n) + self.first
        self.keep = (span < _i(PANDEMIC[0])) | (span > _i(PANDEMIC[1]))

    @staticmethod
    def _log(v: tuple[float, float | None] | None) -> float:
        """Log growth on a year earlier. Capex is stored with either sign."""
        return float(np.log(v[0] / v[1])) if v and v[1] and v[0] / v[1] > 0 else np.nan

    def _table(self, rows: dict[str, Array], tickers: Iterable[str]) -> Array:
        got = [rows[t] for t in tickers if t in rows]
        return np.array(got) if got else np.empty((0, self.n))

    def median(self, key: str, tickers: Iterable[str], least: int = MIN_COMPANIES) -> Array:
        return self._median(self._table(self.of[key], tickers), least)

    def reported(self, tickers: Iterable[str]) -> Array:
        """The day by which half the companies had filed each quarter."""
        return self._median(self._table(self.filed, tickers), 1)

    @staticmethod
    def _median(a: Array, least: int) -> Array:
        out = np.full(a.shape[1], np.nan)
        ok = (~np.isnan(a)).sum(0) >= max(1, least)
        out[ok] = np.nanmedian(a[:, ok], 0) if ok.any() else np.nan
        return out


def _run(*series: Array) -> tuple[int, int]:
    """The longest stretch in which every series has a value."""
    best, start = (0, 0), None
    for i, ok in enumerate([*np.isfinite(series).all(0), False]):
        if ok and start is None:
            start = i
        elif not ok and start is not None:
            if i - start > best[1] - best[0]:
                best = (start, i)
            start = None
    return best


@dataclass
class Side:
    """The companies that stand for one end of a link."""

    tickers: list[str]
    least: int = MIN_COMPANIES


@dataclass
class Job:
    key: tuple[str, str, str]  # family or chain, from, to
    spec: Spec
    x: Array
    y: Array
    m: Array
    keep: Array
    start: int
    notice: list[float | None]  # days between the leader's report and the follower's, by horizon


def _seed(key: tuple[str, str, str], spec: Spec) -> int:
    return zlib.crc32("|".join((*key, spec.key)).encode())


def _do(job: Job) -> dict[str, Any]:
    return lead_test(job.x, job.y, job.m, job.keep, job.spec.sign, _seed(job.key, job.spec))


def jobs(s: Series, key: tuple[str, str, str], up: Side, down: Side) -> list[Job]:
    """The tests a link has enough history for."""
    out = []
    for spec in SPECS:
        lead, follow = (up, down) if spec.leader == "up" else (down, up)
        x, y = s.median(spec.series, lead.tickers, lead.least), s.median("revenue", follow.tickers, follow.least)
        a, b = _run(x, y, s.market)
        if (
            b - a < MIN_QUARTERS
            or _usable(s.keep[a:b], HORIZON).sum() < MIN_FITTED
            or np.ptp(x[a:b]) < 1e-6
            or np.ptp(y[a:b]) < 1e-6
        ):
            continue
        known, out_at = s.reported(lead.tickers)[a:b], s.reported(follow.tickers)[a:b]
        notice = []
        for h in range(1, HORIZON + 1):
            gap = out_at[h:] - known[:-h]
            gap = gap[np.isfinite(gap)]
            notice.append(float(np.median(gap)) if len(gap) else None)
        out.append(Job(key, spec, x[a:b], y[a:b], s.market[a:b], s.keep[a:b], s.first + a, notice))
    return out


# --------------------------------------------------------------------------- which links


def _core(data: queries.Data, shares: dict[str, float], have: Iterable[str]) -> tuple[list[str], list[str]]:
    """(core companies, all companies) of a segment, of those with quarters."""
    cos = queries.segment(data, shares, queries.Rules())["companies"]
    everyone = [t for t in shares if t in have]
    return [t for t in everyone if cos[t]["core"]], everyone


def _sides(a: tuple[list[str], list[str]], b: tuple[list[str], list[str]]) -> tuple[Side, Side]:
    """Each segment's companies without those in the other one: its core ones when there are enough of them."""
    out = []
    for (core, everyone), other in ((a, b), (b, a)):
        both = set(other[1])
        own = [t for t in core if t not in both]
        out.append(Side(own if len(own) >= MIN_COMPANIES else [t for t in everyone if t not in both]))
    return out[0], out[1]


def chain_links(con: sqlite3.Connection, idx: queries.ChainIndex) -> dict[tuple[str, str], str]:
    """{(from, to): kind}: the chain's flows at every resolution. A flow within one segment has none there."""
    out: dict[tuple[str, str], str] = {}
    for a, b, kind in con.execute(
        "SELECT from_id, to_id, kind FROM flow WHERE chain_id=? ORDER BY id", (idx.chain["id"],)
    ):
        pa, pb = ({x["level"]: x["id"] for x in idx.path(i)} for i in (a, b))
        for level in pa.keys() & pb.keys():
            pair = (pa[level], pb[level])
            if pair[0] != pair[1] and out.get(pair) != "supply":
                out[pair] = kind
    return out


def _once(todo: list[Job]) -> list[Job]:
    """Without repeats: where two segments sell to each other, one's sales leading the other's is one test, not two."""
    seen, out = set(), []
    for j in todo:
        family, a, b = j.key
        k = (family, *((a, b) if j.spec.leader == "up" else (b, a)), j.spec.series)
        if k not in seen:
            seen.add(k)
            out.append(j)
    return out


# --------------------------------------------------------------------------- all of it


def _finish(todo: list[Job], done: list[dict[str, Any]], last: int) -> list[dict[str, Any]]:
    """Results with their false discovery rate and grade, best first. `last`: the newest quarter there is."""
    out = []
    for job, t, q in zip(todo, done, false_discovery([t["p"] for t in done]), strict=True):
        t = {**t, "q": q}
        h, end = t["quarters"], job.start + len(job.x) - 1
        if last - end > 2:  # one of the two stopped reporting: nothing to read now
            t["effect"] = None
        out.append(
            {
                "from": job.key[1],
                "to": job.key[2],
                "signal": job.spec.key,
                "leader": job.spec.leader,
                **t,
                "grade": grade(t, job.spec.sign),
                "notice": job.notice[h - 1],
                "latest": _label(end),
                "due": _label(end + h),
                "start": _label(job.start),
                "x": np.expm1(job.x).round(3).tolist(),
                "y": np.expm1(job.y).round(3).tolist(),
                "scope": job.key[0],
            }
        )
    rank = {"strong": 0, "possible": 1, "none": 2}
    return sorted(out, key=lambda t: (rank[t["grade"]], t["p"], t["from"], t["to"]))


def _tally(tests: list[dict[str, Any]]) -> dict[str, dict[str, int]]:
    """By signal: tests done, passed at p < P_POSSIBLE, and passed with the other checks too."""
    out = {}
    for spec in SPECS:
        ts = [t for t in tests if t["signal"] == spec.key]
        ok = [t for t in ts if t["p"] < P_POSSIBLE]
        out[spec.key] = {
            "tests": len(ts),
            "passed": len(ok),
            "held": sum(_holds(t, spec.sign) for t in ok),
        }
    return out


def _slim(x: Any) -> Any:
    if isinstance(x, float):
        return float(f"{x:.4g}")
    if isinstance(x, dict):
        return {k: _slim(v) for k, v in x.items()}
    return [_slim(v) for v in x] if isinstance(x, list) else x


def _stamp(con: sqlite3.Connection) -> list[Any]:
    """What the results rest on, to tell when they are out of date."""
    return [*con.execute("SELECT COUNT(*), MAX(filed) FROM quarter").fetchone()]


def _pick(rng: random.Random, pairs: list[Any], n: int) -> list[Any]:
    return pairs if len(pairs) <= n else rng.sample(pairs, n)


def compute(con: sqlite3.Connection, workers: int = 1, unlinked: int = UNLINKED) -> dict[str, dict[str, Any]]:
    """Test every link and store the results. Returns {chain id, or CUSTOMERS: result}."""
    s, data, rng = Series(con), queries.Data(con), random.Random(1)
    linked: list[Job] = []
    apart: list[Job] = []
    untested: dict[str, list[dict[str, str]]] = {}
    candidates: list[tuple[tuple[str, str, str], Side, Side]] = []
    chains = [r[0] for r in con.execute("SELECT id FROM chain ORDER BY rowid")]
    for cid in chains:
        idx = queries.ChainIndex(con, cid)
        cos = {lid: _core(data, idx.shares(lid), s.filed) for lid in idx.links}
        links = chain_links(con, idx)
        untested[cid] = []
        for a, b in links:
            up, down = _sides(cos[a], cos[b])
            got = jobs(s, (cid, a, b), up, down)
            linked += got
            if not got:
                few = min(len(up.tickers), len(down.tickers)) < MIN_COMPANIES
                untested[cid].append({"from": a, "to": b, "why": FEW if few else SHORT})
        for level in idx.levels:
            ids = [x["id"] for x in idx.at_level(level)]
            for a in ids:
                for b in ids:
                    if a != b and (a, b) not in links and (b, a) not in links:
                        up, down = _sides(cos[a], cos[b])
                        if min(len(up.tickers), len(down.tickers)) >= MIN_COMPANIES:
                            candidates.append(((cid, a, b), up, down))
    for key, up, down in _pick(rng, candidates, unlinked):
        apart += jobs(s, key, up, down)

    # customers named in filings: one company on each side
    pairs = [
        tuple(r)
        for r in con.execute(
            "SELECT DISTINCT seller, buyer FROM customer_link WHERE kind='named' AND buyer IS NOT NULL AND buyer != seller "
            "ORDER BY seller, buyer"
        )
    ]
    filed: list[Job] = []
    strangers: list[Job] = []
    untested[CUSTOMERS] = []
    for a, b in pairs:
        got = jobs(s, (CUSTOMERS, a, b), Side([a], 1), Side([b], 1))
        filed += got
        if not got:
            untested[CUSTOMERS].append({"from": a, "to": b, "why": SHORT_CO})
    buyers = sorted({b for _, b in pairs})
    others = [(a, b) for a in sorted({a for a, _ in pairs}) for b in buyers if a != b and (a, b) not in set(pairs)]
    for a, b in _pick(rng, others, unlinked // 2):
        strangers += jobs(s, (CUSTOMERS, a, b), Side([a], 1), Side([b], 1))

    groups = tuple(_once(g) for g in (linked, apart, filed, strangers))
    todo = [j for g in groups for j in g]
    if workers > 1:
        with ProcessPoolExecutor(workers) as pool:
            done = list(pool.map(_do, todo, chunksize=8))
    else:
        done = [_do(j) for j in todo]
    tests, at, last = [], 0, s.first + int(np.flatnonzero(np.isfinite(s.market)).max(initial=0))
    for g in groups:
        tests.append(_finish(g, done[at : at + len(g)], last))
        at += len(g)

    made, stamp = date.today().isoformat(), _stamp(con)
    out: dict[str, dict[str, Any]] = {}
    for scope in [*chains, CUSTOMERS]:
        own, blank = (tests[2], tests[3]) if scope == CUSTOMERS else (tests[0], tests[1])
        mine = [t for t in own if t["scope"] == scope]
        out[scope] = {
            "id": scope,
            "made": made,
            "tests": [{k: v for k, v in t.items() if k != "scope"} for t in mine],
            "untested": untested[scope],
            # over all chains: how often linked and unlinked pairs pass the same tests
            "family": {"linked": _tally(own), "unlinked": _tally(blank)},
        }
    names = {r["ticker"]: r["name"] for r in con.execute("SELECT ticker, name FROM company")}
    out[CUSTOMERS]["names"] = {t: names[t] for t in sorted({t for p in pairs for t in p})}
    con.execute("DELETE FROM signal_result")
    con.executemany(
        "INSERT INTO signal_result VALUES (?,?,?)",
        [(k, json.dumps(stamp), json.dumps(_slim(v), separators=(",", ":"))) for k, v in out.items()],
    )
    con.commit()
    return out


def view(con: sqlite3.Connection, scope: str) -> dict[str, Any]:
    """The stored results of a chain, or of the customers named in filings; `made` is None before `vce signals` ran."""
    if scope != CUSTOMERS and not con.execute("SELECT 1 FROM chain WHERE id=?", (scope,)).fetchone():
        raise queries.NotFound(f"chain '{scope}'")
    row = con.execute("SELECT stamp, result FROM signal_result WHERE scope=?", (scope,)).fetchone()
    if row is None:
        none = {k.key: {"tests": 0, "passed": 0, "held": 0} for k in SPECS}
        return {
            "id": scope,
            "made": None,
            "stale": False,
            "tests": [],
            "untested": [],
            "family": {"linked": none, "unlinked": none},
        }
    return {**json.loads(row["result"]), "stale": json.loads(row["stamp"]) != _stamp(con)}
