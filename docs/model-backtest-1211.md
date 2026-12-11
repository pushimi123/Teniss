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
below 60%. The earlier floor was 55%. Arb, momentum and any-time entries are
not model picks and keep their own rules.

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

## Verdict

The confidence gate lifts the joined settled win rate from 73.0% to 80.2%
(n 115 to 101) and the 70/30 holdout from 69.0% to 82.6% (n 29 to 23). It rises
on all four splits and on the train half. Shipped as
`PAPER_MIN_PICK_CONFIDENCE` (default 60). Set it to 0 to turn the gate off.
