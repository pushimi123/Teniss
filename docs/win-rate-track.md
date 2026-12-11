# Win-rate track

Every change to the tennis bot's win rate, the evidence behind it, and what the
next lever is. The yardstick is
`node scripts/model-backtest.mjs --ledger-file=fixtures/ledger-snapshot-1211.json`
on 139 settled ledger rows that join a finished feed match, with 0 lookahead
rows. A change ships only if the holdout win-rate gain is material and stable.

| # | date | change | all joined | 70/30 holdout | status |
| --- | --- | --- | --- | --- | --- |
| 0 | 10 Dec | baseline before the confidence gate | 73.0% (n 115, 55% floor) | 69.0% (n 29) | replaced |
| 1 | 11 Dec | read away sets from `AH` and the winner from `AS`, not the home sets | feed winner now agrees with Kalshi 22 of 22 (was 6 of 22) | - | shipped, `6123f09` |
| 2 | 11 Dec | confidence gate for plain value picks, floor 55% to 60% | 80.2% (n 101) | 82.6% (n 23) | shipped, `9e6df6a` |
| 3 | 11 Dec | confidence gate floor 60% to 68% | 86.1% (n 79) | 88.2% (n 17) | shipped, this build |
| 4 | 11 Dec | 60% rule tested on the closed paper book | 66.7% (n 45) vs 47.6% (n 294); holds on both splits | - | report only, 68% floor stays |

## Why the 68% floor

The 60-67.9% band wins 59.1% over 22 picks. The 68%+ band wins 86.1% over 79.
The step holds on all four time splits (all, train, holdout 30, holdout 50,
holdout 60) and on each of the three prediction days (8 Dec, 9 Dec, 10 Dec).
Floors 67% to 76% all score 85% or more, so 68% is the first step of a plateau
and keeps the most picks. The fixed-seed bootstrap over the 139 rows gives a
mean gain of 5.77 points, 5th percentile +1.90, and the 68% floor wins on 99.3%
of resamples.

Cost: 22 of the 101 gated picks drop. The gate is `PAPER_MIN_PICK_CONFIDENCE`.
Set it to 60 to undo this step, or to 0 to turn the gate off.

The closed paper book agrees with the 68% floor: the 68–100 band wins 76.0%
against 55.0% in the 60–67.9 band, so 68 stays. The 60% rule is measured on the
book below.

## What does not show a gain

- **Pick edge (model fair minus market price on the pick):** a floor does not
  help. Picks where the model sits below the market won 81.6% (n 38); the band
  from +2 to +4 won 50% (n 8). The existing 5c ITF / 7.5c non-ITF edge rule
  stays.
- **Edge ceiling:** no gated pick has a pick edge over 4c, so a cap above 10c
  changes nothing on this set.
- **Set-lead weight and per-set game margin:** still unscoreable. The ledger
  snapshot has no held score, and the live ledger's 56 `live_score` rows are all
  level 0-0 at prediction time. Score these only after a match settles with a
  non-level score at prediction time.

## Deployed check, 11 Dec

Build `f57a881` runs at https://court-tape-teafu1.freebuff.site. The health route
reports the same commit, and 50 of 50 gate self-test cases pass, including the
flag-map and scored-row cases.

The published live number is `GET /api/kalshi/tennis/predictions/scored`. It
reads only rows whose `scored` flag is true, joins them to the same settled
events and finished feed matches as the yardstick, and keeps one row per event.
There is no timestamp fallback. The join index is the committed snapshot
`fixtures/scored-join-index-1211.json` (1888 settled events, 345 feed matches).

Response at 13:58 UTC on 11 Dec, saved in `out/displayed-numbers-f57a881.json`:

- 729 ledger rows, 648 graded, 322 `scored: true`, 5 `scored: false`, 402
  unflagged.
- 139 joined, 139 eligible, 0 post-start, 0 flag-true post-start, 0 duplicates.
- 96 wins, 43 losses, 69.1% (n=139), Brier 0.1798.

Flag-only proof on the same rows: remove every flag and the scorer returns n=0
while 139 rows still join. Set one used flag to false and n falls from 139 to
138 and the rate from 69.1% to 68.8%. A timestamp rule would not do that.

The backtest snapshot reports 139 joined, 139 eligible, 69.1% (n=139). The two
use the same joined, pre-match-scored population and definition. The only
difference is the ledger window: the deployed book versus the 721-row snapshot.

I opened the site in a browser after the redeploy and read the pages:

- Board: the fourth tile reads `Scored Live Rate 69.1% 96W–43L · n=139` and the
  sub-line reads `All graded rows 72.2% (462 right · 178 wrong)`. The gate chip
  reads `gate: confidence 44.8 below 68%` on the first live row. Every chip on
  the page ends in `below 68%`. Console is empty.
- History: the first tile reads `Scored Live Rate 69.1% 96W–43L · n=139` and the
  second reads `All Graded Rows 72.2% 462 right · 178 wrong (Kalshi 73.1%) ·
  includes post-start`.
