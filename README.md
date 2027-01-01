# Value Chain Explorer

A map of the US-listed market, and a deep dive into the AI economy, backed by real financials. Start from the
market map, open any sector, industry or segment, see its key companies and economics, move along the chain, or
jump to any company with a click. The chain picker in the top bar switches between the whole market and the AI
value chain. Figures
are computed from SEC filings through [finkit](https://github.com/ronberkoai/finkit).

- **Whole market**: `backend/data/chains/market.yaml`, our own taxonomy of 11 sectors, 48 industries and 158
  segments, ordered upstream to downstream within each sector. Each segment lists SEC industry codes (SIC) and
  hand-picked tickers; `vce place market` fills it with the largest listed filers by revenue (10 per segment by
  default, about 1,350 companies). A company placed this way counts wholly in one segment.
- **Business value chains**: `ev`, `semis`, `pharma`, `payments`, `software`, `oilgas` and `food` YAMLs in
  `backend/data/chains/`, each in business-logic order (stage > segment, upstream to downstream) with key companies
  and estimated revenue shares (marked "est." in the app; omitted = the whole company).
- **History**: every segment, industry and sector shows its revenue pool and a chosen metric's median (with the
  middle half) by fiscal year, using today's companies and shares (`GET /api/links/{id}/history`). Fiscal years
  ending January to May count as the previous calendar year; a year counts as complete once 80% of the companies
  have filed it, and pool growth is like-for-like (only companies with revenue in both years).
- **Who supplies whom**: `backend/data/flows/<chain>.yaml` lists what flows between a chain's segments, so a chain is a
  network rather than a line: it can branch, loop back, skip a step through an optional mediator (`via`, such as a
  distributor that large buyers bypass), take supporting inputs (`kind: enable`: freight, credit, software) and end at
  customers outside the chain (`ends`). Drawn by hand from industry knowledge, not from filings, and about segments,
  never two named companies. About 620 flows between leaf segments; coarser resolutions are rolled up in the browser
  (`web/src/flows.ts`). `vce load` loads them, after the chains.
- **Before and after**: a company page opens with its segment as a hexagon, what it buys from on the left, what it
  sells to on the right and optional steps dashed in between. Clicking a hexagon walks there; a company in several
  segments or chains can switch between them. The chain view shows the same strip for the selected segment.
- **Network view** (`/chain/ai/network`): every segment as a hexagon coloured by operating margin, sellers left of
  buyers. Pick one to light up its partners, or trace the routes from it to another segment (`?link=&to=`).
