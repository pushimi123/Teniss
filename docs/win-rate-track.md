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
| 5 | 11 Dec | anytime-profit lane measured against its gate exemptions | 48.5% (n 33), -58c; the 40c+ subset wins 69.2% (n 13) | - | replaced by #6 |
| 6 | 11 Dec | anytime-profit lane now applies the shared 40c price and 55% fair floors; the ITF bid-band override is deleted | lane 75.0% (n 8), +145c, was 48.5% (n 33), -58c; the kept 55-68% band wins 71.4% and +136c | - | shipped, `dde45d1` |
| 7 | 11 Dec | value and under-20 audit; the arb lane is now ITF-only | accepted book 77.5% (n 40), +780c, against 48.0% (n 296), -224c; arb 70.0% (n 20), +317c, was 46.6% (n 73), -392c | - | shipped, this build |
| 8 | 11 Dec | model-support gate: skip every DOUBLES series on every lane, because the model ledger has no doubles row | accepted book 81.1% (n 37), +822c, against 77.5% (n 40), +780c; full book 49.1% (n 287) against 48.0% (n 296); doubles book 11.1% (n 9), -314c | test half 81.8% (n 33) against 77.8% (n 36); fit half unchanged at 75.0% (n 4) | shipped, this build |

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

## The anytime-profit lane and its gate exemptions

Run: `node scripts/paper-anytime-lane.mjs --book-url=https://court-tape-teafu1.freebuff.site/api/kalshi/tennis/paper/archive`.
Output: `out/paper-anytime-lane-2026-12-11.json`. Same book and win definition
as the 60% check: a closed fill, win means `realized_pnl_cents > 0`, PnL is the
sum of realized PnL, fees included.

The live entry path returns no pricing issues for this lane
(`paperEntryFilterIssues` returns early when `isAnytimeProfit`), so an anytime
fill skips the edge and margin rules. The lane rule itself
(`paperAnytimeLaneIssues`) now applies the shared 40c price floor and 55% fair
floor, with the reason codes `price-below-40` and `fair-below-55`. No tour has
a cheaper band: the ITF bid-band setting and its type field are deleted. The
lane keeps its own trigger: a fresh urgent surge, a bid in 40-65c, an 8c model
edge over the bid, an ask edge of 10c or less, a 4c spread and 50 contracts of
ask depth.

Lane record on the 296 unique closed fills (live archive, fills made before
the change):

| lane | fills | W-L | win% | PnL | ROI |
| --- | --- | --- | --- | --- | --- |
| anytime-profit | 33 | 16-17 | 48.5 | -58c | -3.1% |
| value | 189 | 91-98 | 48.1 | +142c | +2.1% |
| arb | 73 | 34-39 | 46.6 | -392c | -9.6% |
| momentum | 1 | 1-0 | 100 | +84c | +57.1% |

The local book (`data/paper_portfolio.json`, 276 closed) agrees: the lane is 28
fills, 12-16, 42.9%, -186c. Output:
`out/paper-anytime-lane-local-2026-12-11.json`.

What the shared gates would do to the 33 anytime fills:

| cut | fills | W-L | win% | PnL | ROI |
| --- | --- | --- | --- | --- | --- |
| keep entry price 40-85c | 13 | 9-4 | 69.2 | +160c | +13.8% |
| drop by the price gate | 20 | 7-13 | 35.0 | -218c | -31.4% |
| keep model fair >=55% | 8 | 6-2 | 75.0 | +145c | +20.6% |
| drop by the fair floor | 25 | 10-15 | 40.0 | -203c | -17.6% |
| keep the full value gate | 1 | 1-0 | 100 | +9c | +13.8% |
| drop by the full value gate | 32 | 15-17 | 46.9 | -67c | -3.7% |

Drop reasons over the 33 fills: fair below 55 (25) or below 68 (32), price
outside 40-85c (20), the 10c under-50c band cap (7), the 5c/7.5c edge floor
(2). A fill can carry more than one reason.

Verdict: the exemption is not justified. The lane loses money on its own, and
both exemptions let the losing half in. The 20 fills under 40c lose
218c; the 13 fills at 40c and up make 160c at 69.2%. The 25 fills under 55%
fair lose 203c; the 8 fills at 55% or more make 145c at 75%. The current lane
rule already held non-ITF fills to 40c, so the live price exemption was only
ITF 20-39c: that slice is 8 fills, 5-3, -83c. The 10 fills under 20c are from
older settings and cannot happen under the current rule.

