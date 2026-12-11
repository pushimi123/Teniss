// What each placement filter would add at a looser value, and how those
// markets settled.
//
// This script reads the saved scan responses (one JSON file per live build),
// dedupes the fresh markets by ticker, replays the three placement filters at
// a few looser values, and joins each market's real Kalshi result. It does not
// change any threshold: the live column is the shipped rule and every other
// column is a counterfactual.
//
// Run: node scripts/filter-ladder-settlement.mjs [/tmp/F1.json /tmp/F2.json ...]
// Writes out/filter-ladder-1211.json and fixtures/filter-ladder-results.json

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const files = args.length
  ? args
  : fs
      .readdirSync('/tmp')
      .filter((f) => /^[A-Z]+\d+\.json$/.test(f))
      .map((f) => path.join('/tmp', f));
const cachePath = path.resolve(root, 'fixtures/filter-ladder-results.json');
const outputPath = path.resolve(root, 'out/filter-ladder-1211.json');
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2/markets/';

// Live values. Kept here as data so the report can print them next to the
// counterfactual ones. They must match server.ts.
const LIVE = { spread_value: 4, spread_anytime: 6, volume: 500, volume_live: 200, ask: 3, bid: 2 };

const LADDER = {
  spread: [2, 4, 6, 8, 10, 100],
  volume: [2000, 1000, 500, 200, 100, 0],
  depth: [
    [4, 3],
    [3, 2],
    [2, 1],
    [1, 1],
    [0, 0],
  ],
};

// ---- read and dedupe the fresh markets -----------------------------------
const seen = new Map();
let builds = 0;
for (const file of files) {
  if (!fs.existsSync(file)) continue;
  let d;
  try {
    d = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    continue;
  }
  const a = d?.coverage?.accounting;
  if (!a) continue;
  builds += 1;
  for (const row of a.fresh_markets_detail || []) {
    seen.set(row.market_ticker, row);
  }
}
const markets = [...seen.values()];

const filterBlocker = (b) =>
  b === 'low-volume' || b === 'thin-book' || /^spread-\d+-above-\d+$/.test(b);
const otherBlockers = (row) => (row.blockers || []).filter((b) => !filterBlocker(b));
const edgeOnly = (row) => {
  const reasons = row.gate_reasons || [];
  return (
    reasons.length > 0 &&
    reasons.every((r) => /^(itf-edge-below-|non-itf-edge-below-)/.test(r))
  );
};
const gatePassed = (row) => (row.gate_reasons || []).length === 0;

// ---- settlement ----------------------------------------------------------
const cache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : {};
const results = { ...(cache.results ?? {}) };
const closeTimes = { ...(cache.close_times ?? {}) };
const pending = [...seen.keys()].filter((t) => results[t] === undefined);

async function fetchMarket(ticker) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(KALSHI + encodeURIComponent(ticker), {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const m = (await res.json()).market ?? {};
      return {
        result: m.result === 'yes' || m.result === 'no' ? m.result : null,
        status: m.status ?? null,
        close_time: m.close_time ?? null,
      };
    } catch {
      // Leave it unknown; a later run fills it in.
    }
  }
  return { result: null, status: null, close_time: null };
}