- Paper page: the value lane reads `pick confidence ≥68%` and the gate paragraph
  says `a plain value pick must reach 68% model confidence` with the
  `60–67.9% band wins 59%` sentence. The fill tile reads `Paper Fill Win Rate &
  Profit Factor 47.6% 138W–152L`. Console is empty and the page shows the
  portfolio and rules.

## What the site displays

Every visible win-rate figure, where it is, and what it counts. The evidence
file `out/displayed-numbers-f57a881.json` holds the API responses and the text
read from the live pages.

| where | label | value | computed from |
| --- | --- | --- | --- |
| Board, fourth tile | Scored Live Rate | 69.1%, 96W–43L, n=139 | `scored_live` in `/api/kalshi/tennis/predictions`, the same rule as the scored endpoint: `scored === true`, joined to a settled event and a finished feed match, one row per event |
| Board, tile sub-line | All graded rows | 72.2%, 462 right · 178 wrong (13:58 check; this number moves as matches settle) | `summary.accuracy_pct`: every graded row, including post-start and unflagged rows |
| History, first tile | Scored Live Rate | 69.1%, 96W–43L, n=139 | the same `scored_live` block |
| History, second tile | All Graded Rows | 72.2%, 462 right · 178 wrong (Kalshi 73.1%; 13:58 check) | `summary.accuracy_pct`, all graded rows |
| History, accuracy chart | Self-Learning Accuracy Trajectory | varies | all graded rows, labelled `not the scored live rate` |
| History, calibration chart | Realized win rate | varies | all graded rows, labelled as such |
| Paper page | Paper Fill Win Rate & Profit Factor | 47.6%, 138W–152L | paper fills, not model predictions |
| Board paper card | Record | 138W–152L | paper fills, not model predictions |

The two model numbers differ because they count different rows. The scored rate
keeps only flag-true rows that join a settled event and a finished feed match:
139 rows. The all-graded rate counts every graded row, including the 5 rows
flagged false (written after the start) and the 402 unflagged rows. The 402 have
no determinable start time: they are same-day rows with no feed match, so the
flag rule cannot date them. They stay unflagged and are excluded from the scored
rate. That is why 72.2% over 640 graded rows at the 13:58 check is not the live scored
number, and why the site no longer shows it under a model-accuracy label. The
all-graded figure moves as matches settle; the scored rate held at 69.1% with
n=139 through the 60% check.

No number uses a timestamp fallback. The tile reads the same `scored_live` block
that the scored endpoint computes, so the two cannot disagree.

## The 60% rule on the closed paper book

Run: `node scripts/paper-confidence-60.mjs --book-url=https://court-tape-teafu1.freebuff.site/api/kalshi/tennis/paper/archive`.
Output: `out/paper-confidence-60-2026-12-11.json`.

The rule keeps a closed fill only when `model_fair_prob >= 60`. That is the
same confidence measure the paper gate reads (`fairProb < minPickConfidence`)
and the ledger's 60% step. `kalshi_mid_at_entry` shows the fills are value
fills: all 45 kept fills have a model fair above the market mid.

Population: the live archive holds 308 archive rows, 296 unique closed
positions, and 294 with a stored fair and mid. (The request said 285; the live
archive has 294. The extra rows are fills made after that count was taken.)
Win means the closed fill made money (`realized_pnl_cents > 0`), which is the
Paper page's count. PnL is the sum of realized PnL, fees included.

| run | fills | W–L | win% | PnL | ROI |
| --- | --- | --- | --- | --- | --- |
| before, all closed | 294 | 140–154 | 47.6 | -359c | -2.9% |
| after, fair ≥60 | 45 | 30–15 | 66.7 | +391c | +10.3% |
| dropped by the rule | 249 | 110–139 | 44.2 | -750c | -8.7% |

The rule drops 249 of 294 fills (84.7%). It lifts the win rate by 19.1 points
and turns a loss into a gain.

Bands:

| fair band | fills | W–L | win% | PnL |
| --- | --- | --- | --- | --- |
| under 55 | 224 | 95–129 | 42.4 | -835c |
| 55–59.9 | 25 | 15–10 | 60.0 | +85c |
| 60–67.9 | 20 | 11–9 | 55.0 | +116c |
| 68–100 | 25 | 19–6 | 76.0 | +275c |

Time splits, fixed before scoring:

| split | half | before | after |
| --- | --- | --- | --- |
| 70/30 | tuning (n 205) | 45.9%, -202c | 69.2%, +47c (n 13) |
| 70/30 | holdout (n 89) | 51.7%, -157c | 65.6%, +344c (n 32) |
| 50/50 | tuning (n 147) | 46.9%, -89c | 80.0%, -7c (n 5) |
| 50/50 | holdout (n 147) | 48.3%, -270c | 65.0%, +398c (n 40) |

The gain holds on both halves of both splits. The 50/50 tuning half has only 5
fills, so that row is weak evidence on its own.

