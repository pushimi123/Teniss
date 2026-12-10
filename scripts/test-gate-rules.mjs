// Candidate rule tests on the settled gate record. No lookahead: each rule
// reads only entry-time fields, and the time split is by opened_at.
import fs from 'node:fs';

const p = JSON.parse(fs.readFileSync(process.argv[2] ?? 'fixtures/paper-book-1210-1820.json', 'utf8'));
const price = (x) => Number(x.entry_price_cents);
const fair = (x) => Number(x.model_fair_prob ?? 0);
const edge = (x) => Number(x.edge_at_entry_cents ?? 0);
const settled = (x) => x.result === 'yes' || x.result === 'no';
const win = (x) => settled(x) && x.result === x.side;

const gs = p.closed_positions
  .filter((x) => price(x) >= 40 && fair(x) >= 50 && edge(x) <= 20)
  .filter(settled)
  .sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));

function st(rows) {
  const w = rows.filter(win).length;
  const n = rows.length;
  const hold = rows.reduce((t, x) => t + (win(x) ? 100 - price(x) : -price(x)), 0);
  const cost = rows.reduce((t, x) => t + price(x), 0);
  const base = n ? cost / n : 0;
  return { n, w, l: n - w, rate: n ? (1000 * w) / n / 10 : 0, base: Math.round(base * 10) / 10, hold, roi: cost ? Math.round((100 * hold) / cost) : 0, cost };
}
// Wilson 95% interval for a win rate.
function wilson(w, n) {
  if (!n) return [0, 0];
  const z = 1.959964, ph = w / n;
  const d = 1 + (z * z) / n;
  const c = ph + (z * z) / (2 * n);
  const m = z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n));
  return [Math.round((1000 * (c - m)) / d) / 10, Math.round((1000 * (c + m)) / d) / 10];
}
function logFact(n) { let s = 0; for (let i = 2; i <= n; i++) s += Math.log(i); return s; }
function fisher(a, b, c, d) {
  const n = a + b + c + d, r1 = a + b, c1 = a + c;
  const pm = (x) => Math.exp(logFact(r1) + logFact(n - r1) + logFact(c1) + logFact(n - c1) - logFact(x) - logFact(r1 - x) - logFact(c1 - x) - logFact(n - r1 - c1 + x) - logFact(n));
  const obs = pm(a); let sum = 0;
  for (let x = Math.max(0, c1 + r1 - n); x <= Math.min(r1, c1); x++) { const v = pm(x); if (v <= obs + 1e-12) sum += v; }
  return Math.min(1, sum);
}
// Paired bootstrap of the win-rate gap between the kept set and the dropped set.
function bootGap(kept, dropped, draws = 20000) {
  const gaps = [];
  for (let i = 0; i < draws; i++) {
    const k = kept[Math.floor(Math.random() * kept.length)];
    const d = dropped[Math.floor(Math.random() * dropped.length)];
    gaps.push((100 * k) / kept.length - (100 * d) / dropped.length);
  }
  gaps.sort((a, b) => a - b);
  return [Math.round(gaps[Math.floor(draws * 0.025)] * 10) / 10, Math.round(gaps[Math.floor(draws * 0.975)] * 10) / 10];
}

const w = (rows) => rows.map((x) => (win(x) ? 1 : 0));
const cut = Math.ceil(gs.length * 0.7);
const tune = gs.slice(0, cut), hold = gs.slice(cut);

const RULES = [
  ['gate as shipped (40c)', () => true],
  ['floor 45c', (x) => price(x) >= 45],
  ['floor 48c', (x) => price(x) >= 48],
  ['floor 50c', (x) => price(x) >= 50],
  ['floor 55c', (x) => price(x) >= 55],
  ['floor 50c + edge<=12', (x) => price(x) >= 50 && edge(x) <= 12],
  ['floor 50c + fair>=55', (x) => price(x) >= 50 && fair(x) >= 55],
  ['floor 50c + edge<=8', (x) => price(x) >= 50 && edge(x) <= 8],
];

console.log(`settled gate fills ${gs.length}; tune ${tune.length} (ends ${tune.at(-1).opened_at}); holdout ${hold.length} (from ${hold[0].opened_at})`);
console.log('rule'.padEnd(24), 'n   W-L    rate   wilson95        base    money  roi    tune        holdout');
for (const [name, keep] of RULES) {
  const rows = gs.filter(keep), t = st(tune.filter(keep)), h = st(hold.filter(keep)), a = st(rows);
  const [lo, hi] = wilson(a.w, a.n);
  console.log(
    name.padEnd(24),
    `${String(a.n).padStart(2)} ${String(a.w).padStart(2)}-${String(a.l).padStart(2)} ${String(a.rate).padStart(5)}%`,
    `[${lo},${hi}]`.padEnd(14),
    `${String(a.base).padStart(5)}% ${String(a.hold).padStart(5)}c ${String(a.roi).padStart(3)}%`,
    `${t.w}-${t.l} ${t.rate}%`.padEnd(11),
    `${h.w}-${h.l} ${h.rate}%`
  );
}

console.log('\nDropped band 40-49c, tested against the kept 50c+ set');
const kept = gs.filter((x) => price(x) >= 50), dropped = gs.filter((x) => price(x) < 50);
const k = st(kept), d = st(dropped);
console.log(`kept   n=${k.n} ${k.w}W-${k.l}L ${k.rate}% base ${k.base}% ${k.hold}c`);
console.log(`dropped n=${d.n} ${d.w}W-${d.l}L ${d.rate}% base ${d.base}% ${d.hold}c`);
console.log('fisher p two-sided', Math.round(fisher(k.w, k.l, d.w, d.l) * 1000) / 1000);
console.log('paired bootstrap 95% gap', bootGap(w(kept), w(dropped)));
console.log('tune/holdout for kept', JSON.stringify(st(tune.filter((x) => price(x) >= 50))), JSON.stringify(st(hold.filter((x) => price(x) >= 50))));
console.log('tune/holdout for dropped', JSON.stringify(st(tune.filter((x) => price(x) < 50))), JSON.stringify(st(hold.filter((x) => price(x) < 50))));

console.log('\n40-49c split by edge');
console.log('edge<=8', JSON.stringify(st(gs.filter((x) => price(x) < 50 && edge(x) <= 8))));
console.log('edge>8 ', JSON.stringify(st(gs.filter((x) => price(x) < 50 && edge(x) > 8))));

console.log('\n50c+ by price band');
for (const [lo, hi] of [[50, 54], [55, 59], [60, 64], [65, 70], [71, 85]]) console.log(`${lo}-${hi}`, JSON.stringify(st(gs.filter((x) => price(x) >= lo && price(x) <= hi))));

console.log('\nFloor sweep with money');
for (const f of [40, 42, 44, 46, 48, 50, 52, 55, 58, 60]) {
  const a = st(gs.filter((x) => price(x) >= f));
  console.log(`floor ${f}c`, `n=${a.n}`, `${a.w}W-${a.l}L`, `${a.rate}%`, `base ${a.base}%`, `${a.hold}c`, `roi ${a.roi}%`);
}
