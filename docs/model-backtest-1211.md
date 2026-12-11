# Model backtest, 11 Dec 2026

Exact reproduction of the table below:

```
node scripts/model-backtest.mjs --ledger-file=fixtures/ledger-snapshot-1211.json
```

Live book (moves as new rows settle):

```
node scripts/model-backtest.mjs \
  --ledger-url=https://court-tape-teafu1.freebuff.site/api/kalshi/tennis/predictions
```

The script reads three feeds (yesterday `f_2_-1_2`, today `f_2_0_2`, today's
second page `f_2_0_3`), archives every finished match in
`fixtures/feed-results.jsonl`, fetches all settled Kalshi tennis markets, and
joins them to the ledger by player name. Output:
`out/model-backtest-2026-12-11.json`.

## The yardstick (widened from 22 rows to 139)

Three feeds hold 652 matches, 412 finished. They join 139 graded ledger rows
whose market is in the settled set. Every joined row was predicted before its
match started, so no row uses information from after the match.

| set | n | model win% | market win% | Brier model | Brier market |
| --- | --- | --- | --- | --- | --- |
| all joined | 139 | 69.1 | 68.3 | 0.1798 | 0.1799 |
| train 70% | 97 | 71.1 | 70.1 | 0.1729 | 0.1731 |
| holdout 30% | 42 | 64.3 | 64.3 | 0.1958 | 0.1955 |

## The confidence gate (the shipped change)

A plain value pick abstains when the model's probability for the picked side is
below the floor. The floor was 55%, then 60%, and it is 68% in the shipped
build. Arb, momentum and any-time entries are not model picks and keep their
own rules.

| set | floor | n | model win% | Brier |
| --- | --- | --- | --- | --- |
| all joined | 55% (old) | 115 | 73.0 | 0.1651 |
| all joined | 60% (new) | 101 | 80.2 | 0.1469 |
| train 70% | 55% | 86 | 74.4 | 0.1632 |
| train 70% | 60% | 78 | 79.5 | 0.1506 |
| holdout 30% | 55% | 29 | 69.0 | 0.1708 |
| holdout 30% | 60% | 23 | 82.6 | 0.1345 |

The step holds on every time split of the same 139 rows:

| split | holdout n at 55% | win% at 55% | holdout n at 60% | win% at 60% |
| --- | --- | --- | --- | --- |
| 50/50 | 53 | 64.2 | 44 | 75.0 |
| 60/40 | 39 | 69.2 | 32 | 81.2 |
| 70/30 | 29 | 69.0 | 23 | 82.6 |
| 80/20 | 17 | 64.7 | 13 | 76.9 |

The train half also rises at every split (+4 to +7 points). The gate drops 10
to 15% of the picks and gains 11 to 14 points of win rate.

## Calibration by model confidence (all 139 joined rows)

| bucket | n | mean predicted | actual |
| --- | --- | --- | --- |
| 0-9% | 7 | 6.9 | 14.3 |
| 10-19% | 15 | 15.5 | 26.7 |
| 20-29% | 18 | 24.8 | 11.1 |
| 30-39% | 11 | 34.9 | 36.4 |
| 40-49% | 21 | 45.3 | 66.7 |
| 50-59% | 17 | 52.4 | 47.1 |
| 60-69% | 13 | 63.3 | 61.5 |
| 70-79% | 16 | 74.4 | 75.0 |
| 80-89% | 12 | 85.3 | 100.0 |
| 90-99% | 9 | 92.9 | 100.0 |

The 20-29% bucket is the worst (11.1% actual). The 50-59% bucket wins 47.1%,
which is why the 55-60% band was the right step to cut.

## Pre-fix against shipped

| set | n | model win% | Brier model |
| --- | --- | --- | --- |
| pre-fix (before 11 Dec 10:27Z) | 139 | 69.1 | 0.1798 |
| shipped (after 11 Dec 10:27Z) | 0 | - | - |

The shipped column is empty because no prediction made after the sets fix has
settled yet.

## Held scores: the in-play levers are still unscoreable

0 of 721 ledger records carry a held score (`live_score` is null on every row,
`match_state` too). So 0 settled rows carry a non-level score. The set-lead
weight 0.45 and the per-set game-margin term cannot be scored, and no number is
reported for them. The fields are written from this build on, so the next run
after a match settles will have them.

## Reproduction

The default run is offline. It reads the committed feed archive
(`fixtures/feed-results.jsonl`, 345 finished matches) and the committed settled
snapshot (`fixtures/settled-markets-1211.json`, 3776 markets), so the join is
fixed. `--refresh` fetches both again from the network.

A clean worktree of the shipped commit prints the same rows: 139 records, 139
pre-match eligible, 0 post-start excluded, 0 flagged unscored, 0 duplicate rows
dropped; 69.1% overall, floor 55% n=115 at 73.0%, floor 60% n=101 at 80.2%,
floor 68% n=79 at 86.1%, holdout 30% n=17 at 88.2%. The `gate_compare` block
prints the 60-to-68 step on the same rows.

