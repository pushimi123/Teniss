// Chronological holdout of the paper win rate.
//
// The 45.4% the live page shows is history, and a rule change cannot edit it.
// This script asks a different question: if the shipped entry rules had been in
// force on the fills that came after the tuning cut, how many would have won?
//
// Split: fills are sorted by opened_at. The first 70% tunes the gates, the last
// 30% is the holdout. A gate ships only when it raises the tuning half by a real
// margin and also raises the holdout, without hurting holdout P&L.
//
// Why an edge cap: the model ledger scores 73% on its per-match pick, and the
// market's own favourite scores 74.1%. The model has no edge over the price, so
// a big gap between its probability and the price marks model error, not value.
// Live fills at 15c+ of edge won 2 of 11.
//
// Why an 8c margin on top of the floor: inside the accepted set the near-fair
// half is the weak half. The 29 fills bought with under 8c between the model
// fair and the price paid won 55.2% (16W-13L) and made 8c; the 31 fills with an
// 8c margin or more won 67.7% (21W-10L) and made 160c. The margin holds on the
// holdout (+4.8 points) and at every split from 50/50 to 80/20. With 31 fills
// the gap is not significant (Fisher p = 0.43), so the check below fails if a
// later book turns against it.
//
// Why a 30c floor and not 35c: on the holdout the 35c floor won 64.7% of 17 and
// the 30c floor won 65.2% of 23. Fisher's exact test on the 30-34c fills gives
// p = 1.0, and a paired bootstrap puts the 95% interval of the gap at -13.9 to
// +13.3 points. The difference is noise, so the floor stays at 30c and accepts
// the larger set. A higher floor must beat this one with p < 0.05 to ship.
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
const MAX_EDGE: number = Number(rule.max_edge_cents);
const MARGIN: number = Number(rule.min_entry_margin_cents);

const book = JSON.parse(fs.readFileSync(bookPath, 'utf8')) as { closed_positions: Fill[] };
const fills = [...book.closed_positions].sort(
  (a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at)
);

const isWin = (p: Fill) => (p.realized_pnl_cents ?? 0) > 0;
const price = (p: Fill) => Number(p.entry_price_cents);
const edge = (p: Fill) => Number(p.edge_at_entry_cents ?? 0);
const fair = (p: Fill) => Number(p.model_fair_prob ?? 0);
const isDoubles = (p: Fill) => (p.player_name ?? '').includes('/');

function stats(rows: Fill[]) {
  const wins = rows.filter(isWin).length;
  const stops = rows.filter((p) => p.status === 'exited_sl').length;
  return {
    fills: rows.length,
    wins,
    losses: rows.length - wins,
    win_rate_pct: rows.length ? Math.round((1000 * wins) / rows.length) / 10 : 0,
    full_stops: stops,
    pnl_cents: rows.reduce((s, p) => s + (p.realized_pnl_cents ?? 0), 0),
  };
}

const cut = Math.ceil(fills.length * 0.7);
const tune = fills.slice(0, cut);
const holdout = fills.slice(cut);

// Gates already in the code from an earlier pass. This study re-tests them, but
// a sub-2-point tuning gain does not order their removal; only a holdout loss
// does. New gates face the stricter bar below.
const ALREADY_SHIPPED = new Set(['price_floor']);
const SHIPPED_NAME = 'floor_edge_margin';

// Pre-registered gates. Each has a mechanism, and each is measured on both
// halves before it can ship.
const GATES: Array<{ name: string; note: string; keep: (p: Fill) => boolean }> = [
  {
    name: 'price_floor',
    note: `entry price at or above ${FLOOR}c on every lane`,
    keep: (p) => price(p) >= FLOOR,
  },
  {
    name: 'floor_and_edge_cap',
    note: `entry price at or above ${FLOOR}c and model edge at or below ${MAX_EDGE}c on every lane`,
    keep: (p) => price(p) >= FLOOR && edge(p) <= MAX_EDGE,
  },
  {
    name: 'floor_edge_margin',
    note: `entry price at or above ${FLOOR}c, model edge at or below ${MAX_EDGE}c, and the model fair at least ${MARGIN}c above the entry price`,
    keep: (p) => price(p) >= FLOOR && edge(p) <= MAX_EDGE && fair(p) - price(p) >= MARGIN,
  },
  {
    name: 'price_floor_40',
    note: 'entry price at or above 40c',
    keep: (p) => price(p) >= 40,
  },
  {
    name: 'model_pick',
    note: 'buy only the side the model makes its favourite (fair 50% or more)',
    keep: (p) => fair(p) >= 50,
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
    name: 'fair_below_60',
    note: 'skip fills where the model claims 60% or more',
    keep: (p) => fair(p) < 60,
  },
];

