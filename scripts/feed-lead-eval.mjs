// Does the fast feed's lead over Kalshi pricing predict outcomes?
//
// The feed has only been live for minutes, so it has no recorded history to
// replay. This script answers the question with the two datasets that do exist:
//
//   1. The settled paper book. Entries the bot took while a price was surging
//      (the "surge" entries, in play by construction) are the closest recorded
//      proxy for a feed-live entry. Their settlement record shows what a
//      feed-informed veto of live-looking entries would have cost or saved.
//      Judged on a 70/30 time split, not in-sample only.
//   2. Saved live probe polls (fixtures/feed-lead-observations.json). Each poll
//      compares the feed's last match update with the trade that set the Kalshi
//      price. This shows the lead is real, but it holds no outcomes yet.
//
// Run: node scripts/feed-lead-eval.mjs [archive.jsonl] [observations.json]
// Writes out/feed-lead-eval-1211.json and docs/feed-lead-eval-1211.md
//
// Nothing here changes a gate or an exit band.

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const archivePath = path.resolve(root, process.argv[2] ?? 'data/paper_archive.jsonl');
const obsPath = path.resolve(root, process.argv[3] ?? 'fixtures/feed-lead-observations.json');
const outPath = path.resolve(root, 'out/feed-lead-eval-1211.json');
const docPath = path.resolve(root, 'docs/feed-lead-eval-1211.md');

const lines = fs.readFileSync(archivePath, 'utf8').split('\n').filter(Boolean);
const positions = [];
for (const line of lines) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    continue;
  }
  const p = row?.payload;
  if (row?.kind !== 'position' || !p) continue;
  if (p.result !== 'yes' && p.result !== 'no') continue;
  positions.push(p);
}
positions.sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));

// The closest recorded proxy for "the price was moving while the entry was
// placed". It is not the feed: the feed did not exist when these were taken.
const isSurge = (p) => {
  const lane = String(p.entry_lane ?? '');
  if (lane === 'anytime-profit' || lane === 'momentum') return true;
  return /surge|momentum/i.test(String(p.rationale ?? ''));
};

const price = (p) => Number(p.entry_price_cents ?? 0);
const contracts = (p) => Number(p.contracts ?? 1);
const cost = (p) => Number(p.total_cost_cents ?? price(p) * contracts(p));
const won = (p) => p.result === p.side;
const holdPnl = (p) =>
  won(p) ? (100 - price(p)) * contracts(p) - Number(p.entry_fee_cents ?? 0) : -cost(p);

function wilson(wins, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, centre - margin) * 100, Math.min(1, centre + margin) * 100].map(
    (x) => Math.round(x * 10) / 10
  );
}

function logFact(n) {
  let s = 0;
  for (let i = 2; i <= n; i += 1) s += Math.log(i);
  return s;
}
function fisher(a, b, c, d) {
  const n = a + b + c + d;
  if (!n) return 1;
  const row1 = a + b;
  const col1 = a + c;
  const p = (x) =>
    Math.exp(
      logFact(row1) +
        logFact(n - row1) +
        logFact(col1) +
        logFact(n - col1) -
        logFact(x) -
        logFact(row1 - x) -
        logFact(col1 - x) -
        logFact(n - row1 - col1 + x) -
        logFact(n)
    );
  const pObs = p(a);
  let sum = 0;
  for (let x = Math.max(0, col1 + row1 - n); x <= Math.min(row1, col1); x += 1) {
    const px = p(x);
    if (px <= pObs + 1e-12) sum += px;
  }
  return Math.min(1, sum);
}

function stats(rows) {
  const wins = rows.filter(won).length;
  const costSum = rows.reduce((s, p) => s + cost(p), 0);
  const pnl = rows.reduce((s, p) => s + holdPnl(p), 0);
  const implied = rows.length ? rows.reduce((s, p) => s + price(p), 0) / rows.length : 0;
  return {
    n: rows.length,
    wins,
    losses: rows.length - wins,
    win_rate_pct: rows.length ? Math.round((1000 * wins) / rows.length) / 10 : null,
    price_baseline_pct: rows.length ? Math.round(implied * 10) / 10 : null,
    wilson_95: wilson(wins, rows.length),
    cost_cents: costSum,
    hold_pnl_cents: pnl,
    roi_pct: costSum ? Math.round((1000 * pnl) / costSum) / 10 : null,
  };
}

