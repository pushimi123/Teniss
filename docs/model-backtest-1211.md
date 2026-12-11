# Model backtest, 11 Dec 2026

Command (committed, reproducible):

```
node scripts/model-backtest.mjs
```

It fetches the flashscore tennis feed, adds every finished match to
`fixtures/feed-results.jsonl`, fetches all settled Kalshi tennis markets, and
joins them to the prediction ledger by player name. It prints win rate, Brier
error and a calibration table for the model and for the Kalshi price on the
same rows. Output: `out/model-backtest-2026-12-11.json`.

To score the deployed book instead of the local copy:

```
node scripts/model-backtest.mjs \
  --ledger-url=https://court-tape-teafu1.freebuff.site/api/kalshi/tennis/predictions
```

## The yardstick

Every settled market that joins a finished feed match, 11 Dec 2026:

| set | n | model win% | market win% | Brier model | Brier market |
| --- | --- | --- | --- | --- | --- |
| all joined | 28 | 67.9 | 64.3 | 0.1672 | 0.1677 |
| pre-match | 15 | 60.0 | 53.3 | 0.1873 | 0.1961 |
| in-play | 13 | 76.9 | 76.9 | 0.1439 | 0.1350 |
| train 70% | 19 | 73.7 | 68.4 | 0.1666 | 0.1660 |
| holdout 30% | 9 | 55.6 | 55.6 | 0.1684 | 0.1714 |

The same command against the deployed ledger (settled rows only, so the
in-play rows that have not graded drop out):

| set | n | model win% | market win% | Brier model | Brier market |
| --- | --- | --- | --- | --- | --- |
| all joined | 22 | 63.6 | 63.6 | 0.1924 | 0.1917 |
| train 70% | 15 | 66.7 | 66.7 | 0.1783 | 0.1777 |
| holdout 30% | 7 | 57.1 | 57.1 | 0.2226 | 0.2218 |

On this cut the model ties the market on picks and trails it by 0.0007 on
Brier. The local archive carries 6 more graded rows, five of them in-play.

Pre-fix baseline against the shipped model, same rows:

| set | n | model win% | market win% | Brier model | Brier market |
| --- | --- | --- | --- | --- | --- |
| pre-fix (before 11 Dec 10:27Z) | 28 | 67.9 | 64.3 | 0.1672 | 0.1677 |
| shipped (after 11 Dec 10:27Z) | 0 | - | - | - | - |

The shipped column is empty because no prediction made after the sets fix has
settled yet. The fix only moves a live prediction, so the pre-match rows would
be identical in both columns.

## Calibration (all 28 joined rows)

| bucket | n | mean predicted | actual |
| --- | --- | --- | --- |
| 10-19% | 2 | 16.7 | 0.0 |
| 20-29% | 1 | 28.5 | 0.0 |
| 30-39% | 4 | 35.4 | 50.0 |
| 40-49% | 6 | 42.8 | 83.3 |
| 50-59% | 4 | 54.0 | 75.0 |
| 60-69% | 1 | 63.2 | 0.0 |
| 70-79% | 2 | 78.8 | 100.0 |
| 80-89% | 3 | 83.2 | 100.0 |
| 90-99% | 5 | 95.1 | 100.0 |

The low buckets are heavy with losers, which pulls the model's Brier error down.
At 28 rows no bucket has enough rows to change a weight.

## Candidate changes, and what the data said

The full graded ledger (297 rows, 70/30 time split) is the only large settled
set today. Use it for the pre-match candidates; the joined set is the yardstick.

| candidate | measurement | result | shipped |
| --- | --- | --- | --- |
| (a) per-set game margins as a model input | game fields (BA/BB, BC/BD, BE/BF, BG/BH, BI/BJ) match the set score in 50 of 51 finished matches | extraction is correct, but no settled snapshot has a game score at prediction time, so the model term cannot be scored | no. The games are now archived in `fixtures/feed-results.jsonl` for the next run |
| (b) set-lead weight 0.45 | grid on the joined in-play rows: 0 of the 7 probe snapshots had a set lead (all were level), and none of the 13 settled in-play records carries the score it saw | no way to score a weight | no |
| (c) in-play veto / confidence thresholds | veto holdout (settled book, time split): 81 to 53 entries, win rate 48.1% to 60.4%, +187c, Fisher p=0.005 | the effect is measured on the surge proxy, not on the feed flag; 0 joined snapshots settle the question | no |
| pre-match calibration: shrink to market (w=0.8) | full ledger holdout n=90 | Brier 0.2014 to 0.2011, win rate 62.6% to 62.6% | no, flat |
| pre-match calibration: temperature/shift (T=1, b=-0.1) | full ledger holdout n=90 | Brier 0.2014 to 0.2006, win rate 62.6% to 63.7% (1 row) | no, inside noise |
| pre-match calibration: per-tour shift | full ledger holdout n=90 | Brier 0.2014 to 0.2010, win rate 62.6% to 61.5% | no, worse |

## Verdict

The model beats the market on the joined settled set (67.9% against 64.3%, 28
rows) and is behind it on Brier error (0.1672 against 0.1677). No candidate
change clears the bar on a no-lookahead split, so **no model change ships in
this run**. Shipping (a), (b) or (c) today would be a guess, not a measurement.

What unblocks the next run: each ledger record now stores `match_state` and
`live_score` at prediction time, and the finished feed matches are archived with
their per-set games. When those rows settle, the same command can score the
set-lead weight and the game-margin term on real snapshots.
