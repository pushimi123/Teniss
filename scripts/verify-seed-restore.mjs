// Cold-start restore check for worker/seed.json.
//
// The deployed worker keeps the paper book in D1. This script boots the same
// built worker with an empty, in-memory D1 stub, so boot() has to fall back to
// the baked seed. The response must then match the live book: same open count,
// same cash, same closed fills and the same gate win rate.
//
// Run after `node worker/build.mjs`:
//   node scripts/verify-seed-restore.mjs [live-book.json]

import fs from 'node:fs';
// boot() replaces globalThis.process with a stub, so keep the real exit here.
const realExit = process.exit.bind(process);
import worker from '../worker/dist/entry.js';

const livePath = process.argv[2] ?? 'out/live-book-1210b.json';
const live = JSON.parse(fs.readFileSync(livePath, 'utf8'));

// The gate block in a live reply is computed by the deployed build, which can
// be one rule change behind the working tree. Recompute the expected gate from
// the live closed positions with the shared rule file, so the check tests the
// book itself and not the age of the deployed build.
const rule = JSON.parse(fs.readFileSync(new URL('../shared/arb-exit-bands.json', import.meta.url), 'utf8'));
const FLOOR = Number(rule.entry_floor_cents);
const MAX_EDGE = Number(rule.max_edge_cents);
const MARGIN = Number(rule.min_entry_margin_cents);
const MIN_FAIR = Number(rule.min_model_fair_prob ?? 0);
// The gate also keeps a lane edge floor: 5c for ITF and the arb eligibility
// floor for every other tour.
const MIN_EDGE = Number(rule.arb_min_edge_cents ?? 7.5);
// Under this price the model edge must be capped: the one condition the split
// kept. The check reads it from the same file the runtime does.
const BAND = rule.band_edge_cap ?? null;
const accepted = live.closed_positions.filter((p) => {
  const edge = Number(p.edge_at_entry_cents ?? 0);
  const edgeFloor = p.tour_group === 'ITF' ? 5 : MIN_EDGE;
  return (
    p.entry_price_cents >= FLOOR &&
    Number(p.model_fair_prob ?? 0) >= MIN_FAIR &&
    edge <= MAX_EDGE &&
    edge >= edgeFloor &&
    Number(p.model_fair_prob ?? 0) - p.entry_price_cents >= MARGIN &&
    (!BAND || p.entry_price_cents >= BAND.below_price_cents || edge <= BAND.max_edge_cents)
  );
});
// Same outcome rule as server.ts paperPositionResult: a take-profit exit, a
// settled win or a positive P&L is a win; a settled loss, a stop-loss or a
// negative P&L is a loss; a void refund and a break-even exit are neither.
const outcome = (p) => {
  if (p.status === 'void_refund') return 'flat';
  const pnl = p.realized_pnl_cents ?? 0;
  if (p.status === 'exited_tp' || p.status === 'settled_win') return 'win';
  if (p.status === 'settled_loss' || p.status === 'exited_sl') return 'loss';
  if (pnl > 0) return 'win';
  if (pnl < 0) return 'loss';
  return 'flat';
};
const acceptedWins = accepted.filter((p) => outcome(p) === 'win').length;
const acceptedDecisive = accepted.filter((p) => outcome(p) !== 'flat').length;
const expectedGate = {
  fills: accepted.length,
  wins: acceptedWins,
  losses: acceptedDecisive - acceptedWins,
  win_rate_pct: acceptedDecisive
    ? Math.round((1000 * acceptedWins) / acceptedDecisive) / 10
    : 0,
};