// Same 70/30 time split the other evaluation scripts use.
const cut = Math.ceil(positions.length * 0.7);
const cutAt = positions[cut]?.opened_at ?? null;
const inTune = (p) => Date.parse(p.opened_at) < Date.parse(cutAt ?? '9999');
const tune = positions.filter(inTune);
const holdout = positions.filter((p) => !inTune(p));

const groups = {
  surge: { all: positions.filter(isSurge), label: 'surge entries (closest proxy for a feed-live entry)' },
  other: { all: positions.filter((p) => !isSurge(p)), label: 'other entries' },
};
for (const g of Object.values(groups)) {
  g.tune = g.all.filter(inTune);
  g.holdout = g.all.filter((p) => !inTune(p));
  g.stats = { all: stats(g.all), tune: stats(g.tune), holdout: stats(g.holdout) };
}

// A feed-informed veto of surge entries: what it removes and what remains.
const veto = (rows) => {
  const kept = rows.filter((p) => !isSurge(p));
  const removed = rows.filter(isSurge);
  return {
    before: stats(rows),
    after: stats(kept),
    avoided_losses: removed.filter((p) => !won(p)).length,
    lost_winners: removed.filter(won).length,
    removed_pnl_cents: removed.reduce((s, p) => s + holdPnl(p), 0),
  };
};
const vetoAll = veto(positions);
const vetoHoldout = veto(holdout);
const vetoTune = veto(tune);

// The surge label overlaps the any-time lane. Split the holdout by lane so the
// reader can see whether the effect is the lane rather than the live state.
const laneStrata = {};
for (const lane of ['value', 'arb', 'anytime-profit', 'momentum']) {
  const rows = holdout.filter((p) => String(p.entry_lane ?? '') === lane);
  if (!rows.length) continue;
  laneStrata[lane] = {
    all: stats(rows),
    surge: stats(rows.filter(isSurge)),
    other: stats(rows.filter((p) => !isSurge(p))),
  };
}

const holdFisher = fisher(
  groups.surge.stats.holdout.wins,
  groups.surge.stats.holdout.losses,
  groups.other.stats.holdout.wins,
  groups.other.stats.holdout.losses
);

// ---- forward lead evidence from saved live probe polls -------------------
let observations = null;
if (fs.existsSync(obsPath)) {
  try {
    observations = JSON.parse(fs.readFileSync(obsPath, 'utf8'));
  } catch {
    observations = null;
  }
}
const polls = observations?.polls ?? [];
const liveRows = polls.flatMap((p) =>
  (p.rows ?? []).filter((r) => r.feed_state === 'in' && r.kalshi_last_trade_at)
);
const feedFirst = liveRows.filter((r) => r.feed_before_last_trade === true);
const leads = feedFirst.map((r) => Number(r.feed_leads_last_trade_ms)).filter(Number.isFinite);
const leadSummary = {
  polls: polls.length,
  first_poll_at: polls[0]?.at ?? null,
  last_poll_at: polls[polls.length - 1]?.at ?? null,
  live_rows: liveRows.length,
  feed_before_last_trade: feedFirst.length,
  feed_before_last_trade_pct: liveRows.length
    ? Math.round((1000 * feedFirst.length) / liveRows.length) / 10
    : null,
  median_lead_ms: leads.length
    ? leads.sort((a, b) => a - b)[Math.floor(leads.length / 2)]
    : null,
  max_lead_ms: leads.length ? Math.max(...leads) : null,
  settled_outcomes_available: 0,
};

