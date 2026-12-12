#!/usr/bin/env node
// Backtest of the relaxed rule set against the recorded history:
//
//   parameter        current            proposed
//   min edge / EV    +10c / +25%        +5c / +15%
//   price gate       40-85c             25-90c
//   spread gate      <=4c flat          <=5c flat or <=8% of mid
//   value confidence fair >= 68%        fair >= 60%
//   max positions    20                 100
//   cross-feed arb   edge 7.5c, cap 10c, spread <=3c
//                    edge 5c, no cap, spread <=4c
//
//   node scripts/relaxed-rules-history-test.mjs
//
// Samples: the graded prediction ledger (Ask = mid + half the measured tour
// spread) and the real closed paper book (real Ask/Bid). Fee is the live
// formula. Held to the match result, at the real contract size.
// The position cap is tested by the peak count of open positions in history.
// Output: out/relaxed-rules-history-<day>.json.

import fs from 'node:fs';

const day = new Date().toISOString().slice(0, 10);
const OUT = `out/relaxed-rules-history-${day}.json`;

const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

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
    return {
      label, n: 0, wins: 0, losses: 0, win_rate_pct: null, break_even_pct: null,
      pnl_cents: 0, roi_pct: null, avg_price_cents: null, avg_fair_pct: null,
      avg_net_edge_cents: null, avg_ev_pct: null, avg_spread_cents: null,
    };
  }
  const wins = rows.filter((x) => x.won).length;
  const pnl = rows.reduce((t, x) => t + x.pnl, 0);
  const spent = rows.reduce((t, x) => t + x.cost, 0);
  return {
    label, n, wins, losses: n - wins,
    win_rate_pct: r1((100 * wins) / n),
    break_even_pct: r1(rows.reduce((t, x) => t + x.break_even_pct, 0) / n),
    pnl_cents: Math.round(pnl),
    roi_pct: spent ? r1((100 * pnl) / spent) : null,
    avg_price_cents: r1(rows.reduce((t, x) => t + x.price, 0) / n),
    avg_fair_pct: r1(rows.reduce((t, x) => t + x.fair, 0) / n),
    avg_net_edge_cents: r2(rows.reduce((t, x) => t + x.net_edge, 0) / n),
    avg_ev_pct: r1(rows.reduce((t, x) => t + x.ev_pct, 0) / n),
    avg_spread_cents: r2(rows.reduce((t, x) => t + x.spread, 0) / n),
  };
}

const line = (r) =>
  `${String(r.label).padEnd(42)} n=${String(r.n).padStart(3)} ` +
  `${String(r.wins).padStart(3)}W-${String(r.losses).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  be ${String(r.break_even_pct).padStart(5)}%  ` +
  `pnl ${String(r.pnl_cents).padStart(6)}c  roi ${String(r.roi_pct).padStart(6)}%  ` +
  `px ${String(r.avg_price_cents).padStart(5)}c  fair ${String(r.avg_fair_pct).padStart(5)}%  ` +
  `net ${String(r.avg_net_edge_cents).padStart(5)}c  ev ${String(r.avg_ev_pct).padStart(5)}%  ` +
  `spread ${String(r.avg_spread_cents).padStart(4)}c`;

// ---------------------------------------------------------------- rule sets
const CURRENT = {
  name: 'current',
  edge: 10, ev: 25, priceLo: 40, priceHi: 85, spreadFlat: 4, spreadPct: 0, fair: 68,
};
const PROPOSED = {
  name: 'proposed',
  edge: 5, ev: 15, priceLo: 25, priceHi: 90, spreadFlat: 5, spreadPct: 8, fair: 60,
};

function spreadOk(r, cfg) {
  if (r.spread <= cfg.spreadFlat) return true;
  return cfg.spreadPct > 0 && r.spread <= (cfg.spreadPct / 100) * r.mid;
}

// The band cap under 50c is a live rule: an ask edge over 10c below 50c is
// model error. It stays in both rule sets.
function valueOk(r, cfg) {
  return (
    r.edge >= cfg.edge &&
    r.ev_pct >= cfg.ev &&
    r.price >= cfg.priceLo &&
    r.price <= cfg.priceHi &&
    r.fair >= cfg.fair &&
    spreadOk(r, cfg) &&
    !(r.price < 50 && r.edge > 10)
  );
}

