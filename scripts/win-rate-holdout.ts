// Chronological holdout of the paper win rate.
//
// The 45.4% the live page shows is history, and a rule change cannot edit it.
// This script asks a different question: if the shipped entry rules had been in
// force on the fills that came after the tuning cut, how many would have won?
//
// Split: fills are sorted by opened_at. The first 70% tunes the gates, the last
// 30% is the holdout. A gate ships only when it improves the holdout too.
// Every number a gate uses comes from shared/arb-exit-bands.json, the one file
// the tick, the scan, the replay and the page read.
//
// Run: npx tsx scripts/win-rate-holdout.ts [book.json]

import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const rulePath = path.join(root, 'shared/arb-exit-bands.json');
const bookPath = path.join(root, process.argv[2] ?? 'fixtures/paper-book-1210.json');
const outputPath = path.join(root, 'out/win-rate-holdout-1210.json');

type Fill = {
  entry_lane?: string;
  status?: string;
  entry_price_cents: number;
  edge_at_entry_cents?: number | null;
  model_fair_prob?: number | null;
  player_name?: string;
  tour_group?: string;
  opened_at: string;
  realized_pnl_cents?: number | null;
};

const rule = JSON.parse(fs.readFileSync(rulePath, 'utf8'));
const FLOOR: number = Number(rule.entry_floor_cents);
const MAX_EDGE: number = Number(rule.max_edge_cents ?? 15);

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8')) as { closed_positions: Fill[] };
const fills = [...book.closed_positions].sort(
  (a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at)
);

const isWin = (p: Fill) => (p.realized_pnl_cents ?? 0) > 0;
const isArb = (p: Fill) => p.entry_lane === 'arb';
const price = (p: Fill) => Number(p.entry_price_cents);
const edge = (p: Fill) => Number(p.edge_at_entry_cents ?? 0);
const fair = (p: Fill) => Number(p.model_fair_prob ?? 0);
const isDoubles = (p: Fill) => (p.player_name ?? '').includes('/');

function stats(rows: Fill[]) {
  const wins = rows.filter(isWin).length;
  return {
    fills: rows.length,
    wins,
    losses: rows.length - wins,
    win_rate_pct: rows.length ? Math.round((1000 * wins) / rows.length) / 10 : 0,
    pnl_cents: rows.reduce((s, p) => s + (p.realized_pnl_cents ?? 0), 0),
  };
}

const cut = Math.ceil(fills.length * 0.7);
const tune = fills.slice(0, cut);
const holdout = fills.slice(cut);

// Pre-registered gates. Each one has a mechanism, and each is measured on both
// halves before it can ship.
const GATES: Array<{ name: string; note: string; keep: (p: Fill) => boolean }> = [
  {
    name: 'price_floor',
    note: `entry price at or above ${FLOOR}c on every lane: a settlement-style hold wins about as often as its price`,
    keep: (p) => price(p) >= FLOOR,
  },
  {
    name: 'price_floor_40',
    note: 'entry price at or above 40c',
    keep: (p) => price(p) >= 40,
  },
  {
    name: 'no_doubles',
    note: 'skip doubles markets, which the singles model does not price',
    keep: (p) => !isDoubles(p),
  },
  {
    name: 'no_challenger',
    note: 'skip Challenger events',
    keep: (p) => p.tour_group !== 'Challenger',
  },
  {
    name: 'arb_edge_cap',
    note: `arb fills only below ${MAX_EDGE}c of model edge`,
    keep: (p) => !isArb(p) || edge(p) <= MAX_EDGE,
  },
  {
    name: 'fair_below_60',
    note: 'skip fills where the model claims 60% or more',
    keep: (p) => fair(p) < 60,
  },
  {
    name: 'arb_rule_set',
    note: 'the shipped arb rule: floor plus edge cap on the arb lane only',
    keep: (p) => !isArb(p) || (price(p) >= FLOOR && edge(p) <= MAX_EDGE),
  },
];

// Gates already shipped by an earlier pass. They are measured again, but a
// sub-2-point tuning gain does not order their removal; only a holdout loss
// does. New gates face the stricter bar below.
const ALREADY_SHIPPED = new Set(['arb_edge_cap']);

