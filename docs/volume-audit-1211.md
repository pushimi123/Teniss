# Why the paper bot makes so few bets, 11 Dec

Question: can more bets be made without an edge, and would they make money?

Short answer: no. The extra bets at little or no edge win often but lose money
after the price. The paper bot already places about 12 accepted bets a day. The
quiet hours come from the gate finding no disagreement between the model and the
market, not from a bug.

Run: `python3 scripts/paper-volume-audit.py`.
Output: `out/paper-volume-audit-2026-12-11.json`.

## The funnel today

A live scan at 16:30 UTC, from `GET /api/kalshi/tennis/paper/scan`:

| step | count |
| --- | --- |
| markets on the board | 204 |
| markets that pass every entry rule | 1 |
| markets proposed for a fill | 0 |
| fills placed | 0 |

The one passer was `KXITFMATCH-26DEC09STEGOV` at 71¢, model fair 77.8%, edge
+5.8¢. It was blocked by `event-already-open`: the book already holds that
event. Scans from 16:00 to 16:30 each found 195-206 markets and 1 passer.

The blockers that appear on most rows are the edge floors: `itf-edge-below-5`
on 136 markets and `non-itf-edge-below-7.5` on 56. Most live markets are
in-play, the model price sits within a few cents of the market price, and the
gate needs a real gap.

Fill rate:

| day | closed fills |
| --- | --- |
| 8 Dec | 38 |
| 9 Dec | 186 |
| 10 Dec | 54 |
| 11 Dec | 18 |

The 9 Dec spike is the old loose build. The book also holds 6 open positions,
20 slots in total, $20.02 cash and $17.39 of deploy room. The account is not
out of cash or slots. The bot trades about 12 accepted fills a day.

## The no-edge test on the prediction ledger

The ledger has 129 graded rows with a model pick and the market price for that
pick. Buy the model's pick at the market mid, no fee, win pays 100¢ per 100¢
staked. One net unit is one stake.

| market price of the pick | rows | W-L | win% | net units |
| --- | --- | --- | --- | --- |
| 40-50¢ | 5 | 3-2 | 60.0 | +1.83 |
| 50-60¢ | 16 | 9-7 | 56.3 | +0.93 |
| 60-70¢ | 29 | 17-12 | 58.6 | -2.87 |
| 70-80¢ | 19 | 13-6 | 68.4 | -1.23 |
| 80-100¢ | 48 | 42-6 | 87.5 | -1.42 |
| all rows | 129 | 85-44 | 65.9 | -11.31 |

A high price wins often because the price already says so. At 80-100¢ the picks
win 87.5% and still lose 1.42 units: the 6 losses cost more than the 42 wins
pay at 90¢ average cost. A fee makes every row worse. A bet with no edge has a
negative expected value even when it wins most of the time.

## Relaxing one gate at a time

Every row is scored on the closed book with the shipped lanes and the doubles
gate kept. "Extra" is the set the relaxed rule adds. "Whole" is the accepted
book after the change.

| relaxation | extra fills | whole accepted book | profit change |
| --- | --- | --- | --- |
| (shipped) | - | 37, 30-7, 81.1%, +822¢ | - |
| value confidence 68% to 60% | 6, 4-2, 66.7%, +27¢ | 43, 79.1%, +849¢ | +27¢ |
| value confidence 68% to 65% | 2, 1-1, -21¢ | 39, 79.5%, +801¢ | -21¢ |
| arb fair floor 55% to 50% | 5, 2-3, -34¢ | 42, 76.2%, +788¢ | -34¢ |
| arbitrage on every tour | 2, 1-1, -98¢ | 39, 79.5%, +724¢ | -98¢ |
| trade doubles again | 3, 1-2, -42¢ | 40, 77.5%, +780¢ | -42¢ |
| anytime fair floor 55% to 50% | 3, 1-2, -21¢ | 40, 77.5%, +801¢ | -21¢ |
| band edge cap 10¢ to 12¢ under 50¢ | 2, 2-0, +100¢ | 39, 82.1%, +922¢ | +100¢ |
| price floor 40¢ to 35¢ or 30¢ | 0 | 37, 81.1%, +822¢ | 0 |
| edge floor 5¢ to 0¢ (ITF) | 0 | 37, 81.1%, +822¢ | 0 |
| edge floor 7.5¢ to 0¢ (other) | 0 | 37, 81.1%, +822¢ | 0 |
| edge cap 20¢ to 25¢ | 0 | 37, 81.1%, +822¢ | 0 |

No relaxation adds more than a handful of fills. The only one that adds a
little money and a little volume, the 68% to 60% confidence step, is 6 fills at
+27¢ and drops the accepted rate 2 points. That is noise, not a business.

The 10¢ to 12¢ band cap adds 2 winners and raises the rate, but it is fitted to
2 fills. The gate it reopens was adopted when the 40-49¢ / 10¢+ edge cohort won
4 of 9. Two new winners do not overrule that. It stays.

## What would really add bets

- A better model. Every extra fill needs a real gap between the model and the
  price. The gate is not the limit; the model's accuracy is. It scores 65.9% on
  the ledger while the market favourite scores about 74%.
- More markets. The scan already reads every tennis market Kalshi lists.
- More capital. The account has room today, so this is not the current limit.

The honest answer to "some bets do not need an edge": they can win, but they do
not pay. The book's accepted rate stays at 81.1% on 37 fills because the gate
keeps only the fills with a real model-versus-market gap.
