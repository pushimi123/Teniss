#!/usr/bin/env node
// Test the proposed entry rules in history:
//   - min ask edge 4c (model fair minus the Ask)
//   - min EV 8% (net profit after the taker fee, as a share of cost)
//   - cross-feed lane edge band 12-15c
//   - any-time lane edge band 4-12c
//   - execution: buy now at the Ask, or rest a limit at the Bid
//
//   node scripts/rule-grid-history-test.mjs
//
// Same two samples as scripts/ask-buy-history-backtest.mjs:
//   1. data/prediction_ledger.json: one graded pick per event, model fair,
//      recorded mid and the real winner. The Ask is the mid plus half the
//      measured tour spread, rounded up.
//   2. data/paper_portfolio.json: real closed fills with a real Ask (taker)
//      or a real Bid (maker), the model fair and the real result.
//
// Fee: ceil(0.07 * contracts * p * (1-p) * 100) cents on a taker fill.
// A resting maker order pays no fee on these markets. One contract per bet.
// A win pays 100c, a loss pays 0c.
//
// Output: out/rule-grid-history-<day>.json.

import fs from 'node:fs';

const day = new Date().toISOString().slice(0, 10);
const OUT = `out/rule-grid-history-${day}.json`;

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
      pnl_cents: 0, roi_pct: null, avg_ask_cents: null, avg_fair_pct: null,
      avg_net_edge_cents: null, avg_ev_pct: null, avg_cost_cents: null,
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
    avg_ask_cents: r1(rows.reduce((t, x) => t + x.ask, 0) / n),
    avg_fair_pct: r1(rows.reduce((t, x) => t + x.fair, 0) / n),
    avg_net_edge_cents: r2(rows.reduce((t, x) => t + x.net_edge, 0) / n),
    avg_ev_pct: r1(rows.reduce((t, x) => t + x.ev_pct, 0) / n),
    avg_cost_cents: r1(rows.reduce((t, x) => t + x.cost, 0) / n),
  };
}

const line = (r) =>
  `${String(r.label).padEnd(44)} n=${String(r.n).padStart(3)} ` +
  `${String(r.wins).padStart(3)}W-${String(r.losses).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  be ${String(r.break_even_pct).padStart(5)}%  ` +
  `pnl ${String(r.pnl_cents).padStart(6)}c  roi ${String(r.roi_pct).padStart(6)}%  ` +
  `ask ${String(r.avg_ask_cents).padStart(5)}c  fair ${String(r.avg_fair_pct).padStart(5)}%  ` +
  `net ${String(r.avg_net_edge_cents).padStart(5)}c  ev ${String(r.avg_ev_pct).padStart(5)}%`;

// ------------------------------------------------------------- rule helpers
// The proposed routing. A row is a lane row when the caller knows the lane.
function proposedRule(row) {
  if (row.lane === 'arb') return row.net_edge >= 12 && row.net_edge <= 15;
  if (row.lane === 'anytime-profit' || row.lane === 'momentum') {
    return row.net_edge >= 4 && row.net_edge <= 12;
  }
  return row.net_edge >= 4 && row.ev_pct >= 8;
}

const edgeFloorEv = (edge, ev) => (x) => x.net_edge >= edge && x.ev_pct >= ev;
const band = (lo, hi) => (x) => x.net_edge >= lo && x.net_edge <= hi;

function routeRow(row, style) {
  // style: 'taker' buys at the Ask now, 'maker' rests at the Bid.
  const price = style === 'taker' ? row.ask : row.bid;
  const contracts = row.contracts || 1;
  const fee = style === 'taker' ? takerFeeCents(contracts, price) : 0;
  const cost = contracts * price + fee;
  // Edge and EV are per contract; P&L is at the fill's real size.
  const netEdge = row.fair - price - fee / contracts;
  return {
    ...row,
    style,
    price,
    fee,
    cost,
    net_edge: r1(netEdge),
    ev_pct: price ? r1((netEdge / price) * 100) : 0,
    pnl: row.won ? contracts * 100 - cost : -cost,
    break_even_pct: contracts ? cost / contracts : cost,
  };
}

// ---------------------------------------------------------------- sample 1
const ledgerRaw = JSON.parse(fs.readFileSync('data/prediction_ledger.json', 'utf8'));
const ledger = ledgerRaw.records ?? ledgerRaw;
const bookRaw = JSON.parse(fs.readFileSync('data/paper_portfolio.json', 'utf8'));
const closed = bookRaw.closed_positions ?? [];

