# Settlement rule scan, 10 Dec 2026

Question: Can any entry rule raise the real settlement win rate, out of sample?

- Book: `fixtures/paper-book-1210.json` (239 closed fills, 231 with a real Kalshi result, 195 markets).
- Split: fills sorted by opened_at, first 70% in-sample, last 30% out-of-sample, cut at 2026-12-09T14:04:17.687Z.
- Gate at scan time: floor 40c, model fair 50% or more, edge cap 20c, margin 0c.
- Settlement win means the side the bot bought is the side that won the match.
- Price baseline is the mean entry price: the market's own win chance. A rule that only buys favourites is not an edge.

## No filter

| half | settled | wins | win rate | price baseline | edge | Wilson 95% | money at settlement |
|---|---|---|---|---|---|---|---|
| in-sample | 163 | 42W-121L | 25.8% | 25.2% | +0.6 | 19.7-33 | -86c |
| out-of-sample | 68 | 26W-42L | 38.2% | 33.1% | +5.1 | 27.6-50.1 | 158c |

## Rules

| rule | out-of-sample settled | win rate | price baseline | edge | Wilson 95% | vs no filter | selection p | money/fill | TP effect | qualifies |
|---|---|---|---|---|---|---|---|---|---|---|
| price>=30 | 38 | 57.9% | 44.8% | +13.1 | 42.2-72.1 | +19.7 | 0 | 9.45c | -5.6 | no |
| price>=40 | 24 | 75% | 51.1% | +23.9 | 55.1-88 | +36.8 | 0 | 22.67c | -23.3 | no |
| price>=50 | 12 | 91.7% | 58.4% | +33.3 | 64.6-98.5 | +53.5 | 0 | 31.92c | -38.3 | no |
| price>=60 | 4 | 100% | 64% | +36 | 51-100 | +61.8 | 0.018 | 34.5c | -60 | no |
| price 40-60 | 21 | 71.4% | 49% | +22.4 | 50-86.2 | +33.2 | 0 | 21.14c | -17.6 | no |
| price 50-70 | 12 | 91.7% | 58.4% | +33.3 | 64.6-98.5 | +53.5 | 0 | 31.92c | -38.3 | no |
| price>=40 & edge<=10 | 11 | 81.8% | 52.3% | +29.5 | 52.3-94.9 | +43.6 | 0.002 | 28.45c | -20.3 | no |
| price>=40 & edge<=7 | 1 | 100% | 56% | +44 | 20.7-100 | +61.8 | 0.382 | 44c | 0 | no |
| price>=40 & margin>=8 | 24 | 75% | 51.1% | +23.9 | 55.1-88 | +36.8 | 0 | 22.67c | -21.4 | no |
| price>=40 & fair>=50 | 23 | 73.9% | 51.6% | +22.3 | 53.5-87.5 | +35.7 | 0 | 21.04c | -23.9 | no |
| price>=40 & close<=6h | 24 | 75% | 51.1% | +23.9 | 55.1-88 | +36.8 | 0 | 22.67c | -16.7 | no |
| price>=40 & close<=24h | 24 | 75% | 51.1% | +23.9 | 55.1-88 | +36.8 | 0 | 22.67c | -16.7 | no |
| close<=6h | 68 | 38.2% | 33.1% | +5.1 | 27.6-50.1 | 0 | 1 | 2.32c | +5.9 | no |
| close<=24h | 68 | 38.2% | 33.1% | +5.1 | 27.6-50.1 | 0 | 1 | 2.32c | +5.9 | no |
| price>=50 & edge<=10 | 6 | 83.3% | 59.7% | +23.7 | 43.6-97 | +45.1 | 0.027 | 22.67c | -26.2 | no |

In-sample numbers are in `out/settlement-rule-scan-1210.json` under each rule.

## Verdict

No rule clears the 30-settled-fill out-of-sample bar on its own. The rule shipped on 10 Dec is entry price at or above 40c with a hold to settlement. It won 75% of 24 settled out-of-sample fills against a 51.1% price baseline (p = 0.023) and paid +544c if held. Its count is under the 30-fill bar, so new fills must confirm it.

A rule is judged on 30 or more settled out-of-sample fills, a win rate above the mean entry price with the Wilson 95% lower bound also above it, a win rate at least 3 points above the no-filter holdout, and no worse hold-to-settlement money per fill. Fifteen rules are tested on the same book, so a lone p near 0.05 is not proof.

## Candidate for approval

**price>=40** — entry price at or above 40c, and hold the position to settlement instead of the take-profit and stop.

- In-sample: 8W-6L of 14 settled (57.1% against a 53.8% price baseline).
- Out-of-sample: 18W-6L of 24 settled (75% against a 51.1% price baseline, p = 0.023, Wilson 55.1-88).
- Money at settlement: +544c on the holdout (22.67c a fill).
- The out-of-sample half holds 24 settled fills, under the 30-fill bar, and 15 rules were scanned, so one p below 0.05 is suggestive, not proof. The current exits give the edge back: on the same out-of-sample fills the recorded exits won 51.7% and made -101c, against 75% and +544c if held.

Status: shipped on 10 Dec 2026. The live gate now matches this rule.

## Near misses

These clear every bar except the sample size. They are not approved.

| rule | all settled | all win rate | all price baseline | out-of-sample settled | out-of-sample win rate | blocked by |
|---|---|---|---|---|---|---|
| price>=40 | 38 | 68.4% | 52.1% | 24 | 75% | 24 out-of-sample points under 30 |
| price>=50 | 22 | 86.4% | 58.4% | 12 | 91.7% | 12 out-of-sample points under 30 |
| price 40-60 | 31 | 67.7% | 49% | 21 | 71.4% | 21 out-of-sample points under 30 |
| price 50-70 | 21 | 90.5% | 57.8% | 12 | 91.7% | 12 out-of-sample points under 30 |
| price>=40 & fair>=50 | 34 | 73.5% | 53.4% | 23 | 73.9% | 23 out-of-sample points under 30 |
| price>=40 & close<=24h | 38 | 68.4% | 52.1% | 24 | 75% | 24 out-of-sample points under 30 |

No tested rule shows a recorded-exit gain without a matching settlement gain.

The live gate is not changed by this scan.
