// Slice the settled gate record. No lookahead: every field used is known at
// entry time (price, model fair, edge, tour, doubles, lane, opened_at).
import fs from 'node:fs';

const p = JSON.parse(fs.readFileSync(process.argv[2] ?? 'fixtures/paper-book-1210-1820.json', 'utf8'));
const all = p.closed_positions;

const FLOOR = 40, MIN_FAIR = 50, MAX_EDGE = 20;
const price = (x) => Number(x.entry_price_cents);
const fair = (x) => Number(x.model_fair_prob ?? 0);
const edge = (x) => Number(x.edge_at_entry_cents ?? 0);
const settled = (x) => x.result === 'yes' || x.result === 'no';
const win = (x) => settled(x) && x.result === x.side;
const inGate = (x) => price(x) >= FLOOR && fair(x) >= MIN_FAIR && edge(x) <= MAX_EDGE;
const doubles = (x) => (x.player_name ?? '').includes('/');

const gate = all.filter(inGate);
const gs = gate.filter(settled).sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));

function s(rows) {
  const w = rows.filter(win).length;
  const l = rows.length - w;
  const hold = rows.reduce((t, x) => t + (win(x) ? 100 - price(x) : -price(x)), 0);
  const base = rows.length ? rows.reduce((t, x) => t + price(x), 0) / rows.length : 0;
  return {
    n: rows.length, w, l,
    rate: rows.length ? Math.round((1000 * w) / rows.length) / 10 : 0,
    base: Math.round(base * 10) / 10,
    hold,
    roi_pct: rows.length ? Math.round((100 * hold) / (rows.reduce((t, x) => t + price(x), 0) || 1)) : 0,
  };
}
const fmt = (label, r) => `${label.padEnd(30)} n=${String(r.n).padStart(3)} ${String(r.w).padStart(2)}W-${String(r.l).padStart(2)}L ${String(r.rate).padStart(5)}%  base ${String(r.base).padStart(5)}%  ${String(r.hold).padStart(5)}c  roi ${r.roi_pct}%`;

console.log('ALL closed', all.length, 'gate fills', gate.length, 'settled gate', gs.length);
console.log(fmt('GATE (all settled)', s(gs)));
console.log(fmt('settled all fills', s(all.filter(settled))));

const band = (lo, hi) => s(gs.filter((x) => price(x) >= lo && price(x) <= hi));
console.log('\nPRICE BANDS');
for (const [lo, hi] of [[40, 44], [45, 49], [50, 54], [55, 59], [60, 64], [65, 69], [70, 85]]) console.log(fmt(`${lo}-${hi}c`, band(lo, hi)));
console.log(fmt('40-49c', band(40, 49)));
console.log(fmt('50c+', band(50, 85)));
console.log(fmt('55c+', band(55, 85)));

const eband = (lo, hi) => s(gs.filter((x) => edge(x) >= lo && edge(x) < hi));
console.log('\nEDGE BANDS');
for (const [lo, hi] of [[0, 3], [3, 6], [6, 9], [9, 12], [12, 16], [16, 20.01]]) console.log(fmt(`edge ${lo}-${hi}`, eband(lo, hi)));
console.log(fmt('edge <= 8', s(gs.filter((x) => edge(x) <= 8))));
console.log(fmt('edge > 8', s(gs.filter((x) => edge(x) > 8))));

const fband = (lo, hi) => s(gs.filter((x) => fair(x) >= lo && fair(x) < hi));
console.log('\nFAIR BANDS');
for (const [lo, hi] of [[50, 52], [52, 55], [55, 58], [58, 62], [62, 70], [70, 101]]) console.log(fmt(`fair ${lo}-${hi}`, fband(lo, hi)));

console.log('\nTOUR');
const tours = [...new Set(gs.map((x) => x.tour_group ?? '?'))];
for (const t of tours) console.log(fmt(String(t), s(gs.filter((x) => (x.tour_group ?? '?') === t))));
console.log(fmt('doubles', s(gs.filter(doubles))));
console.log(fmt('singles', s(gs.filter((x) => !doubles(x)))));

console.log('\nLANE');
for (const l of [...new Set(gs.map((x) => x.entry_lane ?? '?'))]) console.log(fmt(String(l), s(gs.filter((x) => (x.entry_lane ?? '?') === l))));

console.log('\nFILL TYPE');
for (const l of [...new Set(gs.map((x) => x.order_type ?? '?'))]) console.log(fmt(String(l), s(gs.filter((x) => (x.order_type ?? '?') === l))));

const cut = Math.ceil(gs.length * 0.7);
const tune = gs.slice(0, cut), hold = gs.slice(cut);
console.log('\nTIME SPLIT (70/30)');
console.log(fmt('tune', s(tune)), ' cut', tune.at(-1)?.opened_at);
console.log(fmt('holdout', s(hold)), ' from', hold[0]?.opened_at);

console.log('\nBIGGEST EVENTS');
const byEvent = new Map();
for (const x of gs) { const k = x.event_ticker; if (!byEvent.has(k)) byEvent.set(k, []); byEvent.get(k).push(x); }
const multi = [...byEvent.entries()].filter(([, v]) => v.length > 1).sort((a, b) => b[1].length - a[1].length);
for (const [k, v] of multi) console.log(fmt(k, s(v)));

console.log('\nLOSSES');
for (const x of gs.filter((y) => !win(y))) console.log(`${x.opened_at.slice(5, 16)} ${String(price(x)).padStart(2)}c fair ${fair(x)} edge ${edge(x)} ${x.tour_group} ${x.entry_lane} ${x.title}`);