const ARB = {
  current: { edge: 7.5, cap: 20, spread: 3, priceLo: 40, priceHi: 85, fair: 55 },
  proposed: { edge: 5, cap: Infinity, spread: 4, priceLo: 25, priceHi: 90, fair: 55 },
};

function arbOk(r, cfg) {
  return (
    r.edge >= cfg.edge &&
    r.edge <= cfg.cap &&
    r.spread <= cfg.spread &&
    r.price >= cfg.priceLo &&
    r.price <= cfg.priceHi &&
    r.fair >= cfg.fair &&
    !(r.price < 50 && r.edge > 10)
  );
}

function routeRow(row, style) {
  const price = style === 'taker' ? row.ask : row.bid;
  const contracts = row.contracts || 1;
  const fee = style === 'taker' ? takerFeeCents(contracts, price) : 0;
  const cost = contracts * price + fee;
  const edge = row.fair - price;
  const netEdge = edge - fee / contracts;
  return {
    ...row,
    style,
    price,
    fee,
    cost,
    edge: r1(edge),
    net_edge: r1(netEdge),
    ev_pct: price ? r1((netEdge / price) * 100) : 0,
    pnl: row.won ? contracts * 100 - cost : -cost,
    break_even_pct: contracts ? cost / contracts : cost,
  };
}

// ---------------------------------------------------------------- book data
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
  for (const [tour, list] of byTour) spreadByTour[tour] = r2(median(list));
}

const bookTaker = [];
const bookMaker = [];
for (const p of closed) {
  if (!p.result) continue;
  const contracts = Number(p.contracts) || 1;
  const won = p.result === (p.side === 'no' ? 'no' : 'yes');
  const takerFill = p.execution_style === 'taker' || p.order_type === 'market';
  const entry = Number(p.entry_price_cents);
  const mid = Number(p.kalshi_mid_at_entry);
  const fair = Number(p.model_fair_prob);
  if (!Number.isFinite(entry) || !Number.isFinite(fair)) continue;
  const ask = takerFill
    ? entry
    : Number.isFinite(mid) ? Math.min(99, Math.ceil(2 * mid - entry)) : entry;
  const bid = takerFill
    ? Number.isFinite(mid) ? Math.max(1, Math.floor(2 * mid - entry)) : entry
    : entry;
  const spread = Number.isFinite(mid) ? Math.abs(ask - bid) : 0;
  const base = {
    id: p.id,
    lane: p.entry_lane ?? 'unknown',
    tour_group: p.tour_group ?? 'unknown',
    contracts, fair, mid: Number.isFinite(mid) ? mid : null,
    ask, bid, spread, won,
    opened_at: p.opened_at, closed_at: p.closed_at,
    status: p.status,
  };
  bookTaker.push(routeRow(base, 'taker'));
  // A resting Bid is a real fill only when the position was a maker fill.
  if (!takerFill) bookMaker.push(routeRow(base, 'maker'));
}

// Peak number of positions open at the same time. The cap only matters if this
// number reaches it.
function peakConcurrent(positions) {
  const events = [];
  for (const p of positions) {
    const a = Date.parse(p.opened_at);
    const b = Date.parse(p.closed_at || p.updated_at);
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    events.push([a, 1], [b, -1]);
  }
  events.sort((x, y) => (x[0] === y[0] ? x[1] - y[1] : x[0] - y[0]));
  let open = 0;
  let peak = 0;
  for (const [, d] of events) {
    open += d;
    peak = Math.max(peak, open);
  }
  return peak;
}

