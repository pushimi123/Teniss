#!/usr/bin/env node
// Backtest of the favourite lane: buy the Ask at 75-92c, spread 3c or less,
// model fair 75% or more, edge 8c or less (stale-quote guard), hold to the
// match result. No edge or EV floor.
//
//   node scripts/favorite-lane-backtest.mjs
//
// Two samples:
//   1. data/paper_portfolio.json: real closed fills. A taker fill has a real
//      Ask; a maker fill's Ask is the mid plus the other half of the spread.
//   2. data/prediction_ledger.json: the first graded pick per event, with the
//      model fair, the recorded mid and the real winner. The Ask is the mid
//      plus half the measured tour spread, rounded up.
//
// Fee: ceil(0.07 * contracts * p * (1-p) * 100) cents. Win pays 100c per
// contract, loss pays 0. P&L is at the real contract size.
// Output: out/favorite-lane-<day>.json.

import fs from 'node:fs';

const day = new Date().toISOString().slice(0, 10);
const OUT = `out/favorite-lane-${day}.json`;

const r1 = (x) => Math.round(x * 10) / 10;

function takerFeeCents(contracts, priceCents) {
  if (contracts <= 0 || priceCents <= 0 || priceCents >= 100) return 0;
  const p = Math.max(0.01, Math.min(0.99, priceCents / 100));
  return Math.ceil(0.07 * contracts * p * (1 - p) * 100);
}

function wilson(wins, n) {
  if (!n) return null;
  const p = wins / n;
  const z = 1.96;
  const d = 1 + (z * z) / n;
  const c = p + (z * z) / (2 * n);
  const s = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [r1((100 * (c - s)) / d), r1((100 * (c + s)) / d)];
}

function stats(rows, label) {
  const n = rows.length;
  if (!n) {
    return {
      label, n: 0, wins: 0, losses: 0, win_rate_pct: null, wilson_95: null,
      pnl_cents: 0, roi_pct: null, avg_ask_cents: null, break_even_pct: null,
      avg_fair_pct: null, avg_edge_cents: null,
    };
  }
  const wins = rows.filter((x) => x.won).length;
  const pnl = rows.reduce((t, x) => t + x.pnl, 0);
  const cost = rows.reduce((t, x) => t + x.cost, 0);
  return {
    label, n, wins, losses: n - wins,
    win_rate_pct: r1((100 * wins) / n),
    wilson_95: wilson(wins, n),
    pnl_cents: Math.round(pnl),
    roi_pct: cost ? r1((100 * pnl) / cost) : null,
    avg_ask_cents: r1(rows.reduce((t, x) => t + x.ask, 0) / n),
    break_even_pct: r1(rows.reduce((t, x) => t + x.cost / x.contracts, 0) / n),
    avg_fair_pct: r1(rows.reduce((t, x) => t + x.fair, 0) / n),
    avg_edge_cents: r1(rows.reduce((t, x) => t + x.edge, 0) / n),
  };
}

const line = (r) =>
  `${String(r.label).padEnd(40)} n=${String(r.n).padStart(3)} ` +
  `${String(r.wins).padStart(3)}W-${String(r.losses).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  pnl ${String(r.pnl_cents).padStart(6)}c  ` +
  `roi ${String(r.roi_pct).padStart(6)}%  ask ${String(r.avg_ask_cents).padStart(5)}c  ` +
  `break-even ${String(r.break_even_pct).padStart(5)}%  CI ${JSON.stringify(r.wilson_95)}`;

// The lane rule, in one place. The server reads the same numbers from
// PAPER_RULES: 75-92c, 3c spread, 75% fair, 8c edge cap.
const LANE = {
  priceLo: 75,
  priceHi: 92,
  maxSpread: 3,
  minFair: 75,
  maxEdge: 8,
};

function laneOk(row) {
  return (
    row.ask >= LANE.priceLo &&
    row.ask <= LANE.priceHi &&
    row.spread <= LANE.maxSpread &&
    row.fair >= LANE.minFair &&
    row.edge <= LANE.maxEdge
  );
}

// ---------------------------------------------------------------- sample 1
const bookRaw = JSON.parse(fs.readFileSync('data/paper_portfolio.json', 'utf8'));
const closed = bookRaw.closed_positions ?? [];

