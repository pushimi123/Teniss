#!/usr/bin/env node
// Yardstick for the tennis model on settled markets that join a finished feed
// match. It is the number every model change must beat.
//
//   node scripts/model-backtest.mjs [--refresh] [--ledger-url=https://...]
//
// The default ledger is the copy in data/prediction_ledger.json. Pass a URL to
// score the deployed book instead, for example
//   --ledger-url=https://court-tape-teafu1.freebuff.site/api/kalshi/tennis/predictions
//
// Steps
//   1. Fetch the flashscore tennis feed and add every finished match to
//      fixtures/feed-results.jsonl (sets, per-set games, winner). The archive
//      makes the join reproducible after the feed rolls over to a new day.
//   2. Fetch settled Kalshi tennis markets (all series, paged) and cache them
//      in out/settled-markets-<day>.json. --refresh forces a new fetch.
//   3. Join: settled market -> finished feed match -> prediction ledger record.
//   4. Report win rate, Brier error and calibration for the model and for the
//      Kalshi price on the same rows, split by match phase and by time.
//
// The model fix that read the feed's sets from the right field landed at
// 2026-12-11T10:27:31Z. Records made before that time are the pre-fix baseline.

import fs from 'node:fs';
import path from 'node:path';

// 0_2 is today, -1_2 is yesterday, 0_3 is today's second page. The three
// together cover every match a settled market can still join.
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
const MODEL_FIX_AT = '2026-12-11T10:27:31.000Z';
const ARCHIVE = 'fixtures/feed-results.jsonl';
const LEDGER = 'data/prediction_ledger.json';

const refresh = process.argv.includes('--refresh');
const day = new Date().toISOString().slice(0, 10);
const settledCache = `out/settled-markets-${day}.json`;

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

// Same rules as src/utils/tennisNames.ts: exact, then last name plus first
// initial, then the "Last F." form with the parts swapped.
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
    const gamePairs = [
      ['BA', 'BB'],
      ['BC', 'BD'],
      ['BE', 'BF'],
      ['BG', 'BH'],
      ['BI', 'BJ'],
    ];
    const games = [];
    for (const [x, y] of gamePairs) {
      const gx = Number(f(x));
      const gy = Number(f(y));
      if (!Number.isFinite(gx) || !Number.isFinite(gy)) break;
      if (gx === 0 && gy === 0) break;
      games.push([gx, gy]);
    }
    const state = Number(f('AB')) === 2 ? 'in' : Number(f('AB')) === 3 ? 'post' : 'pre';
    out.push({
      event_id: id,
      tournament: f('ZA') || '',
      player_a: a,
      player_b: b,
      state,
      sets_a: Number.isFinite(setsA) ? setsA : null,
      sets_b: Number.isFinite(setsB) ? setsB : null,
      games,
      winner: winnerFlag === '1' ? 'a' : winnerFlag === '2' ? 'b' : null,
      start_ts: Number.isFinite(start) && start > 0 ? new Date(start * 1000).toISOString() : null,
    });
  }
  return out;
}

function appendArchive(feedMatches) {
  fs.mkdirSync(path.dirname(ARCHIVE), { recursive: true });
  const seen = new Set();
  if (fs.existsSync(ARCHIVE)) {
    for (const line of fs.readFileSync(ARCHIVE, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row?.event_id) seen.add(row.event_id);
      } catch {
        // Ignore a half-written line.
      }
    }
  }
  const add = feedMatches.filter((m) => m.state === 'post' && m.winner && !seen.has(m.event_id));
  if (add.length) {
    fs.appendFileSync(
      ARCHIVE,
      add.map((m) => JSON.stringify({ ...m, archived_at: new Date().toISOString() })).join('\n') + '\n'
    );
  }
  const rows = fs
    .readFileSync(ARCHIVE, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
  return { rows, added: add.length };
}

