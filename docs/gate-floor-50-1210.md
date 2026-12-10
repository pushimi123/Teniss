# Entry floor 50c: the 40-49c half was a coin flip

> Reverted the same day. This floor failed its own split (holdout 7 picks,
> 57.1%, -49c) and left a live scan with no bets. The shipped rule keeps the 40c
> floor and caps the model edge under 50c: see `gate-band-cap-1210.md`.

Date: 10 Dec 2026. Script: `scripts/floor50-replay.mjs`. Report:
`out/floor50-replay-1210.json`. Book: `fixtures/paper-book-1210-1820.json`.

## Question

The shipped gate (entry price 40c or more, model fair 50% or more, model edge
20c or less, model fair at or above the price, ITF edge 5c or more, other tours
7.5c or more) won 28 of 42 settled picks (66.7%) against a 54.4% price baseline.
Which part of that record carries the wins?

## Answer

The price band does. Every other cut is noise or worse.

| price band | settled | wins | win rate | price baseline | money if held |
| --- | --- | --- | --- | --- | --- |
| 40-44c | 7 | 4 | 57.1% | 42.0% | +106c |
| 45-49c | 10 | 5 | 50.0% | 46.8% | +32c |
| 50-54c | 4 | 3 | 75.0% | 51.3% | +95c |
| 55-59c | 8 | 7 | 87.5% | 56.6% | +247c |
| 60-64c | 7 | 4 | 57.1% | 62.1% | -35c |
| 65-69c | 3 | 3 | 100% | 66.0% | +102c |
| 70-85c | 3 | 2 | 66.7% | 76.7% | -30c |

The 40-49c half is 9 wins in 17 picks (52.9%) against a 44.8% baseline. The
50c-and-up half is 19 wins in 25 picks (76.0%) against a 60.8% baseline.

Edge, fair, tour, lane, fill type and doubles were sliced too. No cut beats the
price band, and the fair 58-62c and 60-64c cells are 6 or 7 picks each: too few
to act on.

## The change

`shared/arb-exit-bands.json` sets `entry_floor_cents: 50` and keeps
`previous_entry_floor_cents: 40` for the side-by-side read. The floor covers the
arb and value lanes. `anytime_min_bid_cents: 40` keeps the surge lane's own
band, which is measured on its trigger and has 3 settled fills in 40-49c.

## Replay, no lookahead

Both columns run the full live gate. Every rule reads only entry-time fields.

| rule | settled | W-L | win rate | price baseline | money if held | ROI |
| --- | --- | --- | --- | --- | --- | --- |
| previous 40c floor | 42 | 28-14 | 66.7% | 54.4% | +517c | 23% |
| new 50c floor | 25 | 19-6 | 76.0% | 60.8% | +379c | 25% |

Time split, cut at 2026-12-10T10:04:24Z:

| rule | tuning half | holdout half |
| --- | --- | --- |
| previous 40c floor | 23-8, 74.2% | 5-6, 45.5%, -131c |
| new 50c floor | 15-3, 83.3% | 4-3, 57.1%, -49c |

## What it costs and what it does not prove

- 17 picks drop out, and 138c of money with them.
- 25 settled picks, and the floor was picked on this same book, so 76.0% is an
  in-sample number.
- The Wilson 95% interval of the new gate is 56.6% to 88.5%. Its lower bound is
  under the 60.8% price baseline, so the edge over the price is **not proven**
  at this size. The 40c gate has the same problem (51.6% against 54.4%).
- The holdout is 7 picks. It moved the same way as the tuning half, but its
  money was -49c.
- The 40-49c drop on its own is not significant: Fisher p = 0.184, and the
  paired bootstrap 95% gap is -6.6 to +52.7 points.

The rule ships because it is the one cut where both halves of the record agree
in direction and the mechanism is simple: under 50c the market calls the pick an
underdog, and the model's underdog calls win a coin flip. The gain is the point
estimate, not a proven effect.