const spreadByTour = {};
{
  const byTour = new Map();
  for (const p of closed) {
    if (!(p.execution_style === 'taker' || p.order_type === 'market')) continue;
    const mid = Number(p.kalshi_mid_at_entry);
    const px = Number(p.entry_price_cents);
    if (!Number.isFinite(mid) || !Number.isFinite(px)) continue;
    const spread = (px - mid) * 2;
    if (!Number.isFinite(spread) || spread < 0) continue;
    const list = byTour.get(p.tour_group) ?? [];
    list.push(spread);
    byTour.set(p.tour_group, list);
  }
  for (const [tour, list] of byTour) {
    const s = [...list].sort((a, b) => a - b);
    spreadByTour[tour] = s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
  }
}

const book = [];
for (const p of closed) {
  if (!p.result) continue;
  const contracts = Number(p.contracts) || 1;
  const won = p.result === (p.side === 'no' ? 'no' : 'yes');
  const taker = p.execution_style === 'taker' || p.order_type === 'market';
  const entry = Number(p.entry_price_cents);
  const mid = Number(p.kalshi_mid_at_entry);
  const fair = Number(p.model_fair_prob);
  if (!Number.isFinite(entry) || !Number.isFinite(fair)) continue;
  const ask = taker
    ? entry
    : Number.isFinite(mid) ? Math.min(99, Math.ceil(2 * mid - entry)) : entry;
  const bid = taker
    ? Number.isFinite(mid) ? Math.max(1, Math.floor(2 * mid - entry)) : entry
    : entry;
  const spread = Math.max(0, ask - bid);
  const fee = takerFeeCents(contracts, ask);
  const cost = contracts * ask + fee;
  book.push({
    src: 'book',
    lane: p.entry_lane ?? 'unknown',
    tour: p.tour_group ?? 'unknown',
    contracts, fair, ask, bid, spread,
    edge: r1(fair - ask),
    won,
    cost,
    pnl: won ? contracts * 100 - cost : -cost,
  });
}

// ---------------------------------------------------------------- sample 2
const ledgerRaw = JSON.parse(fs.readFileSync('data/prediction_ledger.json', 'utf8'));
const ledger = ledgerRaw.records ?? ledgerRaw;
const byEvent = new Map();
for (const r of ledger) {
  if (!r.actual_winner || !Number.isFinite(r.predicted_prob_a) || !Number.isFinite(r.kalshi_prob_a)) continue;
  const prev = byEvent.get(r.event_ticker);
  if (!prev || Date.parse(r.created_at) < Date.parse(prev.created_at)) byEvent.set(r.event_ticker, r);
}

const ledgerRows = [];
for (const r of byEvent.values()) {
  const aFavoured = Number(r.predicted_prob_a) >= 50;
  const fair = aFavoured ? Number(r.predicted_prob_a) : 100 - Number(r.predicted_prob_a);
  const mid = aFavoured ? Number(r.kalshi_prob_a) : 100 - Number(r.kalshi_prob_a);
  const spread = spreadByTour[r.tour_group] ?? 4;
  const ask = Math.min(99, Math.ceil(mid + spread / 2));
  const bid = Math.max(1, Math.floor(mid - spread / 2));
  const won = aFavoured === (r.actual_winner === r.player_a_name);
  const contracts = 1;
  if (String(r.series_ticker).includes('DOUBLES')) continue;
  const fee = takerFeeCents(contracts, ask);
  const cost = contracts * ask + fee;
  ledgerRows.push({
    src: 'ledger',
    event_ticker: r.event_ticker,
    series: r.series_ticker ?? '',
    tour: r.tour_group ?? 'unknown',
    created_at: r.created_at,
    prematch: r.scored === true,
    contracts, fair, ask, bid, spread,
    edge: r1(fair - ask),
    won,
    cost,
    pnl: won ? contracts * 100 - cost : -cost,
  });
}

// ---------------------------------------------------------------- results
const all = [...book, ...ledgerRows];
const laneBook = book.filter(laneOk);
// The live lane refuses an in-play entry: the 36 recorded in-play favourites
// in this band lost 547c, while the pre-match 5 won 49c. The replay uses the
// same rule.
const laneLedger = ledgerRows.filter((r) => r.prematch && laneOk(r));
const laneAll = [...laneBook, ...laneLedger];

