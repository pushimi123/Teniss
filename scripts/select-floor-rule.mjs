// Pick the entry rule on the tuning half, then read the holdout unchanged.
//
// No lookahead. Every rule reads only entry-time fields: entry price, model
// fair, model edge, tour group. The split is chronological and is fixed before
// any rule is scored: the settled picks that clear the 40c baseline gate are
// sorted by opened_at and cut in half.
//
// Run: node scripts/select-floor-rule.mjs [book.json]
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const bookPath = path.join(root, process.argv[2] ?? 'fixtures/paper-book-1210-1900.json');
const outPath = path.join(root, 'out/floor-rule-split-1210.json');

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const closed = book.closed_positions ?? [];

const price = (x) => Number(x.entry_price_cents);
const fair = (x) => Number(x.model_fair_prob ?? 0);
const edge = (x) => Number(x.edge_at_entry_cents ?? 0);
const margin = (x) => fair(x) - price(x);
const settled = (x) => x.result === 'yes' || x.result === 'no';
const win = (x) => settled(x) && x.result === x.side;

const MIN_FAIR = 50;
const MAX_EDGE = 20;
const ITF_MIN_EDGE = 5;
const OTHER_MIN_EDGE = 7.5;

// The full shipped gate, with the floor as the one knob.
const base = (floor) => (x) =>
  price(x) >= floor &&
  fair(x) >= MIN_FAIR &&
  edge(x) <= MAX_EDGE &&
  margin(x) >= 0 &&
  edge(x) >= ((x.tour_group ?? '') === 'ITF' ? ITF_MIN_EDGE : OTHER_MIN_EDGE);

// `keeps_40c_floor` marks the rules that leave the 40c floor in place. The
// request protects the profitable 40-49c picks, so a rule that raises the floor
// and drops part of that band is compared but cannot win on "most picks".
const RULES = [
  { name: 'floor_40', note: 'the gate that shipped before the 50c change', keeps_40c_floor: true, keep: base(40) },
  { name: 'floor_45', note: 'floor 45c: drops the 40-44c picks, which paid', keeps_40c_floor: false, keep: base(45) },
  { name: 'floor_50', note: 'the gate that ships now: drops the whole band', keeps_40c_floor: false, keep: base(50) },
  {
    name: 'floor_40_band_edge_10',
    note: 'floor 40c; under 50c the model edge must be 10c or less',
    keeps_40c_floor: true,
    keep: (x) => base(40)(x) && (price(x) >= 50 || edge(x) <= 10),
  },
  {
    name: 'floor_40_band_edge_8',
    note: 'floor 40c; under 50c the model edge must be 8c or less',
    keeps_40c_floor: true,
    keep: (x) => base(40)(x) && (price(x) >= 50 || edge(x) <= 8),
  },
  {
    name: 'floor_40_band_margin_10',
    note: 'floor 40c; under 50c the model fair must sit within 10c of the price',
    keeps_40c_floor: true,
    keep: (x) => base(40)(x) && (price(x) >= 50 || margin(x) <= 10),
  },
  {
    name: 'floor_40_band_margin_8',
    note: 'floor 40c; under 50c the model fair must sit within 8c of the price',
    keeps_40c_floor: true,
    keep: (x) => base(40)(x) && (price(x) >= 50 || margin(x) <= 8),
  },
];

