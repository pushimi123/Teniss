// Profile the losers inside the adopted gate, then test one extra entry rule at
// a time on a chronological split. No lookahead: every field is known at entry
// (price, model fair, model edge, tour, lane, doubles, opened_at).
//
// Run: node scripts/loss-profile-1210.mjs [book.json]
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const bookPath = path.join(root, process.argv[2] ?? 'fixtures/paper-book-1210-1900.json');
const outPath = path.join(root, 'out/loss-profile-1210.json');

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const closed = book.closed_positions ?? [];

const price = (x) => Number(x.entry_price_cents);
const fair = (x) => Number(x.model_fair_prob ?? 0);
const edge = (x) => Number(x.edge_at_entry_cents ?? 0);
const margin = (x) => fair(x) - price(x);
const settled = (x) => x.result === 'yes' || x.result === 'no';
const win = (x) => settled(x) && x.result === x.side;
const doubles = (x) => (x.player_name ?? '').includes('/');
const lane = (x) => x.entry_lane ?? '?';
const tour = (x) => x.tour_group ?? '?';

const MIN_FAIR = 50;
const MAX_EDGE = 20;
const ITF_MIN_EDGE = 5;
const OTHER_MIN_EDGE = 7.5;

const base = (floor) => (x) =>
  price(x) >= floor &&
  fair(x) >= MIN_FAIR &&
  edge(x) <= MAX_EDGE &&
  margin(x) >= 0 &&
  edge(x) >= (tour(x) === 'ITF' ? ITF_MIN_EDGE : OTHER_MIN_EDGE);

// The rule that ships today.
const adopted = (x) => base(40)(x) && (price(x) >= 50 || edge(x) <= 10);

function wilson(w, n) {
  if (!n) return [0, 0];
  const z = 1.959964;
  const ph = w / n;
  const d = 1 + (z * z) / n;
  const c = ph + (z * z) / (2 * n);
  const m = z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n));
  return [Math.round((1000 * (c - m)) / d) / 10, Math.round((1000 * (c + m)) / d) / 10];
}

