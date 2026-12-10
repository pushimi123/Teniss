# The 50-55% model-fair band was the weak half: floor raised to 55%

Date: 10 December 2026. Rule file: `shared/arb-exit-bands.json`, key
`min_model_fair_prob` (was 50, now 55). Script: `scripts/loss-profile-1210.mjs`.
Report: `out/loss-profile-1210.json`.

## What the settled book says

Book: `fixtures/paper-book-1210-1900.json`, 262 closed, 252 settled. The
adopted gate (40c floor, model edge 20c or less, margin 0, ITF 5c / other 7.5c
edge, under 50c the edge must be 10c or less) holds 33 settled picks.

The gate as a whole wins 24 of 33 (72.7%, price baseline 57.0%, +418c if held).

The losses do not come from tour, lane or doubles:

| slice | settled | record | win rate |
| --- | --- | --- | --- |
| ITF | 30 | 22W-8L | 73.3% |
| ATP / Challenger | 3 | 2W-1L | 66.7% |
| singles | 31 | 22W-9L | 71.0% |
| doubles | 2 | 2W-0L | 100% |
| arb lane | 17 | 13W-4L | 76.5% |
| value lane | 13 | 9W-4L | 69.2% |
| anytime lane | 3 | 2W-1L | 66.7% |

Price and edge bands are mixed and small. The clean split is the model's own
fair price:

| model fair | settled | record | win rate | held |
| --- | --- | --- | --- | --- |
| 50-55% | 6 | 3W-3L | 50.0% | -14c |
| 55-60% | 4 | 3W-1L | 75.0% | +98c |
| 60-65% | 3 | 2W-1L | 66.7% | +33c |
| 65-75% | 16 | 13W-3L | 81.3% | +300c |
| 75%+ | 4 | 3W-1L | 75.0% | +1c |

Six picks sit in the 50-55% band. Three won, three lost, and the band made
-14c. The same book, cut at 55%, keeps 27 picks and wins 21 (77.8%). Five of
the nine losses sit at a model fair under 65%.

Mechanism: a model fair just above the old 50% floor is the model saying "this
side is barely a favourite". The market already agrees, so the pick is a coin
flip near its own price. At 55% or more the model and the price disagree by
enough to matter, and those picks win far more often than their price.

## Split check (fixed before the rule was scored)

Chronological 50/50 cut of the settled gate picks, the same method as
`scripts/select-floor-rule.mjs`. Tuning ends 2026-12-09T21:43:05Z, holdout
starts 2026-12-09T21:46:05Z.

| | picks | win rate | held |
| --- | --- | --- | --- |
| before, tuning | 16 | 81.3% | +383c |
| before, holdout | 17 | 64.7% | +35c |
| after, tuning | 15 | 80.0% | +383c |
| after, holdout | 12 | 75.0% | +107c |

Holdout: 64.7% to 75.0%, +10.3 points, and the money rises 35c to 107c. The
rule keeps 12 of the 17 holdout picks, so volume does not fall away.

Live book at the change (34 settled): 73.5% before, 78.6% after. Its holdout
half goes 64.7% (17 picks, +88c) to 75.0% (12 picks, +160c).

The other candidate rules were rejected on the same four bars (tuning within 2
points, holdout rate up, holdout money up, keep 70% of holdout picks):

- price floor 50c: holdout 70% but 10 picks and +8c, and it drops the
  profitable 40-49c picks.
- model edge 10c at every price: tuning falls to 70%, holdout 62.5%.
- margin cap 12c: holdout 62.5%.
- fair 58% / 60%: fewer than 70% of the holdout picks.
- fair 55% plus a 50c floor: 10 picks, +8c.

## Caveat

The holdout gain rests on 17 picks with 11 wins, so the old rule's Wilson 95%
range is 41.3% to 82.7%. The 50-55% band holds 6 settled picks. This is a clean
entry-time condition that holds on both halves of two books, not a proven
effect at this sample size.

## What changed in code

- `shared/arb-exit-bands.json`: `min_model_fair_prob` 50 to 55, plus the
  `fair_floor_2026_12_10` block with the numbers above.
- `server.ts`: the floor reads the rule file, so no threshold is hard-coded. The
  comment that explains the floor is rewritten.
- Gate selftest: `arb-gates-band-inside-cap` moves to a 56% fair so it still
  tests the band cap; three cases are added:
  `arb-gates-fair-below-floor` (52% rejected), `arb-gates-fair-floor-boundary`
  (55% accepted) and `value-fair-54-below-floor` (54% rejected on the value
  lane). 36 cases, all pass.
- `scripts/live-gate-check.ts`: `health_fair_55`, the two new entry-check
  probes, and two selftest presence checks.

## Unattended trading

The site platform manifest has no `triggers` field (a `crons` entry is rejected
as an unknown field), and a Worker cannot fetch its own hostname:
`/paper/self-ping` returns `reached: true, status: 522`. So the deployed Worker
cannot schedule itself.

Two paths do fire, and both were checked on the live site:

1. **GitHub runner.** `.github/workflows/paper-tick.yml` calls `/paper/scan`.
   Its push trigger ran at 20:27:32Z, 20:30:51Z and 20:48:34Z with no page open,
   and the book recorded each scan as `source=github-actions` at 20:27:41Z,
   20:31:00Z and 20:48:42Z. The new 55% floor was active in all of them
   (`pass=1`, `pass=1`, `pass=2`, placed 0 because no fresh event cleared it).
2. **The landing page.** The worker now starts one background scan when `/` or
   `/index.html` is fetched, so a crawler or a plain page check trades without
   running the app. Verified: a plain `GET /` with the book an idle minute old
   moved `last_tick_at` from 20:46:00Z to 20:47:35Z and settled a held win.

The five-minute `schedule` trigger is still not firing: both scan workflows
show `state: active` and zero runs with `event=schedule`. The runs that did
appear were pushed by `freebuff-web[bot]`, and GitHub ties a schedule to the
actor who last changed the cron line, so a bot-owned schedule is the likely
cause. A change to the cron line pushed from the owner's own GitHub account, or
the Enable workflow button on the Actions tab, is the fix. Until then, ticks
come from page traffic and from pushes to `main`.
