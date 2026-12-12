#!/usr/bin/env node
// Which bets does the gate refuse that would have paid?
//
//   node scripts/missed-bets-history-scan.mjs
//
// Every closed fill and every graded pre-match pick is priced at the Ask and
// held to the match result, at the real contract size, with the taker fee.
// Each row is then split by the one gate rule that would refuse it, so a
// refusal is judged on its own record, not on the whole book.
//
// Two samples are kept apart, because they carry different bias:
//   book:   real closed fills. The old gate already bought them, so the
//           population is not random.
//   ledger: the first graded pick per event. Pre-match only: the later rows
//           are in-play re-predictions with a stale model fair.
//
// Output: out/missed-bets-<day>.json.

import fs from 'node:fs';

const day = new Date().toISOString().slice(0, 10);
const OUT = `out/missed-bets-${day}.json`;

const r1 = (x) => Math.round(x * 10) / 10;
const r2 = (x) => Math.round(x * 100) / 100;

function takerFeeCents(contracts, priceCents) {
  if (contracts <= 0 || priceCents <= 0 || priceCents >= 100) return 0;
  const p = Math.max(0.01, Math.min(0.99, priceCents / 100));
  return Math.ceil(0.07 * contracts * p * (1 - p) * 100);
}

function stats(rows, label) {
  const n = rows.length;
  if (!n) {
    return { label, n: 0, wins: 0, losses: 0, win_rate_pct: null, pnl_cents: 0, roi_pct: null, avg_price_cents: null };
  }
  const wins = rows.filter((x) => x.won).length;
  const pnl = rows.reduce((t, x) => t + x.pnl, 0);
  const cost = rows.reduce((t, x) => t + x.cost, 0);
  return {
    label, n, wins, losses: n - wins,
    win_rate_pct: r1((100 * wins) / n),
    pnl_cents: Math.round(pnl),
    roi_pct: cost ? r1((100 * pnl) / cost) : null,
    avg_price_cents: r1(rows.reduce((t, x) => t + x.price, 0) / n),
  };
}

const line = (r) =>
  `${String(r.label).padEnd(38)} n=${String(r.n).padStart(3)} ` +
  `${String(r.wins).padStart(3)}W-${String(r.losses).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  pnl ${String(r.pnl_cents).padStart(6)}c  ` +
  `roi ${String(r.roi_pct).padStart(6)}%  px ${String(r.avg_price_cents).padStart(5)}c`;

// ---------------------------------------------------------------- book rows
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
  const ask = taker ? entry : Number.isFinite(mid) ? Math.min(99, Math.ceil(2 * mid - entry)) : entry;
  const bid = taker ? Number.isFinite(mid) ? Math.max(1, Math.floor(2 * mid - entry)) : entry : entry;
  const spread = Math.max(0, ask - bid);
  const fee = takerFeeCents(contracts, ask);
  const cost = contracts * ask + fee;
  const edge = fair - ask;
  book.push({
    src: 'book',
    lane: p.entry_lane ?? 'unknown',
    tour: p.tour_group ?? 'unknown',
    price: ask,
    fair,
    edge: r2(edge),
    ev: ask ? r2(((edge - fee / contracts) / ask) * 100) : 0,
    spread,
    won, contracts, cost,
    pnl: won ? contracts * 100 - cost : -cost,
  });
}

// -------------------------------------------------------------- ledger rows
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
  if (String(r.series_ticker).includes('DOUBLES')) continue;
  const aFavoured = Number(r.predicted_prob_a) >= 50;
  const fair = aFavoured ? Number(r.predicted_prob_a) : 100 - Number(r.predicted_prob_a);
  const mid = aFavoured ? Number(r.kalshi_prob_a) : 100 - Number(r.kalshi_prob_a);
  const spread = spreadByTour[r.tour_group] ?? 4;
  const ask = Math.min(99, Math.ceil(mid + spread / 2));
  const won = aFavoured === (r.actual_winner === r.player_a_name);
  const contracts = 1;
  const fee = takerFeeCents(contracts, ask);
  const cost = contracts * ask + fee;
  const edge = fair - ask;
  ledgerRows.push({
    src: 'ledger',
    prematch: r.scored === true,
    event_ticker: r.event_ticker,
    tour: r.tour_group ?? 'unknown',
    price: ask,
    fair,
    edge: r2(edge),
    ev: ask ? r2(((edge - fee / contracts) / ask) * 100) : 0,
    spread,
    won, contracts, cost,
    pnl: won ? contracts * 100 - cost : -cost,
  });
}

const ledgerPre = ledgerRows.filter((r) => r.prematch);
const ledgerInPlay = ledgerRows.filter((r) => !r.prematch);

