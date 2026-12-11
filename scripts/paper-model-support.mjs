#!/usr/bin/env node
// Test the model-support gate on the closed paper book.
//
//   node scripts/paper-model-support.mjs [--book-file=PATH] [--book-url=URL]
//
// Rule: a series with no model prediction row is not a model pick. The gate
// skips any DOUBLES series on every lane. The prediction ledger has no doubles
// row, so a doubles price has no model support behind it.
//
// Population and lane labels match scripts/paper-gate-cohorts.mjs, so the
// accepted book is the same 40 fills. A gate is adopted only when it removes
// fewer winning fills than it removes losing ones, keeps a real sample, and
// raises both win rate and PnL.
//
// Win = realized_pnl_cents > 0 (the Paper page count). The chronological split
// is fixed at the median opened_at, fit first, test second.

import fs from 'node:fs';

const args = process.argv.slice(2);
const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const BOOK_URL = value('--book-url');
const BOOK_FILE = value('--book-file') ?? 'data/paper_portfolio.json';
const LEDGER_FILE = value('--ledger-file') ?? 'data/prediction_ledger.json';
const day = new Date().toISOString().slice(0, 10);
const OUT = value('--out') ?? `out/paper-model-support-${day}.json`;

const PRICE_FLOOR = 40;
const PRICE_TOP = 85;
const EDGE_CAP = 20;
const BAND_EDGE_CAP = { below: 50, max: 10 };
const FAIR_FLOOR = 55;
const MARGIN = 0;
const PICK_CONFIDENCE = 68;
const EDGE_FLOOR = { ITF: 5, other: 7.5 };

const round1 = (x) => Math.round(x * 10) / 10;

async function loadBook() {
  let raw;
  let source;
  if (BOOK_URL) {
    const res = await fetch(BOOK_URL, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`book HTTP ${res.status}`);
    raw = await res.json();
    source = BOOK_URL;
  } else {
    raw = JSON.parse(fs.readFileSync(BOOK_FILE, 'utf8'));
    source = BOOK_FILE;
  }
  const list = Array.isArray(raw) ? raw : raw.positions ?? raw.closed_positions ?? [];
  const byId = new Map();
  for (const p of list) {
    const prev = byId.get(p.id);
    if (!prev || String(p.archived_at ?? '') > String(prev.archived_at ?? '')) byId.set(p.id, p);
  }
  return { rows: [...byId.values()], source, raw_count: list.length };
}

const isClosed = (p) =>
  Boolean(p.closed_at) &&
  ['exited_tp', 'exited_sl', 'exited_trail', 'exited_timeout', 'settled_win', 'settled_loss'].includes(
    p.status
  );

function lane(p) {
  if (p.entry_lane) return p.entry_lane;
  if (String(p.id).startsWith('paper_arb')) return 'arb';
  if ((p.rationale || '').includes('Cross-Feed Arbitrage')) return 'arb';
  return 'value';
}

const price = (p) => Number(p.entry_price_cents);
const fair = (p) => Number(p.model_fair_prob);
const edge = (p) => Number(p.edge_at_entry_cents ?? 0);
const won = (p) => Number(p.realized_pnl_cents) > 0;
const pnl = (p) => Number(p.realized_pnl_cents) || 0;
const cost = (p) => Number(p.total_cost_cents) || 0;

// The same test as paperMarketSupportIssue in server.ts.
const doublesMarket = (p) => /DOUBLES/.test(String(p.series_ticker || '').toUpperCase());

function stats(rows) {
  const n = rows.length;
  const w = rows.filter(won).length;
  const money = rows.reduce((t, p) => t + pnl(p), 0);
  const spent = rows.reduce((t, p) => t + cost(p), 0);
  return {
    n,
    wins_count: w,
    losses_count: n - w,
    win_rate_pct: n ? round1((100 * w) / n) : null,
    pnl_cents: money,
    roi_pct: spent ? round1((100 * money) / spent) : null,
    wilson_95:
      n && w > 0 && w < n
        ? wilson(w, n)
        : null,
  };
}

// Wilson score interval for the win rate, 95%.
function wilson(w, n) {
  const z = 1.959963984540054;
  const p = w / n;
  const denom = 1 + (z * z) / n;
  const centre = p + (z * z) / (2 * n);
  const spread = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  return [round1((100 * (centre - spread)) / denom), round1((100 * (centre + spread)) / denom)];
}

function valueGateIssues(p) {
  const issues = [];
  if (price(p) < PRICE_FLOOR || price(p) > PRICE_TOP) issues.push('price-band');
  if (edge(p) > EDGE_CAP) issues.push('edge-cap');
  if (price(p) < BAND_EDGE_CAP.below && edge(p) > BAND_EDGE_CAP.max) issues.push('band-edge-cap');
  if (fair(p) - price(p) < MARGIN) issues.push('margin');
  if (fair(p) < FAIR_FLOOR) issues.push('fair-floor');
  if (fair(p) < PICK_CONFIDENCE) issues.push('confidence');
  const floor = p.tour_group === 'ITF' ? EDGE_FLOOR.ITF : EDGE_FLOOR.other;
  if (edge(p) < floor) issues.push('edge-floor');
  return issues;
}

function arbGateIssues(p) {
  const issues = [];
  if (price(p) < PRICE_FLOOR || price(p) > PRICE_TOP) issues.push('price-band');
  if (edge(p) > EDGE_CAP) issues.push('edge-cap');
  if (edge(p) < 7.5) issues.push('edge-floor');
  if (price(p) < BAND_EDGE_CAP.below && edge(p) > BAND_EDGE_CAP.max) issues.push('band-edge-cap');
  if (fair(p) - price(p) < MARGIN) issues.push('margin');
  if (fair(p) < FAIR_FLOOR) issues.push('fair-floor');
  if (p.tour_group !== 'ITF') issues.push('arb-non-itf-only');
  return issues;
}