Caveats:

- 33 fills is a small sample. The last 10 fills won 6 of 10 for +58c, so the
  direction is not yet stable across time: in the 70/30 holdout the
  gate-dropped fills are +58c, against -125c in the tuning half.
- Price and fair move together: a cheap fill usually also has a low fair. The
  cleanest single cut is the 40c price floor; the 55% fair floor adds little
  inside the 40c+ band (5 fills, 3-2, +15c).
- The lane uses capped exits, so this is the recorded PnL, not a
  hold-to-settlement number.

### Change, 11 Dec: the shared floors inside the lane rule

`paperAnytimeLaneIssues` now rejects a fill below 40c or below 55% fair. The
ITF bid-band setting and its type field are deleted, so no lane setting can let
a fill past the floors. The gate self-test covers both boundaries, both
rejection reasons, and the blocked ITF 20-39c slice.

The lane does not take the value lane's 68% confidence gate. The 68% check was
built and measured first: it cut the lane to 1 fill at +9c, because the 7 fills
it removed from the 55-68% band won 71.4% and made +136c. The value lane keeps
its 68% floor; this lane keeps its profitable band. The rule shipped is the one
the book supports.

Re-run of `scripts/paper-anytime-lane.mjs` on the live archive:

| run | fills | W-L | win% | PnL | ROI |
| --- | --- | --- | --- | --- | --- |
| before | 33 | 16-17 | 48.5 | -58c | -3.1% |
| after, price >=40c and fair >=55% | 8 | 6-2 | 75.0 | +145c | +20.6% |
| dropped by the floors | 25 | 10-15 | 40.0 | -203c | -17.6% |

Dropped by each gate (disjoint cohorts):

| gate | fills | W-L | win% | PnL |
| --- | --- | --- | --- | --- |
| entry price below 40c | 20 | 7-13 | 35.0 | -218c |
| model fair below 55% | 5 | 3-2 | 60.0 | +15c |

For reference, the 55-68% band the lane keeps is 7 fills, 5-2, 71.4%, +136c.

The floors lift the lane by 26.5 points and turn -58c into +145c. The 25
dropped fills lose 203c, so the gain is the removed losses, not just a smaller
sample.

The sample is 33 fills, and only 8 fills remain after the floors. The 10 fills
under 20c (2-8, -101c) are stale settings that the current rule cannot produce;
they are excluded from the size of the change. The 23 fills the current
settings could produce won 60.9% and made 43c before the floors. Eight fills is
still small, so treat the 75.0% as a direction, not a settled rate.

The raw value row is unchanged from the pre-change table: 189 fills, 48.1%,
+142c. The arb rule gains the ITF-only gate in the next section. The script
reads the lane label on each closed fill, so a change inside one lane cannot
move the others.

The local book moves the same way (`out/paper-anytime-lane-local-2026-12-11.json`):
28 fills, 42.9%, -186c before; 6 fills, 66.7%, +49c after; 22 dropped at 36.4%
and -235c. Its 55-68% band is 5 fills, 3-2, 60.0%, +40c.

## Value lane and the under-20 cohort, 11 Dec

Run: `node scripts/paper-gate-cohorts.mjs --book-url=https://court-tape-teafu1.freebuff.site/api/kalshi/tennis/paper/archive`.
Output: `out/paper-gate-cohorts-2026-12-11.json`. Same closed-book population,
lane labels and win definition as the anytime script.

The full closed book is 296 fills, 142W-154L, 48.0%, -224c. That is the
48.5%-era baseline. Past fills cannot change, so every rule below is scored on
the cohort it accepts.

### Value lane

The lane record is 189 fills, 91-98, 48.1%, +142c. The live rule (40c price,
55% fair, 68% confidence, edge cap and floors) keeps 11 of them: 10-1, 90.9%,
+234c, +21.7% ROI. It drops 178 fills at 81-97, 45.5%, -92c. Most of the 189
predate the current gate, so the lane record is not the live rule.

Candidate gates, applied on top of the 11 kept fills:

| candidate | kept | dropped | decision |
| --- | --- | --- | --- |
| price >=45c, >=50c or >=55c | 11, 90.9%, +234c | 0 | no effect: all 11 already clear 55c; no gate |
| fair >=70% | 10, 90.0%, +197c | 1, 100%, +37c | removes a winner; reject |
| fair >=75% | 8, 87.5%, +185c | 3, 100%, +49c | removes 3 winners; reject |
| edge <=10c | 10, 90.0%, +230c | 1, 100%, +4c | removes a winner; reject |
| non-ITF only | 0 | 11, +234c | would close the lane; reject |
| hold under 6h | 10, 90.0%, +226c | 1, 100%, +8c | hold time is known only after the close; not usable at entry |

