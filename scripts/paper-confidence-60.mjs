#!/usr/bin/env node
// Test the 60% model-confidence rule on the closed paper book.
//
//   node scripts/paper-confidence-60.mjs [--book-url=URL] [--book-file=PATH]
//
// The rule is the one the prediction ledger uses: a plain value pick must
// reach 60% model confidence. On a paper position the model confidence is the
// stored model_fair_prob for the side that was bought. kalshi_mid_at_entry is
// used only to show the fill was a value fill (fair above the mid) and to
// compare the entry edge of the kept and dropped rows.
//
// Win = the closed fill made money (realized_pnl_cents > 0), which is the same
// count the Paper page shows. PnL is the sum of realized_pnl_cents, fees
// included. The split is chronological by opened_at and fixed before scoring.
//
// This script does not change the gate. It reports, and the doc states whether
// the book agrees with the ledger.

import fs from 'node:fs';

const args = process.argv.slice(2);
const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const BOOK_URL = value('--book-url');
const BOOK_FILE = value('--book-file') ?? 'data/paper_portfolio.json';
const FLOOR = 60;
const day = new Date().toISOString().slice(0, 10);
const OUT = `out/paper-confidence-${FLOOR}-${day}.json`;

const round1 = (x) => Math.round(x * 10) / 10;
const round2 = (x) => Math.round(x * 100) / 100;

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
  // The archive route returns one entry per archive event; the same position
  // can appear twice. Keep the newest copy of each id.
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
const fair = (p) => Number(p.model_fair_prob);
const mid = (p) => Number(p.kalshi_mid_at_entry);
const price = (p) => Number(p.entry_price_cents);
const edge = (p) => Number(p.edge_at_entry_cents ?? 0);
const won = (p) => Number(p.realized_pnl_cents) > 0;
const pnl = (p) => Number(p.realized_pnl_cents) || 0;

function stats(rows) {
  const n = rows.length;
  const w = rows.filter(won).length;
  const money = rows.reduce((t, p) => t + pnl(p), 0);
  const cost = rows.reduce((t, p) => t + (Number(p.total_cost_cents) || 0), 0);
  const edgeSum = rows.reduce((t, p) => t + edge(p), 0);
  return {
    n,
    wins: w,
    losses: n - w,
    win_rate_pct: n ? round1((100 * w) / n) : null,
    pnl_cents: money,
    roi_pct: cost ? round1((100 * money) / cost) : null,
    avg_entry_edge_cents: n ? round2(edgeSum / n) : null,
  };
}

// The shipped gate, so the rule is also read on the population it would touch.
const inGate = (p) =>
  price(p) >= 40 &&
  price(p) <= 85 &&
  edge(p) <= 10 &&
  (price(p) >= 50 || edge(p) <= 8) &&
  fair(p) - price(p) >= 0 &&
  fair(p) >= 55 &&
  (p.tour_group === 'ITF' ? edge(p) >= 5 : edge(p) >= 7.5);

function split(rows, frac) {
  const sorted = [...rows].sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
  const cut = Math.floor(sorted.length * frac);
  return { tune: sorted.slice(0, cut), hold: sorted.slice(cut) };
}

function splitReport(rows, frac) {
  const { tune, hold } = split(rows, frac);
  const kept = (r) => r.filter((p) => fair(p) >= FLOOR);
  return {
    split: `${Math.round(frac * 100)}/${Math.round((1 - frac) * 100)}`,
    tuning_before: stats(tune),
    tuning_after: stats(kept(tune)),
    holdout_before: stats(hold),
    holdout_after: stats(kept(hold)),
    holdout_from: hold[0]?.opened_at ?? null,
  };
}

const book = await loadBook();
const closed = book.rows
  .filter(isClosed)
  .filter((p) => Number.isFinite(fair(p)) && Number.isFinite(mid(p)))
  .sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));

