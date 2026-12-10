# The rule that holds on both halves: 40c floor, and a 10c edge cap under 50c

Date: 10 Dec 2026. Script: `scripts/select-floor-rule.mjs`. Report:
`out/floor-rule-split-1210.json`. Book: `fixtures/paper-book-1210-1900.json`.

## The problem with the 50c floor

It raised the whole-book number and failed the split. Its holdout half was 7
picks at 57.1% and -49c, it dropped a 40-49c band that paid +138c, and a live
scan placed no bets at all.

## How the rule was chosen

The settled picks that clear the 40c baseline gate are sorted by `opened_at` and
cut in half **before any rule is scored**. Tuning ends at
2026-12-09T21:43:05Z, the holdout starts at 2026-12-09T21:46:05Z. Every rule
reads entry price, model fair, model edge and tour group only: no outcome, no
exit, no later information. The holdout was read after the choice.

Bar: tuning within 2 points of the 40c floor, holdout win rate above it, holdout
money not worse, and at least half the picks kept. Among the rules that pass and
keep the 40c floor, the one that keeps the most picks wins. A rule that raises
the floor is not adopted, because the request protects the profitable 40-49c
picks and the live book.

## The result

| rule | half | picks | W-L | win rate | price baseline | money |
| --- | --- | --- | --- | --- | --- | --- |
| 40c floor | tuning | 21 | 16-5 | 76.2% | 55.0% | +465c |
| 40c floor | holdout | 21 | 12-9 | 57.1% | 53.7% | -59c |
| 50c floor | tuning | 15 | 12-3 | 80.0% | 60.1% | +325c |
| 50c floor | holdout | 10 | 7-3 | 70.0% | 62.0% | +8c |
| **adopted** | tuning | 16 | 13-3 | 81.3% | 58.8% | +383c |
| **adopted** | holdout | 17 | 11-6 | 64.7% | 55.3% | +35c |

Adopted rule: entry price 40c or more, model fair 50% or more, model edge 20c or
less, model fair at or above the price, ITF edge 5c or more and other tours 7.5c
or more, **and under 50c the model edge must be 10c or less**.

The 50c rule stays in the table as the alternative that failed the holdout and
the live book. The other five candidates are in `out/floor-rule-split-1210.json`:
the 8c band cut, the two margin cuts, and the 45c floor.

## What the numbers say, and what they cannot

- Holdout: 11 of 17 (64.7%) against 12 of 21 (57.1%) for the 40c floor. That is
  +7.6 points and +35c where the floor lost 59c.
- The Wilson 95% range of the adopted holdout is 41.3% to 82.7%. It spans the
  57.1% baseline, so **the gain is not proven**; it is consistent with the rule
  being a little better and with it being no better.
- 17 holdout picks is a small sample, and the 10c cap was picked from a family of
  seven rules. The 8c variant scored 71.4% on the holdout with three fewer picks.
  That is one pick of difference, which is noise, so the looser 10c cap ships.
- What the sample can support: the direction is the same in both halves, the
  holdout money turns positive, and two thirds of the picks survive. It cannot
  support a claim that the true rate is above 65%.

## The live scan

At 19:02Z and 19:06Z the scan found 3 gate-passing markets each time and placed
nothing. The one arb candidate that cleared every numeric gate (Brunkow, 53c ask,
65.9 fair) failed on `arb-event-already-traded`: the book already holds that
event, and the engine allows one entry per event. A 40-49c candidate was rejected
by the new band cap (`edge-above-band-cap-10`), which is the rule working.
