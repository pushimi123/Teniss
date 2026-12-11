#!/usr/bin/env tsx
// Replays the writes that can touch a ledger row: a scan refresh, an in-play
// re-prediction, a duplicate row from an older build, and the settlement job.
// The scored prediction must not move; only the result may be added.
//
//   npx tsx scripts/scored-row-replay.ts

import {
  applyScoredPredictionPatch,
  firstPredictionScoredFlag,
  ledgerRowIsScored,
  markLaterDuplicateRowsUnscored,
} from '../shared/ledger-scored-row';

type Row = { event_ticker: string; created_at: string; scored?: boolean } & Record<string, unknown>;

const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
const check = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

// The row as the first pre-match scan wrote it.
const scored: Row = {
  event_ticker: 'KXITFMATCH-26DEC11EXAMPLE',
  created_at: '2026-12-11T09:00:00.000Z',
  scored: true,
  scored_at: '2026-12-11T09:00:00.000Z',
  predicted_prob_a: 68.4,
  predicted_winner: 'Alice Example',
  kalshi_prob_a: 61,
  edge_cents: 7.4,
  status: 'pending',
  actual_winner: null,
  graded_at: null,
};
const scoredPrediction = JSON.stringify({
  prob: scored.predicted_prob_a,
  winner: scored.predicted_winner,
  kalshi: scored.kalshi_prob_a,
  edge: scored.edge_cents,
  created: scored.created_at,
});

// 1. A scan refresh during the match.
const scanRefused = applyScoredPredictionPatch(scored, {
  predicted_prob_a: 91.2,
  predicted_winner: 'Bob Example',
  kalshi_prob_a: 64,
  edge_cents: 27.2,
  updated_at: '2026-12-11T10:30:00.000Z',
});
check(
  'scan refresh cannot move the prediction',
  JSON.stringify({
    prob: scored.predicted_prob_a,
    winner: scored.predicted_winner,
    kalshi: scored.kalshi_prob_a,
    edge: scored.edge_cents,
    created: scored.created_at,
  }) === scoredPrediction &&
    scanRefused.includes('predicted_prob_a') &&
    scored.updated_at === '2026-12-11T10:30:00.000Z',
  `refused ${scanRefused.join(',')}`
);

// 2. An in-play re-prediction cannot clear the flag or move the time.
const liveRefused = applyScoredPredictionPatch(scored, {
  scored: false,
  scored_at: null,
  created_at: '2026-12-11T10:35:00.000Z',
});
check(
  'in-play write cannot clear scored or move created_at',
  scored.scored === true && scored.created_at === '2026-12-11T09:00:00.000Z' && liveRefused.length === 3,
  `refused ${liveRefused.join(',')}`
);

// 3. The settlement job adds the result and leaves the prediction.
applyScoredPredictionPatch(scored, {
  status: 'right',
  actual_winner: 'Alice Example',
  brier_error: 0.0999,
  graded_at: '2026-12-11T12:00:00.000Z',
  scored: false,
});
check(
  'settlement adds the result, not a new prediction',
  scored.status === 'right' &&
    scored.actual_winner === 'Alice Example' &&
    scored.graded_at === '2026-12-11T12:00:00.000Z' &&
    JSON.stringify({
      prob: scored.predicted_prob_a,
      winner: scored.predicted_winner,
      kalshi: scored.kalshi_prob_a,
      edge: scored.edge_cents,
      created: scored.created_at,
    }) === scoredPrediction,
  'result fields applied, prediction fields held'
);

// 4. Eligibility: pre-match yes, post-start no, no start time yes.
const start = '2026-12-11T10:00:00.000Z';
check(
  'eligibility follows the start time and the flag',
  ledgerRowIsScored({ created_at: '2026-12-11T09:59:59.000Z' }, start) &&
    !ledgerRowIsScored({ created_at: start }, start) &&
    !ledgerRowIsScored({ created_at: '2026-12-11T09:00:00.000Z', scored: false }, start) &&
    ledgerRowIsScored({ created_at: '2026-12-11T11:00:00.000Z' }, null),
  'pre-match yes, at/after start no, flagged unscored no'
);
check(
  'the flag follows the feed state',
  firstPredictionScoredFlag('pre') === true &&
    firstPredictionScoredFlag('in') === false &&
    firstPredictionScoredFlag('post') === false &&
    firstPredictionScoredFlag(null) === undefined,
  'pre yes, live and post no, unknown stays open'
);

// 5. Duplicate rows: the earliest stays possible, the later row is unscored.
const duplicated: Row[] = [
  {
    event_ticker: 'KXITFMATCH-26DEC11DUP',
    created_at: '2026-12-11T11:30:00.000Z',
    predicted_prob_a: 74,
  },
  {
    event_ticker: 'KXITFMATCH-26DEC11DUP',
    created_at: '2026-12-11T09:30:00.000Z',
    predicted_prob_a: 66,
  },
];
markLaterDuplicateRowsUnscored(duplicated);
const earliest = duplicated.find((r) => r.created_at === '2026-12-11T09:30:00.000Z')!;
const later = duplicated.find((r) => r.created_at === '2026-12-11T11:30:00.000Z')!;
check(
  'a duplicate row is marked unscored, the first row is kept',
  earliest.scored !== false &&
    later.scored === false &&
    ledgerRowIsScored(earliest, start) &&
    !ledgerRowIsScored(later, start),
  'later duplicate excluded, earliest eligible'
);

// 6. A legacy row with no flag is frozen too, so an old pre-match prediction
//    cannot be moved by a later write.
const legacy: Row = {
  event_ticker: 'KXITFMATCH-26DEC11LEGACY',
  created_at: '2026-12-11T09:10:00.000Z',
  predicted_prob_a: 70,
};
const legacyRefused = applyScoredPredictionPatch(legacy, { predicted_prob_a: 95 });
check(
  'a legacy row is frozen without a flag',
  legacy.predicted_prob_a === 70 && legacyRefused.includes('predicted_prob_a'),
  'legacy prediction held'
);

const failed = checks.filter((c) => !c.ok);
for (const c of checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name} (${c.detail})`);
console.log(`\n${checks.length - failed.length}/${checks.length} replay checks pass`);
if (failed.length > 0) process.exit(1);