const bookTest = {
  source: 'data/paper_portfolio.json',
  closed_with_result: bookTaker.length,
  maker_fills_with_result: bookMaker.length,
  peak_open_positions:
    peakConcurrent([...bookRaw.closed_positions, ...(bookRaw.open_positions ?? [])]) +
    (bookRaw.open_positions?.length ? 0 : 0),
  value: {
    current_ask: stats(bookTaker.filter((x) => x.lane === 'value' && valueOk(x, CURRENT)), 'value, current, buy at Ask'),
    proposed_ask: stats(bookTaker.filter((x) => x.lane === 'value' && valueOk(x, PROPOSED)), 'value, proposed, buy at Ask'),
    current_bid: stats(bookMaker.filter((x) => x.lane === 'value' && valueOk(x, CURRENT)), 'value, current, rest at Bid'),
    proposed_bid: stats(bookMaker.filter((x) => x.lane === 'value' && valueOk(x, PROPOSED)), 'value, proposed, rest at Bid'),
    added_ask: stats(
      bookTaker.filter((x) => x.lane === 'value' && valueOk(x, PROPOSED) && !valueOk(x, CURRENT)),
      'value, added fills only, buy at Ask'
    ),
    dropped_ask: stats(
      bookTaker.filter((x) => x.lane === 'value' && valueOk(x, CURRENT) && !valueOk(x, PROPOSED)),
      'value, dropped fills only, buy at Ask'
    ),
  },
  arb: {
    current_ask: stats(bookTaker.filter((x) => x.lane === 'arb' && arbOk(x, ARB.current)), 'arb, current, buy at Ask'),
    proposed_ask: stats(bookTaker.filter((x) => x.lane === 'arb' && arbOk(x, ARB.proposed)), 'arb, proposed, buy at Ask'),
    added_ask: stats(
      bookTaker.filter((x) => x.lane === 'arb' && arbOk(x, ARB.proposed) && !arbOk(x, ARB.current)),
      'arb, added fills only, buy at Ask'
    ),
  },
  all_lanes_ask: {
    current: stats(
      bookTaker.filter((x) => (x.lane === 'arb' ? arbOk(x, ARB.current) : valueOk(x, CURRENT))),
      'all lanes, current, buy at Ask'
    ),
    proposed: stats(
      bookTaker.filter((x) => (x.lane === 'arb' ? arbOk(x, ARB.proposed) : valueOk(x, PROPOSED))),
      'all lanes, proposed, buy at Ask'
    ),
  },
  // One parameter at a time from the current rule, to show which change matters.
  one_change: [
    ['edge 10 -> 5', { ...CURRENT, edge: 5 }],
    ['EV 25 -> 15', { ...CURRENT, ev: 15 }],
    ['price 40-85 -> 25-90', { ...CURRENT, priceLo: 25, priceHi: 90 }],
    ['spread 4 -> 5 or 8%', { ...CURRENT, spreadFlat: 5, spreadPct: 8 }],
    ['fair 68 -> 60', { ...CURRENT, fair: 60 }],
    ['all five', PROPOSED],
  ].map(([label, cfg]) => ({
    label,
    ask: stats(bookTaker.filter((x) => x.lane !== 'arb' && valueOk(x, cfg)), `value ${label}, Ask`),
  })),
  price_bands: [
    [0, 25], [25, 40], [40, 50], [50, 65], [65, 85], [85, 90], [90, 100],
  ].map(([lo, hi]) => ({
    lo, hi,
    ask: stats(bookTaker.filter((x) => x.price >= lo && x.price < hi), `price ${lo}-${hi}, Ask`),
    bid: stats(bookMaker.filter((x) => x.price >= lo && x.price < hi), `price ${lo}-${hi}, Bid`),
  })),
  spread_bands: [
    [0, 1], [1, 2], [2, 3], [3, 4], [4, 5], [5, 8], [8, 100],
  ].map(([lo, hi]) => ({
    lo, hi,
    ask: stats(bookTaker.filter((x) => x.spread >= lo && x.spread < hi), `spread ${lo}-${hi}c, Ask`),
    bid: stats(bookMaker.filter((x) => x.spread >= lo && x.spread < hi), `spread ${lo}-${hi}c, Bid`),
  })),
};

// -------------------------------------------------------------- ledger data
const ledgerRaw = JSON.parse(fs.readFileSync('data/prediction_ledger.json', 'utf8'));
const ledger = ledgerRaw.records ?? ledgerRaw;
const byEvent = new Map();
for (const rec of ledger) {
  if (!rec.actual_winner || !Number.isFinite(rec.predicted_prob_a) || !Number.isFinite(rec.kalshi_prob_a)) continue;
  const prev = byEvent.get(rec.event_ticker);
  if (!prev || Date.parse(rec.created_at) < Date.parse(prev.created_at)) byEvent.set(rec.event_ticker, rec);
}

