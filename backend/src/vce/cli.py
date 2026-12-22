"""`vce` command: load chains, seed sample data, ingest SEC filings, serve the app."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from . import chains, config, customers, db, flows, health, ingest


def cmd_load(args) -> None:
    con = db.connect(config.db_path())
    for ch in chains.load_dir(config.chains_dir()):
        chains.store(con, ch)
        print(f"Loaded chain '{ch.id}': {len(ch.links)} links over {ch.depth} levels")
    counts = flows.load_dir(con, config.flows_dir())
    print(f"Flows between segments: {sum(counts.values())} in {len(counts)} chains")
    print(f"Customer links: {_counts(customers.resolve(con))}")
    print(f"FX rates: {chains.load_fx(con, config.fx_file())}")
    if not args.no_sample:
        n = ingest.load_sample(con, config.sample_file())
        print(f"Sample values loaded for companies without SEC data: {n} rows")


def cmd_ingest(args) -> None:
    from finkit.edgar import EdgarClient, EdgarError

    agent = args.user_agent or config.sec_user_agent()
    try:
        client = EdgarClient(agent or "", cache_dir=config.cache_dir())
    except EdgarError as e:
        sys.exit(f"{e}. Set SEC_USER_AGENT='Your Name you@domain' or pass --user-agent.")
    con = db.connect(config.db_path())
    tickers = [t.upper() for t in args.tickers] or None
    failed = ingest.ingest_sec(con, client, tickers, years=args.years)
    print(f"Done. {len(failed)} failed" + (": " + ", ".join(failed) if failed else ""))
    print(health.summary(health.latest(con)))


def cmd_segments(args) -> None:
    from finkit.edgar import EdgarClient, EdgarError

    agent = args.user_agent or config.sec_user_agent()
    try:
        client = EdgarClient(agent or "", cache_dir=config.cache_dir())
    except EdgarError as e:
        sys.exit(f"{e}. Set SEC_USER_AGENT='Your Name you@domain' or pass --user-agent.")
    con = db.connect(config.db_path())
    if args.tickers:
        tickers = [t.upper() for t in args.tickers]
    else:  # companies whose shares matter: in several segments, or only partly in one
        tickers = [
            r[0]
            for r in con.execute(
                "SELECT ticker FROM membership GROUP BY ticker HAVING COUNT(*) > 1 OR MIN(COALESCE(share, 1)) < 1 "
                "ORDER BY ticker"
            )
        ]
    failed = ingest.ingest_segments(con, client, tickers)
    print(f"Done. {len(failed)} failed" + (": " + ", ".join(failed) if failed else ""))


def _counts(kinds: dict[str, int]) -> str:
    return ", ".join(f"{n} {k}" for k, n in sorted(kinds.items(), key=lambda x: -x[1])) or "none (run vce customers)"


def cmd_customers(args) -> None:
    from finkit.edgar import EdgarClient, EdgarError

    con = db.connect(config.db_path())
    if not (args.recompute or args.review):
        agent = args.user_agent or config.sec_user_agent()
        try:
            client = EdgarClient(agent or "", cache_dir=config.cache_dir())
        except EdgarError as e:
            sys.exit(f"{e}. Set SEC_USER_AGENT='Your Name you@domain' or pass --user-agent.")
        failed = customers.fetch(con, client, [t.upper() for t in args.tickers] or None)
        print(f"Done. {len(failed)} failed" + (": " + ", ".join(failed) if failed else ""))
    print(f"Customer links: {_counts(customers.resolve(con))}")
    left = customers.unreviewed(con)
    if args.review:
        for r in left:
            share = f"{r['share']:.1%} of {r['scope'] or 'revenue'}" if r["share"] else "receivables only"
            print(f"{r['seller']:8} {r['member']}  '{r['name']}'  {share}")
    elif left:
        print(f"{len(left)} filed names are not in data/customers.yaml yet and stay hidden: vce customers --review")


def cmd_place(args) -> None:
    import json

    import yaml
    from finkit.edgar import EdgarClient, EdgarError

    from . import place

    agent = args.user_agent or config.sec_user_agent()
    try:
        client = EdgarClient(agent or "", cache_dir=config.cache_dir())
    except EdgarError as e:
        sys.exit(f"{e}. Set SEC_USER_AGENT='Your Name you@domain' or pass --user-agent.")
    path = config.chains_dir() / f"{args.chain}.yaml"
    doc = yaml.safe_load(path.read_text())
    universe = place.fetch_universe(client, doc, min_revenue=args.min_revenue * 1e6)
    placed, report = place.assign(doc, universe, args.per_segment)
    place.write(path, placed)
    print(json.dumps(report, indent=1))
    print(f"Wrote {report['placed']} placements to {path}")


def cmd_damodaran(args) -> None:
    from finkit import damodaran

    folder = config.damodaran_dir()
    fetched = damodaran.download(folder, force=args.refresh)
    print(f"Damodaran datasets in {folder}: " + (f"downloaded {', '.join(fetched)}" if fetched else "already there"))


def cmd_prices(args) -> None:
    from datetime import date, timedelta

    import httpx

    from . import market

    key = config.massive_api_key()  # None: the key is stored as a network secret and added on the way out
    con = db.connect(config.db_path())
    if not args.recompute:
        try:
            n = market.load_prices(con, key, httpx.get, date.today(), months=args.months)
        except PermissionError as e:
            raise SystemExit(f"{e} Get a free key at massive.com.") from e
        print(f"Stored {n} closes")
        since = date.today() - timedelta(days=31 * args.months)
        n = market.load_splits(con, key, httpx.get, since, date.today())
        print(f"Stored {n} stock splits")
    print(f"Wrote {market.compute_all(con)} market values (market cap, net debt, EV, multiples)")
    print(health.summary(health.store(con)))


def cmd_quarters(args) -> None:
    from finkit.edgar import EdgarClient, EdgarError

    from . import quarters

    agent = args.user_agent or config.sec_user_agent()
    try:
        client = EdgarClient(agent or "", cache_dir=config.cache_dir())
    except EdgarError as e:
        sys.exit(f"{e}. Set SEC_USER_AGENT='Your Name you@domain' or pass --user-agent.")
    con = db.connect(config.db_path())
    failed = quarters.load_sec(con, client, [t.upper() for t in args.tickers] or None)
    print(f"Done. {len(failed)} failed" + (": " + ", ".join(failed) if failed else ""))
    print(health.summary(health.store(con)))


def cmd_closes(args) -> None:
    from datetime import date

    import httpx

    from . import closes, market

    con = db.connect(config.db_path())
    if not args.recompute:
        key, today = config.massive_api_key(), date.today()
        try:
            n = closes.load(con, key, httpx.get, today, months=args.months, full=args.full)
            print(f"Stored {n} closes")
            print(f"Stored {market.load_splits(con, key, httpx.get, closes.first_day(con, today), today)} stock splits")
        except PermissionError as e:
            raise SystemExit(f"{e} Get a free key at massive.com.") from e
    print(f"Wrote {closes.latest(con)} share-price returns")


def cmd_signals(args) -> None:
    import os

    from . import signals

    con = db.connect(config.db_path())
    results = signals.compute(con, workers=args.workers or os.cpu_count() or 1)
    for scope, r in results.items():
        n = {g: sum(t["grade"] == g for t in r["tests"]) for g in ("strong", "possible")}
        print(
            f"{scope}: {len(r['tests'])} tests, {n['strong']} strong and {n['possible']} possible leads; "
            f"{len(r['untested'])} links without enough history"
        )


def cmd_check(args) -> None:
    rep = health.store(db.connect(config.db_path()))
    print(health.summary(rep))
    for f in rep["findings"]:
        if args.all or f["severity"] == health.ERROR:
            print(f"{f['ticker']:8} {health.CHECKS[f['check']][1]}: {f['text']}")
    if args.strict and any(f["severity"] == health.ERROR for f in rep["findings"]):
        sys.exit(1)


def cmd_macro(args) -> None:
    from . import macro

    con = db.connect(config.db_path())
    cat = macro.load_catalogue(config.macro_file())
    failed = macro.fetch(con, cat, args.series or None, years=args.years, full=args.full)
    print(f"Done. {len(failed)} failed" + (": " + ", ".join(failed) if failed else ""))


def cmd_serve(args) -> None:
    import uvicorn

    from .api import create_app

    uvicorn.run(create_app(), host=args.host, port=args.port)


def cmd_snapshot(args) -> None:
    import json

    from . import macro, snapshot, valuation

    try:
        market = valuation.MarketCache(config.damodaran_dir()).get()
    except valuation.Unavailable as e:
        market = None
        print(f"No valuations in the snapshot: {e}")
    data = snapshot.build(db.connect(config.db_path()), market, macro.load_catalogue(config.macro_file()))
    out = Path(args.out)
    files = {out.name: data} if out.suffix == ".json" else snapshot.split(data)
    folder = out.parent if out.suffix == ".json" else out
    folder.mkdir(parents=True, exist_ok=True)
    size = 0
    for name, content in files.items():
        text = json.dumps(content, separators=(",", ":"))
        (folder / name).write_text(text, encoding="utf-8")
        size += len(text)
    print(
        f"Wrote {len(files)} file(s) to {folder} ({size / 1e6:.1f} MB): {len(data['links'])} segments, "
        f"{len(data['companies'])} companies, {len(data['valuation_bases'])} companies valued"
    )
    if market is not None and not data["valuation_bases"]:
        print("No company could be valued: run `vce ingest` again so it stores the base-year financials.")


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="vce", description="Value Chain Explorer")
    sub = p.add_subparsers(required=True)
    s = sub.add_parser("load", help="load chain YAML files (and sample values) into the database")
    s.add_argument("--no-sample", action="store_true", help="skip the bundled sample values")
    s.set_defaults(fn=cmd_load)
    s = sub.add_parser("ingest", help="compute metrics from SEC filings via finkit")
    s.add_argument("tickers", nargs="*", help="limit to these tickers (default: every company in the chains)")
    s.add_argument("--years", type=int, default=5)
    s.add_argument("--user-agent", help="SEC User-Agent, 'Name you@domain' (default: $SEC_USER_AGENT)")
    s.set_defaults(fn=cmd_ingest)
    s = sub.add_parser("segments", help="revenue by reported segment from each company's latest annual XBRL filing")
    s.add_argument("tickers", nargs="*", help="default: companies in several segments or only partly in one")
    s.add_argument("--user-agent", help="SEC User-Agent, 'Name you@domain' (default: $SEC_USER_AGENT)")
    s.set_defaults(fn=cmd_segments)
    s = sub.add_parser("customers", help="customers named in each company's latest annual report, matched to companies")
    s.add_argument("tickers", nargs="*", help="default: every company")
    s.add_argument(
        "--recompute", action="store_true", help="only match names again (after editing data/customers.yaml)"
    )
    s.add_argument("--review", action="store_true", help="list the filed names data/customers.yaml doesn't cover yet")
    s.add_argument("--user-agent", help="SEC User-Agent, 'Name you@domain' (default: $SEC_USER_AGENT)")
    s.set_defaults(fn=cmd_customers)
    s = sub.add_parser("place", help="place listed companies in a chain's segments by SIC code (writes the YAML)")
    s.add_argument("chain", help="chain id, e.g. market")
    s.add_argument("--per-segment", type=int, default=10, help="companies per segment, largest by revenue")
    s.add_argument("--min-revenue", type=float, default=100, help="minimum annual revenue, in USD millions")
    s.add_argument("--user-agent", help="SEC User-Agent, 'Name you@domain' (default: $SEC_USER_AGENT)")
    s.set_defaults(fn=cmd_place)
    s = sub.add_parser("damodaran", help="download Damodaran's industry datasets the valuation uses")
    s.add_argument("--refresh", action="store_true", help="download again (he updates them each January)")
    s.set_defaults(fn=cmd_damodaran)
    s = sub.add_parser("prices", help="load end-of-day share prices (Massive) and compute market cap, EV and multiples")
    s.add_argument("--months", type=int, default=24, help="month-end closes to load for history (default 24)")
    s.add_argument("--recompute", action="store_true", help="only recompute market values from stored prices")
    s.set_defaults(fn=cmd_prices)
    s = sub.add_parser("quarters", help="quarterly figures from SEC filings, without reloading the annual ones")
    s.add_argument("tickers", nargs="*", help="limit to these tickers (default: every company)")
    s.add_argument("--user-agent", help="SEC User-Agent, 'Name you@domain' (default: $SEC_USER_AGENT)")
    s.set_defaults(fn=cmd_quarters)
    s = sub.add_parser("closes", help="load every daily close not loaded yet (Massive) and compute share-price returns")
    s.add_argument("--months", type=int, default=24, help="how far back (default 24, the most the free plan has)")
    s.add_argument("--full", action="store_true", help="fetch every day again, e.g. after adding companies")
    s.add_argument("--recompute", action="store_true", help="only recompute the returns from stored closes")
    s.set_defaults(fn=cmd_closes)
    s = sub.add_parser("signals", help="test which segments and customers move first (from the stored quarters)")
    s.add_argument("--workers", type=int, help="processes to use (default: one per CPU)")
    s.set_defaults(fn=cmd_signals)
    s = sub.add_parser("macro", help="fetch macro and market series (FRED, Damodaran's monthly ERP)")
    s.add_argument("series", nargs="*", help="limit to these series ids (default: all in data/macro.yaml)")
    s.add_argument("--years", type=int, default=27, help="history to fetch the first time (default 27: since 2000)")
    s.add_argument("--full", action="store_true", help="fetch the whole window again, not just new values")
    s.set_defaults(fn=cmd_macro)
    s = sub.add_parser("check", help="list missing, out-of-date and implausible figures (also runs after each load)")
    s.add_argument("--all", action="store_true", help="also list what to review and the notes")
    s.add_argument("--strict", action="store_true", help="exit with status 1 when there are errors")
    s.set_defaults(fn=cmd_check)
    s = sub.add_parser("serve", help="run the API and the built web app")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8000)
    s.set_defaults(fn=cmd_serve)
    s = sub.add_parser("snapshot", help="write every API answer for the static build")
    s.add_argument("out", help="a folder (core.json plus shards loaded on demand: faster), or one .json file")
    s.set_defaults(fn=cmd_snapshot)
    args = p.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
