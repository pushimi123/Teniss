# Does the fast feed predict anything? (2026-12-11)

The feed went live today. It has no recorded history of its own, so the feed
cannot be replayed over past decisions. This evaluation uses the two datasets
that exist: the settled paper book, and saved live probe polls.

## What the settled book can answer

- Archive: `data/paper_archive.jsonl`, 272 positions with a real Kalshi result.
- Split: positions sorted by opened_at, first 70% in-sample, last 30% out-of-sample, cut at 2026-12-09T16:36:27.737Z (191 in-sample, 81 out-of-sample).
- A **surge entry** is the closest recorded proxy for a feed-live entry: the
  entry was taken while the price was moving (any-time lane, momentum lane, or
  a rationale that names the surge). It is not the feed: no feed existed then.

| group / half | n | record | win rate | price baseline | Wilson 95% | hold P&L | ROI |
| --- | --- | --- | --- | --- | --- | --- | --- |
| surge, all | 65 | 16W-49L | 24.6% | 26.2% | 15.8-36.3 | -188c | -9.5% |
| surge, in-sample | 37 | 9W-28L | 24.3% | 23.8% | 13.4-40.1 | -1c | -0.1% |
| surge, out-of-sample | 28 | 7W-21L | 25% | 29.5% | 12.7-43.4 | -187c | -17.2% |
| other, all | 207 | 75W-132L | 36.2% | 32.3% | 30-43 | 477c | 5.7% |
| other, in-sample | 154 | 43W-111L | 27.9% | 26.2% | 21.4-35.5 | -39c | -0.8% |
| other, out-of-sample | 53 | 32W-21L | 60.4% | 49.9% | 46.9-72.4 | 516c | 14.8% |

Out-of-sample selection p (Fisher, surge versus other): 0.005.

## What a feed-informed veto would have changed

| half | entries | win rate before | win rate after | money before | money after | losses avoided | winners lost |
| --- | --- | --- | --- | --- | --- | --- | --- |
| all | 272 to 207 | 33.5% | 36.2% | 289c | 477c | 49 | 16 |
| in-sample | 191 to 154 | 27.2% | 27.9% | -40c | -39c | 28 | 9 |
| out-of-sample | 81 to 53 | 48.1% | 60.4% | 329c | 516c | 21 | 7 |

The veto is all-or-nothing here: it removes every surge entry, winners too.

### Holdout by lane

| lane | entries | surge entries | surge win rate | other win rate | surge money | other money |
| --- | --- | --- | --- | --- | --- | --- |
| value | 22 | 2 | 0% | 65% | -96c | 331c |
| arb | 33 | 0 | n/a | 57.6% | 0c | 185c |
| anytime-profit | 26 | 26 | 26.9% | n/a | -91c | 0c |

The label "surge" is mostly the any-time lane, so the pooled result above is
really a statement about that lane. A feed veto would block that lane and
any other entry whose match the feed lists in play.

## The feed lead itself

- Saved probe polls: 8 (2026-12-11T10:10:08.128Z to 2026-12-11T10:13:48.973Z).
- Live rows with a Kalshi last trade: 48.
- Feed timestamp earlier than that trade: 48 (100%).
- Median lead: 2240s, max 3492s.
- Settled outcomes that can be joined to a feed observation: 0.

## Verdict

The out-of-sample half shows live-looking entries losing: 7W-21L (25%) against 60.4% for other entries, and the veto lifts that half from 48.1% to 60.4% win rate and 329c to 516c. The effect is concentrated in one lane (holdout surge entries by lane: value 2/22, arb 0/33, anytime-profit 26/26), so the evidence is about that lane more than about the feed. The flag ships off until the feed log has settled outcomes of its own.

## The one flag-guarded decision point

- Name: `FAST_FEED_VETO_IN_PLAY`. Default: **off**.
- Where: `paperTradingTickCore`, one `continue` at the top of the candidate
  loop in `server.ts` (`paperFastFeedVetoesEvent`). When on, it skips an entry
  whose match the fast feed already lists in play. No other path reads it.
- It is off because the measured set above is the **surge proxy**, not the
  feed's own live flag: the feed went live on 11 Dec and has no settled
  history to replay. The numbers support turning it on; the evidence is not
  yet about the feed's own flag. Enable it with the env var once the feed log
  has settled outcomes of its own.
- No gate rule, no arb-exit band and no threshold changed for it.

## What is missing

- A durable record of the feed state per scan, joined to the Kalshi price at
  the same second, kept across days. Today the probe is the only recorder and
  it holds minutes, not days.
- That record joined to settlement, so a rule can be judged on outcomes in a
  later period instead of on the surge proxy.
- The gate and the exit bands are unchanged by this evaluation.
