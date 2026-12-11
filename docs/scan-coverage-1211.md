# Wider scan coverage, 11 Dec 2026

The gate was not loosened. Only the market surface the scan reads got wider, so
a new ATP/WTA/ITF match can reach the same 40c floor / 55% fair / edge cap gate.

## The problem

On 11 Dec the deployed scan read 151 open events and 302 markets. It found 2
gate-passing markets, both already open in the book, and placed 0 bets. Three
defects sat under that:

1. **A live series was never asked for.** `KXTENNISEXHIBITION` held 3 open
   two-way events and was absent from the curated list.
2. **The deployed Worker allows 20 subrequests per request.** A 25-series build
   needs 25 reads plus the book and the model, so it failed at series 12 with
   "Too many subrequests by single Worker invocation" and dropped everything
   after it, silently. This also dropped every futures series on every build.
3. **Nothing reported a dropped series**, so a thin board looked like a quiet
   market.

## What changed

1. **Live series discovery.** `getOpenMatchSeriesTickers()` adds every series
   Kalshi tags Tennis that trades a head-to-head moneyline. A series Kalshi
   lists after a deploy is read on the next board build, with no code change. A
   failed `/series` read keeps the curated list, so discovery cannot empty the
   board.
2. **A moneyline filter.** `isMoneylineSeriesTicker()` admits only head-to-head
   tennis series: the ticker must name a tennis tour and say `MATCH` or
   `EXHIBITION`, and must not name a set, game, total, spread, tiebreak,
   exact-score, advance, winner or rank market. A bare `DOUBLES` ticker is not
   enough, because `KXMIXEDDOUBLES` is a season champion future. The filter also
   keeps other sports out (`KXPICKLEBALLMATCH` carries the Tennis tag).
3. **A 12-series budget with a learned activity map.** The book now stores
   `series_activity` (ticker to last build that saw an open event). A build asks
   the series that held an event in the last 12 hours first, then probes quiet
   series in a clock-rotated order, and stops at 12 reads. An active series
   stays on the board on every build; a quiet one is re-probed as the rotation
   reaches it.
4. **Futures leave the hot path.** Futures cannot be traded and cost 12 reads of
   the 20 allowed, so they load only when the match list is short. The deployed
   board had already been losing them to the subrequest wall, so nothing that
   was visible goes away.
5. **Deeper paging.** Each series is paged at 200 events per page for 3 pages
   (was 100 x 3), which holds 600 events per series.
6. **Retry and a failure list.** A failed series read gets a second
   single-series pass, reads run one at a time 350 ms apart, and 429 gets three
   retries. The board summary and the scan coverage carry `series_fetch_failed`
   with the error text and `outbound_fetches` with the spend, so a thin board
   can be told apart from a quiet market.
7. **Self-test case.** `series-discovery-moneyline-only` checks that 7 real
   moneyline tickers pass the filter and 6 set/prop/other-sport tickers fail it.
   The gate self-test is 37 cases.

## Measured, before and after

Both rows are the live Kalshi board. "Before" is the deployed build `cde2ded`
at 05:56Z; "after" is build `9d334d3` at 06:44Z, read from the deployed site.

| metric | before | after |
| --- | --- | --- |
| series read per build | 24 requested, 12 succeeded | 12, all succeeded |
| board events | 151 | 154 |
| board markets | 302 | 308 |
| evaluated events | 151 | 154 |
| gate-qualifying markets | 2 | 2 |
| failed series reported | not reported | 0 |

Kalshi's own open board at the same hour holds 154 two-way events in 11 series,
one of which is a set-winner series the filter keeps out. The after-row reads
all 154. The +3 events are `KXTENNISEXHIBITION`; the rest was already on the
board.

## Why set-winner series stay out