async function fetchSettled() {
  if (!refresh && fs.existsSync(settledCache)) {
    return JSON.parse(fs.readFileSync(settledCache, 'utf8'));
  }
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
  fs.mkdirSync('out', { recursive: true });
  fs.writeFileSync(settledCache, JSON.stringify(markets, null, 0));
  return markets;
}

function loadLedgerSync(file) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return raw.records ?? raw;
}

async function loadLedger() {
  const urlArg = process.argv.find((a) => a.startsWith('--ledger-url='));
  const fileArg = process.argv.find((a) => a.startsWith('--ledger-file='));
  let raw;
  if (fileArg) {
    raw = loadLedgerSync(fileArg.slice('--ledger-file='.length));
    console.log(`ledger: ${fileArg.slice('--ledger-file='.length)}`);
  } else if (urlArg) {
    const url = urlArg.slice('--ledger-url='.length);
    const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`ledger HTTP ${res.status}`);
    raw = await res.json();
    console.log(`ledger: ${url}`);
  } else {
    raw = loadLedgerSync(LEDGER);
  }
  const records = raw.records ?? raw;
  return records.filter(
    (r) => r.actual_winner && Number.isFinite(r.predicted_prob_a) && Number.isFinite(r.kalshi_prob_a)
  );
}

function phaseOf(record, feedMatch) {
  if (!feedMatch.start_ts) return 'unknown';
  return Date.parse(record.created_at) >= Date.parse(feedMatch.start_ts) ? 'in' : 'pre';
}

function aWon(record) {
  return record.actual_winner === record.player_a_name ? 1 : 0;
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
    model_win_pct: round(100 * mw / n),
    market_win_pct: round(100 * kw / n),
    brier_model: round(bm / n, 4),
    brier_market: round(bk / n, 4),
  };
}

function round(x, d = 1) {
  const s = 10 ** d;
  return Math.round(x * s) / s;
}

