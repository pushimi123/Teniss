# Win-rate track

Every change to the tennis bot's win rate, the evidence behind it, and what the
next lever is. The yardstick is
`node scripts/model-backtest.mjs --ledger-file=fixtures/ledger-snapshot-1211.json`
on 139 settled ledger rows that join a finished feed match, with 0 lookahead
rows. A change ships only if the holdout win-rate gain is material and stable.

| # | date | change | all joined | 70/30 holdout | status |
| --- | --- | --- | --- | --- | --- |
| 0 | 10 Dec | baseline before the confidence gate | 73.0% (n 115, 55% floor) | 69.0% (n 29) | replaced |
| 1 | 11 Dec | read away sets from `AH` and the winner from `AS`, not the home sets | feed winner now agrees with Kalshi 22 of 22 (was 6 of 22) | - | shipped, `6123f09` |
| 2 | 11 Dec | confidence gate for plain value picks, floor 55% to 60% | 80.2% (n 101) | 82.6% (n 23) | shipped, `9e6df6a` |
| 3 | 11 Dec | confidence gate floor 60% to 68% | 86.1% (n 79) | 88.2% (n 17) | shipped, this build |

## Why the 68% floor

The 60-67.9% band wins 59.1% over 22 picks. The 68%+ band wins 86.1% over 79.
The step holds on all four time splits (all, train, holdout 30, holdout 50,
holdout 60) and on each of the three prediction days (8 Dec, 9 Dec, 10 Dec).
Floors 67% to 76% all score 85% or more, so 68% is the first step of a plateau
and keeps the most picks. The fixed-seed bootstrap over the 139 rows gives a
mean gain of 5.77 points, 5th percentile +1.90, and the 68% floor wins on 99.3%
of resamples.

Cost: 22 of the 101 gated picks drop. The gate is `PAPER_MIN_PICK_CONFIDENCE`.
Set it to 60 to undo this step, or to 0 to turn the gate off.

## What does not show a gain

- **Pick edge (model fair minus market price on the pick):** a floor does not
  help. Picks where the model sits below the market won 81.6% (n 38); the band
  from +2 to +4 won 50% (n 8). The existing 5c ITF / 7.5c non-ITF edge rule
  stays.
- **Edge ceiling:** no gated pick has a pick edge over 4c, so a cap above 10c
  changes nothing on this set.
- **Set-lead weight and per-set game margin:** still unscoreable. The ledger
  snapshot has no held score, and the live ledger's 56 `live_score` rows are all
  level 0-0 at prediction time. Score these only after a match settles with a
  non-level score at prediction time.

## Deployed check, 11 Dec

Build `62255b9` runs at https://court-tape-teafu1.freebuff.site. The health route
and the gate self-test report the same commit, and 47 of 47 self-test cases
pass. A fresh scan on the deployed site rejects 37 picks with
`confidence-...-below-68`. The board serves 133 events with 124 gate chips, and
every chip ends in `below-68`; `gate_floor` is 68. The paper page bundle carries
the 68% text.

## Open measurement issue

The live ledger cannot yet be scored with `--ledger-url`. On 11 Dec, 46 of its
rows join a settled event, but 29 were written at or after the match start (the
record is backfilled after the board sees a live match), so the lookahead guard
stops the run. The snapshot used here was taken from pre-match rows. The next
fix is to keep the first pre-match prediction per event, then score the live
ledger against the same guard.