`KXATPCHALLENGERSETWINNER` is the only large untraded tennis surface in
December: 40 events, 80 markets, about a third of the whole board. The model
rates **who wins the match**. A set-winner market asks **who wins set 1**, a
different number: a 70% match favourite wins set 1 about 60% of the time.
Feeding the match fair into a set market would print an 8 to 10c "edge" that is
pure model error, and the 40c floor and 10c band cap would not catch it. The
book holds no settled set-winner fill, so there is no evidence to price the
market and no evidence that it wins. It stays out until there is a set-level
model and a settled sample.

## What did not change

- Entry price floor 40c, model fair 55%, edge cap 20c, band cap 10c under 50c,
  margin 0, ITF edge 5c / other 7.5c.
- `shared/arb-exit-bands.json` is untouched.
- One bet per event, hold to settlement.

## The real limit

The board is not thin in series; it is thin in edge. On the 06:19Z local scan,
297 of 308 evaluated markets failed the lane edge floor (`itf-edge-below-5`
203, `non-itf-edge-below-7.5` 94). Widening coverage gives the gate more place
to look, but a bigger win rate still needs a model that beats the price, not
more markets.

A second limit is the 20-subrequest cap. In season, when more than 12 series
hold open events, the cap will drop the quietest active series from some
builds. The cap is the deployed platform's, not the gate's.

Diagnostic: `node scripts/probe-open-board.mjs` prints every live tennis series,
its open events, markets and quoted two-way count.

## Proof on the live path, 11 Dec 07:05Z to 07:10Z

Five consecutive scans on the deployed site, build `9be77e3`. Each one is a
full board build, not a cached read.

| scan (UTC) | events | markets | series | failed reads | subrequests | futures rotation | snapshot events | gate passers | fresh | placed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 07:05:33 | 154 | 307 | 12 | 0 | 18 | KXATPNOVAK25 | 1 | 2 | 0 | 0 |
| 07:06:41 | 153 | 305 | 12 | 0 | 18 | KXATPNOVAK25 | 1 | 2 | 0 | 0 |
| 07:07:48 | 154 | 321 | 12 | 0 | 18 | KXATPT5RANK | 2 | 2 | 0 | 0 |
| 07:08:57 | 154 | 321 | 12 | 0 | 12 | KXATPT5RANK | 2 | 2 | 0 | 0 |
| 07:10:14 | 154 | 321 | 12 | 0 | 18 | KXATPT5RANK | 2 | 2 | 0 | 0 |

No failed read, no silent tail drop, and the futures rotation advances by
itself: matches and futures both reach the board inside the 20 subrequests a
deployed request may spend. The futures rows go from 1 to 2 events as the
rotation reaches `KXATP5RANK`, and the market count rises with them.

### The newly covered series

`KXTENNISEXHIBITION` is the series the wider scan added: 3 events, 6 markets,
none of them held. The unchanged gate judges each one with the live
`/paper/entry-check` path (same functions, same rule file):

| market | ask | fair | spread | verdict |
| --- | --- | --- | --- | --- |
| 26DEC12AUGBOR-AUG | 90 | 63.1 | 55 | `entry-price-90-outside-40-85`, `margin-below-0`, `itf/non-itf edge below floor`, `arb-spread-above-3` |
| 26DEC12AUGBOR-BOR | 68 | 36.9 | 60 | `fair-36.9-below-55`, `non-itf-edge-below-7.5`, `arb-thin-ask` |
| 26DEC12RUNBUB-RUN | 87 | 54.3 | 73 | `entry-price-87-outside-40-85`, `margin-below-0` |
| 26DEC12RUNBUB-BUB | 76 | 45.7 | 61 | `fair-45.7-below-55`, `non-itf-edge-below-7.5` |
| 26DEC12NAKRUB-NAK | 78 | 50 | 56 | `fair-50-below-55`, `non-itf-edge-below-7.5` |
| 26DEC12NAKRUB-RUB | 78 | 50 | 56 | `fair-50-below-55`, `non-itf-edge-below-7.5` |

These are new markets with 55c to 73c spreads and no volume yet. They are
evaluated and refused on the unchanged rules, so the wider board adds no
manufactured volume.