On the raw lane the 40-49c band loses 99c and the 50c+ band makes 424c, but
the 68% floor already drops every 45-49c fill (0 of 12 pass it). A 50c value
floor therefore adds no profit on top of the confidence floor, so it is
rejected as cosmetic.

### Under-20c cohort

80 fills, 29-51, 36.3%, -92c. By lane: value 56 fills (22-34, 39.3%, +77c),
arb 14 (5-9, 35.7%, -68c), anytime-profit 10 (2-8, 20.0%, -101c).

Every one of the 80 is under the shared 40c entry floor, so the live rules
cannot produce them. A separate under-20c ban would be redundant. A ban scoped
to the value lane would remove +77c of profit, so it is not adopted. The
anytime-profit 10 is the stale slice already excluded in the section above.

### New gate: the arb lane is ITF-only

All 9 non-ITF arb fills lost money: 1-8, -332c. The 4 that pass the current arb
filter are 25.0% (1-3), -196c, and the loss holds in both time halves (3 fills,
-94c in the first 70%; 1 fill, -102c in the last 30%). The ITF-only cohort is
20 fills, 14-6, 70.0%, +317c, +19.9% ROI. The gate removes one winning fill
(+4c) and three losing fills (-200c), so the profit it removes is much smaller
than the profit it saves.

- Raw arb record: 73 fills, 46.6%, -392c. ITF-only on the same raw set: 64
  fills, 51.6%, -60c.
- Rule: `paperEntryFilterIssues` returns `arb-non-itf-only` for an arb fill on
  any tour other than ITF. The self-test covers the rejection and the ITF
  accept boundary.

### Accepted book under the final rules

| lane | fills | W-L | win% | PnL |
| --- | --- | --- | --- | --- |
| value | 11 | 10-1 | 90.9 | +234c |
| anytime-profit | 8 | 6-2 | 75.0 | +145c |
| arb (ITF only) | 20 | 14-6 | 70.0 | +317c |
| momentum | 1 | 1-0 | 100 | +84c |
| total | 40 | 31-9 | 77.5 | +780c |

The accepted book wins 77.5% against 48.0% on all 296 closed fills, a gain of
29.5 points, and makes +780c against -224c. The accepted set is 40 of 296
fills, 13.5%, so the rate describes the final gate, not every fill. The samples
are small: value 11, arb 20, anytime 8, and only 4 non-ITF arb fills. Treat the
rate as a direction until more fills close under these rules.

## Pick calibration against the favourite, 11 Dec

The model's 65.9% ledger win rate is not below the market favourite in the band
the bot buys. Below 40¢ the model went 1-11 on one 7 Dec batch; those rows are
the whole gap. At 40-85¢ the model wins 65.1% (54-29) and the favourite wins
61.4% (51-32); on the time-split test half they are the same 21-10. No rule with
30 or more test fills beat the 81.1% accepted book, so the entry rules did not
change. Full tables: `docs/ledger-pick-calibration-1211.md`.

## Volume audit, 11 Dec

Few bets is the gate working, not a bug. The ledger test in
`docs/volume-audit-1211.md` buys the model's pick at the market price: the
picks win 65.9% and lose 11.31 net units over 129 rows, with no fee. At 80-100¢
they win 87.5% and still lose 1.42 units. A win rate without an edge is already
in the price. Relaxing one gate at a time adds at most 6 fills; every option
either loses money or sits inside noise, so no entry rule changed.

## Model-support gate and the loss audit, 11 Dec

Run: `node scripts/paper-model-support.mjs --book-file=out/paper-archive-live-1211c.json`.
Output: `out/paper-model-support-2026-12-11.json`. Camera-ready rule block in
`shared/arb-exit-bands.json` under `market_support_2026_12_11`.

The accepted book has **9 losses, not 17**: 31-9 over 40 fills. The 17-loss
figure in the mission brief does not match the book.

### Where the full book loses

296 closed fills, 142-154, 48.0%, -224c. The loss clusters are entry-time
conditions, and the live gates already reject most of them:

| slice | fills | W-L | win% | PnL | live gate today |
| --- | --- | --- | --- | --- | --- |
| price under 40c | 206 | 75-131 | 36.4 | -796c | rejected by the shared 40c floor |
| ask depth under 10 | 87 | 40-47 | 46.0 | -498c | mostly under the floor or thin |
| taker execution | 73 | 34-39 | 46.6 | -392c | legacy path; new fills use maker |
| Challenger | 52 | 20-32 | 38.5 | -233c | arb lane is ITF-only; value has no non-ITF fills |
| DOUBLES series | 9 | 1-8 | 11.1 | -314c | **open until this change** |

A filter cannot rewrite closed fills, so the full-book rate stays 48.0%. What a
gate can do is stop the markets that keep losing. The full book's one
unfiltered cluster is doubles.

### The accepted book's 9 losses

| lane | fills | losses | loss detail |
| --- | --- | --- | --- |
| arb | 20 | 6 | prices 53-67, fair 68.2-79.6, edge 7.8-15.2; 2 doubles |
| anytime-profit | 8 | 2 | 47c/61.1% and 55c/63.5% |
| value | 11 | 1 | 71c/77.0%, settled loss |

No pair of entry-time features separates these 9 from the 31 wins. The same
price, fair, edge, tour and spread shapes appear on both sides. For example,
64c/72.3%/8.3c lost while 59c/68.2%/9.2c and 65c/74.4%/9.4c won; 71c/77.0%/5.0c
lost while 71c/77.2%/5.2c won. The only repeated loss pattern is DOUBLES: 3
accepted fills, 1-2, -42c, and 2 of the 3 losses were wide, thin books bought
at the ask (a 37c mid against a 60c ask, and a 68c mid against a 53c ask).

### The rule

A market whose series has no model prediction row is not a model pick. The
prediction ledger has 302 rows and no row for `KXITFDOUBLES`, `KXITFWDOUBLES`
or `KXATPCHALLENGERDOUBLES`; every singles series has rows. The gate is
`paperMarketSupportIssue`, called by the value, arb and any-time lanes and by
the entry check. It returns `doubles-no-model-row`.

### Evidence, before and after

| book | before | after | change |
| --- | --- | --- | --- |
| accepted | 40, 31-9, 77.5%, +780c | 37, 30-7, 81.1%, +822c | +3.6 pts, +42c, 3 fewer fills |
| full closed | 296, 48.0%, -224c | 287, 49.1%, +90c | +1.1 pts, +314c |
| doubles cohort | 9, 1-8, 11.1%, -314c | removed | - |
| test half (after 12-09T12:45) | 36, 28-8, 77.8%, +791c | 33, 27-6, 81.8%, +833c | +4.0 pts |
| fit half (before the cut) | 4, 3-1, 75.0% | 4, 3-1, 75.0% | unchanged |

The gate removes 3 accepted fills: 1 win (+50c) and 2 losses (-92c). The
removed profit is smaller than the removed loss. Wilson 95% on the new accepted
rate is 65.8% to 90.5%, against 62.5% to 87.7% on the old rate.

### Honest limits

- All 9 doubles fills fall after the chronological cut, so the fit half cannot
  validate the rule. The rule comes from model coverage and from the doubles
  book's 1-8 record; it is not fitted on the paper sample it is scored on.
- +3.6 points on 37 fills is inside the Wilson range of the old rule. It is a
  direction, not a proven large effect. The 10 Dec holdout reverted
  `no_doubles` when the sample was one fill; this is the retest with nine.
- No gate lifts the accepted book above about 82% while keeping 35 or more
  fills. The remaining 7 singles losses have no common entry-time signature, so
  a materially higher rate needs a new information source (withdrawal or
  retirement news, an in-play score at entry, or a doubles-specific model),
  not another threshold.

### Rejected candidates

| candidate | effect on the accepted book | decision |
| --- | --- | --- |
| edge cap 15c (from 20c) | drops 1 fill, 1-0, +44c; 36, 29-7, 80.6%, +778c | reject: lowers the rate and removes profit |
| fair floor 60% | drops 3 fills, 3-0, +61c | reject: removes 3 winners |
| price floor 50c | drops 5 fills, 4-1, +119c; 32, 26-6, 81.3%, +703c | reject: cosmetic +0.2 pts for 5 fills and 119c of profit |
| Challenger ban | removes 3 anytime fills, 2-1, +67c | reject: removes profit |
| hold under 6h | not known at entry | reject: look-ahead |
| entry hour or day | no stable direction across halves | reject: noise |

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