const ledgerRows = [];
for (const rec of byEvent.values()) {
  const aFavoured = Number(rec.predicted_prob_a) >= 50;
  const fair = aFavoured ? Number(rec.predicted_prob_a) : 100 - Number(rec.predicted_prob_a);
  const mid = aFavoured ? Number(rec.kalshi_prob_a) : 100 - Number(rec.kalshi_prob_a);
  const spread = spreadByTour[rec.tour_group] ?? 4;
  const ask = Math.min(99, Math.ceil(mid + spread / 2));
  const bid = Math.max(1, Math.floor(mid - spread / 2));
  const won = aFavoured === (rec.actual_winner === rec.player_a_name);
  const contracts = 1;
  const fee = takerFeeCents(contracts, ask);
  const edge = fair - ask;
  const netEdge = edge - fee / contracts;
  const cost = contracts * ask + fee;
  ledgerRows.push({
    event_ticker: rec.event_ticker,
    series_ticker: rec.series_ticker ?? '',
    tour_group: rec.tour_group ?? 'unknown',
    created_at: rec.created_at,
    lane: 'unknown',
    contracts, fair, mid, ask, bid, spread, won,
    fee, cost,
    edge: r1(edge),
    net_edge: r1(netEdge),
    ev_pct: r1((netEdge / ask) * 100),
    pnl: won ? contracts * 100 - cost : -cost,
    break_even_pct: cost,
    prematch: rec.scored === true,
  });
}

const isDoubles = (x) => String(x.series_ticker).includes('DOUBLES');
const ledgerTaker = ledgerRows.filter((x) => !isDoubles(x));
const ledgerPrematch = ledgerTaker.filter((x) => x.prematch);

const ledgerTest = {
  source: 'data/prediction_ledger.json',
  graded_events: ledgerRows.length,
  prematch_events: ledgerPrematch.length,
  ask_rule: 'mid + half the measured tour spread, rounded up',
  spread_by_tour_cents: spreadByTour,
  prematch: {
    current: stats(ledgerPrematch.filter((x) => valueOk(x, CURRENT)), 'ledger pre-match, current'),
    proposed: stats(ledgerPrematch.filter((x) => valueOk(x, PROPOSED)), 'ledger pre-match, proposed'),
    added: stats(
      ledgerPrematch.filter((x) => valueOk(x, PROPOSED) && !valueOk(x, CURRENT)),
      'ledger pre-match, added only'
    ),
    dropped: stats(
      ledgerPrematch.filter((x) => valueOk(x, CURRENT) && !valueOk(x, PROPOSED)),
      'ledger pre-match, dropped only'
    ),
  },
  all_rows: {
    current: stats(ledgerTaker.filter((x) => valueOk(x, CURRENT)), 'ledger all rows, current'),
    proposed: stats(ledgerTaker.filter((x) => valueOk(x, PROPOSED)), 'ledger all rows, proposed'),
  },
  price_bands: [
    [0, 25], [25, 40], [40, 50], [50, 65], [65, 85], [85, 90], [90, 100],
  ].map(([lo, hi]) => ({
    lo, hi,
    prematch: stats(ledgerPrematch.filter((x) => x.ask >= lo && x.ask < hi), `ledger price ${lo}-${hi}, pre-match`),
  })),
  split_70_30: (() => {
    const sorted = [...ledgerPrematch].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const cut = Math.floor(sorted.length * 0.7);
    return {
      fit_current: stats(sorted.slice(0, cut).filter((x) => valueOk(x, CURRENT)), 'first 70%, current'),
      fit_proposed: stats(sorted.slice(0, cut).filter((x) => valueOk(x, PROPOSED)), 'first 70%, proposed'),
      holdout_current: stats(sorted.slice(cut).filter((x) => valueOk(x, CURRENT)), 'last 30%, current'),
      holdout_proposed: stats(sorted.slice(cut).filter((x) => valueOk(x, PROPOSED)), 'last 30%, proposed'),
    };
  })(),
};

// --------------------------------------------------------------- settled data
// The settled snapshot has an outcome but no entry price: the previous Ask is
// 0c or 100c on 93% of markets, which is the last quote before settlement.
// So it can show the market's own base rate, not a buy-and-hold return.
const settled = JSON.parse(fs.readFileSync('fixtures/settled-markets-1211.json', 'utf8'));
const usableAsk = settled.filter((m) => {
  const a = Math.round(Number(m.previous_yes_ask_dollars) * 100);
  return Number.isFinite(a) && a >= 25 && a <= 90;
});
const settledTest = {
  markets: settled.length,
  unique_events: new Set(settled.map((m) => m.event_ticker)).size,
  close_time_min: settled.map((m) => m.close_time).filter(Boolean).sort()[0],
  close_time_max: settled.map((m) => m.close_time).filter(Boolean).sort().slice(-1)[0],
  markets_with_a_usable_previous_ask: usableAsk.length,
  note: 'No entry price. The previous Ask sits at 0c or 100c on most settled markets. This snapshot cannot price a buy-and-hold return.',
};

