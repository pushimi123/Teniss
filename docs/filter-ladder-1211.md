# What the three placement filters would add, and how the board is fed (2026-12-11)

This measurement ran 19 spaced live builds on commit `e59ba63` between 09:36Z
and 09:49Z. No gate rule and no threshold changed. `shared/arb-exit-bands.json`
did not change. The gate still reads floor 40c, fair 55%, band cap 10c under
50c, margin 0, tour edge floor 5c ITF / 7.5c other.

## The builds add up

| item | count |
| --- | --- |
| builds | 19 |
| markets fetched | 5,863 |
| markets judged by the gate | 5,380 (281-284 per build) |
| of those, held open | 304 |
| of those, traded and closed | 38 |
| fresh markets judged | 5,038 (263-266 per build) |
| **fresh gate passers** | **0 in every build** |
| fresh gate passers blocked by the spread cap | 0 |
| fresh gate passers blocked by the volume floor | 0 |
| fresh gate passers blocked by the book depth | 0 |

All four accounting identities closed on every build, including
`execution_filters_closed`. The 5,038 fresh judgements are the same board read
again, so they are 266 distinct markets by ticker; every count below is deduped
that way.

The gate still admits no fresh bet. So the three filters still cost 0 fresh
bets: they never see one. The filters are not what holds the board back.

## What each filter would add at a looser value

The scan now carries `coverage.accounting.filter_ladder`. Each value is tested
with the other two filters at the lane live value (4c spread / 500 volume on
the value lane, 6c / 200 on the any-time lane, 3 ask / 2 bid). `pass` means the
market clears all three filters at that setting. `placeable` means no other
blocker (event open, position cap, cash reserve) would stop the bet, and here
every passing market was also placeable.

Population 1, the asked set: **fresh gate passers = 0 markets**, so every ladder
cell is 0.

Population 2, context: the **44 fresh markets that fail the gate on no check
but the tour edge floor** (the only gate check they miss). Live filters pass 14
of them.

| spread cap | 2c | 4c (live) | 6c | 8c | 10c | none |
| --- | --- | --- | --- | --- | --- | --- |
| passes / placeable | 13 | **14** | 14 | 14 | 15 | 15 |
| add vs live | -1 | 0 | 0 | 0 | **+1** | +1 |

| volume floor | 2000 | 1000 | 500 (live) | 200 | 100 | 0 |
| --- | --- | --- | --- | --- | --- | --- |
| passes / placeable | 10 | 13 | **14** | 15 | 15 | 16 |
| add vs live | -4 | -1 | 0 | **+1** | +1 | **+2** |

| ask/bid depth | 4/3 | 3/2 (live) | 2/1 | 1/1 | 0/0 |
| --- | --- | --- | --- | --- | --- |
| passes / placeable | 13 | **14** | 15 | 15 | 15 |
| add vs live | -1 | 0 | **+1** | +1 | +1 |

The cheapest loosening is the book depth: 2 ask / 1 bid adds 1 market. The
volume floor at 200 adds 1, at 100 adds 1, at 0 adds 2. The spread cap needs
10c or no cap at all to add 1. A 6c or 8c cap adds nothing on this board.

Meanness check: the edge floor that keeps these 44 markets out is the binding
rule, not the filters. Even with all three filters removed, 15 of the 44 would
place, and only if the edge floor were also lowered, which it was not.

## How the markets settled

**None of the 266 markets has settled yet.** The Kalshi lookup by ticker returns
`status: active`, `result: ""` for them (for example
`KXITFWMATCH-26DEC11KUZPER-PER`), so this is a real "not yet", not a failed
fetch. All these matches are on court now; the board rewrites the same 266
tickers every build.

`scripts/filter-ladder-settlement.mjs` joins the saved builds to Kalshi results,
caches them in `fixtures/filter-ladder-results.json`, and prints the same ladder
with `settled / wins / win rate / price baseline / hold PnL` per value. Rerun it
after the matches end to get the settlement column:

```
node scripts/filter-ladder-settlement.mjs /tmp/L1.json /tmp/L2.json /tmp/L3.json /tmp/L4.json
```

No settlement claim is made here. A filter cannot be called cheap or expensive
on settlement until those numbers exist.

## More data from a faster sports site

The scan now reads the ESPN tennis scoreboard every 30 seconds (it was 90) and
records `coverage.fast_feed`: how many board events the feed matches, its match
state, and where it says a match is live while the board still shows a
pre-match prior.

The measurement found a blocker, not a gain:

| item | count |
| --- | --- |
| board events | 142 |
| ITF board events | 94 |
| board events ESPN matches | **0** |
| board events ESPN says are live | 0 |
| board events already in play on the board | 56-59 |

ESPN returns 0 matches from the deployed Worker. A dedicated probe route,
`GET /api/kalshi/tennis/fast-feed-probe`, shows why:

| host | status from the Worker | bytes | time |
| --- | --- | --- | --- |
| `site.web.api.espn.com` scoreboard | **403** | 118 | 34-72 ms |
| `sports.core.api.espn.com` events | 403 | 118 | 34 ms |
| `www.tennisexplorer.com/live/` | 200 | 91,355 | 696 ms |
| `www.flashscore.com/tennis/` | 200 | 548,035 | 575 ms |

The same ESPN call returns 50 matches from this VM, so the ESPN feed was never
live on the site: Cloudflare egress gets a 403. That is why the board's fair
probability has no ESPN input in production, including for in-play matches.

Two more facts for the next step:

- The Worker refuses extra subrequests. Probes inside the scan hit "Too many
  subrequests by single Worker invocation", so the probe has its own route and
  one fast feed must replace an existing call, not ride along with the scan.
- ESPN covers none of the ITF board (0 of 94) even when it answers, so a feed
  that covers ITF is needed. tennisexplorer and flashscore both answer from the
  Worker; neither is parsed yet.

## Plain answer

- Fresh gate passers across 19 spaced live builds: **0 of 5,038 judgements**
  (266 distinct markets). All three filters block **0** of them.
- At looser values the filters would add markets only from the edge-floor
  near-miss set: volume 200 +1, volume 0 +2, spread 10c +1, depth 2/1 +1, out of
  14 that pass today.
- Settlement for those added markets: **not available yet**, 0 of 266 settled;
  the join script is ready and must be rerun after the matches.
- The faster sports feed is **not working in production**: ESPN answers 403 to
  the Worker and covers no ITF. tennisexplorer and flashscore are reachable from
  the Worker and are the realistic sources for a feed that covers the ITF board.
