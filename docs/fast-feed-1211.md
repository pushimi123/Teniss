# The fast sports feed is live on the deployed Worker (2026-12-11)

The site now reads a tennis source that answers the deployed Worker, parses it
into the site's normal match shape, and shows it against Kalshi prices with
both timestamps. No gate or arb-exit threshold changed.

## Why the old feed was dead

ESPN returned 403 on every call from the Worker while the same call returned
200 from this VM. The probe route recorded it:

| host | Worker answer |
| --- | --- |
| `site.web.api.espn.com` scoreboard | 403 |
| `sports.core.api.espn.com` events | 403 |
| `www.tennisexplorer.com/live/` | 200 |
| `www.flashscore.com/tennis/` | 200 |
| `www.flashscore.com/x/feed/f_2_0_2_en_1` | 200 |

That is why the board had no live match state in production.

## What replaced it

`getEspnScoreboardMatches()` now reads the flashscore tennis feed
(`f_2_0_2_en_1`, one request, 30-second cache) and parses it into the existing
`EspnRecentMatch` shape: tournament, both players, sets, state (`pre` / `in` /
`post`). The ESPN calls stay only as a fallback for when they answer.

- The feed replaces the ESPN scoreboard request. It does not add one: a scan
  still reports **19 outbound fetches** (same as before).
- Name matching now accepts the feed's "Last F." form against the board's full
  names ("Kumstat J." = "Jan Kumstat"), so feeds and board events join.
- The probe route is separate from the scan, so its extra requests never
  compete with the board for the Worker's subrequest budget.

## Live proof (commit `c9c8dae`, 10:05Z)

`GET /api/kalshi/tennis/fast-feed-probe` on the deployed site returned HTTP 200:

| item | value |
| --- | --- |
| feed status | 200 |
| parsed matches | **181** |
| live matches | **8** |
| ITF matches | **140** |
| feed fetched at | 2026-12-11T10:05:44Z |
| board events joined to Kalshi prices | **62** |
| of those, live | **6** |
| live joins with a last trade | **6** |
| feed timestamp earlier than that trade | **6 of 6** |
| largest lead | 3,007,305 ms (50 min) |
| smallest lead | 266,203 ms (4.4 min) |

The six live joins, feed timestamp against the trade that set the price:

| event | feed score | feed updated | last Kalshi trade | price | lead |
| --- | --- | --- | --- | --- | --- |
| KXITFMATCH-26DEC10ALKVIL | 0-0 | 09:15:34Z | 10:05:41Z | 47c | 50 min |
| KXITFMATCH-26DEC10KUNPAL | 1-1 | 09:29:24Z | 10:05:27Z | 28c | 36 min |
| KXITFWMATCH-26DEC11VLAMIL | 0-0 | 09:32:41Z | 10:05:44Z | 10c | 33 min |
| KXITFMATCH-26DEC10ALEIUT | 1-1 | 09:37:48Z | 10:05:44Z | 7c | 28 min |
| KXITFWMATCH-26DEC11SAMMAX | 1-1 | 09:57:27Z | 10:05:44Z | 23c | 8.3 min |
| KXITFWMATCH-26DEC11KUZPER | 1-1 | 10:01:19Z | 10:05:45Z | 3c | 4.4 min |

Note on the Kalshi timestamp: `market.updated_time` is metadata time. It stays
fixed while the price trades (observed: ask 29c to 9c with the same
`updated_time`), so it cannot stand for the price time. The probe therefore
reads the last trade from `/markets/trades` and uses its `created_time`.

## Does the feed reach the board?

One live scan on the same commit:

| item | value |
| --- | --- |
| board events | 148 |
| board events joined to the feed | 70 |
| board events the feed shows live | 6 |
| ITF board events | 96 |
| ITF board events joined | **49** |
| ESPN's ITF coverage before | 0 |
| feed age when the scan read it | 14.8 s |
| outbound fetches | 19 |
| accounting identities | all four true |

The scan's `fast_feed` block carries `parsed_matches`, `live_matches`,
`itf_matches`, `feed_status`, `feed_fetched_at` and `feed_age_ms`.

## Correction: the parser read the wrong sets field (fixed 11 Dec)

The first parser read the home sets from `AG` and the away sets from `AT`. The
feed repeats the home value in `AT`, so **every match looked level** and the
model's set-lead term (`(setsA - setsB) * 0.45`) was always zero. The winner
field was also unused.

Fixed: the away sets come from `AH`, and the winner comes from `AS` (1 home,
2 away). A self-test case (`fast-feed-sets-parsed`) locks the fields.

Evidence the fix is right: of the finished feed matches that join a settled
Kalshi market, the feed's winner now agrees with Kalshi's result in **22 of 22**
cases. With the old field it agreed in 6 of 22.

The score string now carries sets only (`2-1`). The model reads per-set games
only when the score holds a game list (a space-separated pair), so a sets-only
string is not counted twice.

## Checks

- `tsc --noEmit`: 0.
- `vite build`: 0.
- Gate self-test on the deployed site: 42 of 42 pass.
- Health on the deployed site: commit `c9c8dae`.
- `/api/kalshi/tennis/espn-scoreboard` returns 181 matches, 8 live, in the site's
  normal shape.

## What is still open

- The feed drives match state only. No live-edge strategy, gate rule or exit band
  uses it yet.
- The feed has no per-point statistics (aces, break points) and no odds; the
  ESPN stats path stays unused in production because of the 403.
- Doubles names ("Jones M./Padgham E.") are parsed but the join to a two-market
  event is not tested; the live joins above are singles.
- The new live scan found one fresh gate passer,
  `KXITFWDOUBLES-26DEC11BERROUMADZAN-MADZAN` (ask 79, bid 68, fair 85.2%, edge
  6.2c, spread 11c, volume 13, ask size 1). All three placement filters block
  it. No threshold was changed for it.