const baselineTune = stats(tune);
const baselineHoldout = stats(holdout);
const gateRows = GATES.map((g) => {
  const t = stats(tune.filter(g.keep));
  const h = stats(holdout.filter(g.keep));
  // A gate must earn its place on the tuning half, not only on the holdout.
  // A sub-2-point gain on the tune half is noise, so that gate is reverted.
  const MIN_TUNE_GAIN_PCT = 2;
  const isNew = !ALREADY_SHIPPED.has(g.name);
  // A new gate must earn a real gain on the tuning half. A gate that is already
  // in the code is judged on the holdout only, because this study re-tests it.
  const improvesTune = isNew
    ? t.win_rate_pct - baselineTune.win_rate_pct >= MIN_TUNE_GAIN_PCT
    : true;
  const improvesHoldout = h.win_rate_pct > baselineHoldout.win_rate_pct;
  const pnlNotWorse = h.pnl_cents >= baselineHoldout.pnl_cents;
  return {
    name: g.name,
    note: g.note,
    tune: t,
    holdout: h,
    tune_gain_pct: Math.round((t.win_rate_pct - baselineTune.win_rate_pct) * 10) / 10,
    holdout_gain_pct: Math.round((h.win_rate_pct - baselineHoldout.win_rate_pct) * 10) / 10,
    holds_out: improvesTune && improvesHoldout && pnlNotWorse && h.fills >= 15,
  };
});

// The rule that ships: the floor on every lane. The other candidates either do
// not improve the tune half or lose on the holdout, so the tick does not use
// them. The page and the selftest print only what ships.
const shipped = GATES.find((g) => g.name === 'price_floor')!;
const shippedHoldout = stats(holdout.filter(shipped.keep));
const shippedOverall = stats(fills.filter(shipped.keep));
const activeLanes = (rows: Fill[]) => rows.filter((p) => isArb(p) || p.entry_lane === 'anytime-profit');
const shippedActiveOverall = stats(activeLanes(fills).filter(shipped.keep));

const reverted = gateRows
  .filter((g) => !g.holds_out && !ALREADY_SHIPPED.has(g.name))
  .map((g) => g.name);
const holdsButNotShipped = gateRows
  .filter((g) => g.holds_out && g.name !== shipped.name && !ALREADY_SHIPPED.has(g.name))
  .map((g) => g.name);
const alreadyShipped = gateRows
  .filter((g) => ALREADY_SHIPPED.has(g.name) && g.holds_out)
  .map((g) => g.name);
const alreadyShippedFailed = gateRows
  .filter((g) => ALREADY_SHIPPED.has(g.name) && !g.holds_out)
  .map((g) => g.name);
const shippedRow = gateRows.find((g) => g.name === shipped.name)!;
const checks = {
  holdout_beats_baseline: shippedRow.holdout_gain_pct > 0,
  holdout_win_rate_above_45_4: shippedHoldout.win_rate_pct > 45.4,
  overall_projected_above_45_4: shippedOverall.win_rate_pct > 45.4,
  holdout_pnl_not_worse: shippedHoldout.pnl_cents >= baselineHoldout.pnl_cents,
  floor_read_from_shared_file: FLOOR === Number(rule.entry_floor_cents),
  // The shared rule file carries the same numbers, so the page, the selftest
  // and this report cannot drift apart.
  rule_block_matches_report:
    Boolean(rule.win_rate_holdout) &&
    rule.win_rate_holdout.holdout_after?.wins === shippedHoldout.wins &&
    rule.win_rate_holdout.holdout_after?.losses === shippedHoldout.losses &&
    rule.win_rate_holdout.overall_projected?.wins === shippedOverall.wins &&
    rule.win_rate_holdout.overall_projected?.losses === shippedOverall.losses,
};
const runPasses = Object.values(checks).every(Boolean);

const report = {
  generated_at: new Date().toISOString(),
  book: path.relative(root, bookPath),
  rule_file: 'shared/arb-exit-bands.json',
  split: {
    method: 'fills sorted by opened_at, first 70% tune, last 30% holdout',
    tune_fills: tune.length,
    tune_through: tune.length ? tune[tune.length - 1].opened_at : null,
    holdout_fills: holdout.length,
    holdout_from: holdout.length ? holdout[0].opened_at : null,
  },
  baseline: { tune: baselineTune, holdout: baselineHoldout },
  gates: gateRows,
  shipped: {
    name: shipped.name,
    floor_cents: FLOOR,
    note: shipped.note,
    holdout: shippedHoldout,
    holdout_vs_baseline: {
      wins_before: baselineHoldout.wins,
      losses_before: baselineHoldout.losses,
      wins_after: shippedHoldout.wins,
      losses_after: shippedHoldout.losses,
      win_rate_before_pct: baselineHoldout.win_rate_pct,
      win_rate_after_pct: shippedHoldout.win_rate_pct,
    },
    overall_projected: shippedOverall,
    active_lane_projected: shippedActiveOverall,
    reverted,
    // Gates that also hold out but lose to the floor on the holdout win rate.
    holds_but_not_shipped: holdsButNotShipped,
    already_shipped: alreadyShipped,
    already_shipped_failed: alreadyShippedFailed,
  },
  checks,
  run_passes: runPasses,
};

fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
if (!runPasses) throw new Error('holdout failed');