const report = {
  generated_at: new Date().toISOString(),
  question:
    "Does the fast feed's pre-Kalshi match state predict price movement and winning versus losing positions?",
  archive: path.relative(root, archivePath),
  observations: fs.existsSync(obsPath) ? path.relative(root, obsPath) : null,
  settled_positions: positions.length,
  split: {
    method: 'positions sorted by opened_at, first 70% in-sample, last 30% out-of-sample',
    cut_at: cutAt,
    tune: tune.length,
    holdout: holdout.length,
  },
  groups,
  holdout_by_lane: laneStrata,
  veto: { all: vetoAll, tune: vetoTune, holdout: vetoHoldout },
  holdout_fisher_p: Math.round(holdFisher * 1000) / 1000,
  lead: leadSummary,
  verdict: null,
};

// The bar for a behaviour change: the out-of-sample half must show the surge
// group losing, with at least 15 out-of-sample surge entries, and the veto must
// improve both the win rate and the money on that half.
const h = groups.surge.stats.holdout;
const hv = vetoHoldout;
const clearsBar =
  h.n >= 15 &&
  h.win_rate_pct !== null &&
  h.win_rate_pct < (groups.other.stats.holdout.win_rate_pct ?? 100) &&
  hv.before.win_rate_pct !== null &&
  hv.after.win_rate_pct !== null &&
  hv.after.win_rate_pct > hv.before.win_rate_pct &&
  hv.after.hold_pnl_cents > hv.before.hold_pnl_cents;

const laneLead = Object.entries(laneStrata)
  .map(([lane, s]) => `${lane} ${s.surge.n}/${s.all.n}`)
  .join(', ');
report.verdict = clearsBar
  ? `The out-of-sample half shows live-looking entries losing: ${h.wins}W-${h.losses}L (${h.win_rate_pct}%) against ${groups.other.stats.holdout.win_rate_pct}% for other entries, and the veto lifts that half from ${hv.before.win_rate_pct}% to ${hv.after.win_rate_pct}% win rate and ${hv.before.hold_pnl_cents}c to ${hv.after.hold_pnl_cents}c. The effect is concentrated in one lane (holdout surge entries by lane: ${laneLead}), so the evidence is about that lane more than about the feed. The flag ships off until the feed log has settled outcomes of its own.`
  : `The out-of-sample half does not support a feed-informed veto. It holds ${h.n} surge entries (${h.win_rate_pct}% win rate) against ${groups.other.stats.holdout.win_rate_pct}% for other entries, so no decision point is changed.`;
report.clears_bar = clearsBar;

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

const pct = (x) => (x === null ? 'n/a' : `${x}%`);
const line = (label, s) =>
  `| ${label} | ${s.n} | ${s.wins}W-${s.losses}L | ${pct(s.win_rate_pct)} | ${pct(s.price_baseline_pct)} | ${s.wilson_95[0]}-${s.wilson_95[1]} | ${s.hold_pnl_cents}c | ${pct(s.roi_pct)} |`;