const kept = closed.filter((p) => fair(p) >= FLOOR);
const dropped = closed.filter((p) => fair(p) < FLOOR);
const gate = closed.filter(inGate);
const gateKept = gate.filter((p) => fair(p) >= FLOOR);

const bands = [
  [0, 55],
  [55, 60],
  [60, 68],
  [68, 101],
].map(([lo, hi]) => ({
  band: `${lo}-${hi === 101 ? '100' : hi}`,
  ...stats(closed.filter((p) => fair(p) >= lo && fair(p) < hi)),
}));

const valueAboveMid = kept.filter((p) => fair(p) > mid(p)).length;

const report = {
  generated_at: new Date().toISOString(),
  source: book.source,
  archive_rows: book.raw_count,
  unique_closed: book.rows.filter(isClosed).length,
  scored_rows: closed.length,
  rule: `keep only fills with model_fair_prob >= ${FLOOR}`,
  drop_count: dropped.length,
  before: stats(closed),
  after: stats(kept),
  dropped: stats(dropped),
  bands,
  kept_fair_above_mid: valueAboveMid,
  gate_population: {
    before: stats(gate),
    after: stats(gateKept),
    dropped: stats(gate.filter((p) => fair(p) < FLOOR)),
  },
  splits: [splitReport(closed, 0.7), splitReport(closed, 0.5)],
};

const agrees =
  report.after.win_rate_pct > report.before.win_rate_pct &&
  report.after.pnl_cents > report.before.pnl_cents &&
  report.splits.every(
    (s) =>
      s.holdout_after.win_rate_pct > s.holdout_before.win_rate_pct &&
      s.tuning_after.win_rate_pct > s.tuning_before.win_rate_pct
  );

const rate68 = bands.find((b) => b.band === '68-100');
const rate60 = bands.find((b) => b.band === '60-68');
report.verdict = {
  book_agrees_with_ledger: agrees,
  floor_decision:
    agrees && rate68.win_rate_pct !== null && rate68.win_rate_pct > report.after.win_rate_pct
      ? `keep ${'68'}%: the 68-100 band wins ${rate68.win_rate_pct}% against ${rate60.win_rate_pct}% in the 60-67.9 band`
      : agrees
        ? 'the 60% floor lifts the closed book; the 68% floor is not better on this sample'
        : 'the 60% floor does not lift the closed book; keep the current floor',
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2), 'utf8');

const line = (label, r) =>
  `${label.padEnd(26)} n=${String(r.n).padStart(3)} ${String(r.wins).padStart(3)}W-${String(r.losses).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  pnl ${String(r.pnl_cents).padStart(6)}c  roi ${String(r.roi_pct).padStart(5)}%  edge ${r.avg_entry_edge_cents}c`;
console.log(`book: ${book.source}`);
console.log(
  `rows: ${book.raw_count} archived, ${report.unique_closed} unique closed, ${closed.length} with fair and mid`
);
console.log(line('before', report.before));
console.log(line(`after fair>=${FLOOR}`, report.after));
console.log(line('dropped', report.dropped));
console.log(`drops ${report.drop_count} of ${closed.length}; ${valueAboveMid} kept fills are value fills (fair above the mid)`);
console.log('\nbands');
for (const b of bands) console.log(line(b.band, b));
console.log('\ncurrent gate population');
console.log(line('gate before', report.gate_population.before));
console.log(line(`gate fair>=${FLOOR}`, report.gate_population.after));
console.log(line('gate dropped', report.gate_population.dropped));
console.log('\ntime splits');
for (const s of report.splits) {
  console.log(s.split);
  console.log(line('  tuning before', s.tuning_before));
  console.log(line('  tuning after', s.tuning_after));
  console.log(line('  holdout before', s.holdout_before));
  console.log(line('  holdout after', s.holdout_after), ' from', s.holdout_from);
}
console.log('\nverdict:', JSON.stringify(report.verdict));
console.log('wrote', OUT);
