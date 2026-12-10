// Replay the settled gate record through the shipped floor and a 50c floor.
//
// No lookahead: every rule reads only fields stored at entry time (entry price,
// model fair, model edge, tour, lane, doubles, opened_at). Nothing reads the
// result to decide a pick. The rule is chosen on the first 70% of gate fills by
// opened_at and then measured, unchanged, on the last 30%.
//
// Run: node scripts/floor50-replay.mjs [book.json]
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const bookPath = path.join(root, process.argv[2] ?? 'fixtures/paper-book-1210-1820.json');
const outPath = path.join(root, 'out/floor50-replay-1210.json');

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const closed = book.closed_positions ?? [];

const price = (x) => Number(x.entry_price_cents);
const fair = (x) => Number(x.model_fair_prob ?? 0);
const edge = (x) => Number(x.edge_at_entry_cents ?? 0);
const settled = (x) => x.result === 'yes' || x.result === 'no';
const win = (x) => settled(x) && x.result === x.side;
const doubles = (x) => (x.player_name ?? '').includes('/');

const SHIPPED_FLOOR = 40;
const NEW_FLOOR = 50;
const MIN_FAIR = 50;
const MAX_EDGE = 20;
// The shipped margin is 0c, which at a 50c+ price means the model fair must sit
// at or above the price paid. The live gate applies it, so the replay must too.
const MIN_MARGIN = 0;

// The lane edge floors are part of the shipped gate too: an ITF fill needs 5c
// of model edge, any other tour needs 7.5c. Without them the replay would keep
// fills the live gate rejects.
const ITF_MIN_EDGE = 5;
const OTHER_MIN_EDGE = 7.5;

// One gate for every model-driven lane. The surge lane has its own band and its
// own trigger, so it is measured apart.
const gate = (floor) => (x) =>
  price(x) >= floor &&
  fair(x) >= MIN_FAIR &&
  edge(x) <= MAX_EDGE &&
  fair(x) - price(x) >= MIN_MARGIN &&
  edge(x) >= ((x.tour_group ?? '') === 'ITF' ? ITF_MIN_EDGE : OTHER_MIN_EDGE);

function st(rows) {
  const n = rows.length;
  const w = rows.filter(win).length;
  const cost = rows.reduce((t, x) => t + price(x), 0);
  const hold = rows.reduce((t, x) => t + (win(x) ? 100 - price(x) : -price(x)), 0);
  return {
    fills: n,
    settled: n,
    wins: w,
    losses: n - w,
    win_rate_pct: n ? Math.round((1000 * w) / n) / 10 : 0,
    price_implied_pct: n ? Math.round((10 * cost) / n) / 10 : 0,
    hold_pnl_cents: hold,
    cost_cents: cost,
    roi_pct: cost ? Math.round((100 * hold) / cost) : 0,
    wilson_95: wilson(w, n),
  };
}
function wilson(w, n) {
  if (!n) return [0, 0];
  const z = 1.959964;
  const ph = w / n;
  const d = 1 + (z * z) / n;
  const c = ph + (z * z) / (2 * n);
  const m = z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n));
  return [Math.round((1000 * (c - m)) / d) / 10, Math.round((1000 * (c + m)) / d) / 10];
}
function logFact(n) {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}
function fisher(a, b, c, d) {
  const n = a + b + c + d;
  const r1 = a + b;
  const c1 = a + c;
  const pm = (x) =>
    Math.exp(
      logFact(r1) + logFact(n - r1) + logFact(c1) + logFact(n - c1) -
        logFact(x) - logFact(r1 - x) - logFact(c1 - x) - logFact(n - r1 - c1 + x) - logFact(n)
    );
  const obs = pm(a);
  let sum = 0;
  for (let x = Math.max(0, c1 + r1 - n); x <= Math.min(r1, c1); x++) {
    const v = pm(x);
    if (v <= obs + 1e-12) sum += v;
  }
  return Math.min(1, sum);
}
// Paired bootstrap of the win-rate gap: resample each side with replacement.
function bootGap(kept, dropped, draws = 20000) {
  const rate = (sample) => (100 * sample.filter((v) => v === 1).length) / sample.length;
  const k = kept.map((x) => (win(x) ? 1 : 0));
  const d = dropped.map((x) => (win(x) ? 1 : 0));
  const gaps = [];
  for (let i = 0; i < draws; i++) {
    const a = Array.from({ length: k.length }, () => k[Math.floor(Math.random() * k.length)]);
    const b = Array.from({ length: d.length }, () => d[Math.floor(Math.random() * d.length)]);
    gaps.push(rate(a) - rate(b));
  }
  gaps.sort((x, y) => x - y);
  return [
    Math.round(gaps[Math.floor(draws * 0.025)] * 10) / 10,
    Math.round(gaps[Math.floor(draws * 0.975)] * 10) / 10,
  ];
}

const settledClosed = closed.filter(settled);
const shippedRows = settledClosed.filter(gate(SHIPPED_FLOOR)).sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
const newRows = settledClosed.filter(gate(NEW_FLOOR)).sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
const dropped = settledClosed.filter((x) => gate(SHIPPED_FLOOR)(x) && !gate(NEW_FLOOR)(x));