const spreadByTour = {};
{
  const byTour = new Map();
  for (const p of closed) {
    if (!Number.isFinite(p.kalshi_mid_at_entry) || !Number.isFinite(p.entry_price_cents)) continue;
    if (!(p.execution_style === 'taker' || p.order_type === 'market')) continue;
    const spread = (p.entry_price_cents - p.kalshi_mid_at_entry) * 2;
    if (!Number.isFinite(spread) || spread < 0) continue;
    const list = byTour.get(p.tour_group) ?? [];
    list.push(spread);
    byTour.set(p.tour_group, list);
  }
  for (const [tour, list] of byTour) spreadByTour[tour] = r2(median(list));
}
const DEFAULT_SPREAD = 4;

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
  const spread = spreadByTour[rec.tour_group] ?? DEFAULT_SPREAD;
  const ask = Math.min(99, Math.ceil(mid + spread / 2));
  const bid = Math.max(1, Math.floor(mid - spread / 2));
  const won = aFavoured === (rec.actual_winner === rec.player_a_name);
  ledgerRows.push({
    event_ticker: rec.event_ticker,
    series_ticker: rec.series_ticker ?? '',
    tour_group: rec.tour_group ?? 'unknown',
    created_at: rec.created_at,
    lane: 'unknown',
    fair, mid, ask, bid, spread, won,
    prematch: rec.scored === true,
  });
}

const isDoubles = (x) => String(x.series_ticker).includes('DOUBLES');
const ledgerSingles = ledgerRows.filter((x) => !isDoubles(x));
const ledgerTaker = ledgerSingles.map((x) => routeRow(x, 'taker'));

const ledgerEdges = [-100, 0, 4, 8, 12, 15, 100];
const ledgerEvs = [0, 5, 8, 12, 25, 100];

const ledgerTest = {
  graded_events: ledgerRows.length,
  ask_rule: 'mid + half the measured tour spread, rounded up',
  spread_by_tour_cents: spreadByTour,
  all_picks_taker: stats(ledgerTaker, 'all picks, buy at Ask, hold'),
  proposed_4c_8pct: stats(ledgerTaker.filter(proposedRule), 'proposed 4c edge + 8% EV'),
  proposed_prematch: stats(ledgerTaker.filter((x) => proposedRule(x) && x.prematch), 'proposed, pre-match only'),
  proposed_inplay: stats(ledgerTaker.filter((x) => proposedRule(x) && !x.prematch), 'proposed, in-play only'),
  edge_band_4_12: stats(ledgerTaker.filter(band(4, 12)), 'edge band 4-12c'),
  edge_band_4_12_prematch: stats(ledgerTaker.filter((x) => band(4, 12)(x) && x.prematch), 'edge band 4-12c, pre-match'),
  edge_band_12_15: stats(ledgerTaker.filter(band(12, 15)), 'edge band 12-15c'),
  edge_band_12_15_prematch: stats(ledgerTaker.filter((x) => band(12, 15)(x) && x.prematch), 'edge band 12-15c, pre-match'),
  current_rule_10c_25pct: stats(ledgerTaker.filter(edgeFloorEv(10, 25)), 'current 10c edge + 25% EV'),
  grid: ledgerEdges.slice(0, -1).map((edge) => ({
    edge_floor_cents: edge,
    cells: ledgerEvs.slice(0, -1).map((ev) => stats(ledgerTaker.filter(edgeFloorEv(edge, ev)), `edge>=${edge}, ev>=${ev}%`)),
  })),
  by_ask_under_40: stats(ledgerTaker.filter((x) => x.price < 40), 'Ask under 40c'),
  by_ask_40_plus: stats(ledgerTaker.filter((x) => x.price >= 40), 'Ask 40c or more'),
  split_70_30: (() => {
    const sorted = [...ledgerTaker].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    const cut = Math.floor(sorted.length * 0.7);
    return {
      fit: stats(sorted.slice(0, cut).filter(proposedRule), 'first 70%, proposed'),
      holdout: stats(sorted.slice(cut).filter(proposedRule), 'last 30%, proposed'),
    };
  })(),
};

