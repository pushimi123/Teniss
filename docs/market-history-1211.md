# Per-market quote history, 11 Dec

The win-rate pass had no pre-entry price data. Each scan kept only the latest
quote, so price drift, spread change, depth change and time-to-close could not
be tested. This change makes every scan append a row for every priced market.

## What is stored

One row per market per scan, in a D1 table `market_history` on the live site and
in `data/market_history.jsonl` on a local run:

| field | meaning |
| --- | --- |
| ts | scan time, milliseconds |
| market_ticker, event_ticker, series_ticker, tour_group | who the market is |
| bid, ask, last | cents at the scan |
| spread | ask - bid, cents |
| bid_depth, ask_depth | contracts on each side |
| volume, open_interest | market totals at the scan |
| close_time | close time the market showed at the scan |
| expected_expiration_time | scheduled match end shown at the scan |
| status | market status at the scan |

The primary key is `(ts, market_ticker)`, so a retried scan cannot make a
duplicate. A scan can write at most 400 rows. A market is written when its
quote, volume or status changed, or when 4.5 minutes passed since its last row,
so the series stays regular without one row per page load.

The write path is optional and wrapped. If D1 is missing or a field is null,
the scan still completes. Local runs fall back to the JSONL file.

Read it at `GET /api/kalshi/tennis/market-history?limit=50`. It returns the
source, row count, distinct markets, first and last timestamp, and the newest
rows.

## Local proof

- One scan wrote 231 rows for 231 markets.
- A second scan one minute later added 49 rows; 231 markets stayed the same.
  The 49 are markets whose quote changed.
- The local gate self-test still passes 57 of 57.

## Backfill for old fills

Closed paper fills have no entry-time close value, so I matched their market
tickers to the settled-market file: 229 of 276 closed fills matched. The two
time fields disagree, and only one is usable:

- The final `close_time` is the real match end. It is known only after the
  match, so using it as "time to close" at entry leaks the result. On that
  leaked field, entries under 30 minutes before the end show 1-10 (9.1%) on 11
  test fills. This is not a pre-entry signal and I did not use it.
- `expected_expiration_time` is known before entry, but it is a schedule, not a
  fact. One match showed 01:00 and actually ended 19:05, over 18 hours late.

Tested with the pre-known field, time-split 160 fit / 69 test:

| rule | all fills | test fills | test win% |
| --- | --- | --- | --- |
| all closed fills (baseline) | 229, 48.5% | 69 | 55.1% |
| 0-60 min to scheduled end | 53, 50.9% | 21 | 71.4% |
| at least 60 min to scheduled end | 138, 48.6% | 34 | 44.1% |
| at least 120 min | 87, 50.6% | 17 | 47.1% |
| 60-240 min | 94, 47.9% | 27 | 48.1% |
| price 40¢+ and at least 60 min | 36, 50.0% | 24 | 50.0% |
| price 40-85¢, fair 55%+, at least 60 min | 30, 50.0% | 21 | 47.6% |

No rule beats the 81.1% accepted-book baseline, and the sign flips with the
time field. A backfilled time rule is not safe to ship.

## When the new signal is testable

- About 231 markets per scan, one scan every five minutes: up to about 66,000
  rows a day, less after the 4.5-minute cadence and the changed-quote rule.
- The book accepts about 12 fills a day. A fill is eligible when it has at
  least one snapshot taken 15 or more minutes before entry.
- So the first 30 eligible fills with pre-entry history should exist around
  14 Dec. Before then, a test would be on noise.

The exact clock is `market_history` rows whose `market_ticker` also appears in
a closed paper fill with `opened_at` after the market's first snapshot. Query
that count from the live history endpoint and the archive.

## Signal tables, one command

```
python3 scripts/market-history-signals.py data/market_history.jsonl data/paper_portfolio.json
```

It joins each closed fill to the newest snapshot at least 15 minutes before
entry and prints four tables: price drift, spread change, bought-side depth
change and time to the expected expiry. Every table shows the fit and test
halves of the fills in entry order (70/30), for all fills and for the accepted
book. It writes `out/market-history-signals-<day>.json` and says when no fill is
eligible yet.

The script reads JSONL, a JSON array, or a saved response from
`/api/kalshi/tennis/market-history`. The live route returns only the newest 200
rows, about one scan. For the full join, give the script the complete history:
the JSONL file of a local run, or a D1 export saved as JSONL.
