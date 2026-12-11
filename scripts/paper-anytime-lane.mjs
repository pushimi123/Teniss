#!/usr/bin/env node
// Measure the anytime-profit lane on the closed paper book, and test whether
// its exemption from the price and confidence gates is justified.
//
//   node scripts/paper-anytime-lane.mjs [--book-url=URL] [--book-file=PATH]
//
// The live entry path returns no pricing issues for this lane
// (paperEntryFilterIssues: `if (input.isAnytimeProfit) return reasons;`), so an
// anytime fill can skip the price floor, the model-fair floor and the 68%
// pick-confidence gate. The lane must instead prove its own trigger, a bid in
// 40-65c (ITF 20c+), an 8c model edge over the bid, an ask edge of 10c or
// less, a 4c spread and 50 contracts of ask depth (server PAPER_RULES).
//
// This script does not change the gate. It reports the lane record and what
// the shared gates would do to the same fills. Win = realized_pnl_cents > 0,
// the count the Paper page shows. PnL is the sum of realized_pnl_cents.
//
// Gate values match server.ts and shared/arb-exit-bands.json:
//   price floor 40c, band top 85c, model edge cap 20c, under-50c band edge cap
//   10c, model fair floor 55c, margin 0c, ITF edge floor 5c, other edge floor
//   7.5c, pick-confidence floor 68c.

import fs from 'node:fs';

const args = process.argv.slice(2);
const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const BOOK_URL = value('--book-url');
const BOOK_FILE = value('--book-file') ?? 'data/paper_portfolio.json';
const day = new Date().toISOString().slice(0, 10);
const OUT = value('--out') ?? `out/paper-anytime-lane-${day}.json`;

const PRICE_FLOOR = 40;
const PRICE_TOP = 85;
const EDGE_CAP = 20;
const BAND_EDGE_CAP = { below: 50, max: 10 };
const FAIR_FLOOR = 55;
const MARGIN = 0;
const PICK_CONFIDENCE = 68;
const EDGE_FLOOR = { ITF: 5, other: 7.5 };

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

// Same label rule as paperPositionLane in server.ts.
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

function stats(rows) {
  const n = rows.length;
  const w = rows.filter(won).length;
  const money = rows.reduce((t, p) => t + pnl(p), 0);
  const spent = rows.reduce((t, p) => t + cost(p), 0);
  const wins = rows.filter(won).reduce((t, p) => t + pnl(p), 0);
  const losses = rows.filter((p) => !won(p)).reduce((t, p) => t + pnl(p), 0);
  return {
    n,
    wins_count: w,
    losses_count: n - w,
    win_rate_pct: n ? round1((100 * w) / n) : null,
    pnl_cents: money,
    win_pnl_cents: wins,
    loss_pnl_cents: losses,
    roi_pct: spent ? round1((100 * money) / spent) : null,
    avg_entry_price_cents: n ? round1(rows.reduce((t, p) => t + price(p), 0) / n) : null,
    avg_fair_pct: n ? round1(rows.reduce((t, p) => t + fair(p), 0) / n) : null,
    avg_edge_cents: n ? round2(rows.reduce((t, p) => t + edge(p), 0) / n) : null,
  };
}

// The shared value gate. It skips the arb, momentum and anytime lanes in the
// live code; here it is applied to the anytime fills to price the exemption.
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

const onlyPriceIssues = (p) => valueGateIssues(p).filter((r) => r === 'price-band');
const onlyConfidenceIssues = (p) =>
  valueGateIssues(p).filter((r) => r === 'fair-floor' || r === 'confidence');

function split(rows, frac) {
  const sorted = [...rows].sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
  const cut = Math.floor(sorted.length * frac);
  return { tune: sorted.slice(0, cut), hold: sorted.slice(cut) };
}

function splitReport(rows, frac) {
  const { tune, hold } = split(rows, frac);
  const keep = (r) => r.filter((p) => valueGateIssues(p).length === 0);
  return {
    split: `${Math.round(frac * 100)}/${Math.round((1 - frac) * 100)}`,
    lane_before: stats(tune.length ? tune : []),
    gate_kept: stats(keep(tune)),
    gate_dropped: stats(tune.filter((p) => valueGateIssues(p).length > 0)),
    holdout_lane: stats(hold),
    holdout_gate_kept: stats(keep(hold)),
    holdout_gate_dropped: stats(hold.filter((p) => valueGateIssues(p).length > 0)),
  };
}

function bandStats(rows, lo, hi, field) {
  return stats(rows.filter((p) => field(p) >= lo && field(p) < hi));
}

const book = await loadBook();
const closed = book.rows.filter(isClosed);
const lanes = {};
for (const key of ['value', 'momentum', 'anytime-profit', 'arb']) {
  lanes[key] = stats(closed.filter((p) => lane(p) === key));
}
lanes.unlabelled = stats(closed.filter((p) => !p.entry_lane));

const anytime = closed
  .filter((p) => lane(p) === 'anytime-profit')
  .filter((p) => Number.isFinite(fair(p)) && Number.isFinite(price(p)))
  .sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));