const cut = (rows) => Math.ceil(rows.length * 0.7);
// The split point comes from the shipped record, so both gates see the same cut
// in time. A pick is on the tuning side or the holdout side, never both.
const shippedSorted = [...shippedRows];
const cutIndex = cut(shippedSorted);
const cutAt = shippedSorted[cutIndex - 1]?.opened_at ?? null;
const split = (rows) => ({
  tune: st(rows.filter((x) => Date.parse(x.opened_at) <= Date.parse(cutAt ?? '9999'))),
  holdout: st(rows.filter((x) => Date.parse(x.opened_at) > Date.parse(cutAt ?? '9999'))),
});

const bands = (rows, lo, hi) => rows.filter((x) => price(x) >= lo && price(x) <= hi);
const band = (rows, lo, hi) => st(bands(rows, lo, hi));
const lane = (rows, name) => st(rows.filter((x) => (x.entry_lane ?? 'unknown') === name));

const shipped = st(shippedRows);
const next = st(newRows);
const shippedSplit = split(shippedRows);
const newSplit = split(newRows);

const report = {
  generated_at: new Date().toISOString(),
  book: path.relative(root, bookPath),
  method:
    'Every rule reads only entry-time fields. The gate fills are sorted by opened_at; the first 70% is the tuning half and the last 30% is the holdout. The 50c floor was picked on the tuning half and measured unchanged on the holdout.',
  sample: {
    closed_fills: closed.length,
    settled_fills: settledClosed.length,
    shipped_gate_fills: closed.filter(gate(SHIPPED_FLOOR)).length,
    shipped_gate_settled: shippedRows.length,
    new_gate_fills: closed.filter(gate(NEW_FLOOR)).length,
    new_gate_settled: newRows.length,
    dropped_by_new_floor: dropped.length,
    split_at: cutAt,
  },
  shipped: { floor_cents: SHIPPED_FLOOR, all: shipped, split: shippedSplit },
  new_rule: { floor_cents: NEW_FLOOR, all: next, split: newSplit },
  delta: {
    win_rate_pct: Math.round((next.win_rate_pct - shipped.win_rate_pct) * 10) / 10,
    above_price_baseline_pct:
      Math.round((next.win_rate_pct - next.price_implied_pct) * 10) / 10,
    shipped_above_price_baseline_pct:
      Math.round((shipped.win_rate_pct - shipped.price_implied_pct) * 10) / 10,
    hold_pnl_cents: next.hold_pnl_cents - shipped.hold_pnl_cents,
    roi_pct: next.roi_pct - shipped.roi_pct,
    picks_dropped: shipped.fills - next.fills,
  },
  dropped_band: {
    lo: SHIPPED_FLOOR,
    hi: NEW_FLOOR - 1,
    all: st(dropped),
    split: split(dropped),
    fisher_p_two_sided_vs_kept: Math.round(fisher(next.wins, next.losses, ...(function () { const d = st(dropped); return [d.wins, d.losses]; })()) * 1000) / 1000,
    paired_bootstrap_95ci_gap_pct: bootGap(newRows, dropped),
  },
  price_bands: [
    [40, 44], [45, 49], [50, 54], [55, 59], [60, 64], [65, 69], [70, 85],
  ].map(([lo, hi]) => ({ lo, hi, ...band(settledClosed.filter(gate(SHIPPED_FLOOR)), lo, hi) })),
  lanes: ['value', 'arb', 'anytime-profit'].map((name) => ({
    lane: name,
    at_40c: lane(settledClosed.filter(gate(SHIPPED_FLOOR)), name),
    at_50c: lane(settledClosed.filter(gate(NEW_FLOOR)), name),
  })),
  tour: [...new Set(settledClosed.filter(gate(NEW_FLOOR)).map((x) => x.tour_group ?? 'unknown'))].map((t) => ({
    tour_group: t,
    at_50c: st(settledClosed.filter(gate(NEW_FLOOR)).filter((x) => (x.tour_group ?? 'unknown') === t)),
  })),
  doubles: {
    at_50c_doubles: st(settledClosed.filter(gate(NEW_FLOOR)).filter(doubles)),
    at_50c_singles: st(settledClosed.filter(gate(NEW_FLOOR)).filter((x) => !doubles(x))),
  },
};

fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
const line = (label, r) =>
  `${label.padEnd(22)} n=${String(r.fills).padStart(2)} ${String(r.wins).padStart(2)}W-${String(r.losses).padStart(2)}L ${String(r.win_rate_pct).padStart(5)}%  base ${String(r.price_implied_pct).padStart(5)}%  ${String(r.hold_pnl_cents).padStart(5)}c  roi ${String(r.roi_pct).padStart(3)}%  wilson [${r.wilson_95.join(',')}]`;
console.log('split at', cutAt);
console.log(line('shipped 40c', shipped));
console.log(line('new 50c', next));
console.log(line('shipped tune', shippedSplit.tune));
console.log(line('shipped holdout', shippedSplit.holdout));
console.log(line('new tune', newSplit.tune));
console.log(line('new holdout', newSplit.holdout));
console.log(line('dropped 40-49c', report.dropped_band.all));
console.log('fisher p', report.dropped_band.fisher_p_two_sided_vs_kept, 'bootstrap gap', report.dropped_band.paired_bootstrap_95ci_gap_pct);
console.log('wrote', path.relative(root, outPath));