- **Customers named in filings**: links between two companies, read from annual reports and drawn in violet, apart from
  the hand-drawn flows. See [Customer links](#customer-links).
- **AI value chain**: `backend/data/chains/ai.yaml`, built from the AI Value Chain Atlas. 6 pillars (raw materials to
  applications), 23 segments and 49 fine segments, about 209 listed companies. The atlas's deeper floors are kept
  as descriptive sub-segments with no figures. Leaders with no SEC filings (SK hynix, OpenAI...) are named only.
- **Resolution**: Coarse / Standard / Fine in the top bar (6, 23 or 49 segments).
- **Market map** (home): a treemap where area is each segment's revenue pool and colour a chosen metric's median,
  next to a ranking of the 23 segments.
- **Segment and company panels**: description and demand drivers, revenue pool, medians with the middle half, the
  company table with each company's share and exposure, sub-segments; for a company, every segment it is in, and its figures and
  valuation multiples against the segment's median and middle half. Multiples show the premium or discount to the median, on
  an axis that runs to 2.5 times the top of the middle half; banks and insurers get P/E and P/B, property companies P/FFO,
  P/B and EV/EBITDA.
- **Full tree**: every segment with its pool and margin, and the sub-segments below.
- **Navigation**: each view is a URL (`/chain/ai?link=s-memory-and-storage-silicon&co=MU`), so back/forward,
  bookmarks and the breadcrumb trail all work. `/` searches companies, segments, drivers and sub-segments;
  arrow keys move along the chain and Esc zooms out.

- **Company pages and valuation**: clicking a company opens its page (`/company/MSFT`) with tabs for Overview, Value
  chain, Customers, Regions, Financials (five 10-K years), Trends (quarters and share price), Valuation and Peers. The Valuation tab runs QuickVal's Damodaran-style FCFF
  DCF, or a return-on-equity model for banks, insurers and property companies (see below). Valuations can be saved in the browser (Saved valuations).

## Customer links

US rules make a company disclose every customer above 10% of its revenue, but not name it. `vce customers` reads those
figures from the XBRL of each company's latest annual report (`customers.py`), and `backend/data/customers.yaml` says who
the filed names are.

- **Named customers** become a link from seller to buyer with the share of the seller's revenue. When the buyer is a
  company in the app, both company pages show it (Customers tab), the chain strip and the network draw it in violet, and
  the network's switch shows all links, only the industry flows, or only the links from filings (`?show=`).
- **Unnamed customers** ("Customer A") are only a concentration figure, never a link. Groups ("five largest customers")
  and governments are kept apart too.
- **Names are reviewed, not guessed**: a filed name matches a company by its exact name or a line in `customers.yaml`; any
  other name stays hidden until it is added (`vce customers --review` lists them, `--recompute` matches again without
  downloading). `sellers` holds names that a report gives in its text but not in its tags, for the fiscal year read.
- **Share of what**: some filers give a customer's share of a segment, not of the company; that is labelled. `whole_company`
  lists filers whose segment-tagged figures were checked to be of total revenue.
- **Limits**: a missing link does not mean two companies don't trade. Most large customers are unnamed, and foreign
  filers rarely tag them.

## Revenue by region

Companies report revenue from their home country, from abroad and from single countries that are material to them. `vce geography` reads it from
the XBRL of each company's latest annual report (`geography.py`), for up to three years. Of 1,484 reports read in December 2026, 1,019 (69%)
have a breakdown that adds up; the others have one market, give percentages only in prose, or don't say.

- **Where to see it**: `/chain/ai/geography?region=china` ranks a chain's segments and companies by their share of sales in a region; the
  Regions tab of a company page shows what the report says; a segment's panel has its main regions. The shares for the United States,
  Europe with the Middle East and Africa, Asia-Pacific and China are also metrics, so the screener, comparisons and map colours have them.
- **Places**: each filer names its own ("Rest of Asia", "EMEA excluding Germany"). `backend/data/regions.yaml` turns names into countries; a name that is
  not understood is left open, not guessed. After editing it, `vce geography` reads the reports again (from the cache when they are recent);
  `--recompute` is enough when only the regions shown (`views`) changed.
- **Nothing counted twice**: tables mix regions and countries within them. The reading that adds up to the company's revenue is used, and
  a table that doesn't add up is not used at all.
- **Ranges**: a company that reports "Asia 30%" has between 0% and 30% in China. A share is a single figure only when the report breaks the
  region out; the metrics hold only those, so their medians are of companies that do.
- **Segments** are their companies' revenue there times their share. A company's split is that of its last fiscal year and is applied to every segment
  it is in, unless the report crosses segments with places. *Covered* says how much of the revenue has a breakdown.
- **Limits**: each company decides whether a sale counts where the customer is based, is billed or gets the goods. Chips billed in Taiwan or Hong Kong
  often end up elsewhere. China includes Hong Kong and Macau, and Taiwan where a report only gives Greater China.
- **API**: `GET /api/chains/{id}/geography` (`exposure.py`); the browser rolls it up (`web/src/geography.ts`).

## Screener and comparison

- **Screener** (`/screener`): filters every company by where it sits (any chain, sector, industry or segment) and by size,
  growth, margins, return on capital, leverage, spending and multiples, with a minimum and maximum each, or starts from a
  ready-made screen (banks, insurers and property companies have their own). The table shows figures or percentiles among peers, sorts on any column and downloads as CSV. The
  whole screen is in the URL (`?in=mk-technology&f=roic:0.15:,pe::20&sort=-roic`). Companies left out only because they
  don't report a filtered figure (or have no meaningful one, like a P/E in a loss year) are counted.
- **Compare** (`/compare?c=NVDA,AMD,s:ms-semiconductors`): 2 to 5 companies or segments side by side, each figure with its
  percentile, and a chart by fiscal year (revenue indexed to the first year in common). Opened from the screener's
  checkboxes, a company page or a segment panel.
- **Percentile**: the share of the other peers with a lower figure, ties counting half. Peers are the company's industry by
  default, or its segment, its sector or all companies; a group with fewer than 5 others reporting the figure gives way
  to the next wider one. A company's place is its whole-market segment, else the segment with most of its revenue.
  Segments are ranked among those of their chain at the same resolution. High is not always good, so nothing is scored.
- **Doubtful figures**: the figures of companies with an error on the Data health page are marked and left out of the percentiles.
- **API**: `GET /api/screener` is one table of every company; the browser does the rest (`web/src/screen.ts`), so a static
  snapshot screens the same way.

## Scenarios

`/scenarios` values a whole segment, or ranks every segment of a chain, under a shift in rates, equity risk premium, credit
spreads, growth, long-run margin, revenue per dollar invested and tax. Seven ready-made scenarios (rates up a point, recession,
margin squeeze...) sit next to the sliders. The page is its URL (`?in=ms-semiconductors&s=rates:1,margin:-2`), so a link shares it.

- **Two starting points**: *today's prices* (default) first sets each company's growth so that the model gives exactly its
  market cap, then applies the scenario, so the result reads as an effect on today's price. Where no growth between -10%
  and 60% a year does, it sets the margin, or both. *Model defaults* (`&from=model`) starts from the Valuation tab's inputs and
  shows the gap to the price.
- **Banks, insurers and property companies** run on the return-on-equity model (see *Valuation*). Growth is that of their
  equity; a point of margin or tax becomes the return on equity it is worth after tax; credit spreads and revenue per dollar
  invested do nothing. What a change in rates does to a bank's own lending margin is not modelled. Their prices are read as a
  return on equity instead of growth, also for a segment with at least three quarters of its value in them.
- **What prices imply**: the even revenue growth over five years (the same points added to every company), or the long-run
  margin, that makes value equal price. A company's Valuation tab shows both for that company.
- **Rates**: a rise is a rise in real rates, so long-run growth stays; `follow` moves it with rates (inflation). A fall always
  lowers it, because it can't exceed the risk-free rate.
- **Totals** add the part of each company's market cap and value that is in the segment (by reported segment profit, else revenue), in US dollars; equity
  below zero counts as zero. Left out, and listed with the reason: banks and insurers with negative or no equity, companies without a recent price, usable
  figures or figures from the last 18 months, those the data check doubts, and those whose price nothing explains.
- **Limits**: default inputs are mechanical, so one company near a cyclical peak can carry a segment's total in *model
  defaults*. The model fits utilities and thin-margin businesses poorly; the page says so where growth can't
  explain the prices.
- **How it runs**: `GET /api/scenarios` is one table of every company's default inputs (`scenario.py`; the first call takes
  about ten seconds, later ones are cached until the data changes). The browser does the rest (`web/src/scenario.ts`,
  `engine.ts`), so a static snapshot works the same way. A company's link opens its Valuation tab with the scenario's
  inputs, and gives the same value there.

## Profit pool and bottlenecks

`/chain/ai/profit` shows who earns a chain's profit, at any resolution (`&v=bottlenecks` for the second view).

- **Profit pool**: each segment as a column, revenue wide and operating margin high, so its area is its profit. Below,
  every segment's profit by year, its share of the chain's profit then and now, its margin and how concentrated it is; picking one
  lists who earns it.
- **Profit** is a company's revenue in the segment x its operating margin there. A company split over segments gets the margin it
  reports for them (see *Profit by reported segment*), else its company-wide margin; the page says how much of a segment rests on each. Banks, insurers and others with no operating income count with pre-tax profit, marked as such.
- **Shares** are of the profitable segments' profit; losses are shown but have no share.
- **Years**: today's companies and shares in every year, starting with the first year that covers 90% of the chain's revenue (a
  database keeps five annual reports per company, so a chain with mid-year filers may start one year later).
- **Suppliers**: 1 / HHI of segment revenue, the number of equal-sized suppliers a segment amounts to. Only companies with SEC filings count;
  the page names the large ones left out.
- **Bottlenecks** (`&n=4&gap=5`): segments with at most `n` equal-sized suppliers and a margin at least `gap` points above the chain's
  median segment (never under 15%), with at least 3 listed companies. Each says in how many years the margin was that high, which tells a
  lasting position from a good year, and how many segments buy from it. The network view marks them too (`/network?bn=1`).