const buckets = (rows, key, edges) => {
  const out = [];
  for (let i = 0; i < edges.length - 1; i += 1) {
    out.push(stats(rows.filter((r) => key(r) >= edges[i] && key(r) < edges[i + 1]), `${edges[i]}-${edges[i + 1]}`));
  }
  return out;
};

const sortedLedger = [...laneLedger].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
const cut = Math.floor(sortedLedger.length * 0.7);

const out = {
  generated_at: new Date().toISOString(),
  lane: {
    name: 'favorite',
    rule: 'buy the Ask at 75-92c, spread 3c or less, model fair 75% or more, edge 8c or less, hold to the result',
    min_ask_edge_cents: null,
    min_expected_roi_pct: null,
    contracts_per_bet: 1,
    size: 'one contract per bet',
  },
  fee_formula: 'ceil(0.07 * contracts * p * (1-p) * 100) cents',
  limits: [
    'The ledger Ask is the recorded mid plus half the measured tour spread, not a recorded Ask.',
    'The ledger rows after the first pick are in-play re-predictions with stale model values.',
    'The book holds only markets the old gate already bought, so the sample is not random.',
    'The lane sample is 6 days of history, not a season.',
    'The 22-bet 75-100c set has no loss; one loss at 90c costs about 8 wins.',
  ],
  book_sample: {
    closed_with_result: book.length,
    lane_fills: stats(laneBook, 'book, favourite lane'),
    lane_added_over_old_gate: stats(
      laneBook.filter((r) => r.ask > 85),
      'book, favourite fills above 85c'
    ),
    by_price: buckets(laneBook, (r) => r.ask, [75, 80, 85, 90, 93]),
    by_tour: [...new Set(laneBook.map((r) => r.tour))].sort().map((t) =>
      stats(laneBook.filter((r) => r.tour === t), t)
    ),
    by_lane: [...new Set(laneBook.map((r) => r.lane))].sort().map((l) =>
      stats(laneBook.filter((r) => r.lane === l), l)
    ),
  },
  ledger_sample: {
    graded_events: ledgerRows.length,
    lane_picks: stats(laneLedger, 'ledger, favourite lane, pre-match'),
    prematch: stats(laneLedger, 'ledger, pre-match only'),
    inplay_excluded: stats(
      ledgerRows.filter((r) => !r.prematch && laneOk(r)),
      'ledger, in-play (lane refuses these)'
    ),
    by_price: buckets(laneLedger, (r) => r.ask, [75, 80, 85, 90, 93]),
    split_70_30: {
      fit: stats(sortedLedger.slice(0, cut), 'first 70%'),
      holdout: stats(sortedLedger.slice(cut), 'last 30%'),
    },
  },
  combined: {
    lane: stats(laneAll, 'both samples, favourite lane'),
    price_75_100: stats(all.filter((r) => r.ask >= 75 && r.ask < 100), 'both samples, 75-100c'),
    price_85_92: stats(all.filter((r) => r.ask >= 85 && r.ask <= 92), 'both samples, 85-92c'),
  },
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

console.log(`favourite lane: ${LANE.priceLo}-${LANE.priceHi}c, spread <=${LANE.maxSpread}c, fair >=${LANE.minFair}%, edge <=${LANE.maxEdge}c`);
console.log(`history: book ${book.length} closed fills, ledger ${ledgerRows.length} graded events\n`);
console.log(line(out.book_sample.lane_fills));
console.log(line(out.ledger_sample.lane_picks));
console.log(line(out.combined.lane));
console.log(line(out.combined.price_85_92));
console.log(line(out.combined.price_75_100));
console.log('\nby price, book');
for (const r of out.book_sample.by_price) console.log(line(r));
console.log('\nby tour, book');
for (const r of out.book_sample.by_tour) console.log(line(r));
console.log('\nledger, pre-match and in-play');
console.log(line(out.ledger_sample.prematch));
console.log(line(out.ledger_sample.inplay_excluded));
console.log('\nledger split 70/30');
console.log(line(out.ledger_sample.split_70_30.fit));
console.log(line(out.ledger_sample.split_70_30.holdout));
console.log('\nwrote', OUT);