const gateKept = anytime.filter((p) => valueGateIssues(p).length === 0);
const gateDropped = anytime.filter((p) => valueGateIssues(p).length > 0);
const priceDropped = anytime.filter((p) => onlyPriceIssues(p).length > 0);
const confidenceDropped = anytime.filter(
  (p) => onlyConfidenceIssues(p).length === 0 && fair(p) < FAIR_FLOOR
);

// Reason counts over the anytime fills, one fill per reason.
const reasonCounts = {};
for (const p of anytime) {
  for (const r of new Set(valueGateIssues(p))) reasonCounts[r] = (reasonCounts[r] ?? 0) + 1;
}

const record = {
  generated_at: new Date().toISOString(),
  source: book.source,
  archive_rows: book.raw_count,
  unique_closed: closed.length,
  lane_label_rule: 'entry_lane, else paper_arb id or Cross-Feed Arbitrage rationale => arb, else value',
  lanes,
  anytime: {
    all: stats(anytime),
    exits: anytime.reduce((acc, p) => {
      acc[p.status] = (acc[p.status] ?? 0) + 1;
      return acc;
    }, {}),
    price_bands: [
      [0, 20],
      [20, 30],
      [30, 40],
      [40, 50],
      [50, 65],
      [65, 101],
    ].map(([lo, hi]) => ({
      band: `${lo}-${hi === 101 ? '100' : hi}`,
      ...bandStats(anytime, lo, hi, price),
    })),
    fair_bands: [
      [0, 40],
      [40, 50],
      [50, 55],
      [55, 60],
      [60, 68],
      [68, 101],
    ].map(([lo, hi]) => ({
      band: `${lo}-${hi === 101 ? '100' : hi}`,
      ...bandStats(anytime, lo, hi, fair),
    })),
  },
  shared_gate_counterfactual: {
    rule:
      'price 40-85c, edge <=20c, under 50c edge <=10c, fair >=55%, margin >=0c, ' +
      'ITF edge >=5c / other >=7.5c, pick confidence >=68%',
    kept: stats(gateKept),
    dropped: stats(gateDropped),
    reasons: reasonCounts,
  },
  post_change: (() => {
    // What the lane takes after the shared floors are applied inside
    // paperAnytimeLaneIssues: entry price 40c or more and model fair 55% or
    // more. The under-20c cohort is stale (the current settings cannot make
    // it), so it is counted apart and kept out of the sizing decision. The
    // per-gate cohorts are disjoint, so they add up to every fill the lane
    // would now drop. The 55-68% band is reported apart because the lane keeps
    // it: only the value lane holds picks to 68%.
    const kept = anytime.filter((p) => price(p) >= PRICE_FLOOR && fair(p) >= FAIR_FLOOR);
    const dropped = anytime.filter((p) => !kept.includes(p));
    const byPrice = anytime.filter((p) => price(p) < PRICE_FLOOR);
    const byFair = anytime.filter(
      (p) => price(p) >= PRICE_FLOOR && fair(p) < FAIR_FLOOR
    );
    const confidenceBand = anytime.filter(
      (p) => price(p) >= PRICE_FLOOR && fair(p) >= FAIR_FLOOR && fair(p) < PICK_CONFIDENCE
    );
    const before = stats(anytime);
    const after = stats(kept);
    return {
      rule: `lane trigger plus shared floors: entry price >=${PRICE_FLOOR}c and model fair >=${FAIR_FLOOR}%`,
      before,
      kept: after,
      dropped: stats(dropped),
      dropped_count: dropped.length,
      dropped_by_gate: {
        price_below_40: stats(byPrice),
        fair_below_55: stats(byFair),
      },
      kept_55_68_band: stats(confidenceBand),
      delta: {
        win_rate_pts:
          before.win_rate_pct !== null && after.win_rate_pct !== null
            ? round1(after.win_rate_pct - before.win_rate_pct)
            : null,
        pnl_cents: after.pnl_cents - before.pnl_cents,
      },
      under_20_stale: stats(anytime.filter((p) => price(p) < 20)),
      decision_sample: stats(anytime.filter((p) => price(p) >= 20)),
    };
  })(),
  exemption_tests: {
    price_only: {
      rule: 'keep only entry price 40-85c',
      kept: stats(anytime.filter((p) => onlyPriceIssues(p).length === 0)),
      dropped: stats(priceDropped),
    },
    confidence_only: {
      rule: 'keep only model fair >=55%',
      kept: stats(anytime.filter((p) => fair(p) >= FAIR_FLOOR)),
      dropped: stats(anytime.filter((p) => fair(p) < FAIR_FLOOR)),
    },
    pick_confidence_only: {
      rule: 'keep only model fair >=68%',
      kept: stats(anytime.filter((p) => fair(p) >= PICK_CONFIDENCE)),
      dropped: stats(anytime.filter((p) => fair(p) < PICK_CONFIDENCE)),
    },
  },
  splits: [splitReport(anytime, 0.7), splitReport(anytime, 0.5)],
};