- **Whole market**: a company counts wholly in one segment there; where another chain splits it, the page says how, by revenue and by profit.
- **API**: `GET /api/chains/{id}/profit`; the browser does the shares and the bottleneck rule (`web/src/profit.ts`).

## Profit by reported segment

`vce segments` also reads what each company earns in its own business segments (`segprofit.py`): six fiscal years from two annual
reports, and the last twelve months from the newest 10-Q. The profit pool, the bottlenecks, the shock simulator and the Scenarios page use it, and
a company's *Value chain* tab lists it as filed.

- **From filed to operating margin**: companies choose their own measure (operating income for most, else pre-tax profit, EBITDA,
  contribution, net or gross profit; the nearest to operating income that covers 85% of revenue is used) and leave out head
  office costs and the like. That difference to the company's own operating profit is spread over the segments by revenue, so they add up to it.
  Google Cloud's filed 23.7% for 2025 becomes 20%.
- **What a margin rests on** is always marked: *reported* (the placement is exactly these reported segments), *wider segment* (it is a part of a
  larger one, like advertising within Amazon's stores), *company-wide* (no segment profit fits). `profit:` in the chain YAML names the segments;
  `profit: []` opts out (Intel, whose foundry sells to its other segments at a loss).
- **Not available**: companies with one segment or geographic ones (Apple, NVIDIA's networking, Micron's memory types) report no profit by product.
- **Years** without a filed figure keep the segment's distance to the company's margin. Shares of revenue are today's in every year, so a segment that
  grew fast counts too large in early years.
- **Scenarios** split a company's market value over its segments by that profit (AWS is about half of Amazon, not 18%), or by revenue
  with *Split companies by* (`&split=revenue`), which is also used for segments that make a loss and companies earning under 5%.
- Medians, the screener and the segment tables stay company-wide.

## Shocks

`/chain/market/shock` picks an event and shows which segments and companies up and down the chain feel it. Twenty-two events are
ready-made (oil, gas, metals, AI investment, advanced chip supply, tariffs, a chip export ban, sales to one region, interest rates, consumer spending...), each with a size
slider; several can be combined, and any segment can be given a change of its own. The page is its URL
(`?e=aispend:-0.3,rates:0.01&x=mi-semiconductors:demand:-0.1`), so a link shares it.

- **How it spreads**: a segment that sells less buys less from its suppliers; a dearer product raises its buyers' costs, who pass
  part of that on; a missing input holds its buyers back, except for what stocks and substitutes cover. Each effect is handed on along the
  chain's flows until it fades out. The step buttons show it after one, two or three steps.
- **What it shows**: the change in sales, operating margin and yearly operating profit, at any resolution. Picking a segment lists where its
  change comes from and its companies; *Value it under this shock* opens it on the Scenarios page with the change filled in.
- **How much a segment buys from another** is an estimate, because the flows say who supplies whom but not how much: 60% of
  a segment's cost of revenue and capital spending goes to its drawn suppliers, split by their size. Well-known shares
  (`inputs` in `backend/data/shocks.yaml`) and customers named in annual reports replace the estimate where there are any, and nobody sells
  more than its revenue. A company with a named customer follows that customer's change for that share of its sales.
- **Where companies sell** sizes three events (see Revenue by region). *Sales to one region* and *Chip export ban on China* hit each segment by the share
  of its sales there that annual reports give, and each company by its own, so they are lower bounds. *Tariffs* keep the segment's average and fall more on
  companies that sell more of it in the United States. Which part of the sales to China a ban covers is an estimate, by segment.
- **Settings** (under *Assumptions*): how much of a cost change is passed on in prices (60%), how much of the costs stays when sales change
  (30%), and how much of a missing input is covered (50%). Refiners, utilities, retailers and airlines have their own pass-through.
- **What history says**: for oil, gas, copper, rates and housing, how often a move that large happened within a year, and what sector share
  prices did with it on average over ten years. It is a check on the direction.
- **Limits**: read it as which way and roughly how much, for one year at today's figures. Hedges, contracts, prices that rise in a
  shortage, currencies, interest bills and policy responses are not in it. A company takes its segments' average change at its margin in each.
- **Adding an event**: an entry in `backend/data/shocks.yaml`, whose header explains the fields. Every hit names a leaf segment, and a
  test checks them all.
- **API**: `GET /api/chains/{id}/shock` gives the segments, estimated amounts and events (`shock.py`); the browser spreads the shock
  (`web/src/shock.ts`), so a static snapshot works the same way.

## Early signals

`/chain/ai/signals` tests whether one side of a link tends to move before the other, and shows how much of that is luck. `vce signals`
computes it from the stored quarters (about a minute; run it after `vce ingest` or `vce quarters`; the page says when it is out of date).

- **What is tested**: every link between segments, at each resolution, and every customer named in an annual report (`&v=customers`), with four signals
  fixed in advance: the seller's sales, and the buyer's sales, capital spending and inventory (stock growing faster than sales, which
  should come before *slower* sales at the supplier). The follower is always the other side's revenue growth, 1 to 4 quarters later. Filings carry no
  usable order figures; the buyer's capital spending is the nearest thing.
- **What counts as a lead**: only what the follower's own last two quarters and the whole market's growth don't already say. Segments are medians of at
  least 5 companies, without those on both sides, with 8 years of quarters in common. Quarters from 2020Q1 to 2022Q2 are left out.
- **Luck**: the p-value comes from simulated histories with the same persistence and shared shocks but no lead, and allows for picking the best of four
  lags. *Holds up* means a false discovery rate under 10% over all tests, the same direction in both halves of the history, and better
  forecasts made with the data of the time. *Could be luck* means p < 5% and both of those.
- **Do links matter?** Pairs with no link go through the same tests. In December 2026, 5.7% of tests on segment links passed and
  5.9% on unlinked pairs, so supply links said nothing of their own; one of 1,715 held up (logistics before staffing). For named
  customers it was 6.1% against 3.8%, not a clear gap.
- **Head start**: the days between the leader's report and the follower's, from the filing dates.
- **Limits**: today's companies only; the small chains mostly have too few companies per segment; a pattern is not a cause.
- **API**: `GET /api/signals/{chain id or "customers"}`; the wording and the comparison are in `web/src/signals.ts`.

## Macro

`/macro` has two views. The **dashboard** opens with ten plain readings (curve, inflation against target, real policy
rate, recession indicator, financial conditions, credit, volatility, equity premium, interest burden), then panels for
equity, US sectors, rates (with the Treasury curve now, a month and a year ago), inflation and expectations, growth and
jobs, consumers and housing, money and the Fed, government debt, credit, and commodities and currencies, over 6 months
to 25 years with recessions shaded. Each sector's segment panels show a strip of the 2-3 series that matter to it.

**Correlations** (`/macro?v=corr`) compares changes in any of the series, weekly, monthly or quarterly:

- **What moves together**: a matrix of a preset or hand-picked set. Cells are coloured only when |r| is beyond the 95%
  range for unrelated series with that many observations.
- **One pair**: rolling correlation, scatter with the average move, and leads and lags (a lead is named only when it
  passes a stricter test, because many lags are tried).
- **What changed**: pairs whose recent correlation differs from the years before by more than chance (Fisher z).
- **What each sector reacts to**: the 11 sector indices against rates, spreads, oil, the dollar and so on, on their
  return over the market's (US large caps) or their own.
- **Rules** (`web/src/correlate.ts`): changes, never levels: log changes for `kind: price`, differences for
  `kind: rate`. Only finished periods count, nothing is filled forward, a gap breaks the change on both sides, and
  fewer than 12 common periods gives no figure.

How it is stored and served:

- **Sources**: FRED's keyless CSV download (fred.stlouisfed.org) and Damodaran's ERPbymonth.xlsx
  (pages.stern.nyu.edu). Third-party series (S&P, Nasdaq, ICE, CBOE...) are shown with attribution, as FRED's terms
  require. FRED licenses the S&P 500 and Dow for the last ten years and ICE BofA spreads for about three; the Nasdaq
  indices and Moody's Baa spread cover longer histories.
- **Catalogue**: `backend/data/macro.yaml` lists about 105 series (panel, unit, kind, transform, scale, derived formula,
  rating bucket, sector) and each sector's strip. A new series is a new line there, then `vce macro SERIES_ID`.
- **Storage**: `macro_observation` (series, date, value, source) holds values as published; transforms and formulas
  are worked out when read. `vce macro` takes about half a minute and fetches from 2000 the first time; later runs fetch
  new values, re-reading the last 60 days of daily and weekly series and all of the monthly and quarterly ones, which
  get revised.
- **API**: `GET /api/macro?months=12`, `GET /api/macro/aligned?freq=monthly` (every series on one grid, which the
  browser computes the correlations from), `GET /api/macro/sectors/{sector_id}`.

## Valuation

The logic is QuickVal's, moved into finkit 0.3.0 (`finkit.damodaran`, `finkit.valuation`, `finkit.montecarlo`, on
top of `finkit.dcf`), so a company gets the same defaults and value in both apps.

