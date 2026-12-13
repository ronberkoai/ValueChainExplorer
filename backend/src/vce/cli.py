"""`vce` command: load chains, seed sample data, ingest SEC filings, serve the app."""

from __future__ import annotations

import argparse
import sys

from . import chains, config, db, ingest


def cmd_load(args) -> None:
    con = db.connect(config.db_path())
    for ch in chains.load_dir(config.chains_dir()):
        chains.store(con, ch)
        print(f"Loaded chain '{ch.id}': {len(ch.links)} links over {ch.depth} levels")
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

    from . import snapshot, valuation

    try:
        market = valuation.MarketCache(config.damodaran_dir()).get()
    except valuation.Unavailable as e:
        market = None
        print(f"No valuations in the snapshot: {e}")
    from . import macro

    data = snapshot.build(db.connect(config.db_path()), market, macro.load_catalogue(config.macro_file()))
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(data, f, separators=(",", ":"))
    print(
        f"Wrote {args.out}: {len(data['links'])} segments, {len(data['companies'])} companies, "
        f"{len(data['valuations'])} valuations"
    )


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
    s = sub.add_parser("place", help="place listed companies in a chain's segments by SIC code (writes the YAML)")
    s.add_argument("chain", help="chain id, e.g. market")
    s.add_argument("--per-segment", type=int, default=10, help="companies per segment, largest by revenue")
    s.add_argument("--min-revenue", type=float, default=100, help="minimum annual revenue, in USD millions")
    s.add_argument("--user-agent", help="SEC User-Agent, 'Name you@domain' (default: $SEC_USER_AGENT)")
    s.set_defaults(fn=cmd_place)
    s = sub.add_parser("damodaran", help="download Damodaran's industry datasets the valuation uses")
    s.add_argument("--refresh", action="store_true", help="download again (he updates them each January)")
    s.set_defaults(fn=cmd_damodaran)
    s = sub.add_parser("macro", help="fetch macro and market series (FRED, Damodaran's monthly ERP)")
    s.add_argument("series", nargs="*", help="limit to these series ids (default: all in data/macro.yaml)")
    s.add_argument("--years", type=int, default=10, help="history to fetch the first time")
    s.add_argument("--full", action="store_true", help="fetch the whole window again, not just new values")
    s.set_defaults(fn=cmd_macro)
    s = sub.add_parser("serve", help="run the API and the built web app")
    s.add_argument("--host", default="127.0.0.1")
    s.add_argument("--port", type=int, default=8000)
    s.set_defaults(fn=cmd_serve)
    s = sub.add_parser("snapshot", help="write every API answer to one JSON file for the static build")
    s.add_argument("out")
    s.set_defaults(fn=cmd_snapshot)
    args = p.parse_args(argv)
    args.fn(args)


if __name__ == "__main__":
    main()
