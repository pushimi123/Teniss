#!/usr/bin/env node
// Test candidate entry gates on the closed paper book: kept vs dropped fills,
// win rate and PnL. A gate is adopted only when the profit it removes is
// smaller than the profit it saves, and when the win-rate gain is real.
//
//   node scripts/paper-gate-cohorts.mjs [--book-url=URL] [--book-file=PATH]
//
// Population and lane labels match scripts/paper-anytime-lane.mjs, so the
// value row (189) and the under-20 anytime cohort (10) are the same fills.

import fs from 'node:fs';

const args = process.argv.slice(2);
const value = (name) => args.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
const BOOK_URL = value('--book-url');
const BOOK_FILE = value('--book-file') ?? 'data/paper_portfolio.json';
const day = new Date().toISOString().slice(0, 10);
const OUT = value('--out') ?? `out/paper-gate-cohorts-${day}.json`;

const PRICE_FLOOR = 40;
const PRICE_TOP = 85;
const EDGE_CAP = 20;
const BAND_EDGE_CAP = { below: 50, max: 10 };
const FAIR_FLOOR = 55;
const MARGIN = 0;
const PICK_CONFIDENCE = 68;
const EDGE_FLOOR = { ITF: 5, other: 7.5 };

const round1 = (x) => Math.round(x * 10) / 10;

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
const holdHours = (p) => (Date.parse(p.closed_at) - Date.parse(p.opened_at)) / 36e5;

function stats(rows) {
  const n = rows.length;
  const w = rows.filter(won).length;
  const money = rows.reduce((t, p) => t + pnl(p), 0);
  const spent = rows.reduce((t, p) => t + cost(p), 0);
  return {
    n,
    wins_count: w,
    losses_count: n - w,
    win_rate_pct: n ? round1((100 * w) / n) : null,
    pnl_cents: money,
    roi_pct: spent ? round1((100 * money) / spent) : null,
  };
}

// The shared value gate, as server.ts applies it to a plain value pick.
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

const book = await loadBook();
const closed = book.rows.filter(isClosed).filter(
  (p) => Number.isFinite(price(p)) && Number.isFinite(fair(p))
);
const valueLane = closed.filter((p) => lane(p) === 'value');
const anytimeLane = closed.filter((p) => lane(p) === 'anytime-profit');

const valueKept = valueLane.filter((p) => valueGateIssues(p).length === 0);
const valueDropped = valueLane.filter((p) => valueGateIssues(p).length > 0);

// The arb lane reads the same filter without the confidence gate: price 40-85,
// model edge 7.5-20c, the 10c cap under 50c, margin 0 and model fair 55%+.
function arbGateIssues(p) {
  const issues = [];
  if (price(p) < PRICE_FLOOR || price(p) > PRICE_TOP) issues.push('price-band');
  if (edge(p) > EDGE_CAP) issues.push('edge-cap');
  if (edge(p) < 7.5) issues.push('edge-floor');
  if (price(p) < BAND_EDGE_CAP.below && edge(p) > BAND_EDGE_CAP.max) issues.push('band-edge-cap');
  if (fair(p) - price(p) < MARGIN) issues.push('margin');
  if (fair(p) < FAIR_FLOOR) issues.push('fair-floor');
  return issues;
}

const arbLane = closed.filter((p) => lane(p) === 'arb');
const arbKept = arbLane.filter((p) => arbGateIssues(p).length === 0);
const arbItf = arbKept.filter((p) => p.tour_group === 'ITF');
const arbNonItf = arbKept.filter((p) => p.tour_group !== 'ITF');
const anytimeKept = anytimeLane.filter((p) => price(p) >= PRICE_FLOOR && fair(p) >= FAIR_FLOOR);

// Candidate gates, each applied on top of the current value gate.
const candidates = [
  { name: 'price >=45c', fn: (p) => price(p) >= 45, actionable: true },
  { name: 'price >=50c', fn: (p) => price(p) >= 50, actionable: true },
  { name: 'price >=55c', fn: (p) => price(p) >= 55, actionable: true },
  { name: 'fair >=70%', fn: (p) => fair(p) >= 70, actionable: true },
  { name: 'fair >=75%', fn: (p) => fair(p) >= 75, actionable: true },
  { name: 'edge <=10c', fn: (p) => edge(p) <= 10, actionable: true },
  { name: 'edge <=8c', fn: (p) => edge(p) <= 8, actionable: true },
  { name: 'non-ITF', fn: (p) => p.tour_group !== 'ITF', actionable: true },
  { name: 'price >=50c and fair >=70%', fn: (p) => price(p) >= 50 && fair(p) >= 70, actionable: true },
  // Hold time is known only after the fill closes, so it cannot gate an entry.
  { name: 'hold <6h (not usable at entry)', fn: (p) => holdHours(p) < 6, actionable: false },
];

