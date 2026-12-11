# Model pick against the market favourite, 11 Dec

Question: why do the model's picks win less than the market favourite, and can
a selection rule fix it out of sample?

Answer: in the price band the bot trades, the model already wins more than the
favourite. The 65.9% headline comes from 12 picks below 40¢ that the bot never
buys. No rule clears the bar, so no entry rule changed.

Run: `python3 scripts/ledger-pick-calibration.py`.
Output: `out/ledger-pick-calibration-2026-12-11.json`.

## The rows

The graded ledger has 129 rows from 7 to 8 Dec. The split is by time: the first
90 rows fit, the last 39 rows test. A threshold is chosen on the fit half only
and scored once on the test half. Win means the chosen side won.

## Where the gap comes from

The favourite is the side the market prices above 50%. On all 129 rows:

| set | W-L | win% | net units |
| --- | --- | --- | --- |
| model pick | 85-44 | 65.9 | -11.31 |
| market favourite | 92-37 | 71.3 | -9.21 |

The favourite is 71.3%, not 74%. The 74.1% in an older note is not on this
ledger.

The gap is one group of rows:

| price of the model pick | rows | model W-L | model win% | favourite W-L | favourite win% |
| --- | --- | --- | --- | --- | --- |
| below 40¢ | 12 | 1-11 | 8.3 | 11-1 | 91.7 |
| 40-85¢ (the trade band) | 83 | 54-29 | 65.1 | 51-32 | 61.4 |
| 85¢ and up (not bought) | 39 | 34-5 | 87.2 | 34-5 | 87.2 |

All 12 below-40¢ picks are one batch from 7 Dec at 14:37. The model put 54-60%
on a side the market priced at 1-29¢. Eleven of them lost. Those markets are
outside the 40¢ entry floor, so the bot never buys them. The 85¢+ rows are
outside the 85¢ cap; the model and the favourite agree on every one.

In the band the bot buys, the model is 3.7 points ahead of the favourite and
loses much less money: -0.92 units against -8.36.

| half, 40-85¢ | rows | model W-L | model win% | favourite W-L | favourite win% |
| --- | --- | --- | --- | --- | --- |
| fit | 52 | 33-19 | 63.5 | 30-22 | 57.7 |
| test | 31 | 21-10 | 67.7 | 21-10 | 67.7 |

The test half has no model picks on an underdog. The model and the favourite
name the same side on all 39 test rows. No ranking rule can beat the favourite
when it is the same pick.

## Calibration of the model pick

| model probability | rows | W-L | win% | gap |
| --- | --- | --- | --- | --- |
| 50-55% | 25 | 12-13 | 48.0 | -4.5 |
| 55-60% | 22 | 11-11 | 50.0 | -7.9 |
| 60-65% | 25 | 17-8 | 68.0 | +5.6 |
| 65-70% | 18 | 14-4 | 77.8 | +10.4 |
| 70-75% | 10 | 8-2 | 80.0 | +7.8 |
| 75-80% | 15 | 12-3 | 80.0 | +2.6 |
| 80-90% | 13 | 10-3 | 76.9 | -8.6 |
| 90% and up | 1 | 1-0 | 100.0 | +5.0 |

The model is too high in the 50-60% bands and too low from 60% up. The market
does better at the low end: a 55% market price wins 55.6%, a 50-55% price wins
27.3% of 11. The model's low-confidence picks are its weakest.

## Candidates, each scored once on the test half

| rule | threshold | test fills | W-L | win% | net units |
| --- | --- | --- | --- | --- | --- |
| model pick (baseline) | - | 39 | 28-11 | 71.8 | -0.44 |
| market favourite (baseline) | - | 39 | 28-11 | 71.8 | -0.44 |
| model, favourite only | - | 39 | 28-11 | 71.8 | -0.44 |
| model with dog flip | - | 39 | 28-11 | 71.8 | -0.44 |
| favourite at market prob ≥ T | T=90 (fit) | 5 | 5-0 | 100.0 | +0.37 |
| model pick at model prob ≥ T | T=65 (fit) | 23 | 17-6 | 73.9 | -2.95 |
| model and favourite at prob ≥ T | T=90 (fit) | 5 | 5-0 | 100.0 | +0.37 |
| market-anchored blend | weight 0 (fit) | 39 | 26-13 | 66.7 | -4.44 |

The bar was set before the run: test win rate above 81.1% (the accepted paper
book), at least 30 test fills, and net units at or above 0.

- **Nothing with 30 or more test fills reaches 81.1%.** The best is 71.8%, the
  current pick. The blend is worse and loses more.
- **The only 100% rule is 5 test fills.** The 90¢+ favourite wins 30 of 31 on
  the whole ledger for +0.67 units at an average price of 94.9¢. That is 5 test
  fills, one loss erases 19 wins, and it sits outside the 40-85¢ band. It fails
  the sample bar and it is not a model edge; the market price already holds the
  win rate.
- **The model-probability floor loses money.** 73.9% at -2.95 units is below the
  current pick's -0.44.
- **The dog fix changes nothing out of sample.** There are no model dog picks
  in the test half, and the 7 Dec dog batch is already outside the price floor.

## What changed

Nothing in the entry rules. The gate already skips the model's two weak
regions: picks below 40¢ and picks more than 20¢ above the market (10¢ under
50¢). In the band the bot buys, the model beats the favourite on win rate and
on money. The remaining 81.1% accepted book is a selection and exit result, not
a side-picking result.

What would raise it: new information the model does not have today, or a
bigger graded sample. A different threshold on this data is noise. The next
honest test needs more settled matches, not a looser rule.