const doubled = ledger.filter((r) => String(r.series_ticker).includes('DOUBLES') && r.actual_winner);
const doubles = [];
for (const r of doubled) {
  const aFavoured = Number(r.predicted_prob_a) >= 50;
  const fair = aFavoured ? Number(r.predicted_prob_a) : 100 - Number(r.predicted_prob_a);
  const mid = aFavoured ? Number(r.kalshi_prob_a) : 100 - Number(r.kalshi_prob_a);
  const ask = Math.min(99, Math.ceil(mid + 0.5));
  const won = aFavoured === (r.actual_winner === r.player_a_name);
  const fee = takerFeeCents(1, ask);
  const cost = ask + fee;
  doubles.push({ won, pnl: won ? 100 - cost : -cost, cost, price: ask });
}

// ---------------------------------------------------------------- subsets
function subset(label, filter) {
  const b = book.filter(filter);
  const l = ledgerPre.filter(filter);
  const s = stats(b, `${label}, book`);
  const t = stats(l, `${label}, ledger pre-match`);
  return {
    label,
    book: s,
    ledger: t,
    combined: stats([...b, ...l], label),
  };
}

const tests = {
  all_at_ask: subset('everything at the Ask', () => true),
  // The price floor refuses these.
  price_0_25: subset('ask 0-25c (floor refuses)', (r) => r.price < 25),
  price_25_40: subset('ask 25-40c (floor refuses)', (r) => r.price >= 25 && r.price < 40),
  // The price cap refuses these.
  price_85_92: subset('ask 85-92c (cap refuses)', (r) => r.price > 85 && r.price <= 92),
  price_92_100: subset('ask 92-100c (cap refuses)', (r) => r.price > 92),
  // The confidence floor refuses these.
  conf_50_60: subset('fair 50-60% (conf refuses)', (r) => r.fair >= 50 && r.fair < 60),
  conf_60_68: subset('fair 60-68% (conf refuses)', (r) => r.fair >= 60 && r.fair < 68),
  // The edge floor refuses these.
  edge_0_5: subset('edge 0-5c (edge floor)', (r) => r.edge >= 0 && r.edge < 5),
  edge_5_7_5: subset('edge 5-7.5c (edge floor)', (r) => r.edge >= 5 && r.edge < 7.5),
  // The EV floor refuses these.
  ev_under_25_edge_10: subset(
    'EV <25% with edge >=10c',
    (r) => r.edge >= 10 && r.ev < 25 && r.price >= 40 && r.price <= 85
  ),
  // The spread cap refuses these.
  spread_over_4: subset('spread >4c', (r) => r.spread > 4),
  // Price pockets, for context.
  price_55_75: subset('ask 55-75c pocket', (r) => r.price >= 55 && r.price < 75),
  price_75_92: subset('ask 75-92c pocket', (r) => r.price >= 75 && r.price <= 92),
  // In-play rows, which the history says are stale.
  in_play_75_up: (() => {
    const rows = ledgerInPlay.filter((r) => r.price >= 75);
    return {
      label: 'in-play, ask 75c+',
      book: stats([], 'in-play, book'),
      ledger: stats(rows, 'in-play, ask 75c+'),
      combined: stats(rows, 'in-play, ask 75c+'),
    };
  })(),
};

const out = {
  generated_at: new Date().toISOString(),
  question: 'Which refused bets would have paid if bought at the Ask and held to the result?',
  samples: {
    book_closed_fills: book.length,
    ledger_graded_events: ledgerRows.length,
    ledger_prematch: ledgerPre.length,
    ledger_in_play: ledgerInPlay.length,
    doubles_rows: doubles.length,
  },
  fee_formula: 'ceil(0.07 * contracts * p * (1-p) * 100) cents',
  limits: [
    'The book holds only markets the old gate already bought, so its population is not random.',
    'The ledger Ask is the recorded mid plus half the measured tour spread, not a recorded Ask.',
    'The ledger pre-match set is 57 events. The in-play rows carry a stale model fair and are shown apart.',
    'A result is held to settlement. Target and stop exits are not replayed here.',
  ],
  tests,
  doubles: stats(doubles, 'doubles at the Ask'),
  verdicts: Object.values(tests).map((t) => ({
    label: t.label,
    n: t.combined.n,
    pnl_cents: t.combined.pnl_cents,
    roi_pct: t.combined.roi_pct,
  })),
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2), 'utf8');

console.log(`book ${book.length} closed fills, ledger ${ledgerPre.length} pre-match picks, ${ledgerInPlay.length} in-play rows\n`);
console.log('refused bucket'.padEnd(38), 'book'.padEnd(30), 'ledger pre-match');
for (const key of Object.keys(tests)) {
  const t = tests[key];
  const b = t.book?.n ? `${t.book.n} bets, ${t.book.pnl_cents}c, ${t.book.roi_pct}%` : 'no data';
  const l = t.ledger?.n ? `${t.ledger.n} bets, ${t.ledger.pnl_cents}c, ${t.ledger.roi_pct}%` : 'no data';
  console.log(`${t.label.padEnd(38)} ${b.padEnd(30)} ${l}`);
}
console.log('\ndoubles at the Ask: ' + line(out.doubles));
console.log('\nwrote', OUT);