function calibration(rows, modelProb) {
  const buckets = new Map();
  for (const r of rows) {
    const p = modelProb(r);
    const key = Math.min(9, Math.floor(p * 10));
    const b = buckets.get(key) ?? { n: 0, pred: 0, actual: 0 };
    b.n += 1;
    b.pred += p * 100;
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

function table(rows, modelProb, label) {
  const s = stats(rows, modelProb);
  return { label, ...s };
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
  for (const l of lines) {
    console.log(l.map((c, i) => String(c).padEnd(width[i])).join('  '));
  }
}

async function main() {
  const feed = [];
  for (const id of FEED_IDS) {
    try {
      feed.push(...parseFeed(await fetchFeed(id)));
    } catch (err) {
      console.log(`feed ${id}: ${err.message}`);
    }
  }
  const { rows: archive, added } = appendArchive(feed);
  console.log(
    `feed: ${feed.length} matches, ${feed.filter((m) => m.state === 'post').length} finished, ` +
      `${added} new rows archived (${archive.length} total)`
  );

  const settled = await fetchSettled();
  const settledEvents = new Set(settled.map((m) => m.event_ticker));
  console.log(`settled markets: ${settled.length} across ${settledEvents.size} events`);

  const ledger = await loadLedger();
  const joined = [];
  for (const r of ledger) {
    if (!settledEvents.has(r.event_ticker)) continue;
    const feedMatch = archive.find((m) => playersMatch(m, r.player_a_name, r.player_b_name));
    if (!feedMatch) continue;
    joined.push({ ...r, feed: feedMatch, phase: phaseOf(r, feedMatch) });
  }
  console.log(
    `joined: ${joined.length} records (${joined.filter((r) => r.phase === 'in').length} in-play, ` +
      `${joined.filter((r) => r.phase === 'pre').length} pre-match)`
  );

  const modelProb = (r) => r.predicted_prob_a / 100;
  const sorted = [...joined].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const cut = Math.floor(sorted.length * 0.7);
  const train = sorted.slice(0, cut);
  const holdout = sorted.slice(cut);

  // The confidence gate. A plain value pick keeps the side the model favours,
  // so its confidence is the larger of the two model probabilities.
  const confidence = (r) => Math.max(r.predicted_prob_a, 100 - r.predicted_prob_a);
  const gate = (rows, min) => table(rows.filter((r) => confidence(r) >= min), modelProb, `confidence>=${min}%`);

  const out = {
    generated_at: new Date().toISOString(),
    command: 'node scripts/model-backtest.mjs',
    feed_rows: feed.length,
    archive_rows: archive.length,
    settled_markets: settled.length,
    settled_events: settledEvents.size,
    ledger_graded: ledger.length,
    joined_records: joined.length,
    model_fix_at: MODEL_FIX_AT,
    all: table(joined, modelProb, 'all joined'),
    pre: table(joined.filter((r) => r.phase === 'pre'), modelProb, 'pre-match'),
    in_play: table(joined.filter((r) => r.phase === 'in'), modelProb, 'in-play'),
    train: table(train, modelProb, 'train 70%'),
    holdout: table(holdout, modelProb, 'holdout 30%'),
    calibration: calibration(joined, modelProb),
    records_with_live_score: 0,
    records_with_non_level_score: 0,
    gates: {
      all: {
        min_55: table(joined.filter((r) => confidence(r) >= 55), modelProb, 'confidence>=55% all'),
        min_58: table(joined.filter((r) => confidence(r) >= 58), modelProb, 'confidence>=58% all'),
        min_60: table(joined.filter((r) => confidence(r) >= 60), modelProb, 'confidence>=60% all'),
        min_62: table(joined.filter((r) => confidence(r) >= 62), modelProb, 'confidence>=62% all'),
      },
      train: {
        min_55: gate(train, 55),
        min_60: gate(train, 60),
      },
      holdout: {
        min_55: gate(holdout, 55),
        min_60: gate(holdout, 60),
      },
    },
  };
  out.records_with_live_score = ledger.filter((r) => r.live_score).length;
  out.records_with_non_level_score = ledger.filter(
    (r) => typeof r.live_score === 'string' && r.live_score.includes('-') && r.live_score.split('-')[0] !== r.live_score.split('-')[1]
  ).length;

  printTable([out.all, out.pre, out.in_play, out.train, out.holdout]);
  console.log('\nconfidence gate (all joined)');
  printTable([
    out.gates.all.min_55,
    out.gates.all.min_58,
    out.gates.all.min_60,
    out.gates.all.min_62,
  ]);
  console.log('\nconfidence gate (70/30 split)');
  printTable([
    out.gates.train.min_55,
    out.gates.train.min_60,
    out.gates.holdout.min_55,
    out.gates.holdout.min_60,
  ]);
  console.log(
    `\nheld scores: ${out.records_with_live_score} records carry live_score, ` +
      `${out.records_with_non_level_score} are non-level`
  );

  console.log('\ncalibration (all joined)');
  for (const b of out.calibration) {
    console.log(`  ${b.bucket.padEnd(8)} n=${String(b.n).padStart(3)} predicted=${b.mean_pred_pct}% actual=${b.actual_pct}%`);
  }

  // Pre-fix vs shipped. The sets fix only moves a live prediction, so on the
  // pre-match rows the two columns must be identical.
  const before = joined.filter((r) => Date.parse(r.created_at) < Date.parse(MODEL_FIX_AT));
  const after = joined.filter((r) => Date.parse(r.created_at) >= Date.parse(MODEL_FIX_AT));
  out.prefix = table(before, modelProb, 'pre-fix baseline');
  out.shipped = table(after, modelProb, 'shipped model');
  console.log('');
  printTable([out.prefix, out.shipped]);

  fs.mkdirSync('out', { recursive: true });
  const file = `out/model-backtest-${day}.json`;
  fs.writeFileSync(file, JSON.stringify(out, null, 2));
  console.log(`\nwrote ${file}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