- **Inputs**: `vce ingest` also stores each company's base-year financials (QuickVal's annual table: revenue, EBIT,
  taxes, interest, cash, debt, leases, equity, shares) as hidden `fin_*` observations, with the XBRL tag behind each.
  `vce damodaran` downloads Damodaran's industry datasets, T-bond rate, implied ERP and ratings table into
  `backend/data/cache/damodaran` (`--refresh` each January). The Damodaran industry comes from the company's market segment
  (its `damodaran` attribute in `market.yaml`) or else the SIC code, and can be changed on the tab.
- **Defaults**: base year = the last twelve months when a 10-Q is newer than the 10-K (else the last 10-K), growth from
  it (years 2-5 capped at 15%), margin converging to the higher of the company's own 3-year margin and the industry's, industry
  sales-to-capital, bottom-up cost of capital (relevered beta, synthetic rating), terminal growth = risk-free rate.
  Every input shows its source and can be overridden; the overrides, price, industry and distributions live in the URL
  (`/company/MSFT?tab=valuation&price=420&o=target_margin:0.4`).
- **Results**: value per share against the latest close (or a typed price), the bridge from cash flows to equity value, the 10-year path,
  a 10,000-run Monte Carlo (percentiles, histogram, tornado) and a WACC by terminal growth grid.
- **API**: `POST /api/companies/{ticker}/valuation` with an optional JSON body (`price`, `industry`,
  `include_operating_leases`, `overrides`, `monte_carlo`, `runs`, `specs`). 409 means no filed financials (sample
  values are never valued) or no Damodaran data yet.
- **Live market inputs**: with macro series stored (`vce macro`), the risk-free rate is the latest 10-year Treasury
  yield, the ERP is Damodaran's latest monthly implied ERP, and the synthetic rating's default spread is Damodaran's
  January spread scaled by how much the ICE BofA spread for that rating bucket has moved since. The tab says which
  were used and switches back to Damodaran's January data (`&mkt=jan`; API body `"market_inputs": "damodaran"`). A static snapshot
  carries both sets.
- **Limits**: foreign filers are valued in their reporting currency, per depositary share when that is what is listed;
  convert before comparing with the dollar price, which is why the tab offers the latest close to dollar filers only.
- **Banks, insurers and property companies** (`equity.py`, `web/src/equity.ts`): a cash-flow DCF takes debt off the value of
  the firm, which says little about a bank or an insurer. These are valued on their equity with Damodaran's excess return model:
  common equity today + the present value of (return on equity - cost of equity) x opening equity for 10 years. The return
  goes to the company's five-year median, then to the cost of equity by year 10; equity grows as in the past, but no faster than the
  return can pay for. Property companies use funds from operations (FFO) on equity before property depreciation, so
  upkeep of the buildings isn't taken off. Mortgage REITs and lenders count as banks. Exchanges, payment firms, brokers and
  asset managers that report an operating income keep the DCF, with the whole market's sales-to-capital, because the
  industry's ratio counts loans as capital. Against market caps on 11 December 2026 the median bank came out at 1.1x its price,
  insurers at 0.9x, property companies at 0.9x and brokers at 0.6x; single companies differ far more.
- **Static snapshots**: a snapshot carries each company's valuation inputs (`valuation.base`), and the browser runs the
  same DCF, sensitivity and Monte Carlo (`web/src/engine.ts`, checked against the backend by `engine.test.ts` with
  `engine.cases.json`; regenerate it with `uv run python tests/engine_cases.py` after a finkit change). Changing the
  industry needs the server.