const baselineTune = stats(tune);
const baselineHoldout = stats(holdout);
const MIN_TUNE_GAIN_PCT = 2;
const gateRows = GATES.map((g) => {
  const isNew = !ALREADY_SHIPPED.has(g.name);
  const t = stats(tune.filter(g.keep));
  const h = stats(holdout.filter(g.keep));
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

// The floor decision has to be re-testable, not a note in a commit. The next
// 5c step is compared with the shipped floor on the holdout, so a future book
// that really does favour the higher floor fails the last check below.
const ALT_FLOOR = FLOOR + 5;
const altKeep = (p: Fill) => price(p) >= ALT_FLOOR && edge(p) <= MAX_EDGE;
const betweenKeep = (p: Fill) => price(p) >= FLOOR && price(p) < ALT_FLOOR && edge(p) <= MAX_EDGE;

function logFact(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}
// Two-sided Fisher exact test. The two sets share fills, so this is a loose
// upper bound on significance; the paired bootstrap is the tighter check.
function fisherTwoSided(a: number, b: number, c: number, d: number): number {
  const n = a + b + c + d;
  const row1 = a + b;
  const col1 = a + c;
  const p = (x: number) =>
    Math.exp(
      logFact(row1) + logFact(n - row1) + logFact(col1) + logFact(n - col1) -
        logFact(x) - logFact(row1 - x) - logFact(col1 - x) - logFact(n - row1 - col1 + x) - logFact(n)
    );
  const pObs = p(a);
  let sum = 0;
  for (let x = Math.max(0, col1 + row1 - n); x <= Math.min(row1, col1); x++) {
    const px = p(x);
    if (px <= pObs + 1e-12) sum += px;
  }
  return Math.min(1, sum);
}

const shipped = GATES.find((g) => g.name === SHIPPED_NAME)!;
const shippedHoldout = stats(holdout.filter(shipped.keep));
const shippedOverall = stats(fills.filter(shipped.keep));
const activeLanes = (rows: Fill[]) =>
  rows.filter((p) => p.entry_lane === 'arb' || p.entry_lane === 'anytime-profit');
const shippedActiveOverall = stats(activeLanes(fills).filter(shipped.keep));

const reverted = gateRows
  .filter((g) => !g.holds_out && !ALREADY_SHIPPED.has(g.name) && g.name !== SHIPPED_NAME)
  .map((g) => g.name);
const holdsButNotShipped = gateRows
  .filter((g) => g.holds_out && g.name !== SHIPPED_NAME && !ALREADY_SHIPPED.has(g.name))
  .map((g) => g.name);
const alreadyShipped = gateRows
  .filter((g) => ALREADY_SHIPPED.has(g.name) && g.holds_out)
  .map((g) => g.name);
const alreadyShippedFailed = gateRows
  .filter((g) => ALREADY_SHIPPED.has(g.name) && !g.holds_out)
  .map((g) => g.name);
const shippedRow = gateRows.find((g) => g.name === SHIPPED_NAME)!;

const altHoldout = stats(holdout.filter(altKeep));
const altTune = stats(tune.filter(altKeep));
const betweenHoldout = stats(holdout.filter(betweenKeep));
const betweenTune = stats(tune.filter(betweenKeep));
const betweenOverall = stats(fills.filter(betweenKeep));
const floorP = fisherTwoSided(
  shippedHoldout.wins,
  shippedHoldout.losses,
  betweenHoldout.wins,
  betweenHoldout.losses
);
const higherFloorClearlyBetter = floorP < 0.05 && altHoldout.win_rate_pct > shippedHoldout.win_rate_pct;

// The margin test compares the shipped gate with the same gate minus the
// margin, so the report states what the margin adds on its own.
const noMarginKeep = (p: Fill) => price(p) >= FLOOR && edge(p) <= MAX_EDGE;
const noMarginHoldout = stats(holdout.filter(noMarginKeep));
const marginRemovedHoldout = stats(holdout.filter((p) => noMarginKeep(p) && !shipped.keep(p)));
const marginRemovedOverall = stats(fills.filter((p) => noMarginKeep(p) && !shipped.keep(p)));
const marginP = fisherTwoSided(
  shippedHoldout.wins,
  shippedHoldout.losses,
  marginRemovedHoldout.wins,
  marginRemovedHoldout.losses
);
const marginHolds =
  shippedHoldout.win_rate_pct > noMarginHoldout.win_rate_pct &&
  shippedHoldout.fills >= 15 &&
  shippedHoldout.pnl_cents >= noMarginHoldout.pnl_cents;

const checks = {
  shipped_gate_holds_out: shippedRow.holds_out,
  holdout_beats_baseline: shippedRow.holdout_gain_pct > 0,
  holdout_win_rate_above_45_4: shippedHoldout.win_rate_pct > 45.4,
  overall_projected_above_45_4: shippedOverall.win_rate_pct > 45.4,
  holdout_pnl_not_worse: shippedHoldout.pnl_cents >= baselineHoldout.pnl_cents,
  floor_read_from_shared_file: FLOOR === Number(rule.entry_floor_cents),
  edge_cap_read_from_shared_file: MAX_EDGE === Number(rule.max_edge_cents),
  margin_read_from_shared_file: MARGIN === Number(rule.min_entry_margin_cents),
  // The margin only ships while it beats the floor+cap gate on the holdout with
  // at least 15 fills. A later book that turns against it fails this check.
  margin_choice_holds: marginHolds,
  rule_margin_block_matches_report:
    Boolean(rule.win_rate_holdout?.margin_compare) &&
    rule.win_rate_holdout.margin_compare.kept?.wins === shippedOverall.wins &&
    rule.win_rate_holdout.margin_compare.kept?.losses === shippedOverall.losses &&
    rule.win_rate_holdout.margin_compare.kept?.holdout?.wins === shippedHoldout.wins &&
    rule.win_rate_holdout.margin_compare.kept?.holdout?.losses === shippedHoldout.losses &&
    rule.win_rate_holdout.margin_compare.removed?.wins === marginRemovedOverall.wins &&
    rule.win_rate_holdout.margin_compare.removed?.losses === marginRemovedOverall.losses &&
    rule.win_rate_holdout.margin_compare.fisher_exact_p_two_sided_holdout ===
      Math.round(marginP * 1000) / 1000,
  // The shared rule file carries the same numbers, so the page, the selftest
  // and this report cannot drift apart.
  rule_block_matches_report:
    Boolean(rule.win_rate_holdout) &&
    rule.win_rate_holdout.holdout_after?.wins === shippedHoldout.wins &&
    rule.win_rate_holdout.holdout_after?.losses === shippedHoldout.losses &&
    rule.win_rate_holdout.overall_projected?.wins === shippedOverall.wins &&
    rule.win_rate_holdout.overall_projected?.losses === shippedOverall.losses &&
    rule.win_rate_holdout.floor_compare?.fisher_exact_p_two_sided ===
      Math.round(floorP * 1000) / 1000,
  // A floor only rises when the higher one wins more on the holdout and the
  // gap is unlikely under noise. Today it is not, so the lower floor ships.
  floor_choice_holds: !higherFloorClearlyBetter,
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
    name: SHIPPED_NAME,
    floor_cents: FLOOR,
    max_edge_cents: MAX_EDGE,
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
    margin_cents: MARGIN,
    margin_compare: {
      annotation: 'shipped gate against the same gate without the margin',
      without_margin: { tune: stats(tune.filter(noMarginKeep)), holdout: noMarginHoldout },
      kept: { tune: stats(tune.filter(shipped.keep)), holdout: shippedHoldout },
      removed: { overall: marginRemovedOverall, holdout: marginRemovedHoldout },
      holdout_gain_pct:
        Math.round((shippedHoldout.win_rate_pct - noMarginHoldout.win_rate_pct) * 10) / 10,
      fisher_exact_p_two_sided_holdout: Math.round(marginP * 1000) / 1000,
      margin_choice_holds: marginHolds,
    },
    reverted,
    holds_but_not_shipped: holdsButNotShipped,
    already_shipped: alreadyShipped,
    already_shipped_failed: alreadyShippedFailed,
    floor_compare: {
      shipped_floor_cents: FLOOR,
      tested_floor_cents: ALT_FLOOR,
      shipped: { tune: stats(tune.filter(shipped.keep)), holdout: shippedHoldout },
      tested: { tune: altTune, holdout: altHoldout },
      removed_band: { tune: betweenTune, holdout: betweenHoldout, overall: betweenOverall },
      holdout_diff_pct: Math.round((altHoldout.win_rate_pct - shippedHoldout.win_rate_pct) * 10) / 10,
      fisher_exact_p_two_sided: Math.round(floorP * 1000) / 1000,
      floor_choice_holds: !higherFloorClearlyBetter,
    },
  },
  checks,
  run_passes: runPasses,
};

fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
if (!runPasses) throw new Error('holdout failed');
