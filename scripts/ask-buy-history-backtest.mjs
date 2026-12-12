#!/usr/bin/env node
// Historical test of the buy-now lane: buy the model side at the Ask, pay the
// taker fee, pay the spread, hold to the match result. No price cap, no edge
// floor, no confidence floor.
//
//   node scripts/ask-buy-history-backtest.mjs
//
// Two independent samples:
//   1. Prediction ledger (data/prediction_ledger.json): every graded model
//      pick. The row holds the model probability and the Kalshi mid at the
//      prediction moment, plus the real winner. The Ask is the mid plus half
//      the measured spread, so the test pays the spread.
//   2. Closed paper book (data/paper_portfolio.json): every real closed fill
//      with its real Ask, its model fair and the real match result. This is
//      real quote data, so the Ask needs no estimate.
//
// Fee is the live formula in server.ts calcKalshiTakerFeeCents:
//   ceil(0.07 * contracts * p * (1 - p) * 100) cents.
// One contract per bet. A win pays 100c, a loss pays 0.
// Win rate a bet needs to break even: (ask + fee) / 100.
//
// Output: out/ask-buy-history-<day>.json.

import fs from 'node:fs';

const LEDGER = 'data/prediction_ledger.json';
const BOOK = 'data/paper_portfolio.json';
const day = new Date().toISOString().slice(0, 10);
const OUT = `out/ask-buy-history-${day}.json`;

const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;