const out = {
  generated_at: new Date().toISOString(),
  question: 'Does the relaxed rule set pay over the recorded history?',
  proposed: {
    min_ask_edge_cents: 5,
    min_expected_roi_pct: 15,
    price_range_cents: [25, 90],
    spread_rule: '<=5c flat or <=8% of mid',
    min_value_confidence_pct: 60,
    max_open_positions: 100,
    arb_min_edge_cents: 5,
    arb_max_spread_cents: 4,
    arb_price_range_cents: [25, 90],
  },
  current: {
    min_ask_edge_cents: 10,
    min_expected_roi_pct: 25,
    price_range_cents: [40, 85],
    spread_rule: '<=4c flat',
    min_value_confidence_pct: 68,
    max_open_positions: 20,
    arb_min_edge_cents: 7.5,
    arb_max_edge_cents: 20,
    arb_price_range_cents: [40, 85],
    arb_max_spread_cents: 3,
  },
  fee_formula: 'ceil(0.07 * contracts * p * (1-p) * 100) cents on a taker fill; maker fill pays 0',
  sample_limit:
    'The recorded history spans 2026-12-07 to 2026-12-12, about 6 days. There is no 3-6 month history with model prices.',
  limits: [
    'The ledger Ask is the recorded mid plus half the measured tour spread, not a recorded Ask.',
    'The ledger rows after the first pick are in-play re-predictions with stale model values.',
    'The book holds only markets the old gate already bought, so the added fills are not a random sample.',
    'The book has no recorded model fair at a later time, so the rule is judged at entry only.',
    'Maker rows assume the resting order fills at the Bid; orders that never filled are not recorded.',
    'The anytime lane has no recorded trigger history, so it is not replayed.',
  ],
  book_sample: bookTest,
  ledger_sample: ledgerTest,
  settled_snapshot: settledTest,
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

console.log(`history span: ledger ${ledgerTest.prematch_events} pre-match events, book ${bookTaker.length} closed fills`);
console.log(`peak open positions in history: ${bookTest.peak_open_positions}`);
console.log('\nVALUE LANE, real book');
console.log(line(bookTest.value.current_ask));
console.log(line(bookTest.value.proposed_ask));
console.log(line(bookTest.value.added_ask));
console.log(line(bookTest.value.dropped_ask));
console.log(line(bookTest.value.current_bid));
console.log(line(bookTest.value.proposed_bid));
console.log('\nCROSS-FEED ARB, real book');
console.log(line(bookTest.arb.current_ask));
console.log(line(bookTest.arb.proposed_ask));
console.log(line(bookTest.arb.added_ask));
console.log('\nALL LANES');
console.log(line(bookTest.all_lanes_ask.current));
console.log(line(bookTest.all_lanes_ask.proposed));
console.log('\none change at a time (value lane, buy at Ask)');
for (const c of bookTest.one_change) console.log(line(c.ask));
console.log('\nprice bands, real book (Ask / Bid)');
for (const b of bookTest.price_bands) {
  console.log(`  ${b.lo}-${b.hi}`);
  console.log('  ' + line(b.ask));
  console.log('  ' + line(b.bid));
}
console.log('\nspread bands, real book (Ask / Bid)');
for (const b of bookTest.spread_bands) {
  console.log(`  ${b.lo}-${b.hi}`);
  console.log('  ' + line(b.ask));
  console.log('  ' + line(b.bid));
}
console.log('\nLEDGER, pre-match');
for (const k of ['current', 'proposed', 'added', 'dropped']) console.log(line(ledgerTest.prematch[k]));
console.log(line(ledgerTest.split_70_30.fit_current));
console.log(line(ledgerTest.split_70_30.fit_proposed));
console.log(line(ledgerTest.split_70_30.holdout_current));
console.log(line(ledgerTest.split_70_30.holdout_proposed));
console.log('\nLEDGER, all rows (in-play rows are stale)');
console.log(line(ledgerTest.all_rows.current));
console.log(line(ledgerTest.all_rows.proposed));
console.log('\nSETTLED SNAPSHOT');
console.log(
  `${settledTest.markets} markets, ${settledTest.unique_events} events, ` +
    `${settledTest.close_time_min?.slice(0, 10)} to ${settledTest.close_time_max?.slice(0, 10)}`
);
console.log(settledTest.note);
console.log('\nwrote', OUT);
