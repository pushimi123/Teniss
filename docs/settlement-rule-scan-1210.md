# Settlement rule scan, 10 Dec 2026

Question: Can any entry rule raise the real settlement win rate, out of sample?

- Book: `out/live-book-1210c.json` (250 closed fills, 241 with a real Kalshi result, 205 markets).
- Split: fills sorted by opened_at, first 70% in-sample, last 30% out-of-sample, cut at 2026-12-09T14:14:01.019Z.
- Gate at scan time: floor 40c, model fair 50% or more, edge cap 20c, margin 0c.
- Settlement win means the side the bot bought is the side that won the match.
- Price baseline is the mean entry price: the market's own win chance. A rule that only buys favourites is not an edge.

## No filter

| half | settled | wins | win rate | price baseline | edge | Wilson 95% | money at settlement |
|---|---|---|---|---|---|---|---|
| in-sample | 173 | 44W-129L | 25.4% | 25% | +0.5 | 19.5-32.4 | -191c |
| out-of-sample | 68 | 26W-42L | 38.2% | 35% | +3.3 | 27.6-50.1 | -5c |

## Rules

| rule | out-of-sample settled | win rate | price baseline | edge | Wilson 95% | vs no filter | selection p | money/fill | TP effect | qualifies |
|---|---|---|---|---|---|---|---|---|---|---|
| price>=30 | 46 | 50% | 43% | +7 | 36.1-63.9 | +11.8 | 0.007 | 1.46c | -2.8 | no |
| price>=40 | 25 | 76% | 50.7% | +25.3 | 56.6-88.5 | +37.8 | 0 | 23.96c | -21.2 | no |
| price>=50 | 11 | 90.9% | 58.6% | +32.3 | 62.3-98.4 | +52.7 | 0 | 30.82c | -37.6 | no |
| price>=60 | 4 | 100% | 64% | +36 | 51-100 | +61.8 | 0.018 | 34.5c | -60 | no |
| price 40-60 | 22 | 72.7% | 48.7% | +24 | 51.8-86.8 | +34.5 | 0 | 22.68c | -15.6 | no |
| price 50-70 | 11 | 90.9% | 58.6% | +32.3 | 62.3-98.4 | +52.7 | 0 | 30.82c | -37.6 | no |
| price>=40 & edge<=10 | 11 | 81.8% | 51.5% | +30.3 | 52.3-94.9 | +43.6 | 0.002 | 29c | -17.5 | no |
| price>=40 & edge<=7 | 0 | 0% | 0% | 0 | 0-0 | -38.2 | 1 | 0c | 0 | no |
| price>=40 & margin>=8 | 24 | 75% | 50.8% | +24.2 | 55.1-88 | +36.8 | 0 | 22.88c | -19.8 | no |
| price>=40 & fair>=50 | 24 | 75% | 51.1% | +23.9 | 55.1-88 | +36.8 | 0 | 22.46c | -21.7 | no |
| price>=40 & close<=6h | 25 | 76% | 50.7% | +25.3 | 56.6-88.5 | +37.8 | 0 | 23.96c | -16 | no |
| price>=40 & close<=24h | 25 | 76% | 50.7% | +25.3 | 56.6-88.5 | +37.8 | 0 | 23.96c | -16 | no |
| close<=6h | 68 | 38.2% | 35% | +3.3 | 27.6-50.1 | 0 | 1 | -0.07c | +4.4 | no |
| close<=24h | 68 | 38.2% | 35% | +3.3 | 27.6-50.1 | 0 | 1 | -0.07c | +4.4 | no |
| price>=50 & edge<=10 | 5 | 80% | 60.4% | +19.6 | 37.6-96.4 | +41.8 | 0.067 | 18.4c | -22.9 | no |

In-sample numbers are in `out/settlement-rule-scan-1210.json` under each rule.

## Verdict

No rule clears the 30-settled-fill out-of-sample bar on its own. The rule shipped on 10 Dec is entry price at or above 40c with a hold to settlement. It won 76% of 25 settled out-of-sample fills against a 50.7% price baseline (p = 0.015) and paid +599c if held. Its count is under the 30-fill bar, so new fills must confirm it.

A rule is judged on 30 or more settled out-of-sample fills, a win rate above the mean entry price with the Wilson 95% lower bound also above it, a win rate at least 3 points above the no-filter holdout, and no worse hold-to-settlement money per fill. Fifteen rules are tested on the same book, so a lone p near 0.05 is not proof.

## Candidate for approval

**price>=40** — entry price at or above 40c, and hold the position to settlement instead of the take-profit and stop.

- In-sample: 9W-6L of 15 settled (60% against a 53.9% price baseline).
- Out-of-sample: 19W-6L of 25 settled (76% against a 50.7% price baseline, p = 0.015, Wilson 56.6-88.5).
- Money at settlement: +599c on the holdout (23.96c a fill).
- The out-of-sample half holds 25 settled fills, under the 30-fill bar, and 15 rules were scanned, so one p below 0.05 is suggestive, not proof. The current exits give the edge back: on the same out-of-sample fills the recorded exits won 54.8% and made 20c, against 76% and +599c if held.

Status: shipped on 10 Dec 2026. The live gate now matches this rule.

## Near misses

These clear every bar except the sample size. They are not approved.

| rule | all settled | all win rate | all price baseline | out-of-sample settled | out-of-sample win rate | blocked by |
|---|---|---|---|---|---|---|
| price>=40 | 40 | 70% | 51.9% | 25 | 76% | 25 out-of-sample points under 30 |
| price>=50 | 22 | 86.4% | 58.4% | 11 | 90.9% | 11 out-of-sample points under 30 |
| price 40-60 | 33 | 69.7% | 48.9% | 22 | 72.7% | 22 out-of-sample points under 30 |
| price 50-70 | 21 | 90.5% | 57.8% | 11 | 90.9% | 11 out-of-sample points under 30 |
| price>=40 & edge<=10 | 24 | 70.8% | 53.1% | 11 | 81.8% | 11 out-of-sample points under 30 |
| price>=40 & fair>=50 | 36 | 75% | 53.1% | 24 | 75% | 24 out-of-sample points under 30 |
| price>=40 & close<=24h | 40 | 70% | 51.9% | 25 | 76% | 25 out-of-sample points under 30 |

No tested rule shows a recorded-exit gain without a matching settlement gain.

The live gate is not changed by this scan.