const laneRate = record.anytime.all.win_rate_pct;
const lanePnl = record.anytime.all.pnl_cents;
const droppedPnl = record.shared_gate_counterfactual.dropped.pnl_cents;
const droppedRate = record.shared_gate_counterfactual.dropped.win_rate_pct;
const keptRate = record.shared_gate_counterfactual.kept.win_rate_pct;
const keptPnl = record.shared_gate_counterfactual.kept.pnl_cents;

const post = record.post_change;
record.verdict = {
  lane_n: record.anytime.all.n,
  lane_win_rate_pct: laneRate,
  lane_pnl_cents: lanePnl,
  exemption_justified: 'no: the shared floors now apply inside the lane rule',
  post_change: {
    kept_n: post.kept.n,
    kept_win_rate_pct: post.kept.win_rate_pct,
    kept_pnl_cents: post.kept.pnl_cents,
    dropped_n: post.dropped.n,
    dropped_win_rate_pct: post.dropped.win_rate_pct,
    dropped_pnl_cents: post.dropped.pnl_cents,
    delta_win_rate_pts: post.delta.win_rate_pts,
    delta_pnl_cents: post.delta.pnl_cents,
    under_20_stale_n: post.under_20_stale.n,
    under_20_stale_pnl_cents: post.under_20_stale.pnl_cents,
  },
  note:
    `After the change the lane keeps ${post.kept.n} of ${record.anytime.all.n} fills ` +
    `(${post.kept.win_rate_pct}%, ${post.kept.pnl_cents}c) and drops ${post.dropped.n} ` +
    `(${post.dropped.win_rate_pct}%, ${post.dropped.pnl_cents}c). ` +
    `The ${post.under_20_stale.n} fills under 20c (${post.under_20_stale.pnl_cents}c) ` +
    'are stale settings and are not used to size the change.',
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(record, null, 2), 'utf8');

const line = (label, r) =>
  `${label.padEnd(28)} n=${String(r.n).padStart(3)} ${String(r.wins_count).padStart(3)}W-${String(r.losses_count).padStart(3)}L ` +
  `${String(r.win_rate_pct).padStart(5)}%  pnl ${String(r.pnl_cents).padStart(6)}c  roi ${String(r.roi_pct).padStart(6)}%  ` +
  `price ${String(r.avg_entry_price_cents).padStart(4)}c  fair ${String(r.avg_fair_pct).padStart(5)}%  edge ${r.avg_edge_cents}c`;

console.log(`book: ${book.source}`);
console.log(`rows: ${book.raw_count} archived, ${closed.length} unique closed\n`);
console.log('lanes');
for (const [k, r] of Object.entries(lanes)) console.log(line(k, r));
console.log('\nanytime lane');
console.log(line('all', record.anytime.all));
console.log('exits', JSON.stringify(record.anytime.exits));
console.log('\nanytime by entry price');
for (const b of record.anytime.price_bands) console.log(line(b.band, b));
console.log('\nanytime by model fair');
for (const b of record.anytime.fair_bands) console.log(line(b.band, b));
console.log('\nshared gate on the anytime fills');
console.log(line('kept', record.shared_gate_counterfactual.kept));
console.log(line('dropped', record.shared_gate_counterfactual.dropped));
console.log('drop reasons', JSON.stringify(reasonCounts));
console.log('\npost-change lane (shared 40c price and 55% fair floors)');
console.log(line('before', record.post_change.before));
console.log(line('after', record.post_change.kept));
console.log(line('dropped', record.post_change.dropped));
console.log(
  `delta win ${record.post_change.delta.win_rate_pts} pts, pnl ${record.post_change.delta.pnl_cents}c; ` +
    `${record.post_change.dropped_count} dropped`
);
console.log('dropped by each gate (disjoint)');
for (const [k, r] of Object.entries(record.post_change.dropped_by_gate)) console.log(line(`  ${k}`, r));
console.log(line('55-68% band kept by the lane', record.post_change.kept_55_68_band));
console.log(line('under-20c stale', record.post_change.under_20_stale));
console.log(line('decision sample >=20c', record.post_change.decision_sample));
console.log('\nexemption tests');
console.log(line('price only kept', record.exemption_tests.price_only.kept));
console.log(line('price only dropped', record.exemption_tests.price_only.dropped));
console.log(line('fair>=55 kept', record.exemption_tests.confidence_only.kept));
console.log(line('fair>=55 dropped', record.exemption_tests.confidence_only.dropped));
console.log(line('fair>=68 kept', record.exemption_tests.pick_confidence_only.kept));
console.log(line('fair>=68 dropped', record.exemption_tests.pick_confidence_only.dropped));
console.log('\ntime splits');
for (const s of record.splits) {
  console.log(s.split);
  console.log(line('  tune lane', s.lane_before));
  console.log(line('  tune gate kept', s.gate_kept));
  console.log(line('  tune gate dropped', s.gate_dropped));
  console.log(line('  holdout lane', s.holdout_lane));
  console.log(line('  holdout gate kept', s.holdout_gate_kept));
  console.log(line('  holdout gate dropped', s.holdout_gate_dropped));
}
console.log('\nverdict', JSON.stringify(record.verdict, null, 2));
console.log('wrote', OUT);