const report = {
  generated_at: new Date().toISOString(),
  source: book.source,
  raw_count: book.raw_count,
  closed: stats(closed),
  value_lane: stats(valueLane),
  value_current_gate: { kept: stats(valueKept), dropped: stats(valueDropped) },
  candidates: candidates.map((c) => {
    const kept = valueKept.filter(c.fn);
    const dropped = valueKept.filter((p) => !c.fn(p));
    const base = stats(valueKept);
    const k = stats(kept);
    return {
      name: c.name,
      actionable: c.actionable,
      kept: k,
      dropped: stats(dropped),
      delta_vs_current_kept: {
        n: k.n - base.n,
        pnl_cents: k.pnl_cents - base.pnl_cents,
        win_rate_pts:
          k.win_rate_pct !== null && base.win_rate_pct !== null
            ? round1(k.win_rate_pct - base.win_rate_pct)
            : null,
      },
    };
  }),
  arb_lane: stats(arbLane),
  arb_current_gate: { kept: stats(arbKept), dropped: stats(arbLane.filter((p) => arbGateIssues(p).length > 0)) },
  arb_non_itf_gate: { kept: stats(arbItf), dropped: stats(arbNonItf) },
  accepted_book: {
    rule: 'value 40/55/68, anytime 40/55, arb 40/55 plus ITF-only, momentum as is',
    value: stats(valueKept),
    anytime: stats(anytimeKept),
    arb: stats(arbItf),
    momentum: stats(closed.filter((p) => lane(p) === 'momentum')),
    total: stats([
      ...valueKept,
      ...anytimeKept,
      ...arbItf,
      ...closed.filter((p) => lane(p) === 'momentum'),
    ]),
  },
  under_20: {
    all: stats(closed.filter((p) => price(p) < 20)),
    by_lane: Object.fromEntries(
      [...new Set(closed.map(lane))].map((l) => [
        l,
        stats(closed.filter((p) => price(p) < 20 && lane(p) === l)),
      ])
    ),
    anytime_detail: anytimeLane
      .filter((p) => price(p) < 20)
      .map((p) => ({
        opened_at: p.opened_at,
        price_cents: price(p),
        fair_pct: fair(p),
        edge_cents: edge(p),
        hold_hours: Math.round(holdHours(p) * 10) / 10,
        pnl_cents: pnl(p),
      })),
  },
};

fs.mkdirSync('out', { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(report, null, 2));

const line = (name, s) =>
  `${name.padEnd(30)} n=${String(s.n).padStart(3)}  ${s.wins_count}W-${s.losses_count}L  ` +
  `${String(s.win_rate_pct ?? 0).padStart(5)}%  pnl=${String(s.pnl_cents).padStart(6)}c  roi=${s.roi_pct}%`;

console.log(`book: ${BOOK_URL ?? BOOK_FILE}`);
console.log(line('closed book', report.closed));
console.log(line('value lane', report.value_lane));
console.log(line('value, current gate', report.value_current_gate.kept));
console.log(line('value, gate dropped', report.value_current_gate.dropped));
console.log('\ncandidate gates on the current-gate kept fills');
for (const c of report.candidates) {
  console.log(c.name + (c.actionable ? '' : '  [not usable at entry]'));
  console.log('  ' + line('kept', c.kept));
  console.log('  ' + line('dropped', c.dropped));
  console.log(
    `  delta: n ${c.delta_vs_current_kept.n}, pnl ${c.delta_vs_current_kept.pnl_cents}c, win ${c.delta_vs_current_kept.win_rate_pts} pts`
  );
}
console.log('\narb lane');
console.log(line('arb lane', report.arb_lane));
console.log(line('arb, current gate', report.arb_current_gate.kept));
console.log(line('arb, gate dropped', report.arb_current_gate.dropped));
console.log(line('arb, non-ITF kept', report.arb_non_itf_gate.kept));
console.log(line('arb, non-ITF dropped', report.arb_non_itf_gate.dropped));

console.log('\naccepted book under the final rules');
for (const key of ['value', 'anytime', 'arb', 'momentum']) {
  console.log(line(`  ${key}`, report.accepted_book[key]));
}
console.log(line('  total', report.accepted_book.total));

console.log('\nunder-20c cohort');
console.log(line('all', report.under_20.all));
for (const [l, s] of Object.entries(report.under_20.by_lane)) {
  if (s.n) console.log(line(`  ${l}`, s));
}
console.log(`wrote ${OUT}`);
