// Test the entry gate against the markets' real settlement results.
//
// The win-rate holdout scores a fill as a win when its recorded exit P&L is
// above zero. That measures the exit rule too. This script asks a different
// question: of the fills the gate keeps, how many actually won the match? A
// fill that the stop turned into a loss but whose side won is a real win, and
// a take-profit that banked a fill whose side later lost is not.
//
// It fetches each closed market's result from Kalshi once, caches it in
// fixtures/market-results-1210.json, and compares the kept fills with the
// fills the margin rejects.
//
// Run: node scripts/margin-settlement-check.mjs [--refresh] [book.json]

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const bookPath = path.resolve(
  root,
  args.find((a) => a.endsWith('.json')) ?? 'fixtures/paper-book-1210.json'
);
const cachePath = path.resolve(root, 'fixtures/market-results-1210.json');
const outputPath = path.resolve(root, 'out/margin-settlement-1210.json');
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2/markets/';

// This is the 10 Dec test of the 8c margin at the 30c floor. The numbers are
// pinned here on purpose: a later live-gate change must not rewrite the
// evidence that the margin won no more matches.
const FLOOR = 30;
const MAX_EDGE = 10;
const MARGIN = 8;

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const fills = [...book.closed_positions].sort(
  (a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at)
);

const price = (p) => Number(p.entry_price_cents);
const edge = (p) => Number(p.edge_at_entry_cents ?? 0);
const fair = (p) => Number(p.model_fair_prob ?? 0);
const accepted = (p) => price(p) >= FLOOR && edge(p) <= MAX_EDGE;
const kept = (p) => accepted(p) && fair(p) - price(p) >= MARGIN;

const tickers = [...new Set(fills.filter(accepted).map((p) => p.market_ticker))];
const cache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : {};

// Fetch only what the cache lacks, unless --refresh asks for every ticker again.
async function fetchResult(ticker) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(KALSHI + encodeURIComponent(ticker), {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      const result = body.market?.result;
      return result === 'yes' || result === 'no' ? result : null;
    } catch {
      if (attempt === 2) return null;
    }
  }
  return null;
}

const missing = tickers.filter((t) => refresh || cache.results?.[t] === undefined);
const fetched = {};
let cursor = 0;
async function worker() {
  while (cursor < missing.length) {
    const ticker = missing[cursor++];
    fetched[ticker] = await fetchResult(ticker);
  }
}
await Promise.all(Array.from({ length: 6 }, worker));

const results = { ...(cache.results ?? {}), ...fetched };
const cacheBody = {
  source: 'Kalshi GET /trade-api/v2/markets/{ticker}, field market.result',
  fetched_at: new Date().toISOString(),
  book: path.relative(root, bookPath),
  tickers: Object.keys(results).length,
  results,
};
fs.mkdirSync(path.dirname(cachePath), { recursive: true });
fs.writeFileSync(cachePath, JSON.stringify(cacheBody, null, 1) + '\n', 'utf8');

const result = (p) => results[p.market_ticker] ?? null;
const known = (p) => result(p) === 'yes' || result(p) === 'no';
const wonAtSettlement = (p) => result(p) === p.side;
const recordedWin = (p) => (p.realized_pnl_cents ?? 0) > 0;
// A settled win pays 100 - price per contract; a loss costs the full entry.
const holdPnl = (p) =>
  wonAtSettlement(p)
    ? (100 - price(p)) * Number(p.contracts ?? 1) - Number(p.entry_fee_cents ?? 0)
    : -Number(p.total_cost_cents ?? price(p));

function stats(rows) {
  const settled = rows.filter(known);
  const wins = settled.filter(wonAtSettlement).length;
  const recordedWins = rows.filter(recordedWin).length;
  return {
    fills: rows.length,
    settled: settled.length,
    settled_wins: wins,
    settled_losses: settled.length - wins,
    settled_win_rate_pct: settled.length ? Math.round((1000 * wins) / settled.length) / 10 : 0,
    recorded_wins: recordedWins,
    recorded_win_rate_pct: rows.length ? Math.round((1000 * recordedWins) / rows.length) / 10 : 0,
    recorded_pnl_cents: rows.reduce((s, p) => s + (p.realized_pnl_cents ?? 0), 0),
    hold_pnl_cents: settled.reduce((s, p) => s + holdPnl(p), 0),
  };
}

