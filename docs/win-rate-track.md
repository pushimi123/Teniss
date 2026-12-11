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

Build `7c79ffe` runs at https://court-tape-teafu1.freebuff.site. The health route
and the gate self-test report the same commit, and 49 of 49 self-test cases
pass, including the two scored-row cases.

I opened the site in a browser and looked at both pages:

- Board: 126 events, 5 gate chips, every chip reads `gate: confidence N below
  68%` (for example `gate: confidence 2.4 below 68%`). Console is empty.
- Paper page: the value lane reads `pick confidence ≥68%` and the gate paragraph
  now says `a plain value pick must reach 68% model confidence` with the
  `60–67.9% band wins 59%` sentence. Console is empty and the page shows the
  portfolio and rules.

`node scripts/model-backtest.mjs --ledger-url=...` on the deployed book reports
139 joined, 139 pre-match eligible, 0 excluded, 69.1% (n=139, Brier 0.1798).
That is the same number as the backtest snapshot under the same rule. The
deployed book holds 729 rows and none of them has a `scored` flag: they were all
written before this change. A scan in this window created no new row because
every live board event already had a record, so the flag path was proven on the
local book and by the replay test, not on the deployed rows.

## The scored row: first pre-match prediction only

A live row was written whenever the scan first saw a match, including matches
that had already started. The yardstick then refused the whole live run: 10 of
21 joined rows were post-start, so there was no live win rate at all. Now the
first pre-match prediction is owned by one scored row. Later scans, in-play
re-predictions and the settlement job can add the result but cannot move the
prediction.

- `shared/ledger-scored-row.ts` holds the rule. The server write path and the
  replay test read it.
- A first write is `scored: true` when the feed says pre-match, `scored: false`
  when the match is live or finished, and `scored: undefined` when the feed has
  no state. The scorer then falls back to `created_at` before the start.
- Every later write goes through `applyScoredPredictionPatch`. It refuses the
  prediction fields and lets the result fields through.
- The pre-match refresh is gone: it moved the probability of a row that had
  already been recorded, which made the scored prediction a moving target.
- The duplicate rows older builds left in the book are marked unscored on save,
  so one event cannot score twice.

Proof: `npx tsx scripts/scored-row-replay.ts` runs 7 checks. A scan refresh, an
in-play re-prediction, the settlement job, a duplicate row and a legacy row all
leave the scored prediction in place (7/7 pass).

## Before and after, on real rows

Fixture `fixtures/ledger-live-1211-before-scored-row.json` is the live ledger
with old-code rows: 363 rows, no flags, 10 of 21 joined rows post-start.

| run | joined total | pre-match eligible | excluded | scored win% | n |
| --- | --- | --- | --- | --- | --- |
| old scorer, before the fix | 21 | 0 (run refused) | 10 post-start | refused | 0 |
| new scorer, same rows | 21 | 11 | 10 post-start | 63.6 | 11 |
| new scorer, live ledger after new scans | 44 | 13 | 29 post-start + 2 flagged | 69.2 | 13 |
| deployed ledger, `--ledger-url` | 139 | 139 | 0 | 69.1 | 139 |
| backtest snapshot | 139 | 139 | 0 | 69.1 | 139 |

The live scored number uses the same definition as the backtest: a graded row
joined to a settled event in the same 3776-market snapshot and a finished feed
match, first pre-match prediction only. The only difference is the ledger
window: the backtest uses the 721-row snapshot, the live run uses the deployed
book.

Two live scans under the new code added 49 rows: 25 `scored: true` (feed state
pre) and 24 `scored: false` (live). The second scan moved the prediction fields
of 0 of 342 events and left 0 events with more than one scored row.

Caveats:

- Post-start rows from old builds stay in the book and are excluded by their
  `created_at`. They are not deleted, so the joined total stays higher than the
  scored set until those rows age out.
- A row created just before the start but flagged unscored (the feed already
  said live) is excluded. That is conservative and can lose a valid row.
- Old rows have no flag. The scorer and the freeze treat them as scored when
  they are pre-match by `created_at`; the flag is exact only for rows written
  after this change.
- The deployed book's 724 rows were all written before this change, so the
  deployed run scores its pre-match rows by timestamp. New scans add flags.