### The held-event drop

Both gate-passing markets on every scan were already held, and the hold is the
same market, not a coarse series or date bucket:

| candidate | holding position | opened | kind |
| --- | --- | --- | --- |
| `KXITFMATCH-26DEC09STEGOV-STE` @71c, fair 78.4 | `paper_1796912765516_qnd1k`, same market | 2026-12-10T14:26:05Z | same-market |
| `KXITFWMATCH-26DEC10STEDAS-DAS` @49-53c, fair 61.7 | `paper_1796970557791_399cc`, same market | 2026-12-11T06:29:17Z | same-market |

The arb lane showed the same thing when it had a candidate: 5 eligible, 4 with
a usable ask, 3 inside the spread cap, 1 through the entry filter, and that one
stopped at `arb-event-already-traded` with the same held market.

### The key is not coarse

The same scan evaluated 7 unheld ITF events **from the same series and the same
match date** as a held event, and none of them carried `event-already-open`:

- `KXITFMATCH-26DEC10KIRMUR-KIR` @94c, fair 93.2: `entry-price-94-outside-40-85`, `itf-edge-below-5`.
- `KXITFMATCH-26DEC10NICHAM-HAM` @68c, fair 69.1: `no-edge-path`, `itf-edge-below-5`.
- 5 more, same result.

A series or date bucket would have dropped all 7 as "already traded". The full
event ticker keeps them separate, and the new self-test `held-event-key-is-exact`
locks that: two same-day events in one series stay two keys.

## What this turn fixed

1. **One exact dedupe key.** `paperHeldEventTickers()` is the only source of the
   "already traded" set, used by the tick and the scan, keyed on the full event
   ticker. It replaced two copies of the same inline set.
2. **Stale book on the scan path.** The worker refreshed the stored book only
   for a paper read. A scan now refreshes it first, so `already held`, cash and
   position room are read from current positions, not from the copy the isolate
   booted with.
3. **Seed dropped the learned board.** `series_activity` and `futures_board` did
   not travel in the book reply, so `sync-seed` and a cold start lost them and
   the next builds started blind. Both are in the reply and in the seed keys
   now.
4. **Futures reachable inside the budget.** One futures series per build (the
   one refreshed longest ago) merged over a snapshot held in the book. Every
   futures series refreshes within one pass, and no build spends more than one
   read on futures. A failed futures read keeps the old rows.
5. **Evidence in the scan.** `gate_passers`, `fresh_gate_passers`,
   `held_gate_passers` (with the holding position and `same-market` or
   `same-event-other-market`), `first_seen` per series, `series_activity` and
   the futures rotation state.

## Every fetched market is now accounted for, 11 Dec 07:22Z to 07:32Z

The scan reports a closed accounting for each build. Every market the build
fetched ends in exactly one place, and the response proves the sum:

```
fetched_markets = excluded_markets + quote_less_markets + judged_markets
judged_markets  = held_open_markets + traded_closed_markets + fresh_markets
fresh_markets   = fresh_passed + fresh_failed
```

Five consecutive builds on the deployed site (build `69c719d`):

| build (UTC) | events | markets | series | skipped | failed | fetches | paging | fetched | excluded | quote-less | judged | held | fresh | passed | placed |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 07:28:49 | 155 | 323 | 13 | 12 | 0 | 18 | 0 | 323 | 17 | 0 | 306 | 8 | 298 | 0 | 0 |
| 07:29:53 | 155 | 323 | 13 | 12 | 0 | 18 | 0 | 323 | 17 | 0 | 306 | 8 | 298 | 0 | 0 |
| 07:30:54 | 155 | 323 | 13 | 12 | 0 | 18 | 0 | 323 | 17 | 0 | 306 | 8 | 298 | 1 | 0 |
| 07:31:15 | 155 | 323 | 13 | 12 | 0 | 12 | 0 | 323 | 17 | 0 | 306 | 8 | 298 | 1 | 0 |
| 07:32:31 | 155 | 323 | 13 | 12 | 0 | 18 | 0 | 323 | 17 | 0 | 306 | 8 | 298 | 1 | 0 |