const book = await loadBook();
const closed = book.rows
  .filter(isClosed)
  .filter((p) => Number.isFinite(price(p)) && Number.isFinite(fair(p)));

const valueLane = closed.filter((p) => lane(p) === 'value');
const anytimeLane = closed.filter((p) => lane(p) === 'anytime-profit');
const arbLane = closed.filter((p) => lane(p) === 'arb');
const momentumLane = closed.filter((p) => lane(p) === 'momentum');

const before = [
  ...valueLane.filter((p) => valueGateIssues(p).length === 0),
  ...anytimeLane.filter((p) => price(p) >= PRICE_FLOOR && fair(p) >= FAIR_FLOOR),
  ...arbLane.filter((p) => arbGateIssues(p).length === 0),
  ...momentumLane,
];
const after = before.filter((p) => !doublesMarket(p));
const dropped = before.filter(doublesMarket);

const sorted = [...closed].sort((a, b) => String(a.opened_at).localeCompare(String(b.opened_at)));
const cut = Math.floor(sorted.length / 2);
const fitCut = sorted[cut]?.opened_at ?? null;
const fitOf = (rows) => rows.filter((p) => String(p.opened_at) < String(fitCut));
const testOf = (rows) => rows.filter((p) => String(p.opened_at) >= String(fitCut));

// Ledger coverage: the independent reason the gate exists. Count the graded
// rows per series and flag which closed series have no row at all.
let ledgerSeries = {};
if (fs.existsSync(LEDGER_FILE)) {
  const ledger = JSON.parse(fs.readFileSync(LEDGER_FILE, 'utf8'));
  const records = ledger.records ?? [];
  for (const r of records) {
    const s = r.series_ticker || 'unknown';
    ledgerSeries[s] = ledgerSeries[s] || { rows: 0, graded: 0 };
    ledgerSeries[s].rows += 1;
    if (r.status === 'right' || r.status === 'wrong') ledgerSeries[s].graded += 1;
  }
}
const closedSeries = [...new Set(closed.map((p) => p.series_ticker).filter(Boolean))].sort();

const report = {
  generated_at: new Date().toISOString(),
  source: book.source,
  raw_count: book.raw_count,
  rule: 'skip DOUBLES series on every lane: the model ledger has no prediction row for them',
  full_book: stats(closed),
  doubles_cohort: stats(closed.filter(doublesMarket)),
  singles_book: stats(closed.filter((p) => !doublesMarket(p))),
  accepted_before: stats(before),
  accepted_after: stats(after),
  gate_removed: {
    fills: stats(dropped),
    detail: dropped.map((p) => ({
      opened_at: p.opened_at,
      lane: lane(p),
      series_ticker: p.series_ticker,
      entry_price_cents: price(p),
      fair_pct: fair(p),
      edge_cents: edge(p),
      pnl_cents: pnl(p),
    })),
  },
  delta: {
    n: after.length - before.length,
    win_rate_pts: round1((after.length ? after.filter(won).length * 100 / after.length : 0) -
      (before.length ? before.filter(won).length * 100 / before.length : 0)),
    pnl_cents: after.reduce((t, p) => t + pnl(p), 0) - before.reduce((t, p) => t + pnl(p), 0),
  },
  split: {
    cut_opened_at: fitCut,
    accepted_before_fit: stats(fitOf(before)),
    accepted_before_test: stats(testOf(before)),
    accepted_after_fit: stats(fitOf(after)),
    accepted_after_test: stats(testOf(after)),
  },
  ledger_support: {
    ledger_file: LEDGER_FILE,
    closed_series_without_any_row: closedSeries.filter((s) => !ledgerSeries[s]),
    by_series: Object.fromEntries(closedSeries.map((s) => [s, ledgerSeries[s] ?? { rows: 0, graded: 0 }])),
  },
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2));

const line = (name, s) =>
  `${name.padEnd(30)} n=${String(s.n).padStart(3)}  ${s.wins_count}W-${s.losses_count}L  ` +
  `${String(s.win_rate_pct ?? 0).padStart(5)}%  pnl=${String(s.pnl_cents).padStart(6)}c  roi=${s.roi_pct}%` +
  (s.wilson_95 ? `  wilson=[${s.wilson_95.join(', ')}]` : '');

console.log(`book: ${BOOK_URL ?? BOOK_FILE}`);
console.log(line('closed book', report.full_book));
console.log(line('doubles cohort', report.doubles_cohort));
console.log(line('singles book', report.singles_book));
console.log('');
console.log(line('accepted before', report.accepted_before));
console.log(line('accepted after', report.accepted_after));
console.log(line('gate removed', report.gate_removed.fills));
console.log(
  `delta: n ${report.delta.n}, win ${report.delta.win_rate_pts} pts, pnl ${report.delta.pnl_cents}c`
);
console.log('');
console.log('chronological split at ' + fitCut);
console.log(line('  before, fit', report.split.accepted_before_fit));
console.log(line('  before, test', report.split.accepted_before_test));
console.log(line('  after, fit', report.split.accepted_after_fit));
console.log(line('  after, test', report.split.accepted_after_test));
console.log('');
console.log('closed series with no model row:', report.ledger_support.closed_series_without_any_row.join(', ') || 'none');
console.log(`wrote ${OUT}`);
