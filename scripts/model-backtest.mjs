#!/usr/bin/env node
// Yardstick for the tennis model on settled markets that join a finished feed
// match. It is the number every model change must beat.
//
//   node scripts/model-backtest.mjs [--ledger-file=PATH] [--ledger-url=URL] [--refresh]
//
// The default run is offline and reproducible: it reads the committed feed
// archive (fixtures/feed-results.jsonl) and the committed settled-market
// snapshot (fixtures/settled-markets-1211.json). --refresh fetches both again
// from the network and rewrites them.
//
// The ledger defaults to data/prediction_ledger.json. To score the deployed
// book pass --ledger-url, and to reproduce a past run pass --ledger-file.
//
// Output: out/model-backtest-<day>.json. Only the first pre-match prediction
// per event is scored: rows written at or after the match start, rows marked
// unscored and older duplicate rows are excluded and counted in the output.

import fs from 'node:fs';
import path from 'node:path';

// 0_2 is today, -1_2 is yesterday, 0_3 is today's second page.
const FEED_IDS = ['f_2_-1_2', 'f_2_0_2', 'f_2_0_3'];
const FEED_URL = (id) => `https://www.flashscore.com/x/feed/${id}_en_1`;
const FEED_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const FEED_REFERER = 'https://www.flashscore.com/tennis/';
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2/markets';
const SERIES = [
  'KXITFMATCH',
  'KXITFWMATCH',
  'KXATPMATCH',
  'KXATPCHALLENGERMATCH',
  'KXITFDOUBLES',
  'KXITFWDOUBLES',
  'KXATPCHALLENGERDOUBLES',
];
const ARCHIVE = 'fixtures/feed-results.jsonl';
const SETTLED = 'fixtures/settled-markets-1211.json';
const LEDGER = 'data/prediction_ledger.json';
const MODEL_FIX_AT = '2026-12-11T10:27:31.000Z';
const SWEEP_FLOORS = [55, 57, 58, 59, 60, 61, 62, 65, 66, 67, 68, 70, 72, 75];
// The shipped confidence floor moved from 60 to 68 on 11 Dec. The compare block
// below prints that one step from this command, on the same joined rows.
const FLOOR_BEFORE = 60;
const FLOOR_AFTER = 68;

const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const argValue = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const day = new Date().toISOString().slice(0, 10);