Every identity held on every build. The 17 excluded markets are the two
`Grand Slam & Futures` events: the paper bot has no model for them, so they are
named as an exclusion, not dropped. No market was quote-less in this window;
the count and the tickers are reported when one appears.

### The fresh market that passes the unchanged gate

`KXITFWDOUBLES-26DEC11BERROUMADZAN-MADZAN` (event
`KXITFWDOUBLES-26DEC11BERROUMADZAN`): ask 77c, bid 67c, fair 86.1-86.6%,
edge 9.1-9.6c. It is unheld, it is not a duplicate, and it clears the entry
gate on all three builds. It does not open a position, and the reason is not
the gate:

- `low-volume`: event volume below 500.
- `spread-10-above-4`: the book is 10c wide, the placement cap is 4c.
- `thin-book`: ask or bid size below the placement minimum.

The arb lane also refuses it: 10c spread against the lane's 3c cap.

### Why the other 297 fail

Near-miss counts over the 298 fresh markets of one build:

| check | markets that meet it |
| --- | --- |
| bid inside 40-85c | 143 |
| fair at or above 55% | 116 |
| edge at or above the tour floor (5c ITF, 7.5c other) | 10 |
| spread at or below 4c | 202 |
| edge at or below the 20c cap | 298 |
| edge at or below the 10c band cap under 50c | 298 |
| fair minus bid at or above 0 | 209 |

37 fresh markets fail exactly one check, and all 37 fail only the edge floor.
Their edge is 0.0c to 1.3c: the model agrees with the market to about a cent.
The 10 markets that do clear the edge floor are all priced 18-35c with fair
below 55%, so the price floor and the fair floor stop them. The widest edge in
the universe is `KXITFWDOUBLES-26DEC11ADAATTSAHSLA-SAHSLA` at 10.1c, on a 59c
spread.

### What this turn fixed

1. **Quote-less markets were dropped silently.** A market with no ask, no bid
   or a zero bid was skipped by a bare `continue`. It is now classified
   (`no_ask`, `no_bid`, `zero_bid`), counted, and named with its ticker, sizes
   and volume. The self-test `quote-less-markets-are-classified` locks the
   classification.
2. **Excluded events were invisible.** Futures events and events without two
   markets or a prediction were skipped without a count. Each reason is counted
   with the markets it removed, so the fetch total closes.
3. **The series cap hid its tail.** The plan now names the requested series and
   the skipped ones, with the active and quiet counts. The cap rose from 12 to
   13 series inside the 20-subrequest budget; the 12 skipped series are quiet
   probes, and all 10 active series are requested.
4. **Paging truncation was not reported, then was misreported.** A series that
   still had a cursor after its last page is now reported with its page count.
   The settled board shares the reader, so its cursor was showing up as an
   open-board loss; the two lists are separate now.
5. **Futures rows had no age.** Each snapshot series now reports its age, the
   stale count (over 2h) and the rows expired after 24h, so a slow rotation
   cannot pass old prices off as fresh.
6. **Held markets are named.** Each held market lists the position that holds
   it, its market ticker and whether the ticker matches exactly.

### The plain answer

The widened universe can produce a fresh, unheld, gate-passing market: one did,
on three of five consecutive builds. It cannot produce a fill today, because
the placement rules (4c spread cap, 500 volume floor, book depth) refuse that
market, and the arb lane refuses it on its 3c spread cap. The gate itself is
not the binding limit for that market; the execution filters are. For the other
297 fresh markets the gate is the limit, and the binding check is the edge
floor: the model's fair value sits within about a cent of the ask on every
liquid market priced 40-85c. Loosening the edge floor or the 40c price floor
would add bets, and both are forbidden.