## Quarterly trends and share prices

A company's Trends tab (`/company/NVDA?tab=trends`), the Quarters and Share prices views of a segment's History, and the
"Latest quarter" and "Share price" figures in the screener and comparison.

- **Quarters** (`quarters.py`, `vce ingest` or `vce quarters`): every fiscal quarter in a company's XBRL filings, back to about
  2009: revenue, costs, profit, cash flow and working capital. A quarter comes from its own report, or from one
  year-to-date figure less the one before; the fourth is the year less nine months. When SEC's combined data lacks a recent
  10-Q, it is read from the filing itself.
- **As first reported**: a quarter keeps the figure it was reported with (`value`), beside the year-earlier figure from the same
  reports (`prior`), so growth compares like with like after a restatement, a sale or a spin-off. Four quarters can
  therefore differ from a year that was restated later (about 5% of company-years since 2022 do, by over 2%). A fourth quarter whose year
  and nine months are on different bases is left out. `filed` is the day the figure became public.
- **Coverage**: about 1,400 of the 1,486 companies. Most foreign companies file detailed figures once a year and have none.
- **Segments** line fiscal quarters up by the calendar quarter most of each falls in. Growth of the pool is like for like, and a
  quarter counts as complete once 80% of the companies have filed it; "speeding up" is the share of companies growing
  faster than the quarter before.
- **Share prices** (`closes.py`, `vce closes`): a close for every trading day of the last two years, from Massive's daily summary.
  The free plan allows 5 requests a minute, so the first run takes about 1 hour 45 minutes; later runs fetch only the new days, and
  older days stay. Stored as traded; adjusted when read for splits and spin-offs (`vce prices` loads both). Returns leave out dividends, for companies, segments and the S&P 500 alike.