// ---------------------------------------------------------------- sample 2
const takerRows = [];
const makerRows = [];
for (const p of closed) {
  if (!p.result) continue;
  const contracts = Number(p.contracts) || 1;
  const side = p.side === 'no' ? 'no' : 'yes';
  const won = p.result === side;
  const takerFill = p.execution_style === 'taker' || p.order_type === 'market';
  const entry = Number(p.entry_price_cents);
  const mid = Number(p.kalshi_mid_at_entry);
  if (!Number.isFinite(entry)) continue;
  const ask = takerFill
    ? entry
    : Number.isFinite(mid)
      ? Math.min(99, Math.ceil(2 * mid - entry))
      : entry;
  const bid = takerFill
    ? Number.isFinite(mid)
      ? Math.max(1, Math.floor(2 * mid - entry))
      : entry
    : entry;
  const base = {
    id: p.id,
    lane: p.entry_lane ?? 'unknown',
    tour_group: p.tour_group ?? 'unknown',
    contracts,
    fair: Number(p.model_fair_prob),
    ask, bid,
    spread: ask - bid,
    won,
    result: p.result,
    recorded_pnl_cents: Number(p.realized_pnl_cents) || 0,
    recorded_cost_cents: Number(p.total_cost_cents) || 0,
    real_ask: takerFill,
    prematch: Boolean(p.opened_at),
  };
  if (!Number.isFinite(base.fair)) continue;
  // Buying at the Ask is always possible, so every fill gets a taker row.
  takerRows.push(routeRow(base, 'taker'));
  // A resting Bid is only a real fill when the position was a maker fill.
  // A taker fill never traded down to the Bid, so no maker row is invented.
  if (!takerFill) makerRows.push(routeRow(base, 'maker'));
}

const laneNames = [...new Set(takerRows.map((x) => x.lane))].sort();
const laneTable = laneNames.map((lane) => {
  const t = takerRows.filter((x) => x.lane === lane);
  const m = makerRows.filter((x) => x.lane === lane);
  return {
    lane,
    n: t.length,
    taker_all: stats(t, `${lane}, taker`),
    maker_all: stats(m, `${lane}, maker`),
    taker_proposed: stats(t.filter(proposedRule), `${lane}, taker, proposed`),
    maker_proposed: stats(m.filter(proposedRule), `${lane}, maker, proposed`),
  };
});

const bookTest = {
  closed_fills: closed.length,
  tested_with_result: takerRows.length,
  maker_fills_with_result: makerRows.length,
  lanes: laneTable,
  taker_all: stats(takerRows, 'all fills, buy at Ask, hold'),
  maker_all: stats(makerRows, 'real maker fills, rest at Bid, hold'),
  taker_proposed: stats(takerRows.filter(proposedRule), 'all lanes, taker, proposed'),
  maker_proposed: stats(makerRows.filter(proposedRule), 'all lanes, maker, proposed'),
  taker_4c_8pct: stats(takerRows.filter(edgeFloorEv(4, 8)), '4c edge + 8% EV, taker'),
  maker_4c_8pct: stats(makerRows.filter(edgeFloorEv(4, 8)), '4c edge + 8% EV, maker'),
  taker_edge_12_15: stats(takerRows.filter(band(12, 15)), 'edge band 12-15c, taker'),
  maker_edge_12_15: stats(makerRows.filter(band(12, 15)), 'edge band 12-15c, maker'),
  taker_edge_4_12: stats(takerRows.filter(band(4, 12)), 'edge band 4-12c, taker'),
  maker_edge_4_12: stats(makerRows.filter(band(4, 12)), 'edge band 4-12c, maker'),
  current_rule_10c_25pct_taker: stats(takerRows.filter(edgeFloorEv(10, 25)), 'current 10c + 25%, taker'),
  // The routing test runs on real maker fills only: the resting order did
  // fill, and buying at the Ask was also possible. Both choices are real.
  routing_instant_vs_rest: {
    instant_then_rest: stats(
      makerRows
        .filter(proposedRule)
        .map((m) => {
          const t = takerRows.find((x) => x.id === m.id && x.style === 'taker');
          return t && t.net_edge >= 10 ? t : m;
        }),
      'route: taker at 10c+, rest under 10c'
    ),
    rest_then_instant: stats(
      makerRows
        .filter(proposedRule)
        .map((m) => {
          const t = takerRows.find((x) => x.id === m.id && x.style === 'taker');
          return t && t.net_edge >= 10 ? m : t ?? m;
        }),
      'route: rest at 10c+, taker under 10c'
    ),
  },
  price_band_4_12: {
    taker: stats(takerRows.filter((x) => x.ask >= 4 && x.ask <= 12), 'price 4-12c, taker'),
    maker: stats(makerRows.filter((x) => x.bid >= 4 && x.bid <= 12), 'price 4-12c, maker'),
  },
  price_band_12_15: {
    taker: stats(takerRows.filter((x) => x.ask >= 12 && x.ask <= 15), 'price 12-15c, taker'),
    maker: stats(makerRows.filter((x) => x.bid >= 12 && x.bid <= 15), 'price 12-15c, maker'),
  },
  by_ask_band: [0, 20, 40, 50, 65, 85, 100].slice(0, -1).map((lo, i, arr) => {
    const hi = [20, 40, 50, 65, 85, 100][i];
    return {
      lo, hi,
      taker: stats(takerRows.filter((x) => x.ask >= lo && x.ask < hi), `ask ${lo}-${hi}, taker`),
      maker: stats(makerRows.filter((x) => x.bid >= lo && x.bid < hi), `bid ${lo}-${hi}, maker`),
    };
  }),
};

