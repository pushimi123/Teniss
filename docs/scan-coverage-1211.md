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