- **`backend/data/listings.yaml`** follows a company through a new ticker (Marsh was MMC), leaves out closes from before a
  bankruptcy or from a ticker's earlier owner, and adds spin-offs that Massive doesn't list (Corteva's). After a new entry, `vce closes --full`.
- **A segment's return** is the median return of its companies that traded through the window, each counting the same.
- **API**: `GET /api/companies/{ticker}/quarters` and `/closes`, `GET /api/links/{id}/quarters` and `/closes`.

## Market values

`vce prices` loads end-of-day closes from Massive (formerly Polygon.io; a free Basic key in `MASSIVE_API_KEY`): the
latest trading day and each month-end of the last two years, one request each for every US stock. The key can also
be stored as a network secret for api.massive.com (Authorization: Bearer <key>), with MASSIVE_API_KEY left unset. `market.py` then
writes market cap, net debt, enterprise value (market cap + net debt + minority interests) and EV/revenue, EV/EBITDA,
EV/EBIT, P/E and P/B: at the latest close on the latest figures (LTM when there is one), and at each fiscal year-end with a close within 35 days
before it. Closes are not split-adjusted, so each market cap uses the share count of its own time; `vce prices` also
loads the stock splits (`/stocks/v1/splits`), which adjust a count filed before a split.
Multiples need a positive denominator and are segment medians like the other ratios. Net debt needs no price. The
market cap of a company that reports in another currency is in dollars, and its figures are converted for the
multiples. `vce ingest` recomputes them;
`vce prices --recompute` does without fetching.
- **Live check**: the offline tests use made-up filings and Damodaran rows. `tests/test_live_valuation.py` values
  Microsoft from its real filings and Damodaran's real files; run it with `uv run pytest -m live` and SEC_USER_AGENT
  set, or from GitHub's Actions tab (workflow `live`, which needs the repository secret `SEC_USER_AGENT`).

## Share counts and corrections

A market cap needs the shares of every class, in the unit the price is quoted in. `filings.py` reads them, with
finkit's `shares` and `instance` modules:

- **Classes** are added up from the cover page of the latest filing and weighed against the balance sheet and the average
  share count; a stale or implausible count (Fox's placeholder of 1) is rejected. Units that outside owners of an Up-C
  hold count as shares in the market cap, and P/E and P/B use the listed company's part of it.
- **Depositary shares**: the ratio (TSMC: 1 ADS = 5 shares) comes from the cover page of the 20-F, or from
  `corrections.yaml` when the cover doesn't say.
- **Annual reports missing from EDGAR's companyfacts** are read from the filing's own XBRL.
- **Wrong scale**: amounts a filing tags 1,000 or 1,000,000 times off are put right, and every fix is recorded.
- `backend/data/corrections.yaml` holds what no filing gives in a usable form, company by company, each with its reason
  and source: ADS ratios, share counts, classes with other rights, revenue, or a finding that was checked and is right.

## Data check

`vce ingest` and `vce prices` end with a check of every company (`health.py`): failed loads, missing or out-of-date
revenue, no market cap, market caps far out of line with revenue, jumps in share count or revenue, newer reports that
were not used and prices that stopped. The **Data health** page (`/health`, `GET /api/health`) lists the findings,
marks the new ones and lists the corrections made. `uv run vce check` prints it (`--all` adds what to review and the notes, `--strict` exits
with an error when there are errors). When a finding turns out to be right as filed, add it under `reviewed` in
`corrections.yaml` and it becomes a note.

## Accuracy rules

- **Revenue shares.** Each placement carries `share`: the fraction of the company's revenue that comes from that
  segment. Where the company's annual filing breaks revenue out by segment or product, the placement names those
  XBRL members (`members:` in the YAML) and the share is computed from the filing (`vce segments` loads it);
  a company placed wholly in one segment has share 1; otherwise `share` is an estimate and the app marks it "est.". A segment's revenue pool is the sum of
  revenue x share, in US dollars, so Microsoft adds only its Intelligent Cloud revenue to the cloud segment.
- **Core companies.** A company is core in a segment when it is a pure play there (share at least 50% of its
  revenue) or a major player (at least 15% of the segment's pool). Both thresholds are user settings (the sliders
  button in the top bar).
- **Medians.** A segment shows a median and middle half only when at least 5 companies have the metric: core
  companies when there are 5 or more of them, else all. With 1 to 4 it lists their figures without a median; with
  none it is qualitative. Figures are always company-wide, and partial players are greyed in the table.
- **Averages.** The same companies also give a simple average, a revenue-weighted average (weight = the company's
  segment revenue, revenue x share) and an EV-weighted average (weight = enterprise value x share, positive EV only;
  EV comes from daily closes, so history has it for the last two years). A weighted average also needs 5 companies
  with a weight. A picker on the market map and segment panel (Median, Average, Rev-wtd, EV-wtd) switches every
  figure, the map colours and the history line; the band stays the middle half. The choice is kept in the browser.
  The simple average is pulled by outliers (a pre-revenue company's -500% margin), which is why the median stays the
  default; a revenue-weighted margin equals the segment's total operating income over its total revenue.
- **Last twelve months.** When a company's latest 10-Q is newer than its 10-K, ingest adds an LTM period at the 10-Q's
  end (fiscal year + year to date - prior year to date, from finkit `xbrl.ltm_items`; balance sheet from the 10-Q),
  stored with source `sec-ltm`. It is the company's latest figure everywhere (medians, multiples, valuation base year)
  and is labelled "LTM Oct 2026"; histories stay on fiscal years. Its growth compares with the LTM a year earlier.
- **Companies that change CIK.** A holding-company reorganization gives a listed company a new SEC registrant whose
  filings start at the reorganization (ExxonMobil Holdings Corp took the XOM ticker in July 2026 with no 10-K yet).
  `backend/data/predecessors.yaml` names the earlier CIK; `vce ingest` pools both (finkit `xbrl.merge_facts`) and
  `vce segments` reads the predecessor's latest annual report until the new one files its own.
  A company the SEC's ticker list has dropped (bought, or off the exchange) keeps its filings: `backend/data/ciks.yaml` has its CIK.
- **Revenue for banks, utilities and IFRS filers.** Revenue is the first concept a filer reports in finkit's list;
  for banks that tag no total it is net interest income + noninterest income, for utilities regulated operating
  revenue, and for IFRS filers with no total (Novartis, Sanofi) net sales. Pre-revenue companies (Lithium Americas)
  are stored with the figures they do have, dated by their net income years.
- **Current figures only.** When a company stops having a figure (no P/E after a loss, an input it no longer reports), its
  last value stays in its history but no longer counts as its latest: medians, averages, tables and the screener use
  multiples at the latest close only, and figures from filings only within 400 days of the company's latest revenue
  (`queries.current`).
- **Freshness and outliers.** Every figure carries its fiscal year (or LTM); a latest filing more than 18 months old is
  flagged. Values far outside a metric's usual range (capex at 3x revenue) are underlined.
- **Currency.** Revenue in EUR, CAD, TWD and others is converted at annual average rates from `data/fx.yaml`.

## Run it

Needs Python 3.12+, [uv](https://docs.astral.sh/uv/) and Node 22.

```
cd backend
uv sync
uv run vce load                      # chains + bundled sample values, into backend/data/vce.sqlite3
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce ingest   # real figures from SEC filings (a few minutes)
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce segments # revenue by reported segment, for the shares
# to re-place the whole-market companies (rewrites market.yaml's companies; review the diff):
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce place market --per-segment 10
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce customers # customers named in annual reports
SEC_USER_AGENT="Your Name you@yourdomain.com" uv run vce geography # revenue by country and region
uv run vce damodaran                 # Damodaran's datasets for valuations
MASSIVE_API_KEY=... uv run vce prices  # closes, market cap, EV and multiples (free key from massive.com)
MASSIVE_API_KEY=... uv run vce closes  # daily closes, for price history (the first run takes about 1 h 45 min)
uv run vce macro                     # macro and market series (FRED, Damodaran's monthly ERP); re-run to update
cd ../web && npm install && npm run build && cd ../backend
uv run vce check                     # what is missing, out of date or implausible
uv run vce serve                     # http://127.0.0.1:8000
```

PowerShell: `$env:SEC_USER_AGENT="Your Name you@yourdomain.com"; uv run vce ingest`.

**Static build** (no server, e.g. to share a snapshot): in `web/` run `npm run build:static`, then from `backend/`
`uv run vce snapshot ../web/dist-static/data`. That writes a small `core.json` (chains, company index) and shards
of chain, company and segment pages that the app fetches as they are opened, so the first screen loads about 1.3 MB instead
of the whole snapshot (about 125 MB; quarters and prices are shards of their own). The folder opens anywhere; exposure settings are fixed at the defaults there. An out
path ending in `.json` writes the old single file, which the app also reads (as `data.json` beside `index.html`).

For front-end work run `uv run vce serve` and, in `web/`, `npm run dev` (Vite on :5173, proxying `/api`).

`vce ingest NVDA TSM` refreshes chosen companies only. Responses are cached for a week in `backend/data/cache/`.

### Sample values

Until `vce ingest` runs, the app shows bundled sample margins for 55 companies (rough approximations typed in for
layout, not taken from filings); the others show dashes, and revenue pools stay empty. They are marked `sample` in the database and the UI shows a notice while any are on screen. A
successful ingest replaces a company's sample values.

## Watchlist

`/watchlist` shows what changed in the companies and segments you follow (the *Follow* button on a company page and a segment panel,
or the box on the page itself), on as many lists as you like. It needs a server (`vce live`, or the app on Cloudflare); a static snapshot to share leaves it out.

- **Since when**: since you last pressed *Mark all as seen*, or over 7, 30 or 90 days. The header counts new filings since then.
- **A company**: its share price and largest day, new filings named by what they are about (an 8-K's item numbers), the newest quarter's
  growth and margin against the quarter and the year before, and which figures changed.
- **A segment**: the median move of its companies and who moved most, who reported, and how its revenue pool and medians changed.
- **Filings kept**: annual, quarterly and event reports, proxies, registrations, mergers and tender offers, late-filing and delisting notices.
  Insiders' trades and fund holdings are left out.
- **Changed figures** (`track.py`) are known from the first refresh on: the database itself only keeps what a figure is now. Segments
  are followed under the default exposure rules.
- **Where it is kept**: lists are in `user.sqlite3` beside the database (`VCE_USER_DB`), so replacing the database keeps them.

## Portfolio

`/portfolio` takes what you hold and shows what that exposes you to. Like the watchlist it needs a server (`vce live`, or the app on Cloudflare).

- **Holdings**: ticker, number of shares and, if you like, the cost per share; one at a time, pasted as lines, or a broker's CSV file, which is read in
  the browser. Shares are valued at the latest close. Funds and other tickers the app doesn't have are kept at the dollar value you enter; what a fund
  holds is not looked into. Several portfolios are possible. Long positions in dollars only.
- **Value chain**: the portfolio split over the stages of any chain by each holding's revenue there, next to every company in the app by market value.
- **Customers**: customers that annual reports name, added up over the holdings; the holdings with one large customer; and which stages buy from them (an estimate).
- **Regions**: sales by country and region, as a range where a report only gives something wider.
- **Shocks**: the events of the shock simulator on the whole portfolio, as the change in your part of the companies' yearly operating profit. It is not a
  forecast of share prices. Holdings without an operating profit figure (many banks) or outside the chain are named and left out.
- **Privacy**: holdings are in `user.sqlite3` or the Worker's own storage, and go in request bodies, never in an address that a server logs. They are not in
  the published data, Workers KV or the runs on GitHub. All the figures about them are worked out in the browser (`web/src/portfolio.ts`).

## Live app

`uv run vce live` serves the app and keeps its data up to date, at 07:00 and 18:00 New York time (`VCE_REFRESH_AT`, `VCE_REFRESH_TZ`).
When the computer was off at that time, it catches up as soon as it runs again. *Refresh now* on the Watchlist and Data health pages, or
`uv run vce refresh`, does it at once. Data health shows what each step did.

| Step | What it brings | Asked for |
| --- | --- | --- |
| SEC filings | The SEC's index of each day, and on the same day those of the companies you follow. Companies with a new annual or quarterly report are loaded again, with their segments, customers and revenue by region | every time |
| Revenue by region | Read from the latest annual report of companies that have none yet, as in a database from an earlier version. The first time takes a while; a report that can't be read is tried five times | every time |
| Share prices | The closes of the days missing, splits, market caps and multiples | every time |
| Macro series | FRED and Damodaran's monthly premium | once a day |
| Damodaran's datasets | Industry averages and ratings | every 30 days |
| Early signals | Tested again when there are new quarters | once a week |
| What changed | Figures that differ from before, and the data check | every time |
| Weekly brief and alerts | What happened to the companies and segments you follow, and the emails about it | every time; a brief once a week |

A step that fails (no internet, a missing key) leaves the others alone, is tried again after an hour, up to three times, and else with the next refresh.
All sources are free. Massive's plans for individuals are for personal use, so keep the app behind its login.

Settings are environment variables: copy `.env.example` to `.env` and fill it in. `SEC_USER_AGENT` and `MASSIVE_API_KEY` are needed for refreshes.
A new, empty database loads everything by itself; share prices take about 1 h 45 min of that on Massive's free plan.

**On your own computer**: build the pages once (`npm install && npm run build` in `web/`), then from `backend/`:

```
uv run --env-file ../.env vce live       # http://127.0.0.1:8000
```

Only that computer can open it. For other devices add `--host 0.0.0.0` and set `VCE_PASSWORD`; without a password the app refuses to start that way.
That connection is not encrypted, so use it on a private network only.

**On a server** (any Linux machine with Docker, 1 GB of memory is enough to run it; add 2 GB of swap to build it there):

```
cp .env.example .env                     # also VCE_PASSWORD, VCE_SITE and FINKIT_TOKEN
docker compose up -d --build
docker compose cp vce.sqlite3 app:/data/vce.sqlite3 && docker compose restart app   # optional: start from an existing database
```

Caddy gets the HTTPS certificate for `VCE_SITE`; ports 80 and 443 must be open. The database is in the volume `data`.
To update the app: `git pull && docker compose up -d --build`.

### Weekly brief and alerts

The *Brief* page sums up each week for the companies and segments on your watchlists: results, filings, share prices against the S&P 500, moves in
margins and multiples, the same for their direct suppliers and customers, and what the early signals say about them, with how sure each lead is.
Between two briefs, *Alerts* lists the few events that can't wait. The day of the week, what counts as an alert and what is emailed are set on the page.
A brief starts where the one before it ended. An alert on a margin or multiple compares with its level at the last alert, so slow drift counts too.

For emails, set these (environment variables for `vce live`, repository secrets on Cloudflare); without them everything shows in the app only:

| Setting | What |
| --- | --- |
| `MAIL_USER`, `MAIL_PASSWORD` | For Gmail: your address and an [app password](https://support.google.com/mail/answer/185833) (needs 2-Step Verification). The emails go from you to yourself |
| `MAIL_TO` | Optional: another reader |
| `MAIL_HOST`, `MAIL_PORT`, `MAIL_FROM` | For another mail service with SMTP. Port 465 unless set |

On your own server, `VCE_URL` is the app's address for the links in the emails (`VCE_SITE` is used when it is set).

### On Cloudflare

The free way to have the app always on, on any device. GitHub Actions refreshes the data at 07:05 and 18:05 New York time and publishes the
result (`.github/workflows/publish.yml`); a small Cloudflare Worker (`cloudflare/`) serves it behind the login and keeps the watchlists.
Everything fits Cloudflare's free plan, and Actions is free for public repositories.

Set it up once: add these repository secrets on GitHub, then run the *publish* workflow (Actions tab, Run workflow).

| Secret | What |
| --- | --- |
| `CLOUDFLARE_API_TOKEN` | A token made from Cloudflare's template *Edit Cloudflare Workers* |
| `CLOUDFLARE_ACCOUNT_ID` | Shown in the Cloudflare dashboard |
| `VCE_PASSWORD` | The password for the app's login |
| `SEC_USER_AGENT`, `MASSIVE_API_KEY`, `FINKIT_TOKEN` | As for `vce live` |
| `MAIL_USER`, `MAIL_PASSWORD` | Optional: the brief and the alerts by email, see above |
| `REFRESH_TOKEN` | Optional: a fine-grained GitHub token for this repository with *Actions: read and write*. With it *Refresh now* works in the app; without it the button opens GitHub |

The first run loads everything and takes a few hours, mostly for two years of share prices. A step that fails is tried again with the next refresh.
A push to `main` publishes the new version of the app with the data as it is. The address is `value-chain-explorer.<your subdomain>.workers.dev`.

How it differs from `vce live`: the pages read a snapshot (`vce snapshot --live`), so the exposure rules are the defaults and a valuation uses
its suggested industry. The database lives in Workers KV between runs (`vce cloud pull` and `push`, with one earlier copy kept). The browser works out
what changed in a watchlist (`web/src/watchlocal.ts`, checked against `watch.py`). The Actions log of a public repository is public: it shows
company tickers and counts, never the watchlists, the brief or secrets. The brief is made after the pages are published (`vce cloud brief`), from what the
Worker notes in Workers KV about what you follow, so a company followed today is in it from the next refresh on.

The *live* workflow (run it by hand) checks that the secrets work, and logs in to the published app to see that its figures and pages are there
(`cloudflare/check.mjs`).

To try it on a computer: `npm run build:cloud` in `web/`, `uv run vce snapshot --live ../web/dist-cloud/data` in `backend/`, a line `VCE_PASSWORD=...` in
`cloudflare/.dev.vars`, and `npm run dev` in `cloudflare/`.

## Data model

Structure and values are separate, so new data points never need a schema change.

| Table | Holds |
| --- | --- |
| `chain` | A value chain |
| `link` | A node of a chain at any resolution: `parent_id`, `level` (1 = coarse), `ord` along the chain |
| `flow` | What one leaf link sells to another: `kind`, `what`, optional mediators (`via`) and when they are used |
| `customer_link` | A customer in a company's annual report: share of revenue (and the two years before), share of receivables, and the buyer when it is a company in the app. Rebuilt from the `customers` attribute |
| `company`, `membership` | Companies and the leaf links they belong to, with their revenue `share` there |
| `quarter`, `quarter_value`, `quarter_source` | A company's fiscal quarters, their figures as first reported with the year-earlier figure from the same reports, and the filing facts they come from |
| `close_day`, `close_fetched` | A share's close on a day, as traded, and the days fetched |
| `fx_rate` | Annual average exchange rates to US dollars |
| `filing`, `filing_day` | What companies filed lately, whether its figures are loaded, and the SEC's daily indexes read |
| `figure_change` | A company's or segment's figure from when it changed until it changed again |
| `refresh_run` | The latest refreshes and what each step did |
| `metric_def` | The metric registry: label, unit, aggregation rule, display range |
| `observation` | Every value: entity (company or link), metric, period end (fiscal year, or LTM with source `sec-ltm`), value, source, provenance |
| `attribute` | Free-form facts (JSON) for links and companies |

### Adding a data point

- **Computed from filings**: add a `Metric` with a calculator to `REGISTRY` in `backend/src/vce/metrics.py`
  (and any XBRL concepts it needs to `EXTRA_FLOWS` / `EXTRA_INSTANTS`), then `vce load && vce ingest`. Ratio
  metrics marked visible appear in the cards, tables and company panel automatically.
- **Entered by hand** (say a market size from a report): define it under `metrics:` in the chain YAML and put
  values under `data:` on a link or company:

```yaml
metrics:
  - {key: market_size, label: Market size, unit: amount}
links:
  - id: f-fd
    data:
      market_size: {value: 150e9, period: 2025-12-31, source: "Industry report 2025"}
```

A value entered for a link wins over the median of its companies.

### Metrics

| Metric | Formula | Link figure |
| --- | --- | --- |
| Gross margin | Gross profit / revenue; when not reported, revenue - cost of revenue (or cost excluding D&A, plus the D&A in it when reported) | Median of key companies, middle half as the band |
| Operating margin | Operating income / revenue; when not reported (Chevron, J&J, IFRS filers such as Shell), EBIT = pre-tax income + interest expense, not for financials | Same |
| Capex % of revenue | Purchases of PP&E / revenue | Same |
| Operating working capital % of revenue | (Receivables + inventory - payables) at year end / revenue | Same |
| Revenue growth | Revenue / prior fiscal year revenue - 1 | Same |
| R&D % of revenue | R&D expense / revenue | Semis, models, applications |
| Inventory days | Year-end inventory / cost of revenue x 365 | Semis |
| Free cash flow margin | (Operating cash flow - capex) / revenue | Models, applications |
| Stock compensation % of revenue | Share-based compensation / revenue | Models, applications |
| Return on invested capital | Operating income x (1 - tax rate) / (debt + equity - cash) | Materials, energy, data centers |
| Net debt / EBITDA | (Debt - cash - short-term investments) / (operating income + D&A) | Materials, energy |
| Capex / depreciation | Capex / depreciation and amortization | Data centers |

Banks, insurers and property companies get figures of their own (`sectors.py`), which take the place of margins on their
pages, segments and screens:

| Metric | Formula | How close it gets |
| --- | --- | --- |
| Return on equity (every company) | Net income to common / average common equity | As filed; preferred stock without a filed value is estimated from its dividends |
| Net interest margin (banks) | Net interest income / average assets that earn interest (year-end assets less goodwill, premises, cash due and other assets) | Median 0.1 point from what 19 banks print; card lenders up to 1.6 points off |
| Efficiency ratio (banks, brokers) | Noninterest expense / (net interest + noninterest income) | Exact or within 1.5 points for the 8 banks checked |
| Combined ratio (property and casualty) | (Claims + acquisition + underwriting costs) / premiums; without a tag for those costs, from pre-tax income less investment income and gains | Median 1 point from what 10 insurers print, up to 5 for groups with other businesses. None for CNA, Loews, Berkshire and the title insurers |
| Loss ratio (insurers, health plans) | Claims and benefits / premiums | As filed |
| FFO margin (property companies) | (Profit + depreciation - gains on property + impairments - preferred dividends) / revenue | FFO within 10% of what 33 of 42 REITs print, median 3% off |
| Price / FFO | Market cap / FFO of the common shareholders | As above |

They are estimates because the printed ratios use daily averages and joint-venture figures that no XBRL tag holds. A figure that
would be wrong is left out: no gain tagged on large property sales, FFO above revenue, or a company listed under `without` in
`corrections.yaml` (Equinix, Iron Mountain, Douglas Emmett and others).

Each pillar lists its extra metrics under `attributes.metrics` in the chain YAML. Revenue is the larger of
contract revenue and total revenue, so lessors (tower and data center REITs) count their rental income.

Companies that do not report an input (utilities have no cost of revenue) show a dash and are left out of the median.