function st(rows) {
  const n = rows.length;
  const w = rows.filter(win).length;
  const cost = rows.reduce((t, x) => t + price(x), 0);
  const hold = rows.reduce(
    (t, x) =>
      t +
      (win(x)
        ? (100 - price(x)) * (x.contracts ?? 1) - (x.entry_fee_cents ?? 0)
        : -(x.total_cost_cents ?? price(x))),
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

const fmt = (label, r) =>
  `${label.padEnd(28)} n=${String(r.picks).padStart(3)} ${String(r.wins).padStart(2)}W-${String(r.losses).padStart(2)}L ${String(r.win_rate_pct).padStart(5)}%  base ${String(r.price_baseline_pct).padStart(5)}%  ${String(r.hold_pnl_cents).padStart(5)}c  wilson [${r.wilson_95}]`;

const gatePool = closed.filter(adopted).filter(settled).sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
const half = Math.floor(gatePool.length / 2);
const tune = gatePool.slice(0, half);
const holdout = gatePool.slice(half);

console.log(`book ${bookPath}`);
console.log(`closed ${closed.length} settled ${closed.filter(settled).length} adopted-gate settled ${gatePool.length}`);
console.log(fmt('ADOPTED (all)', st(gatePool)));
console.log(fmt('tuning half', st(tune)), 'cut', tune.at(-1)?.opened_at);
console.log(fmt('holdout half', st(holdout)), 'from', holdout[0]?.opened_at);

const slice = (label, fn) => console.log(fmt(label, st(gatePool.filter(fn))));
console.log('\nPRICE BAND');
for (const [lo, hi] of [[40, 49], [50, 54], [55, 59], [60, 64], [65, 69], [70, 85]])
  slice(`${lo}-${hi}c`, (x) => price(x) >= lo && price(x) <= hi);

console.log('\nEDGE BAND');
for (const [lo, hi] of [[5, 8], [8, 10], [10, 12], [12, 15], [15, 20.01]])
  slice(`edge ${lo}-${hi}`, (x) => edge(x) >= lo && edge(x) < hi);

console.log('\nFAIR BAND');
for (const [lo, hi] of [[50, 55], [55, 60], [60, 65], [65, 75], [75, 101]])
  slice(`fair ${lo}-${hi}`, (x) => fair(x) >= lo && fair(x) < hi);

console.log('\nMARGIN (fair - price)');
for (const [lo, hi] of [[0, 5], [5, 9], [9, 13], [13, 21]])
  slice(`margin ${lo}-${hi}`, (x) => margin(x) >= lo && margin(x) < hi);

console.log('\nTOUR / TYPE / LANE');
for (const t of [...new Set(gatePool.map(tour))]) slice(t, (x) => tour(x) === t);
slice('doubles', doubles);
slice('singles', (x) => !doubles(x));
for (const l of [...new Set(gatePool.map(lane))]) slice(l, (x) => lane(x) === l);

console.log('\nHOLDING TIME (opened hour, UTC)');
const hours = {};
for (const x of gatePool) {
  const h = x.opened_at.slice(11, 13);
  (hours[h] ??= []).push(x);
}
for (const h of Object.keys(hours).sort()) console.log(fmt(`${h}:00Z`, st(hours[h])));

console.log('\nLOSSES INSIDE THE ADOPTED GATE');
for (const x of gatePool.filter((y) => !win(y)))
  console.log(
    `${x.opened_at.slice(5, 16)} ${String(price(x)).padStart(2)}c fair ${fair(x)} edge ${edge(x)} ${tour(x)} ${lane(x)} ${x.title}`
  );

// One condition added to the adopted gate, scored on the split.
const RULES = [
  { name: 'adopted', note: 'floor 40c, under 50c edge <= 10c', keep: adopted },
  { name: 'floor_50', note: 'drop every 40-49c pick', keep: (x) => adopted(x) && price(x) >= 50 },
  { name: 'floor_55', note: 'drop every 40-54c pick', keep: (x) => adopted(x) && price(x) >= 55 },
  { name: 'edge_cap_10_all', note: 'edge <= 10c at every price', keep: (x) => adopted(x) && edge(x) <= 10 },
  { name: 'edge_cap_8_below_60', note: 'under 60c edge <= 8c', keep: (x) => adopted(x) && (price(x) >= 60 || edge(x) <= 8) },
  { name: 'margin_cap_12', note: 'model fair within 12c of the price', keep: (x) => adopted(x) && margin(x) <= 12 },
  { name: 'fair_55', note: 'model fair 55% or more', keep: (x) => adopted(x) && fair(x) >= 55 },
  { name: 'fair_58', note: 'model fair 58% or more', keep: (x) => adopted(x) && fair(x) >= 58 },
  { name: 'fair_60', note: 'model fair 60% or more', keep: (x) => adopted(x) && fair(x) >= 60 },
  { name: 'fair_55_floor_50', note: 'model fair 55% and price 50c or more', keep: (x) => adopted(x) && fair(x) >= 55 && price(x) >= 50 },
  { name: 'fair_55_band_8', note: 'model fair 55%; under 50c edge <= 8c', keep: (x) => adopted(x) && fair(x) >= 55 && (price(x) >= 50 || edge(x) <= 8) },
  { name: 'no_fair_58_62', note: 'skip the 58-62% fair band', keep: (x) => adopted(x) && !(fair(x) >= 58 && fair(x) < 62) },
];

const baseline = { tuning: st(tune.filter(adopted)), holdout: st(holdout.filter(adopted)) };
const rows = RULES.map((r) => ({
  name: r.name,
  note: r.note,
  tuning: st(tune.filter(r.keep)),
  holdout: st(holdout.filter(r.keep)),
}));

console.log('\nCANDIDATE RULES ON THE SAME SPLIT');
for (const r of rows) {
  const passes = {
    tuning_within_2: r.tuning.win_rate_pct >= baseline.tuning.win_rate_pct - 2,
    holdout_rate_up: r.holdout.win_rate_pct > baseline.holdout.win_rate_pct,
    holdout_money_up: r.holdout.hold_pnl_cents >= baseline.holdout.hold_pnl_cents,
    keeps_70pct_of_holdout: r.holdout.picks >= Math.ceil(baseline.holdout.picks * 0.7),
  };
  r.passes = passes;
  r.qualifies = Object.values(passes).every(Boolean);
  console.log(
    `${r.name.padEnd(20)} tune ${String(r.tuning.picks).padStart(2)}p ${String(r.tuning.win_rate_pct).padStart(5)}%  hold ${String(r.holdout.picks).padStart(2)}p ${String(r.holdout.win_rate_pct).padStart(5)}% ${String(r.holdout.hold_pnl_cents).padStart(5)}c  [${Object.entries(passes).map(([k, v]) => `${k}=${v ? 'y' : 'n'}`).join(' ')}]`
  );
}

const report = {
  generated_at: new Date().toISOString(),
  book: bookPath,
  closed: closed.length,
  settled: closed.filter(settled).length,
  adopted_gate_settled: gatePool.length,
  cut_at: tune.at(-1)?.opened_at ?? null,
  baseline,
  overall: st(gatePool),
  rules: rows,
  qualifying: rows.filter((r) => r.qualifies).map((r) => r.name),
};
fs.mkdirSync(path.join(root, 'out'), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
console.log(`\nreport ${outPath}`);