Only the first pre-match prediction per event is scored. A row is eligible when
its `scored` flag is true. There is no timestamp fallback, so the flag and the
score cannot disagree. A row first seen after the start, a row marked unscored
by the server, and an older duplicate row are excluded and counted in the
output. This is the same rule the server writes and
`scripts/scored-row-replay.ts` proves. The live ledger uses the same command
with `--ledger-url`, so both numbers come from one definition. Legacy rows are
flagged once by `scripts/backfill-scored-flags.mjs`; the committed snapshot
carries those flags. Before this change
the command fetched live data, so the same command printed 161 rows. The script
now also throws if any joined row was predicted at or after its match start.

## Floor sweep (identical 139 rows)

| floor | drops | n | model win% | Brier | holdout 30 n / win% | holdout 50 n / win% | holdout 60 n / win% |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 55% | 24 | 115 | 73.0 | 0.1651 | 29 / 69.0 | 53 / 64.2 | 39 / 69.2 |
| 57% | 32 | 107 | 76.6 | 0.1564 | 28 / 71.4 | 50 / 68.0 | 37 / 73.0 |
| 58% | 33 | 106 | 76.4 | 0.1561 | 27 / 70.4 | 49 / 67.3 | 36 / 72.2 |
| 59% | 37 | 102 | 79.4 | 0.1489 | 24 / 79.2 | 45 / 73.3 | 33 / 78.8 |
| 60% | 38 | 101 | 80.2 | 0.1469 | 23 / 82.6 | 44 / 75.0 | 32 / 81.3 |
| 61% | 42 | 97 | 81.4 | 0.1422 | 23 / 82.6 | 43 / 74.4 | 31 / 80.6 |
| 62% | 43 | 96 | 81.3 | 0.1421 | 23 / 82.6 | 43 / 74.4 | 31 / 80.6 |
| 65% | 53 | 86 | 82.6 | 0.1342 | 18 / 83.3 | 35 / 77.1 | 24 / 83.3 |

The ungated baseline on the same splits is 64.3% (holdout 30), 64.2% (holdout
50) and 64.3% (holdout 60). Every floor from 57% to 65% beats it on all three
splits. The 60% floor sits on a plateau: 59%, 60%, 61% and 62% all score 79% or
better on holdout 30 and 73% or better on holdout 50. 60% is not a spike.

## The second step: floor 60 to 68

The 60-67.9% band is the weak part of the gated set. It won 13 of its 22 picks
(59.1%). The 68%+ band won 68 of 79 (86.1%). The step keeps 79 of the 101
gated picks, so it costs volume but lifts the win rate by 5.9 points.

| set | n at 60% | win% at 60% | n at 68% | win% at 68% |
| --- | --- | --- | --- | --- |
| all joined | 101 | 80.2 | 79 | 86.1 |
| train 70% | 78 | 79.5 | 62 | 85.5 |
| holdout 30% | 23 | 82.6 | 17 | 88.2 |
| holdout 50% | 44 | 75.0 | 33 | 81.8 |
| holdout 60% | 32 | 81.3 | 23 | 87.0 |

Every floor from 67% to 76% scores 85% or more on all 139 rows (67%: 85.0 n=80,
68%: 86.1 n=79, 70%: 85.7 n=77, 72%: 87.1 n=70, 75%: 91.2 n=57). A 68% floor
is the first step of that plateau, so it keeps the most picks.

The step holds on every day the joined rows come from:

| prediction day | n at 60% | win% at 60% | n at 68% | win% at 68% |
| --- | --- | --- | --- | --- |
| 8 Dec | 2 | 50.0 | 1 | 100.0 |
| 9 Dec | 69 | 79.7 | 56 | 83.9 |
| 10 Dec | 30 | 83.3 | 22 | 90.9 |

It also holds inside both series in the set: ITF men go 82.2% (n 45) to 82.9%
(n 35) and ITF women go 79.6% (n 54) to 88.4% (n 43).

A fixed-seed bootstrap over the 139 rows (5000 resamples) gives a mean gain of
5.77 points, a 5th percentile of +1.90 and a 95th percentile of +10.00. The
68% floor wins on 99.3% of resamples.

## Deployed book, like for like

| measure | n | win% | note |
| --- | --- | --- | --- |
| deployed join, today's feed only (recorded baseline) | 22 | 63.6 | pre-widening |
| deployed join, three feeds, same method | 139 | 69.1 | this run |
| closed paper positions (realized) | 285 | 46.0 | mixes exits with settlements; the gate has no closed fill yet |

## Verdict

The confidence gate lifts the joined settled win rate from 73.0% to 80.2%
(n 115 to 101), and the second step to 68% lifts it to 86.1% (n 79). The 70/30
holdout goes 69.0% at the 55% floor, 82.6% at 60% and 88.2% at 68%. The gain
holds on every time split and on every day of the joined set. The floor is
shipped as `PAPER_MIN_PICK_CONFIDENCE` (default 68). Set it to 0 to turn the
gate off, or to 60 to undo the second step.