function takerFeeCents(contracts, priceCents) {
  if (contracts <= 0 || priceCents <= 0 || priceCents >= 100) return 0;
  const p = Math.max(0.01, Math.min(0.99, priceCents / 100));
  return Math.ceil(0.07 * contracts * p * (1 - p) * 100);
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function stats(rows, label) {
  const n = rows.length;
  if (!n) {
    return { label, n: 0, wins: 0, losses: 0, win_rate_pct: null, break_even_pct: null, pnl_cents: 0, roi_pct: null, avg_ask_cents: null, avg_fair_pct: null, avg_net_edge_cents: null, avg_fee_cents: null };
  }
  const wins = rows.filter((r) => r.won).length;
  const pnl = rows.reduce((t, r) => t + r.pnl, 0);
  const spent = rows.reduce((t, r) => t + r.cost, 0);
  return {
    label,
    n,
    wins,
    losses: n - wins,
    win_rate_pct: round1((100 * wins) / n),
    break_even_pct: round1(rows.reduce((t, r) => t + r.break_even_pct, 0) / n),
    pnl_cents: Math.round(pnl),
    roi_pct: spent ? round1((100 * pnl) / spent) : null,
    avg_ask_cents: round1(rows.reduce((t, r) => t + r.ask, 0) / n),
    avg_fair_pct: round1(rows.reduce((t, r) => t + r.fair, 0) / n),
    avg_net_edge_cents: round2(rows.reduce((t, r) => t + r.net_edge, 0) / n),
    avg_fee_cents: round2(rows.reduce((t, r) => t + r.fee, 0) / n),
  };
}

// ---------------------------------------------------------------- sample 1
const ledgerRaw = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
const ledger = ledgerRaw.records ?? ledgerRaw;
const graded = ledger.filter(
  (r) => r.actual_winner && Number.isFinite(r.predicted_prob_a) && Number.isFinite(r.kalshi_prob_a)
);

// One pick per event: the earliest graded row. Later rows for the same event
// are re-predictions, not separate bets.
const byEvent = new Map();
for (const r of graded) {
  const prev = byEvent.get(r.event_ticker);
  if (!prev || Date.parse(r.created_at) < Date.parse(prev.created_at)) byEvent.set(r.event_ticker, r);
}

// The book records the real Ask and mid on every fill. Their gap gives the
// spread that this test must pay. Median per tour is the conservative choice.
const bookRaw = JSON.parse(fs.readFileSync(BOOK, 'utf8'));
const closed = bookRaw.closed_positions ?? [];
const spreads = new Map();
for (const p of closed) {
  const mid = p.kalshi_mid_at_entry;
  const px = p.entry_price_cents;
  if (!Number.isFinite(mid) || !Number.isFinite(px)) continue;
  const taker = p.execution_style === 'taker' || p.order_type === 'market';
  const spread = taker ? (px - mid) * 2 : (mid - px) * 2;
  if (!Number.isFinite(spread) || spread < 0) continue;
  const list = spreads.get(p.tour_group) ?? [];
  list.push(spread);
  spreads.set(p.tour_group, list);
}
const spreadByTour = {};
for (const [tour, list] of spreads) spreadByTour[tour] = round2(median(list));
const DEFAULT_SPREAD = 4;

const picks = [];
for (const r of byEvent.values()) {
  const aFavoured = Number(r.predicted_prob_a) >= 50;
  const fair = aFavoured ? Number(r.predicted_prob_a) : 100 - Number(r.predicted_prob_a);
  const mid = aFavoured ? Number(r.kalshi_prob_a) : 100 - Number(r.kalshi_prob_a);
  const spread = spreadByTour[r.tour_group] ?? DEFAULT_SPREAD;
  // Round the Ask up: the test must not buy cheaper than the real offer.
  const ask = Math.min(99, Math.ceil(mid + spread / 2));
  const fee = takerFeeCents(1, ask);
  const netEdge = fair - ask - fee;
  const won = aFavoured === (r.actual_winner === r.player_a_name);
  const cost = ask + fee;
  for (const series of [r.series_ticker]) void series;
  picks.push({
    event_ticker: r.event_ticker,
    series_ticker: r.series_ticker ?? '',
    tour_group: r.tour_group ?? 'unknown',
    created_at: r.created_at,
    side: aFavoured ? 'a' : 'b',
    fair,
    mid,
    spread,
    ask,
    fee,
    cost,
    net_edge: netEdge,
    won,
    pnl: won ? 100 - cost : -cost,
    break_even_pct: cost,
    prematch: r.scored === true,
  });
}

const isDoubles = (p) => String(p.series_ticker).includes('DOUBLES');
const singlePicks = picks.filter((p) => !isDoubles(p));
const doublesPicks = picks.filter(isDoubles);
const sortedPicks = [...singlePicks].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
const cut = Math.floor(sortedPicks.length * 0.7);

const buckets = (rows, key, edges) => {
  const out = [];
  for (let i = 0; i < edges.length - 1; i += 1) {
    const lo = edges[i];
    const hi = edges[i + 1];
    out.push(stats(rows.filter((r) => key(r) >= lo && key(r) < hi), `${lo} to ${hi}`));
  }
  return out;
};

const tourGroups = [...new Set(singlePicks.map((p) => p.tour_group))].sort();

const ledgerTest = {
  source: LEDGER,
  graded_rows: graded.length,
  unique_events: byEvent.size,
  picks_tested: picks.length,
  spread_by_tour_cents: spreadByTour,
  default_spread_cents: DEFAULT_SPREAD,
  ask_rule: 'mid + half the measured tour spread, rounded up',
  all_picks: stats(singlePicks, 'all picks, buy at Ask, hold'),
  prematch: stats(singlePicks.filter((p) => p.prematch), 'pre-match picks only'),
  inplay: stats(singlePicks.filter((p) => !p.prematch), 'in-play re-predictions'),
  instant_lane: stats(singlePicks.filter((p) => p.net_edge >= 1), 'buy-now lane: net edge >= 1c'),
  instant_lane_prematch: stats(
    singlePicks.filter((p) => p.net_edge >= 1 && p.prematch),
    'buy-now lane, pre-match picks only'
  ),
  strict_gate_on_prematch: stats(
    singlePicks.filter((p) => p.prematch && p.ask >= 40 && p.ask <= 85 && p.fair >= 68 && p.fair - p.ask <= 20),
    'old strict gate, pre-match (40-85c, fair 68+, edge <=20c)'
  ),
  no_gate_negative_edge: stats(singlePicks.filter((p) => p.net_edge < 0), 'picks with a negative net edge'),
  by_net_edge: buckets(singlePicks, (p) => p.net_edge, [-100, 0, 1, 3, 7, 100]),
  by_ask: buckets(singlePicks, (p) => p.ask, [0, 10, 20, 30, 40, 50, 65, 85, 100]),
  by_tour: tourGroups.map((t) => stats(singlePicks.filter((p) => p.tour_group === t), t)),
  doubles: { ...stats(doublesPicks, 'doubles (every lane skips these)'), note: 'the live rule skips doubles; shown apart' },
  split_70_30: {
    fit: stats(sortedPicks.slice(0, cut), 'first 70%'),
    holdout: stats(sortedPicks.slice(cut), 'last 30%'),
    fit_instant: stats(sortedPicks.slice(0, cut).filter((p) => p.net_edge >= 1), 'first 70%, lane'),
    holdout_instant: stats(sortedPicks.slice(cut).filter((p) => p.net_edge >= 1), 'last 30%, lane'),
  },
};

// ---------------------------------------------------------------- sample 2
// Real closed fills. The Ask is the recorded price for a taker fill; for a
// maker fill it is the mid plus the same half spread.
const fills = [];
for (const p of closed) {
  const ask = (() => {
    if (p.execution_style === 'taker' || p.order_type === 'market') return p.entry_price_cents;
    if (!Number.isFinite(p.kalshi_mid_at_entry) || !Number.isFinite(p.entry_price_cents)) return null;
    return Math.ceil(p.kalshi_mid_at_entry + (p.kalshi_mid_at_entry - p.entry_price_cents));
  })();
  if (!Number.isFinite(ask) || !Number.isFinite(p.model_fair_prob) || !p.result) continue;
  const contracts = Number(p.contracts) || 1;
  const side = p.side === 'no' ? 'no' : 'yes';
  const fee = takerFeeCents(contracts, ask);
  const cost = contracts * ask + fee;
  const won = p.result === side;
  const holdPnl = won ? contracts * 100 - cost : -cost;
  const perContractNet = (Number(p.model_fair_prob) - ask) - fee / contracts;
  fills.push({
    id: p.id,
    tour_group: p.tour_group ?? 'unknown',
    contracts,
    ask,
    fair: Number(p.model_fair_prob),
    fee,
    cost,
    net_edge: perContractNet,
    won,
    hold_pnl: holdPnl,
    hold_break_even_pct: (100 * cost) / (contracts * 100),
    recorded_pnl: Number(p.realized_pnl_cents) || 0,
    recorded_cost: Number(p.total_cost_cents) || cost,
    status: p.status,
    has_ask: p.execution_style === 'taker' || p.order_type === 'market',
  });
}

const holdRows = fills.map((f) => ({
  won: f.won,
  pnl: f.hold_pnl,
  cost: f.cost,
  ask: f.ask,
  fair: f.fair,
  net_edge: f.net_edge,
  fee: f.fee,
  break_even_pct: f.hold_break_even_pct,
}));

const fillsTest = {
  source: BOOK,
  closed_fills: closed.length,
  fills_tested: fills.length,
  real_ask_fills: fills.filter((f) => f.has_ask).length,
  hold_to_settlement: stats(holdRows, 'all closed fills, buy at Ask, hold'),
  hold_instant_lane: stats(
    holdRows.filter((r) => r.net_edge >= 1),
    'closed fills that also clear the 1c net-edge test'
  ),
  real_ask_only: {
    label: 'taker fills with a recorded Ask',
    all: stats(holdRows.filter((_, i) => fills[i].has_ask), 'taker fills, buy at Ask, hold'),
    ask_40_plus: stats(
      holdRows.filter((_, i) => fills[i].has_ask && fills[i].ask >= 40),
      'taker fills, Ask 40c or more'
    ),
    ask_under_40: stats(
      holdRows.filter((_, i) => fills[i].has_ask && fills[i].ask < 40),
      'taker fills, Ask under 40c'
    ),
    recorded_ask_40_plus_cents: Math.round(
      fills.filter((f) => f.has_ask && f.ask >= 40).reduce((t, f) => t + f.recorded_pnl, 0)
    ),
    recorded_ask_under_40_cents: Math.round(
      fills.filter((f) => f.has_ask && f.ask < 40).reduce((t, f) => t + f.recorded_pnl, 0)
    ),
  },
  recorded_result: {
    label: 'recorded book (target/stop exits)',
    n: fills.length,
    wins: fills.filter((f) => f.recorded_pnl > 0).length,
    losses: fills.filter((f) => f.recorded_pnl <= 0).length,
    pnl_cents: Math.round(fills.reduce((t, f) => t + f.recorded_pnl, 0)),
    roi_pct: round1(
      (100 * fills.reduce((t, f) => t + f.recorded_pnl, 0)) /
        Math.max(1, fills.reduce((t, f) => t + f.recorded_cost, 0))
    ),
  },
  exits: fills.reduce((acc, f) => {
    acc[f.status] = (acc[f.status] ?? 0) + 1;
    return acc;
  }, {}),
  by_tour: [...new Set(fills.map((f) => f.tour_group))].sort().map((t) =>
    stats(holdRows.filter((_, i) => fills[i].tour_group === t), t)
  ),
};

const out = {
  generated_at: new Date().toISOString(),
  question: 'If the bot bought the model side at the Ask, paid the taker fee and the spread, and held to the result, would it have been profitable?',
  fee_formula: 'ceil(0.07 * contracts * p * (1-p) * 100) cents, as server.ts calcKalshiTakerFeeCents',
  limits: [
    'The ledger sample prices the Ask as the recorded mid plus half the measured spread, not a recorded Ask.',
    'The ledger sample holds to the result. It does not model target, stop or trailing exits.',
    'The book sample uses real Ask prices from real fills, but only markets the old gate already bought.',
    'Neither sample models the depth, volume or open-position caps.',
  ],
  ledger_sample: ledgerTest,
  book_sample: fillsTest,
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

const line = (r) =>
  `${String(r.label).padEnd(42)} n=${String(r.n).padStart(3)} ${String(r.wins).padStart(3)}W-${String(r.losses).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  break-even ${String(r.break_even_pct).padStart(5)}%  ` +
  `pnl ${String(r.pnl_cents).padStart(6)}c  roi ${String(r.roi_pct).padStart(6)}%  ` +
  `ask ${String(r.avg_ask_cents).padStart(5)}c  fair ${String(r.avg_fair_pct).padStart(5)}%  net ${r.avg_net_edge_cents}c`;

console.log('SAMPLE 1: model picks from the prediction ledger, Ask = mid + half spread');
console.log(`graded rows ${ledgerTest.graded_rows}, unique events ${ledgerTest.unique_events}`);
console.log(`spread by tour (cents): ${JSON.stringify(spreadByTour)}`);
console.log(line(ledgerTest.all_picks));
console.log(line(ledgerTest.prematch));
console.log(line(ledgerTest.inplay));
console.log(line(ledgerTest.instant_lane));
console.log(line(ledgerTest.instant_lane_prematch));
console.log(line(ledgerTest.strict_gate_on_prematch));
console.log(line(ledgerTest.no_gate_negative_edge));
console.log(line(ledgerTest.doubles));
console.log('\nby net edge after fee');
for (const r of ledgerTest.by_net_edge) console.log(line(r));
console.log('\nby Ask price');
for (const r of ledgerTest.by_ask) console.log(line(r));
console.log('\nby tour');
for (const r of ledgerTest.by_tour) console.log(line(r));
console.log('\ntime split');
for (const r of [ledgerTest.split_70_30.fit, ledgerTest.split_70_30.holdout, ledgerTest.split_70_30.fit_instant, ledgerTest.split_70_30.holdout_instant]) console.log(line(r));

console.log('\nSAMPLE 2: closed paper fills with the real Ask, hold to the result');
console.log(`closed ${fillsTest.closed_fills}, tested ${fillsTest.fills_tested}, real Ask ${fillsTest.real_ask_fills}`);
console.log(line(fillsTest.hold_to_settlement));
console.log(line(fillsTest.hold_instant_lane));
console.log(line(fillsTest.real_ask_only.all));
console.log(line(fillsTest.real_ask_only.ask_40_plus));
console.log(line(fillsTest.real_ask_only.ask_under_40));
console.log(
  `recorded exits on the same fills: Ask 40c+ ${fillsTest.real_ask_only.recorded_ask_40_plus_cents}c, ` +
    `Ask under 40c ${fillsTest.real_ask_only.recorded_ask_under_40_cents}c`
);
const rec = fillsTest.recorded_result;
console.log(
  `${rec.label.padEnd(42)} n=${String(rec.n).padStart(3)} ${String(rec.wins).padStart(3)}W-${String(rec.losses).padStart(3)}L ` +
    `pnl ${String(rec.pnl_cents).padStart(6)}c  roi ${String(rec.roi_pct).padStart(6)}%`
);
console.log('exits', JSON.stringify(fillsTest.exits));
console.log('\nhold to the result by tour');
for (const r of fillsTest.by_tour) console.log(line(r));

console.log('\nwrote', OUT);
