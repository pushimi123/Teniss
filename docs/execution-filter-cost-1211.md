# What the three placement filters cost (2026-12-11)

The scan now counts, for every fresh market that clears the unchanged gate,
which of the three placement filters blocks it:

| filter | live threshold | blocker string |
| --- | --- | --- |
| spread cap | 4c (6c on the any-time lane) | `spread-N-above-C` |
| volume floor | 500 (200 when the match is live) | `low-volume` |
| book depth | ask size >= 3 and bid size >= 2 | `thin-book` |

No threshold changed. `shared/arb-exit-bands.json` did not change. The gate
still reads floor 40c, fair 55%, band cap 10c under 50c, margin 0.

The counts live in `coverage.accounting.execution_filters`, next to the
market accounting. One helper, `paperExecutionFilterHits`, produces both the
blocker strings and the counts, so a string and its count cannot disagree.
The identity `gate_passers = clear + blocked_by_any` closes on every build,
and `blocked_by_any = one + two + three` closes too.

## The asked count: fresh gate passers

Build `2010008`, 8 consecutive live builds on 2026-12-11 (5-minute window):

| item | count |
| --- | --- |
| builds | 8 |
| fresh markets judged | 2,153 (269-270 per build; the board is the same, so 269 distinct) |
| fresh gate passers | **0 in every build** |
| fresh gate passers blocked by the spread cap | **0** |
| fresh gate passers blocked by the volume floor | **0** |
| fresh gate passers blocked by the book-depth rule | **0** |

So the three filters currently cost **0 fresh bets**, because the gate lets no
fresh market through to them. The gate's own edge floor stops the board first:
53 of the 269 fresh markets fail only that one check, with edges of -2.7c to
+3.7c against a 5c ITF / 7.5c other floor.

## The gate passer the book already holds

The one gate passer on the board is not fresh, so the counters rightly leave it
out. It is `KXITFWMATCH-26DEC11SAMMAX-MAX` (ask 53, bid 52, fair 66.5%, edge
13.5c), held since 08:39Z by `paper_1796978377657_8jh41`. Its spread is 1c, its
event volume is 543,659 and its book is deep, so no filter would block it. The
only blocker is `event-already-open`.

## What each filter would cost if it were the only one left

This is context, not a change. Of the 269 fresh markets on the `G5` build:

| filter | all fresh markets hit | fresh markets one gate check away (53) |
| --- | --- | --- |
| spread cap | 90 | 23 |
| volume floor | 124 | 30 |
| book depth | 52 | 13 |
| at least one of the three | 139 | 33 |
| all three | 35 | 10 |
| clear of all three | 130 | 20 |

Among the 53 markets that fail only the gate's edge floor, exactly one filter
holds back 10 of them: the volume floor 7, the spread cap 2, the book depth 1.
The other 20 would place with no filter change if the edge floor alone were
lowered (it was not). The other 13 need two filters and 10 need all three.

## The one fresh passer seen before this build

On build `9e188df` (earlier on 2026-12-11) the scan found one fresh gate passer,
`KXITFWDOUBLES-26DEC11BERROUMADZAN-MADZAN`: ask 77, bid 67, fair 85.6-86.6%,
edge 8.6-9.6c. All three filters blocked it: `low-volume` (82), `spread-8-above-4`
(10c at the time on the bid lane), and `thin-book` (book under 3 ask / 2 bid).

## Plain answer

- Fresh gate passers that the three filters block: **0 of 0** across 8 live
  builds.
- The filters are not what stops the widened scan. The gate is: no fresh market
  cleared it in 2,153 comparisons.
- If the gate did pass, the filters are still a real wall: 33 of the 53
  one-check-away markets, and 10 of those would need only the volume floor
  (7), the spread cap (2) or the book depth (1) to fill.