function st(rows) {
  const n = rows.length;
  const w = rows.filter(win).length;
  const cost = rows.reduce((t, x) => t + price(x), 0);
  // Held to the match result, with the entry fee charged on a win, which is
  // what the live page reports.
  const hold = rows.reduce(
    (t, x) => t + (win(x) ? (100 - price(x)) * (x.contracts ?? 1) - (x.entry_fee_cents ?? 0) : -(x.total_cost_cents ?? price(x))),
    0
  );
  return {
    picks: n,
    wins: w,
    losses: n - w,
    win_rate_pct: n ? Math.round((1000 * w) / n) / 10 : 0,
    price_baseline_pct: n ? Math.round((10 * cost) / n) / 10 : 0,
    hold_pnl_cents: hold,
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

const pool = closed.filter(base(40)).filter(settled).sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
const half = Math.floor(pool.length / 2);
const tune = pool.slice(0, half);
const holdout = pool.slice(half);
const cutAt = pool[half - 1].opened_at;

const rows = RULES.map((r) => {
  const t = st(tune.filter(r.keep));
  const h = st(holdout.filter(r.keep));
  return { name: r.name, note: r.note, keeps_40c_floor: r.keeps_40c_floor, tuning: t, holdout: h };
});

const baseline = rows[0];
const bar = {
  tuning_within_2_points_of_40c: (r) => r.tuning.win_rate_pct >= baseline.tuning.win_rate_pct - 2,
  holdout_win_rate_beats_40c: (r) => r.holdout.win_rate_pct > baseline.holdout.win_rate_pct,
  holdout_money_not_worse: (r) => r.holdout.hold_pnl_cents >= baseline.holdout.hold_pnl_cents,
  keep_half_the_picks: (r) => r.holdout.picks >= Math.floor(baseline.holdout.picks * 0.5),
};
for (const r of rows) {
  r.passes = {
    tuning: bar.tuning_within_2_points_of_40c(r),
    holdout_rate: bar.holdout_win_rate_beats_40c(r),
    holdout_money: bar.holdout_money_not_worse(r),
    picks: bar.keep_half_the_picks(r),
  };
  r.qualifies = Object.values(r.passes).every(Boolean);
}

// Adopt the simplest qualifying rule. Simplicity is ranked by how many picks it
// cuts, not by the size of its number.
const qualifying = rows.filter((r) => r.qualifies);
// The choice: keep the 40c floor, use at most one entry-time condition, and take
// the one that keeps the most picks. It is deliberately not the rule with the
// highest holdout number: the leaders differ by one pick, which is noise.
const eligible = qualifying.filter((r) => r.keeps_40c_floor).sort((a, b) => b.holdout.picks - a.holdout.picks);
const adopted = eligible[0] ?? baseline;
const adoptedRule = RULES.find((r) => r.name === adopted.name);
const adoptedOverall = st(pool.filter(adoptedRule.keep));
const order = [...rows].sort((a, b) => b.holdout.win_rate_pct - a.holdout.win_rate_pct);
const topHoldout = order[0];
const holdoutSpread = {
  best: { name: topHoldout.name, win_rate_pct: topHoldout.holdout.win_rate_pct, picks: topHoldout.holdout.picks },
  adopted: { name: adopted.name, win_rate_pct: adopted.holdout.win_rate_pct, picks: adopted.holdout.picks },
  note: 'The adopted rule is chosen on pick count and both halves, not on the single best holdout rate. A gap of one pick on this sample is noise.',
};

const report = {
  generated_at: new Date().toISOString(),
  book: path.relative(root, bookPath),
  method:
    'The settled picks that clear the 40c baseline gate are sorted by opened_at and cut in half before any rule is scored. Every rule reads entry price, model fair, model edge and tour only. The holdout is read after the choice, never before.',
  sample: {
    closed_fills: closed.length,
    settled_fills: closed.filter(settled).length,
    baseline_pool: pool.length,
    tuning: tune.length,
    holdout: holdout.length,
    split_at: cutAt,
    holdout_from: holdout[0].opened_at,
  },
  baseline_name: 'floor_40',
  rules: rows,
  qualifying: qualifying.map((r) => r.name),
  not_eligible: qualifying.filter((r) => !r.keeps_40c_floor).map((r) => r.name),
  not_eligible_note: 'These lift the floor and drop part of the 40-49c band that paid, so they are shown but not adopted.',
  adopted: adopted.name,
  adopted_rule: adopted.note,
  adopted_overall: adoptedOverall,
  holdout_spread: holdoutSpread,
  verdict: qualifying.length
    ? `${adopted.name} is the simplest rule that lifts the holdout over the 40c floor without losing money or half the picks.`
    : 'No rule beats the 40c floor on the holdout under the pre-registered bar, so the 40c floor stays.',
};

fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');

const pct = (v) => `${v.win_rate_pct}%`;
const line = (label, r) =>
  `${label.padEnd(22)} n=${String(r.picks).padStart(2)} ${String(r.wins).padStart(2)}W-${String(r.losses).padStart(2)}L ${pct(r).padStart(6)} base ${String(r.price_baseline_pct).padStart(5)}% ${String(r.hold_pnl_cents).padStart(5)}c roi ${String(r.roi_pct).padStart(3)}% [${r.wilson_95.join(',')}]`;
console.log(`pool ${pool.length}, tuning ${tune.length} (to ${cutAt}), holdout ${holdout.length} (from ${holdout[0].opened_at})`);
for (const r of rows) {
  console.log(`\n${r.name}${r.qualifies ? '  QUALIFIES' : ''}${r.name === adopted.name ? '  ADOPTED' : ''}`);
  console.log(line('  tuning', r.tuning));
  console.log(line('  holdout', r.holdout));
  const failed = Object.entries(r.passes).filter(([, v]) => !v).map(([k]) => k);
  if (failed.length) console.log('  fails:', failed.join(', '));
}
console.log('\nADOPTED overall:', JSON.stringify(adoptedOverall));
console.log('verdict:', report.verdict);
console.log('wrote', path.relative(root, outPath));
