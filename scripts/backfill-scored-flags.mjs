#!/usr/bin/env node
// Give legacy ledger rows their scored flag from their own first-write time and
// the feed's match start. It never changes a probability, winner, edge,
// features or created_at. It is idempotent: a row that already has a flag is
// left alone.
//
//   node scripts/backfill-scored-flags.mjs --ledger=FILE [--write] [--map-out=FILE]
//
// The flag rule:
//   - feed match found: scored true when created_at is before the start,
//     false when it is at or after the start.
//   - no feed match but a stored match_state: true for 'pre', false for
//     'in' or 'post'.
//   - no feed match and no state: the event ticker carries the match date.
//     A row written on an earlier day is pre-match (true), a later day is
//     post (false). The same day is unknown and stays unflagged.
//   - one event keeps at most one scored row: the earliest. Later duplicate
//     rows are marked false.
//
// --map-out writes { event_ticker: { scored, scored_at, basis } } for the
// server migration, which cannot read the feed archive.

import fs from 'node:fs';

const args = process.argv.slice(2);
const arg = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const ledgerPath = arg('--ledger');
if (!ledgerPath) {
  console.error('usage: node scripts/backfill-scored-flags.mjs --ledger=FILE [--write] [--map-out=FILE]');
  process.exit(2);
}
const write = args.includes('--write');
const mapOut = arg('--map-out');

const feed = fs
  .readFileSync('fixtures/feed-results.jsonl', 'utf8')
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => JSON.parse(l));

function norm(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}
function nm(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const p = x.split(' '), q = y.split(' ');
  if (p.length < 2 || q.length < 2) return false;
  if (p[p.length - 1] === q[q.length - 1] && p[0][0] === q[0][0]) return true;
  if (p[0] === q[q.length - 1] && p[1][0] === q[0][0]) return true;
  if (q[0] === p[p.length - 1] && q[1][0] === p[0][0]) return true;
  return false;
}
const pm = (f, a, b) => (nm(f.player_a, a) && nm(f.player_b, b)) || (nm(f.player_a, b) && nm(f.player_b, a));

const MONTHS = { JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06', JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12' };
function tickerDate(ticker) {
  const m = /-(\d{2})([A-Z]{3})(\d{2})[A-Z]/.exec(String(ticker || ''));
  if (!m) return null;
  const month = MONTHS[m[2]];
  return month ? `20${m[1]}-${month}-${m[3]}` : null;
}

const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const records = raw.records ?? raw;
const map = {};
const counts = { pre: 0, post: 0, unknown: 0, kept: 0, duplicate: 0 };

for (const r of records) {
  if (r.scored !== undefined) {
    counts.kept += 1;
    continue;
  }
  const day = tickerDate(r.event_ticker);
  const matches = feed.filter((m) => pm(m, r.player_a_name, r.player_b_name));
  const sameDay = day ? matches.filter((m) => m.start_ts && m.start_ts.slice(0, 10) === day) : [];
  const match = sameDay[0] ?? matches[0] ?? null;
  let scored;
  let basis;
  if (match?.start_ts) {
    scored = Date.parse(r.created_at) < Date.parse(match.start_ts);
    basis = scored ? 'feed-pre' : 'feed-post';
  } else if (r.match_state === 'pre' || r.match_state === 'in' || r.match_state === 'post') {
    scored = r.match_state === 'pre';
    basis = `state-${r.match_state}`;
  } else if (day && r.created_at) {
    const createdDay = String(r.created_at).slice(0, 10);
    if (createdDay < day) {
      scored = true;
      basis = 'ticker-day-before';
    } else if (createdDay > day) {
      scored = false;
      basis = 'ticker-day-after';
    } else {
      scored = undefined;
      basis = 'same-day-unknown';
    }
  } else {
    scored = undefined;
    basis = 'no-time';
  }
  if (scored === undefined) {
    counts.unknown += 1;
    map[r.event_ticker] = { scored: null, scored_at: null, basis };
    continue;
  }
  r.scored = scored;
  r.scored_at = scored ? r.created_at : null;
  counts[scored ? 'pre' : 'post'] += 1;
  map[r.event_ticker] = { scored, scored_at: r.scored_at, basis };
}

// One scored row per event: keep the earliest, mark the rest false.
const byEvent = new Map();
for (const r of records) {
  const list = byEvent.get(r.event_ticker);
  if (list) list.push(r);
  else byEvent.set(r.event_ticker, [r]);
}
for (const list of byEvent.values()) {
  if (list.length < 2) continue;
  const ordered = [...list].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
  const keep = ordered.find((r) => r.scored === true) ?? ordered[0];
  for (const r of list) {
    if (r === keep) continue;
    if (r.scored !== false) counts.duplicate += 1;
    r.scored = false;
    r.scored_at = null;
    map[r.event_ticker] = { scored: false, scored_at: null, basis: 'duplicate' };
  }
}

const flagged = records.filter((r) => r.scored === true).length;
const unflagged = records.filter((r) => r.scored === undefined).length;
console.log(
  `${ledgerPath}: rows ${records.length}, scored true ${flagged}, false ${records.filter((r) => r.scored === false).length}, ` +
    `unflagged ${unflagged} (pre ${counts.pre}, post ${counts.post}, unknown ${counts.unknown}, kept ${counts.kept}, duplicates ${counts.duplicate})`
);

if (write) {
  fs.writeFileSync(ledgerPath, JSON.stringify(raw, null, 2));
  console.log(`wrote ${ledgerPath}`);
}
if (mapOut) {
  fs.writeFileSync(mapOut, JSON.stringify({ generated_at: new Date().toISOString(), rows: map }, null, 2));
  console.log(`wrote ${mapOut} (${Object.keys(map).length} events)`);
}