On the population the current gate would accept (41 fills), the rule drops 11
fills at 54.5% and -27c, and lifts the rest from 68.3% to 73.3% (+345c to
+372c).

Verdict: the closed book agrees with the ledger that 60% beats no floor. It
does not support replacing the 68% value gate. The 68–100 band wins 76.0%,
against 55.0% in the 60–67.9 band, and the 68% floor keeps 25 fills. A move to
60% would add 20 fills at 55% and lower the win rate. The 68% value gate and
the 55% shared fair floor stay. Most of the 249 dropped fills are old fills
under 55% fair that the current gate already rejects, so the rule adds no new
protection there.

## The scored row: first pre-match prediction only

A live row was written whenever the scan first saw a match, including matches
that had already started. The yardstick then refused the whole live run: 10 of
21 joined rows were post-start, so there was no live win rate at all. Now the
first pre-match prediction is owned by one scored row. Later scans, in-play
re-predictions and the settlement job can add the result but cannot move the
prediction.

- `shared/ledger-scored-row.ts` holds the rule. The server write path and the
  replay test read it.
- A first write is `scored: true` when the feed says pre-match, `scored: false`
  when the match is live or finished, and `scored: undefined` when the feed has
  no state.
- Every later write goes through `applyScoredPredictionPatch`. It refuses the
  prediction fields and lets the result fields through.
- The pre-match refresh is gone: it moved the probability of a row that had
  already been recorded, which made the scored prediction a moving target.
- The duplicate rows older builds left in the book are marked unscored on save,
  so one event cannot score twice.
- The scorer reads only `scored === true`. There is no timestamp fallback, so a
  flag and the score cannot disagree.
- Legacy rows get their flag once from `scripts/backfill-scored-flags.mjs` and
  the committed map `fixtures/scored-flags-1211.json`. The server applies the
  map on load, only to rows with no flag, and writes once. It never changes a
  probability, winner, edge, features or `created_at`.

Proof: `npx tsx scripts/scored-row-replay.ts` runs 7 checks. A scan refresh, an
in-play re-prediction, the settlement job, a duplicate row and a legacy row all
leave the scored prediction in place (7/7 pass).

## The 139-of-139 deployed result, re-derived

The earlier 29-of-46 problem was the local runtime book, not the deployed book.
The deployed book is a different, older ledger. I re-derived its join from the
real rows:

- 729 rows, 644 graded at the re-derivation (648 at the 13:52 check; the book
  gains graded rows as matches settle), 139 joined to a settled event and a
  finished feed match.
- 0 joined rows have no start time.
- 0 joined rows were written at or after the match start, by the first feed
  match and by the earliest feed match.
- 2 joined rows have two feed matches. Both matches start after the row was
  written, so the result does not depend on which one is chosen.

So 139 of 139 is genuine for this book. The check was not silently passing
rows: every joined row has a start time and was written before it.

## Before and after, on real rows

Fixture `fixtures/ledger-live-1211-before-scored-row.json` is the live ledger
with old-code rows: 363 rows, 21 joined, 10 post-start. It is flagged by the
same derivation, so the flag-only scorer can read it.

| run | joined total | pre-match eligible | excluded | scored win% | n |
| --- | --- | --- | --- | --- | --- |
| old scorer, before the fix | 21 | 0 (run refused) | 10 post-start | refused | 0 |
| timestamp rule, same rows | 21 | 11 | 10 post-start | 63.6 | 11 |
| flag-only rule, same rows | 21 | 10 | 10 post-start + 1 duplicate | 60.0 | 10 |
| deployed book, `--ledger-url` | 139 | 139 | 0 | 69.1 | 139 |
| backtest snapshot | 139 | 139 | 0 | 69.1 | 139 |

The flag-only rule drops one more row than the timestamp rule: a duplicate row
whose first row for the same event is still pending. The first row is the scored
row, so the duplicate cannot score. The deployed book has no such duplicate.

The live scored number uses the same definition as the backtest: a flag-true row
joined to a settled event in the same 3776-market snapshot and a finished feed
match, one row per event. The only difference is the ledger window: the
backtest uses the 721-row snapshot, the live run uses the deployed book.

Flag derivation on the deployed book: 322 true (feed pre-match or written on an
earlier day than the match), 5 false (written after the feed start), and 402
unflagged. The 402 are same-day rows with no feed match, so their start time is
unknown; they are not scored. The map is applied once and is idempotent.

Two live scans under the new code added 49 rows: 25 `scored: true` (feed state
pre) and 24 `scored: false` (live). The second scan moved the prediction fields
of 0 of 342 events and left 0 events with more than one scored row.

Caveats:

- 402 deployed rows have no determinable start time. They stay unflagged and
  are not scored. A later feed archive can flag them with a new map.
- Post-start rows from old builds stay in the book and are flagged false. They
  are not deleted.
- A row created just before the start but flagged unscored (the feed already
  said live) is excluded. That is conservative and can lose a valid row.
- The flag map is a snapshot of the deployed book. Rows added after it was
  generated get their flag at creation, not from the map.
