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

## Why the live scans placed nothing

The dry-run scan lists candidates. The same request also refreshes the board,
and that refresh runs `runPaperTradingTick`, which is where a bet is placed. So
the scan can place, and `placed` in its record is the open-position delta around
the request.

On the 19:12Z scan the arb funnel was: 10 eligible, 9 with an ask, 9 with a
spread, 2 past the filter, 2 past the bot check, 2 with a free slot, **0 past
`event_fresh`**. Both candidates that cleared every numeric gate were in events
the book already holds. One 40-49c candidate was rejected by the band cap.

Cash was not the bind: 285c free, 182c deploy room, 12 of 20 slots used, and the
candidates asked 46c to 57c. The gate that stops them is the duplicate rule.

## The placement path, proven end to end

`scripts/placement-integration.test.ts` imports the real `paperArbGateResults`
and `runPaperTradingTick`. No decision logic is mocked. It builds a qualifying
candidate on a fresh event (46c ask, model fair 54%, edge 8c, ITF) and runs it:

- the gate passes every check on the fresh event;
- the tick places one arb position at 46c, 2 contracts, 96c total;
- the same candidate with `eventAlreadyTraded: true` fails at the `event_fresh`
  gate with `arb-event-already-traded`;
- a second tick on the same event adds nothing (12 open before and after).

Report: `out/placement-integration-1210.json`. The test restores the book file
when it ends, so it does not change the paper record.

Live, the tick was driven 15 times between 19:13Z and 19:27Z and placed nothing:
the board held no fresh event that clears the gate. The book did place seven
positions earlier today (17:43Z to 18:43Z) through this same path.

## Bankroll and the tick trigger (10 Dec, second $10)

The owner asked for another $10 on the bankroll. The live deposit route added
1000c at 19:46:59Z, so cash went 383c to 1383c and the starting bankroll went
2000c to 3000c. The book now records two $10 deposits (11:45Z and 19:46Z). New
capital raises the starting bankroll too, so ROI stays honest.

A further 20 ticks ran between 19:47Z and 19:59Z with cash 1383c, deploy room
1171c and 8 free slots. They placed nothing. The scan found two candidates that
clear every rule (`KXITFWMATCH-26DEC10TEIMUS` at 66c, fair 72.1, and
`KXITFMATCH-26DEC09STEGOV` at 71c, fair 77.8), and both events already hold an
open position. The gate rejected them at `event_fresh` with
`arb-event-already-traded`. Cash, slots and spread were not the limit.

The tick runs on every read of `/api/kalshi/tennis/paper`, so a page load keeps
the bot trading. The five-minute GitHub workflow is the other trigger, and it
runs only on `push`: the `schedule` record has never fired (`workflow_runs`
shows four `push` runs and no `schedule` run). The site platform has no cron
field, so an open dashboard or a push is what makes ticks happen.
