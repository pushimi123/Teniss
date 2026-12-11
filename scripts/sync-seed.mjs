// Keep the deploy seed equal to the live paper book.
//
// The worker keeps the book in D1, and worker/seed.json is only used for a cold
// start. That seed drifted from the live book twice, so this script does the
// whole job in one run:
//   1. GET the live book from production.
//   2. Rewrite data/paper_portfolio.json in the stored shape.
//   3. Rebuild worker/seed.json and worker/dist/entry.js.
//   4. Boot the built worker with an empty D1 and fail unless the restored book
//      matches the live book.
//
// Run: node scripts/sync-seed.mjs [baseUrl]
// The book is written only when the live reply passes the sanity checks, and
// never when it holds fewer closed fills than the stored book.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const urlArg = args.find((a) => a.startsWith('http'));
const BASE = urlArg ?? process.env.LIVE_BASE_URL ?? 'https://court-tape-teafu1.freebuff.site';
// no_scan=1 reads the stored book and never trades it. A plain read runs a
// board scan, which can take longer than the timeout below.
const BOOK_URL = `${BASE.replace(/\/$/, '')}/api/kalshi/tennis/paper?no_scan=1`;
const storedPath = path.resolve(root, 'data/paper_portfolio.json');
const snapshotPath = path.resolve(root, 'out/live-book-latest.json');

// The keys server.ts loads from disk. Everything else in the API reply is
// derived for display (stats, gate replay, deploy room) and must not be baked.
const STORED_KEYS = [
  'bot_enabled',
  'starting_bankroll_cents',
  'cash_cents',
  'realized_pnl_cents',
  'total_fees_cents',
  'deposits',
  'open_positions',
  'closed_positions',
  'trade_history',
  'equity_curve',
  'archive_stats',
  'last_tick_at',
  'last_action_summary',
  // Learned board knowledge: which series to read first, and the futures rows
  // the board already holds. A seed without them starts the board blind.
  'series_activity',
  'futures_board',
];
const STORED_VERSION = 1;

function fail(message) {
  console.error(`sync-seed: ${message}`);
  process.exit(1);
}

let live;
try {
  const res = await fetch(BOOK_URL, {
    headers: { 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) fail(`${BOOK_URL} returned ${res.status}`);
  live = await res.json();
} catch (error) {
  fail(`cannot read the live book: ${error instanceof Error ? error.message : error}`);
}

// A half-written or error body would otherwise overwrite a good seed.
if (!Array.isArray(live.open_positions) || !Array.isArray(live.closed_positions)) {
  fail('live book has no open_positions/closed_positions arrays');
}
if (typeof live.cash_cents !== 'number' || !Number.isFinite(live.cash_cents) || live.cash_cents < 0) {
  fail(`live book cash_cents is not a usable number: ${JSON.stringify(live.cash_cents)}`);
}
const ids = [...live.open_positions, ...live.closed_positions].map((p) => p.id);
if (ids.some((id) => typeof id !== 'string' || !id)) fail('live book has a position without an id');
if (new Set(ids).size !== ids.length) fail('live book repeats a position id');

const previous = JSON.parse(fs.readFileSync(storedPath, 'utf8'));
const prevOpen = previous.open_positions?.length ?? 0;
const prevClosed = previous.closed_positions?.length ?? 0;
const nextOpen = live.open_positions.length;
const nextClosed = live.closed_positions.length;

// Same guard as the worker boot: a shorter history never replaces a longer one.
if (nextClosed < prevClosed) {
  fail(`live book has ${nextClosed} closed fills, stored book has ${prevClosed}; not writing`);
}

const next = { version: STORED_VERSION };
for (const key of STORED_KEYS) {
  if (live[key] === undefined) {
    // Keep the stored value rather than write a hole the loader would reject.
    console.warn(`sync-seed: live book has no ${key}, keeping the stored value`);
    next[key] = previous[key];
  } else {
    next[key] = live[key];
  }
}
next.updated_at = new Date().toISOString();

fs.mkdirSync(path.dirname(snapshotPath), { recursive: true });
fs.writeFileSync(snapshotPath, JSON.stringify(live, null, 2) + '\n', 'utf8');
fs.writeFileSync(storedPath, JSON.stringify(next, null, 2) + '\n', 'utf8');

// Build first: the check boots the bundle, and the bundle carries seed.json.
execFileSync(process.execPath, ['worker/build.mjs'], { cwd: root, stdio: 'inherit' });

const gate = live.gate_win_rate?.accepted_all_lanes ?? {};
console.log(
  [
    `sync-seed: ${BOOK_URL}`,
    `open ${prevOpen} -> ${nextOpen}, closed ${prevClosed} -> ${nextClosed}, cash ${previous.cash_cents} -> ${next.cash_cents}c`,
    `live build gate ${gate.wins ?? '?'}W-${gate.losses ?? '?'}L (${gate.win_rate_pct ?? '?'}%, ${gate.fills ?? '?'} fills); the restore check recomputes it with the local rule file`,
    `stored ${path.relative(root, storedPath)}, snapshot ${path.relative(root, snapshotPath)}`,
  ].join('\n')
);

try {
  execFileSync(process.execPath, ['scripts/verify-seed-restore.mjs', snapshotPath], {
    cwd: root,
    stdio: 'inherit',
  });
} catch {
  fail('cold-start restore does not match the live book');
}

console.log('sync-seed: seed matches the live book on a cold start');
