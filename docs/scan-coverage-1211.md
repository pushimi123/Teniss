# Wider scan coverage, 11 Dec 2026

The gate was not loosened. Only the market surface the scan reads got wider, so a
new ATP/WTA/ITF match can reach the same 40c floor / 55% fair / edge cap gate.

## The problem

On 11 Dec the deployed scan saw 151 open events and 302 markets from 9 series.
It found 2 gate-passing markets, both already open in the book, and placed 0
bets. The board also missed one live series:

- `KXTENNISEXHIBITION` — 3 open two-way events, absent from the curated list.
- `KXATPCHALLENGERSETWINNER` — 40 open two-way events, also absent.

## What changed

1. **Live series discovery.** `getOpenMatchSeriesTickers()` unions the curated
   `CORE_MATCH_SERIES` with every series Kalshi tags Tennis that trades a
   head-to-head moneyline. The list is cached 10 minutes. A series Kalshi lists
   after a deploy is scanned on the next board build, with no code change. A
   failed `/series` read keeps the curated list, so discovery cannot empty the
   board.
2. **Deeper paging.** Each series is paged at 200 events per page for 3 pages
   (was 100 x 3), which holds 600 events per series. December ITF cards list 40
   to 60 events; an in-season week can list more.
3. **A moneyline filter.** `isMoneylineSeriesTicker()` admits only head-to-head
   tennis series: the ticker must name a tennis tour and say `MATCH` or
   `EXHIBITION`, and must not name a set, game, total, spread, tiebreak,
   exact-score, advance, winner or rank market. A bare `DOUBLES` ticker is not
   enough, because `KXMIXEDDOUBLES` is a season champion future. The filter also
   keeps other sports out (`KXPICKLEBALLMATCH` carries the Tennis tag).
4. **Coverage proof.** The scan response now reports `series_requested` and
   `board_markets` next to `board_events`, so a rise in the scanned surface is
   visible in every scan.
5. **Retry and a failure list.** A series read that fails now gets a second
   pass of its own, one series at a time after a pause, and the 429 retry count
   rose from 3 to 5. Two board reads minutes apart returned 151 and then 134
   events with no error shown, so a rate-limited series was vanishing from the
   board silently. The board summary and the scan coverage now carry
   `series_fetch_failed`, so a thin board can be told apart from a quiet
   market.
6. **Self-test case.** `series-discovery-moneyline-only` checks that 7 real
   moneyline tickers pass the filter and 6 set/prop/other-sport tickers fail it.
   The gate self-test is 37 cases.

## Measured, before and after

Both rows are the live Kalshi board. The "before" row is the deployed build
(`cde2ded`) at 05:56Z; the "after" row is this build at 06:09Z on the same day.

| metric | before | after |
| --- | --- | --- |
| series requested | 24 | 25 |
| board events | 151 | 158 |
| board markets | 302 | 333 |
| evaluated events | 151 | 154 |
| evaluated markets | 302 | 308 |
| gate-qualifying markets | 2 | 0 |

Per-series event counts are identical for every series in both rows
(`KXITFMATCH` 40, `KXITFWMATCH` 31, `KXATPCHALLENGERMATCH` 20, `KXITFDOUBLES`
19, `KXITFWDOUBLES` 17, `KXATPCHALLENGERDOUBLES` 10, `KXATPSETWINNER` 8,
`KXATPMATCH` 4, `KXWTTTEAMMATCH` 2), so the wider scan dropped nothing. The new
events are `KXTENNISEXHIBITION` (3) plus 4 futures events that the futures cache
returned at that moment.

The gate-qualifying drop from 2 to 0 is quote movement, not the change: both
"before" passers were already-open events, and the per-series counts are
unchanged. A wider board cannot lower the pass rate of the markets it already
read.

## Why set-winner series stay out

`KXATPCHALLENGERSETWINNER` is the only large untraded tennis surface in
December: 40 events, 80 markets, one third of the whole board. The model rates
**who wins the match**. A set-winner market asks **who wins set 1**, a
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

The board is not thin in series; it is thin in edge. On the 06:19Z scan, 297 of
308 evaluated markets failed the lane edge floor (`itf-edge-below-5` 203,
`non-itf-edge-below-7.5` 94). Widening coverage gives the gate more place to
look, but a bigger win rate still needs a model that beats the price, not more
markets.

Diagnostic: `node scripts/probe-open-board.mjs` prints every live tennis series,
its open events, markets and quoted two-way count.