// Threshold sweep on the real book, taker only.
const sweep = [];
for (const edge of [0, 2, 3, 4, 5, 6, 8, 10, 12, 15]) {
  const cells = [];
  for (const ev of [0, 5, 8, 12, 25]) {
    cells.push({ ev_pct: ev, ...stats(takerRows.filter(edgeFloorEv(edge, ev)), `edge>=${edge}, ev>=${ev}`) });
  }
  sweep.push({ edge_floor_cents: edge, cells });
}

const out = {
  generated_at: new Date().toISOString(),
  question: 'Do the proposed rules (4c ask edge, 8% EV, 12-15c cross-feed band, 4-12c any-time band, taker or resting order) pay in history?',
  proposed_rules: {
    min_ask_edge_cents: 4,
    min_expected_roi_pct: 8,
    cross_feed_edge_band_cents: [12, 15],
    anytime_edge_band_cents: [4, 12],
    execution: 'buy at the Ask now, or rest a limit at the Bid',
  },
  fee_formula: 'ceil(0.07 * contracts * p * (1-p) * 100) cents on a taker fill; maker fill pays 0',
  limits: [
    'The ledger Ask is the recorded mid plus half the measured tour spread, not a recorded Ask.',
    'The ledger sample holds to the result and does not model target, stop or trailing exits.',
    'The book sample holds only markets the old gate already bought, so it carries a selection bias.',
    'Maker rows assume the resting order fills at the Bid. Orders that never filled are not in the book.',
    'The book has no recorded lane for the ledger sample, so the lane bands run on the book only.',
    'The book has no bid-edge history for the any-time lane, so the 4-12c band is tested on ask edge.',
  ],
  ledger_sample: ledgerTest,
  book_sample: bookTest,
  sweep_taker: sweep,
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

console.log(`spread by tour (cents): ${JSON.stringify(spreadByTour)}`);
console.log('\nSAMPLE 1: ledger picks, Ask = mid + half spread, taker');
for (const key of [
  'all_picks_taker', 'proposed_4c_8pct', 'proposed_prematch', 'proposed_inplay',
  'edge_band_4_12', 'edge_band_4_12_prematch', 'edge_band_12_15', 'edge_band_12_15_prematch',
  'current_rule_10c_25pct', 'by_ask_under_40', 'by_ask_40_plus',
]) console.log(line(ledgerTest[key]));
console.log(line(ledgerTest.split_70_30.fit));
console.log(line(ledgerTest.split_70_30.holdout));

console.log('\nSAMPLE 2: real closed fills, hold to the result');
for (const key of [
  'taker_all', 'maker_all', 'taker_proposed', 'maker_proposed',
  'taker_4c_8pct', 'maker_4c_8pct', 'taker_edge_12_15', 'maker_edge_12_15',
  'taker_edge_4_12', 'maker_edge_4_12', 'current_rule_10c_25pct_taker',
]) console.log(line(bookTest[key]));
console.log(line(bookTest.routing_instant_vs_rest.instant_then_rest));
console.log(line(bookTest.routing_instant_vs_rest.rest_then_instant));

console.log(line(bookTest.price_band_4_12.taker));
console.log(line(bookTest.price_band_4_12.maker));
console.log(line(bookTest.price_band_12_15.taker));
console.log(line(bookTest.price_band_12_15.maker));

console.log('\nby lane');
for (const row of laneTable) {
  console.log(`${row.lane}: n=${row.n}`);
  console.log('  ' + line(row.taker_all));
  console.log('  ' + line(row.taker_proposed));
  console.log('  ' + line(row.maker_all));
  console.log('  ' + line(row.maker_proposed));
}

console.log('\nby Ask / Bid band (taker / maker)');
for (const b of bookTest.by_ask_band) {
  console.log(`  ${b.lo}-${b.hi}`);
  console.log('  ' + line(b.taker));
  console.log('  ' + line(b.maker));
}

console.log('\nsweep, taker only: rows = edge floor, columns = EV floor');
const header = ['edge\\ev', ...[0, 5, 8, 12, 25].map((ev) => `${ev}%`)].map((s) => String(s).padStart(22)).join('');
console.log(header);
for (const row of sweep) {
  const cells = row.cells.map((c) => `${c.n}/${c.win_rate_pct}%/$${c.pnl_cents}c`.padStart(22)).join('');
  console.log(String(row.edge_floor_cents).padStart(7), cells);
}

console.log('\nwrote', OUT);