function normalizeName(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

// Same rules as src/utils/tennisNames.ts.
function namesMatch(a, b) {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pa = na.split(' ');
  const pb = nb.split(' ');
  if (pa.length < 2 || pb.length < 2) return false;
  if (pa[pa.length - 1] === pb[pb.length - 1] && pa[0][0] === pb[0][0]) return true;
  if (pa[0] === pb[pb.length - 1] && pa[1][0] === pb[0][0]) return true;
  if (pb[0] === pa[pa.length - 1] && pb[1][0] === pa[0][0]) return true;
  return false;
}

function playersMatch(feed, aName, bName) {
  return (
    (namesMatch(feed.player_a, aName) && namesMatch(feed.player_b, bName)) ||
    (namesMatch(feed.player_a, bName) && namesMatch(feed.player_b, aName))
  );
}

async function fetchFeed(id) {
  const res = await fetch(FEED_URL(id), {
    headers: {
      'user-agent': FEED_UA,
      accept: 'text/plain, */*;q=0.8',
      'accept-language': 'en-US,en;q=0.9',
      referer: FEED_REFERER,
      'x-fsign': 'SW9D1eZo',
    },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`feed ${id} HTTP ${res.status}`);
  return res.text();
}

function parseFeed(text) {
  const out = [];
  for (const block of text.split('~')) {
    if (!block.includes('AA÷')) continue;
    const f = (key) => {
      const m = new RegExp(`(?:^|¬)${key}÷([^¬]*)`).exec(block);
      return m ? m[1] : null;
    };
    const id = f('AA');
    const a = f('AE');
    const b = f('AF');
    if (!id || !a || !b) continue;
    const start = Number(f('AD'));
    const setsA = Number(f('AG'));
    const setsB = Number(f('AH'));
    const winnerFlag = f('AS');
    const games = [];
    for (const [x, y] of [
      ['BA', 'BB'],
      ['BC', 'BD'],
      ['BE', 'BF'],
      ['BG', 'BH'],
      ['BI', 'BJ'],
    ]) {
      const gx = Number(f(x));
      const gy = Number(f(y));
      if (!Number.isFinite(gx) || !Number.isFinite(gy)) break;
      if (gx === 0 && gy === 0) break;
      games.push([gx, gy]);
    }
    out.push({
      event_id: id,
      tournament: f('ZA') || '',
      player_a: a,
      player_b: b,
      state: Number(f('AB')) === 2 ? 'in' : Number(f('AB')) === 3 ? 'post' : 'pre',
      sets_a: Number.isFinite(setsA) ? setsA : null,
      sets_b: Number.isFinite(setsB) ? setsB : null,
      games,
      winner: winnerFlag === '1' ? 'a' : winnerFlag === '2' ? 'b' : null,
      start_ts: Number.isFinite(start) && start > 0 ? new Date(start * 1000).toISOString() : null,
    });
  }
  return out;
}

function readArchive() {
  if (!fs.existsSync(ARCHIVE)) return [];
  return fs
    .readFileSync(ARCHIVE, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

function appendArchive(matches) {
  const seen = new Set(readArchive().map((m) => m.event_id));
  const add = matches.filter((m) => m.state === 'post' && m.winner && !seen.has(m.event_id));
  if (add.length) {
    fs.appendFileSync(
      ARCHIVE,
      add.map((m) => JSON.stringify({ ...m, archived_at: new Date().toISOString() })).join('\n') + '\n'
    );
  }
  return { rows: readArchive(), added: add.length };
}

async function fetchSettled() {
  const markets = [];
  for (const series of SERIES) {
    let cursor = null;
    for (let page = 0; page < 6; page += 1) {
      const url = new URL(KALSHI);
      url.searchParams.set('series_ticker', series);
      url.searchParams.set('status', 'settled');
      url.searchParams.set('limit', '200');
      if (cursor) url.searchParams.set('cursor', cursor);
      const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!res.ok) break;
      const body = await res.json();
      markets.push(...(body.markets ?? []));
      cursor = body.cursor || null;
      if (!cursor) break;
    }
  }
  return markets;
}

function loadLedgerSync(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return raw.records ?? raw;
}

async function loadLedger() {
  const url = argValue('--ledger-url');
  const file = argValue('--ledger-file');
  let raw;
  if (file) {
    raw = loadLedgerSync(file);
    console.log(`ledger: ${file}`);
  } else if (url) {
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`ledger HTTP ${res.status}`);
    raw = await res.json();
    console.log(`ledger: ${url}`);
  } else {
    raw = loadLedgerSync(LEDGER);
  }
  const records = raw.records ?? raw;
  return {
    records: records.filter(
      (r) => r.actual_winner && Number.isFinite(r.predicted_prob_a) && Number.isFinite(r.kalshi_prob_a)
    ),
    total: records.length,
  };
}

function aWon(record) {
  return record.actual_winner === record.player_a_name ? 1 : 0;
}

function round(x, d = 1) {
  const s = 10 ** d;
  return Math.round(x * s) / s;
}

function stats(rows, modelProb) {
  const n = rows.length;
  if (!n) return { n: 0, model_win_pct: null, market_win_pct: null, brier_model: null, brier_market: null };
  let mw = 0;
  let kw = 0;
  let bm = 0;
  let bk = 0;
  for (const r of rows) {
    const y = aWon(r);
    const p = modelProb(r);
    const k = r.kalshi_prob_a / 100;
    mw += (p >= 0.5) === (y === 1) ? 1 : 0;
    kw += (k >= 0.5) === (y === 1) ? 1 : 0;
    bm += (p - y) ** 2;
    bk += (k - y) ** 2;
  }
  return {
    n,
    model_win_pct: round((100 * mw) / n),
    market_win_pct: round((100 * kw) / n),
    brier_model: round(bm / n, 4),
    brier_market: round(bk / n, 4),
  };
}

function table(rows, modelProb, label) {
  return { label, ...stats(rows, modelProb) };
}

function calibration(rows, modelProb) {
  const buckets = new Map();
  for (const r of rows) {
    const key = Math.min(9, Math.floor(modelProb(r) * 10));
    const b = buckets.get(key) ?? { n: 0, pred: 0, actual: 0 };
    b.n += 1;
    b.pred += modelProb(r) * 100;
    b.actual += aWon(r) * 100;
    buckets.set(key, b);
  }
  return [...buckets.entries()]
    .sort((x, y) => x[0] - y[0])
    .map(([key, b]) => ({
      bucket: `${key * 10}-${key * 10 + 9}%`,
      n: b.n,
      mean_pred_pct: round(b.pred / b.n),
      actual_pct: round(b.actual / b.n),
    }));
}

function printTable(rows) {
  const head = ['set', 'n', 'model win%', 'market win%', 'brier model', 'brier market'];
  const lines = [head];
  for (const r of rows) {
    lines.push([
      r.label,
      String(r.n),
      r.model_win_pct ?? '-',
      r.market_win_pct ?? '-',
      r.brier_model ?? '-',
      r.brier_market ?? '-',
    ]);
  }
  const width = lines[0].map((_, i) => Math.max(...lines.map((l) => String(l[i]).length)));
  for (const l of lines) console.log(l.map((c, i) => String(c).padEnd(width[i])).join('  '));
}

async function main() {
  let feed;
  let settled;
  if (refresh) {
    const fetched = [];
    for (const id of FEED_IDS) {
      try {
        fetched.push(...parseFeed(await fetchFeed(id)));
      } catch (err) {
        console.log(`feed ${id}: ${err.message}`);
      }
    }
    const { rows, added } = appendArchive(fetched);
    feed = rows;
    console.log(
      `feed: ${fetched.length} matches, ${fetched.filter((m) => m.state === 'post').length} finished, ` +
        `${added} new rows archived (${rows.length} total)`
    );
    settled = await fetchSettled();
    fs.writeFileSync(SETTLED, JSON.stringify(settled, null, 0));
    console.log(`settled markets refreshed: ${settled.length}`);
  } else {
    feed = readArchive();
    settled = JSON.parse(fs.readFileSync(SETTLED, 'utf8'));
    console.log(
      `feed: archive has ${feed.length} finished matches; settled snapshot has ${settled.length} markets`
    );
  }

  const settledEvents = new Set(settled.map((m) => m.event_ticker));
  const { records: ledger, total: ledgerRowsTotal } = await loadLedger();
  // Prefer the feed match on the event ticker's own date. A player pair can
  // meet twice, and the wrong match would carry the wrong start time.
  const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
  const tickerDay = (ticker) => {
    const m = /-(\d{2})([A-Z]{3})(\d{2})[A-Z]/.exec(String(ticker || ''));
    return m && MONTHS[m[2]] ? `20${m[1]}-${MONTHS[m[2]]}-${m[3]}` : null;
  };
  const joined = [];
  for (const r of ledger) {
    if (!settledEvents.has(r.event_ticker)) continue;
    const day = tickerDay(r.event_ticker);
    const matches = feed.filter((m) => playersMatch(m, r.player_a_name, r.player_b_name));
    const sameDay = day ? matches.filter((m) => m.start_ts && m.start_ts.slice(0, 10) === day) : [];
    const feedMatch = sameDay[0] ?? matches[0];
    if (!feedMatch) continue;
    joined.push({ ...r, feed: feedMatch });
  }
  // The scored row is the first pre-match prediction for an event. Only a row
  // whose flag is true is scored; there is no timestamp fallback. One row per
  // event: older duplicate rows are dropped and counted.
  const joinedTotal = joined.length;
  const postStart = joined.filter(
    (r) => r.feed.start_ts && Date.parse(r.created_at) >= Date.parse(r.feed.start_ts)
  );
  const unflagged = joined.filter((r) => r.scored !== true);
  const eligible = [];
  const firstByEvent = new Map();
  let duplicateRows = 0;
  for (const r of joined) {
    if (r.scored !== true) continue;
    const prev = firstByEvent.get(r.event_ticker);
    if (!prev) {
      firstByEvent.set(r.event_ticker, r);
      eligible.push(r);
      continue;
    }
    duplicateRows += 1;
    if (Date.parse(r.created_at) < Date.parse(prev.created_at)) {
      eligible[eligible.indexOf(prev)] = r;
      firstByEvent.set(r.event_ticker, r);
    }
  }
  const flagTruePostStart = eligible.filter(
    (r) => r.feed.start_ts && Date.parse(r.created_at) >= Date.parse(r.feed.start_ts)
  );
  console.log(
    `ledger: ${ledgerRowsTotal} rows; joined: ${joinedTotal} records; ` +
      `${eligible.length} pre-match eligible (flag true), ${postStart.length} post-start, ` +
      `${unflagged.length} unflagged, ${duplicateRows} duplicate rows dropped`
  );
  if (flagTruePostStart.length > 0) {
    console.log(
      `  warning: ${flagTruePostStart.length} flag-true rows were written at or after the start: ` +
        flagTruePostStart.slice(0, 3).map((r) => r.event_ticker).join(', ')
    );
  }

  const modelProb = (r) => r.predicted_prob_a / 100;
  const confidence = (r) => Math.max(r.predicted_prob_a, 100 - r.predicted_prob_a);
  const sorted = [...eligible].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const cut = (frac) => Math.floor(sorted.length * frac);
  const split = (frac) => [sorted.slice(0, cut(frac)), sorted.slice(cut(frac))];

  const [train, holdout] = split(0.7);
  const [train50, holdout50] = split(0.5);
  const [train60, holdout60] = split(0.6);

  const sweep = SWEEP_FLOORS.map((floor) => {
    const take = (rows) => rows.filter((r) => confidence(r) >= floor);
    const all = take(sorted);
    return {
      floor,
      dropped: sorted.length - all.length,
      all: table(all, modelProb, `floor ${floor}% all`),
      train: table(take(train), modelProb, `floor ${floor}% train 70`),
      holdout: table(take(holdout), modelProb, `floor ${floor}% holdout 30`),
      holdout50: table(take(holdout50), modelProb, `floor ${floor}% holdout 50`),
      holdout60: table(take(holdout60), modelProb, `floor ${floor}% holdout 60`),
      calibration: calibration(all, modelProb),
    };
  });

  // The shipped floor step: 60 to 68. Same joined rows, same time splits, day
  // by day, plus a fixed-seed bootstrap over the rows.
  const atFloor = (rows, floor) =>
    table(
      rows.filter((r) => confidence(r) >= floor),
      modelProb,
      `floor ${floor}%`
    );
  const wonPick = (r) => (modelProb(r) >= 0.5) === (aWon(r) === 1);
  const dayKeys = [...new Set(sorted.map((r) => String(r.created_at).slice(0, 10)))].sort();
  const gateCompare = {
    floor_before: FLOOR_BEFORE,
    floor_after: FLOOR_AFTER,
    all_before: atFloor(sorted, FLOOR_BEFORE),
    all_after: atFloor(sorted, FLOOR_AFTER),
    train_before: atFloor(train, FLOOR_BEFORE),
    train_after: atFloor(train, FLOOR_AFTER),
    holdout_before: atFloor(holdout, FLOOR_BEFORE),
    holdout_after: atFloor(holdout, FLOOR_AFTER),
    holdout50_before: atFloor(holdout50, FLOOR_BEFORE),
    holdout50_after: atFloor(holdout50, FLOOR_AFTER),
    holdout60_before: atFloor(holdout60, FLOOR_BEFORE),
    holdout60_after: atFloor(holdout60, FLOOR_AFTER),
    days: dayKeys.map((day) => {
      const rows = sorted.filter((r) => String(r.created_at).startsWith(day));
      return { day, before: atFloor(rows, FLOOR_BEFORE), after: atFloor(rows, FLOOR_AFTER) };
    }),
  };
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const deltas = [];
  let better = 0;
  for (let i = 0; i < 5000; i += 1) {
    const sample = Array.from({ length: sorted.length }, () => sorted[Math.floor(rand() * sorted.length)]);
    const a = sample.filter((r) => confidence(r) >= FLOOR_BEFORE);
    const b = sample.filter((r) => confidence(r) >= FLOOR_AFTER);
    if (!a.length || !b.length) continue;
    const wa = (100 * a.filter(wonPick).length) / a.length;
    const wb = (100 * b.filter(wonPick).length) / b.length;
    deltas.push(wb - wa);
    if (wb > wa) better += 1;
  }
  deltas.sort((x, y) => x - y);
  const quantile = (p) =>
    deltas.length ? round(deltas[Math.floor(p * (deltas.length - 1))], 2) : null;
  gateCompare.bootstrap = {
    draws: deltas.length,
    mean_delta_pct: round(deltas.reduce((x, y) => x + y, 0) / deltas.length, 2),
    p05_delta_pct: quantile(0.05),
    p50_delta_pct: quantile(0.5),
    p95_delta_pct: quantile(0.95),
    share_after_better_pct: round((100 * better) / deltas.length),
  };

  const out = {
    generated_at: new Date().toISOString(),
    command: 'node scripts/model-backtest.mjs --ledger-file=<ledger snapshot>',
    feed_rows: feed.length,
    settled_markets: settled.length,
    settled_events: settledEvents.size,
    ledger_graded: ledger.length,
    ledger_rows_total: ledgerRowsTotal,
    joined_records: eligible.length,
    joined_records_total: joinedTotal,
    lookahead_rows: postStart.length,
    unflagged_joined_rows: unflagged.length,
    flag_true_post_start_rows: flagTruePostStart.length,
    duplicate_rows_dropped: duplicateRows,
    model_fix_at: MODEL_FIX_AT,
    all: table(sorted, modelProb, 'all joined'),
    train: table(train, modelProb, 'train 70%'),
    holdout: table(holdout, modelProb, 'holdout 30%'),
    holdout50: table(holdout50, modelProb, 'holdout 50%'),
    holdout60: table(holdout60, modelProb, 'holdout 60%'),
    calibration: calibration(sorted, modelProb),
    sweep,
    gate_compare: gateCompare,
    records_with_live_score: ledger.filter((r) => r.live_score).length,
    records_with_non_level_score: ledger.filter(
      (r) =>
        typeof r.live_score === 'string' &&
        r.live_score.includes('-') &&
        r.live_score.split('-')[0] !== r.live_score.split('-')[1]
    ).length,
  };

  const before = eligible.filter((r) => Date.parse(r.created_at) < Date.parse(MODEL_FIX_AT));
  const after = eligible.filter((r) => Date.parse(r.created_at) >= Date.parse(MODEL_FIX_AT));
  out.prefix = table(before, modelProb, 'pre-fix baseline');
  out.shipped = table(after, modelProb, 'shipped model');

  printTable([out.all, out.train, out.holdout]);
  console.log('\nfloor sweep (identical joined rows)');
  const rows = sweep.map((s) => ({
    label: `floor ${s.floor}% (drops ${s.dropped})`,
    n: s.all.n,
    model_win_pct: s.all.model_win_pct,
    market_win_pct: s.all.market_win_pct,
    brier_model: s.all.brier_model,
    brier_market: s.all.brier_market,
  }));
  printTable(rows);
  console.log('\nsweep holdouts');
  const hoRows = sweep.flatMap((s) => [s.holdout, s.holdout50, s.holdout60]);
  printTable(hoRows);
  console.log('\nconfidence floor 60 vs 68');
  printTable([
    gateCompare.all_before,
    gateCompare.all_after,
    gateCompare.holdout_before,
    gateCompare.holdout_after,
    gateCompare.holdout50_before,
    gateCompare.holdout50_after,
    gateCompare.holdout60_before,
    gateCompare.holdout60_after,
  ]);
  for (const d of gateCompare.days) {
    printTable([
      { ...d.before, label: `${d.day} floor 60%` },
      { ...d.after, label: `${d.day} floor 68%` },
    ]);
  }
  const bs = gateCompare.bootstrap;
  console.log(
    `bootstrap ${bs.draws} draws: mean delta ${bs.mean_delta_pct} pts, ` +
      `p05 ${bs.p05_delta_pct}, p95 ${bs.p95_delta_pct}, 68% better in ${bs.share_after_better_pct}%`
  );
  console.log(`\nheld scores: ${out.records_with_live_score} records carry live_score`);
  printTable([out.prefix, out.shipped]);

  fs.mkdirSync('out', { recursive: true });
  const file = `out/model-backtest-${day}.json`;
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${file}`);
}

main().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