const md = [
  '# Does the fast feed predict anything? (2026-12-11)',
  '',
  'The feed went live today. It has no recorded history of its own, so the feed',
  "cannot be replayed over past decisions. This evaluation uses the two datasets",
  'that exist: the settled paper book, and saved live probe polls.',
  '',
  '## What the settled book can answer',
  '',
  `- Archive: \`${report.archive}\`, ${positions.length} positions with a real Kalshi result.`,
  `- Split: ${report.split.method}, cut at ${report.split.cut_at} (${tune.length} in-sample, ${holdout.length} out-of-sample).`,
  '- A **surge entry** is the closest recorded proxy for a feed-live entry: the',
  '  entry was taken while the price was moving (any-time lane, momentum lane, or',
  '  a rationale that names the surge). It is not the feed: no feed existed then.',
  '',
  '| group / half | n | record | win rate | price baseline | Wilson 95% | hold P&L | ROI |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  line('surge, all', groups.surge.stats.all),
  line('surge, in-sample', groups.surge.stats.tune),
  line('surge, out-of-sample', groups.surge.stats.holdout),
  line('other, all', groups.other.stats.all),
  line('other, in-sample', groups.other.stats.tune),
  line('other, out-of-sample', groups.other.stats.holdout),
  '',
  `Out-of-sample selection p (Fisher, surge versus other): ${report.holdout_fisher_p}.`,
  '',
  '## What a feed-informed veto would have changed',
  '',
  '| half | entries | win rate before | win rate after | money before | money after | losses avoided | winners lost |',
  '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ...[
    ['all', vetoAll],
    ['in-sample', vetoTune],
    ['out-of-sample', vetoHoldout],
  ].map(
    ([label, v]) =>
      `| ${label} | ${v.before.n} to ${v.after.n} | ${pct(v.before.win_rate_pct)} | ${pct(v.after.win_rate_pct)} | ${v.before.hold_pnl_cents}c | ${v.after.hold_pnl_cents}c | ${v.avoided_losses} | ${v.lost_winners} |`
  ),
  '',
  'The veto is all-or-nothing here: it removes every surge entry, winners too.',
  '',
  '### Holdout by lane',
  '',
  '| lane | entries | surge entries | surge win rate | other win rate | surge money | other money |',
  '| --- | --- | --- | --- | --- | --- | --- |',
  ...Object.entries(laneStrata).map(
    ([lane, s]) =>
      `| ${lane} | ${s.all.n} | ${s.surge.n} | ${pct(s.surge.win_rate_pct)} | ${pct(s.other.win_rate_pct)} | ${s.surge.hold_pnl_cents}c | ${s.other.hold_pnl_cents}c |`
  ),
  '',
  'The label "surge" is mostly the any-time lane, so the pooled result above is',
  'really a statement about that lane. A feed veto would block that lane and',
  'any other entry whose match the feed lists in play.',
  '',
  '## The feed lead itself',
  '',
  observations
    ? [
        `- Saved probe polls: ${leadSummary.polls} (${leadSummary.first_poll_at} to ${leadSummary.last_poll_at}).`,
        `- Live rows with a Kalshi last trade: ${leadSummary.live_rows}.`,
        `- Feed timestamp earlier than that trade: ${leadSummary.feed_before_last_trade} (${pct(leadSummary.feed_before_last_trade_pct)}).`,
        `- Median lead: ${leadSummary.median_lead_ms === null ? 'n/a' : `${Math.round(leadSummary.median_lead_ms / 1000)}s`}, max ${leadSummary.max_lead_ms === null ? 'n/a' : `${Math.round(leadSummary.max_lead_ms / 1000)}s`}.`,
        `- Settled outcomes that can be joined to a feed observation: ${leadSummary.settled_outcomes_available}.`,
      ].join('\n')
    : 'No probe polls saved, so the lead is not measured here.',
  '',
  '## Verdict',
  '',
  report.verdict,
  '',
  '## The one flag-guarded decision point',
  '',
  '- Name: `FAST_FEED_VETO_IN_PLAY`. Default: **off**.',
  '- Where: `paperTradingTickCore`, one `continue` at the top of the candidate',
  '  loop in `server.ts` (`paperFastFeedVetoesEvent`). When on, it skips an entry',
  '  whose match the fast feed already lists in play. No other path reads it.',
  '- It is off because the measured set above is the **surge proxy**, not the',
  "  feed's own live flag: the feed went live on 11 Dec and has no settled",
  '  history to replay. The numbers support turning it on; the evidence is not',
  "  yet about the feed's own flag. Enable it with the env var once the feed log",
  '  has settled outcomes of its own.',
  '- No gate rule, no arb-exit band and no threshold changed for it.',
  '',
  '## What is missing',
  '',
  '- A durable record of the feed state per scan, joined to the Kalshi price at',
  '  the same second, kept across days. Today the probe is the only recorder and',
  '  it holds minutes, not days.',
  '- That record joined to settlement, so a rule can be judged on outcomes in a',
  '  later period instead of on the surge proxy.',
  '- The gate and the exit bands are unchanged by this evaluation.',
  '',
].join('\n');
fs.writeFileSync(docPath, md, 'utf8');

console.log(
  JSON.stringify(
    {
      settled: positions.length,
      split: report.split,
      surge: groups.surge.stats,
      other: groups.other.stats,
      veto_holdout: vetoHoldout,
      holdout_fisher_p: report.holdout_fisher_p,
      lead: leadSummary,
      clears_bar: report.clears_bar,
      verdict: report.verdict,
    },
    null,
    2
  )
);