let cursor = 0;
async function worker() {
  while (cursor < pending.length) {
    const ticker = pending[cursor++];
    const m = await fetchMarket(ticker);
    results[ticker] = m.result ?? null;
    if (m.close_time) closeTimes[ticker] = m.close_time;
    await new Promise((r) => setTimeout(r, 60));
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

fs.mkdirSync(path.dirname(cachePath), { recursive: true });
fs.writeFileSync(
  cachePath,
  JSON.stringify(
    {
      source: 'Kalshi GET /trade-api/v2/markets/{ticker}: market.result, market.close_time',
      fetched_at: new Date().toISOString(),
      tickers: seen.size,
      results,
      close_times: closeTimes,
    },
    null,
    1
  ) + '\n',
  'utf8'
);

// ---- ladder --------------------------------------------------------------
const passes = (row, spreadCap, volumeFloor, askFloor, bidFloor) =>
  row.spread <= spreadCap &&
  row.volume >= volumeFloor &&
  (row.ask_size ?? 0) >= askFloor &&
  (row.bid_size ?? 0) >= bidFloor;

function population(rows, label) {
  // The varied value comes from the ladder; the other two stay at the row's
  // lane live value, taken from the scan itself.
  const bucket = (vary) => {
    const kept = rows.filter((row) =>
      passes(
        row,
        vary.spread ?? row.lane_spread_cap ?? LIVE.spread_value,
        vary.volume ?? row.lane_volume_floor ?? LIVE.volume,
        vary.ask ?? LIVE.ask,
        vary.bid ?? LIVE.bid
      )
    );
    const settled = kept.filter((r) => results[r.market_ticker] === 'yes' || results[r.market_ticker] === 'no');
    const wins = settled.filter((r) => results[r.market_ticker] === 'yes').length;
    const entry = settled.reduce((s, r) => s + r.bid, 0);
    const hold = settled.reduce(
      (s, r) => s + (results[r.market_ticker] === 'yes' ? 100 - r.bid : -r.bid),
      0
    );
    return {
      pass: kept.length,
      placeable: kept.filter((r) => otherBlockers(r).length === 0).length,
      settled: settled.length,
      wins,
      losses: settled.length - wins,
      win_rate_pct: settled.length ? Math.round((1000 * wins) / settled.length) / 10 : null,
      price_baseline_pct: settled.length ? Math.round(entry / settled.length) : null,
      hold_pnl_cents: settled.length ? hold : null,
    };
  };

  // The lane live values come from the scan itself, so the live column is the
  // shipped rule, not a copy of it.
  const atLive = rows.filter((row) =>
    passes(
      row,
      row.lane_spread_cap ?? LIVE.spread_value,
      row.lane_volume_floor ?? LIVE.volume,
      LIVE.ask,
      LIVE.bid
    )
  );
  const settledLive = atLive.filter((r) => results[r.market_ticker] === 'yes' || results[r.market_ticker] === 'no');

  return {
    label,
    markets: rows.length,
    at_live: {
      pass: atLive.length,
      placeable: atLive.filter((r) => otherBlockers(r).length === 0).length,
      settled: settledLive.length,
      wins: settledLive.filter((r) => results[r.market_ticker] === 'yes').length,
    },
    spread: LADDER.spread.map((cap) => ({
      value: cap,
      ...bucket({ spread: cap }),
    })),
    volume: LADDER.volume.map((floor) => ({
      value: floor,
      ...bucket({ volume: floor }),
    })),
    depth: LADDER.depth.map(([ask, bid]) => ({
      value: `${ask}/${bid}`,
      ...bucket({ ask, bid }),
    })),
  };
}

const gatePassers = markets.filter(gatePassed);
const edgeOnlyRows = markets.filter(edgeOnly);
const report = {
  generated_at: new Date().toISOString(),
  files: files.length,
  builds,
  unique_fresh_markets: markets.length,
  settled_any: markets.filter((r) => results[r.market_ticker] === 'yes' || results[r.market_ticker] === 'no').length,
  live_thresholds: LIVE,
  populations: {
    gate_passers: population(gatePassers, 'fresh gate passers'),
    edge_only: population(edgeOnlyRows, 'one gate check away (edge floor only)'),
  },
  note: 'Counts are deduped by market ticker across builds. The live column is the shipped rule. No threshold changed.',
};
fs.mkdirSync(path.dirname(outputPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

const out = (r) => {
  const line = (name, arr) =>
    `  ${name.padEnd(6)} ` +
    arr
      .map(
        (x) =>
          `${x.value}:${x.pass}p/${x.placeable}pl/${x.settled}s` +
          (x.win_rate_pct === null ? '' : `/${x.win_rate_pct}%`)
      )
      .join('  ');
  console.log(`${r.label}: ${r.markets} markets, at live ${r.at_live.pass}p/${r.at_live.placeable}pl/${r.at_live.settled}s/${r.at_live.wins}w`);
  console.log(line('spread', r.spread));
  console.log(line('volume', r.volume));
  console.log(line('depth', r.depth));
};
console.log(`builds ${builds}, unique fresh ${markets.length}, settled ${report.settled_any}`);
out(report.populations.gate_passers);
out(report.populations.edge_only);