function fisherTwoSided(a, b, c, d) {
  const logFact = (n) => {
    let s = 0;
    for (let i = 2; i <= n; i += 1) s += Math.log(i);
    return s;
  };
  const n = a + b + c + d;
  const row1 = a + b;
  const col1 = a + c;
  const p = (x) =>
    Math.exp(
      logFact(row1) + logFact(n - row1) + logFact(col1) + logFact(n - col1) -
        logFact(x) - logFact(row1 - x) - logFact(col1 - x) - logFact(n - row1 - col1 + x) - logFact(n)
    );
  const pObs = p(a);
  let sum = 0;
  for (let x = Math.max(0, col1 + row1 - n); x <= Math.min(row1, col1); x += 1) {
    const px = p(x);
    if (px <= pObs + 1e-12) sum += px;
  }
  return Math.min(1, sum);
}

const acceptedRows = fills.filter(accepted);
const keptRows = acceptedRows.filter(kept);
const removedRows = acceptedRows.filter((p) => !kept(p));

// Same chronological cut as the holdout script: first 70% tune, last 30% hold.
const cut = Math.ceil(fills.length * 0.7);
const cutTs = Date.parse(fills[cut].opened_at);

const keptStats = stats(keptRows);
const removedStats = stats(removedRows);
const pSettled = fisherTwoSided(
  keptStats.settled_wins,
  keptStats.settled_losses,
  removedStats.settled_wins,
  removedStats.settled_losses
);
const pRecorded = fisherTwoSided(
  keptStats.recorded_wins,
  keptStats.fills - keptStats.recorded_wins,
  removedStats.recorded_wins,
  removedStats.fills - removedStats.recorded_wins
);

const report = {
  generated_at: new Date().toISOString(),
  book: path.relative(root, bookPath),
  cache: path.relative(root, cachePath),
  rule: { entry_floor_cents: FLOOR, max_edge_cents: MAX_EDGE, min_entry_margin_cents: MARGIN },
  coverage: {
    accepted_fills: acceptedRows.length,
    with_settlement_result: acceptedRows.filter(known).length,
    without_result: acceptedRows.filter((p) => !known(p)).length,
  },
  kept: {
    ...keptStats,
    tune: stats(keptRows.filter((p) => Date.parse(p.opened_at) < cutTs)),
    holdout: stats(keptRows.filter((p) => Date.parse(p.opened_at) >= cutTs)),
  },
  removed: {
    ...removedStats,
    tune: stats(removedRows.filter((p) => Date.parse(p.opened_at) < cutTs)),
    holdout: stats(removedRows.filter((p) => Date.parse(p.opened_at) >= cutTs)),
  },
  compare: {
    settled_gap_pct:
      Math.round((keptStats.settled_win_rate_pct - removedStats.settled_win_rate_pct) * 10) / 10,
    recorded_gap_pct:
      Math.round((keptStats.recorded_win_rate_pct - removedStats.recorded_win_rate_pct) * 10) / 10,
    fisher_p_settled: Math.round(pSettled * 1000) / 1000,
    fisher_p_recorded: Math.round(pRecorded * 1000) / 1000,
    exit_effect_kept_pct:
      Math.round((keptStats.recorded_win_rate_pct - keptStats.settled_win_rate_pct) * 10) / 10,
    exit_effect_removed_pct:
      Math.round((removedStats.recorded_win_rate_pct - removedStats.settled_win_rate_pct) * 10) / 10,
  },
};

// The margin only stays honest while the kept fills win more matches than the
// fills it drops. A book that reverses this fails the run.
const checks = {
  kept_settles_above_removed: keptStats.settled_win_rate_pct > removedStats.settled_win_rate_pct,
  kept_settles_above_half: keptStats.settled_win_rate_pct >= 50,
  enough_results: keptStats.settled >= 15,
  // A void or still-running market is a missing result, not a wrong one, so
  // the run asks for near-complete coverage rather than all of it.
  result_coverage_at_least_90pct:
    keptRows.length > 0 && keptRows.filter(known).length / keptRows.length >= 0.9,
};
report.checks = checks;
report.run_passes = Object.values(checks).every(Boolean);

fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(report, null, 2));
process.exitCode = report.run_passes ? 0 : 1;