// The worker only touches D1 through this small surface: CREATE TABLE once,
// SELECT/INSERT on files, and the paper lock table. Anything else is a bug in
// this harness, so it throws instead of silently passing.
class MemoryD1 {
  constructor() {
    this.files = new Map();
    this.locks = new Map();
  }
  prepare(sql) {
    const files = this.files;
    const locks = this.locks;
    return {
      args: [],
      bind(...args) {
        this.args = args;
        return this;
      },
      async run() {
        const a = this.args;
        if (/^CREATE (TABLE|INDEX)/i.test(sql)) return { success: true };
        if (/INSERT INTO files/i.test(sql)) {
          files.set(a[0], a[1]);
          return { success: true };
        }
        if (/INSERT INTO book_locks/i.test(sql)) {
          const [name, owner, expires] = a;
          const now = a[3];
          const held = locks.get(name);
          if (!held || held.expires_at < now) locks.set(name, { owner, expires_at: expires });
          return { success: true };
        }
        if (/DELETE FROM book_locks/i.test(sql)) {
          if (locks.get(a[0])?.owner === a[1]) locks.delete(a[0]);
          return { success: true };
        }
        throw new Error('MemoryD1 has no run() for: ' + sql.slice(0, 80));
      },
      async all() {
        if (/SELECT name, data FROM files/i.test(sql)) {
          return { results: [...files].map(([name, data]) => ({ name, data })) };
        }
        throw new Error('MemoryD1 has no all() for: ' + sql.slice(0, 80));
      },
      async first() {
        const a = this.args;
        if (/SELECT data FROM files WHERE name/i.test(sql)) {
          return files.has(a[0]) ? { data: files.get(a[0]) } : null;
        }
        if (/SELECT owner FROM book_locks/i.test(sql)) {
          return locks.has(a[0]) ? { owner: locks.get(a[0]).owner } : null;
        }
        throw new Error('MemoryD1 has no first() for: ' + sql.slice(0, 80));
      },
    };
  }
}

const env = {
  DB: new MemoryD1(),
  // No asset bundle in this test. Only /api/ is called.
  ASSETS: { fetch: async () => new Response('not found', { status: 404 }) },
};

const response = await worker.fetch(
  new Request('http://cold-start.local/api/kalshi/tennis/paper?no_scan=1'),
  env,
  { waitUntil() {} }
);
const raw = await response.text();
let book = {};
try {
  book = JSON.parse(raw);
} catch {
  book = {};
}

const gates = (b) => b.gate_win_rate?.accepted_all_lanes ?? {};
const rows = {
  status: response.status,
  open_positions: book.open_positions?.length,
  cash_cents: book.cash_cents,
  starting_bankroll_cents: book.starting_bankroll_cents,
  closed_positions: book.closed_positions?.length,
  deposits: book.deposits?.length,
  gate_fills: gates(book).fills,
  gate_wins: gates(book).wins,
  gate_losses: gates(book).losses,
  gate_win_rate_pct: gates(book).win_rate_pct,
  gate_rule: book.gate_win_rate?.rule,
};
const expected = {
  status: 200,
  open_positions: live.open_positions.length,
  cash_cents: live.cash_cents,
  starting_bankroll_cents: live.starting_bankroll_cents,
  closed_positions: live.closed_positions.length,
  deposits: live.deposits?.length,
  gate_fills: expectedGate.fills,
  gate_wins: expectedGate.wins,
  gate_losses: expectedGate.losses,
  gate_win_rate_pct: expectedGate.win_rate_pct,
};

const mismatches = Object.keys(expected).filter((k) => rows[k] !== expected[k]);
const openIdsRestored = new Set((book.open_positions ?? []).map((p) => p.id));
const openIdsLost = live.open_positions.map((p) => p.id).filter((id) => !openIdsRestored.has(id));

const report = {
  live_book: livePath,
  seed_source: 'data/paper_portfolio.json, baked into worker/seed.json',
  gate_rule_file: {
    entry_floor_cents: FLOOR,
    min_model_fair_prob: MIN_FAIR,
    max_edge_cents: MAX_EDGE,
    min_entry_margin_cents: MARGIN,
  },
  live_reply_gate: live.gate_win_rate?.accepted_all_lanes ?? null,
  restored: rows,
  // A 500 carries the reason in the body. Keep it, so a failed restore names
  // its cause instead of only showing the status.
  error_body: response.status >= 400 ? raw.slice(0, 600) : null,
  expected,
  open_ids_missing: openIdsLost,
  mismatches,
  passed: mismatches.length === 0 && openIdsLost.length === 0,
};
console.log(JSON.stringify(report, null, 2));
realExit(report.passed ? 0 : 1);
