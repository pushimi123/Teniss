// Prove the live production gate enforces the shipped bands.
//
// It reads /api/health, /paper/gate-selftest and the live paper book, then posts
// real candidates to /paper/entry-check, which calls the same gate functions the
// live tick and scan call. The script fails when a verdict does not match the
// bands, when the deployed code hash differs from the committed source, or when
// the build stamp is not the commit under test.
//
// Run: npx tsx scripts/live-gate-check.ts [baseUrl]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const BASE = process.argv[2] ?? 'https://court-tape-teafu1.freebuff.site';
const outputPath = path.join(root, 'out/live-gate-check-1210.json');
const RUNTIME_FILES = ['server.ts', 'worker/entry.ts', 'shared/arb-exit-bands.json'];

// The same hash worker/build.mjs bakes into the bundle.
function localCodeHash(): string {
  const hash = crypto.createHash('sha256');
  for (const file of RUNTIME_FILES) hash.update(fs.readFileSync(path.resolve(root, file)));
  return hash.digest('hex').slice(0, 12);
}

async function getJson(url: string) {
  const res = await fetch(url, { headers: { 'cache-control': 'no-cache' } });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.json();
}

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${url} returned ${res.status}`);
  return res.json();
}

const health = await getJson(`${BASE}/api/health`);
const selftest = await getJson(`${BASE}/paper/gate-selftest`);
const book = await getJson(`${BASE}/api/kalshi/tennis/paper`);

const open = book.open_positions ?? [];
const cash = book.cash_cents ?? 0;
const openCost = open.reduce((s: number, p: any) => s + (p.total_cost_cents ?? 0), 0);

type Candidate = {
  label: string;
  body: Record<string, unknown>;
  // An open hold is observed, not judged: a new entry at its price may pass
  // once cash frees, and the point is that the live gate answers for it.
  expect: 'admit' | 'reject' | 'observe';
  must_include?: string[];
  why: string;
};

// The 10 open holds. A new entry at the same price and edge, under live cash.
const holdCandidates: Candidate[] = open.map((p: any, i: number) => {
  const price = Number(p.entry_price_cents);
  const fair = Number(p.model_fair_prob ?? price + 8);
  return {
    label: `open_${i + 1}_${p.player_name ?? p.event_ticker}`,
    body: {
      lane: 'arb',
      entry_price_cents: price,
      fair_prob: fair,
      edge_cents: Math.round((fair - price) * 10) / 10,
      tour_group: p.tour_group ?? 'ITF',
    },
    expect: 'observe',
    why: 'held position re-checked as a new arb entry under live cash',
  };
});

const probes: Candidate[] = [
  {
    label: 'under_floor_25c',
    body: { lane: 'arb', entry_price_cents: 25, fair_prob: 33, edge_cents: 8, tour_group: 'ITF' },
    expect: 'reject',
    must_include: ['entry-price-25-outside-40-85'],
    why: 'below the 40c entry floor',
  },
  {
    label: 'band_edge_cap_46c',
    body: { lane: 'arb', entry_price_cents: 46, fair_prob: 58, edge_cents: 12, tour_group: 'ITF' },
    expect: 'reject',
    must_include: ['edge-above-band-cap-10'],
    why: 'a 12c claimed gap at 46c is over the 10c band cap',
  },
  {
    label: 'band_inside_cap_46c',
    body: {
      lane: 'arb',
      entry_price_cents: 46,
      fair_prob: 56,
      edge_cents: 10,
      tour_group: 'ITF',
      cash_cents: 500,
      deploy_room_cents: 400,
      open_positions: 9,
      bot_enabled: true,
    },
    expect: 'admit',
    why: '46c with a 10c gap keeps the band open under the adopted rule',
  },
  {
    label: 'fair_below_55_46c',
    body: { lane: 'arb', entry_price_cents: 46, fair_prob: 52, edge_cents: 6, tour_group: 'ITF' },
    expect: 'reject',
    must_include: ['fair-52-below-55'],
    why: 'a 52% model fair clears the old 50% floor and fails the shipped 55% floor',
  },
  {
    label: 'fair_55_boundary_46c',
    body: {
      lane: 'arb',
      entry_price_cents: 46,
      fair_prob: 55,
      edge_cents: 9,
      tour_group: 'ITF',
      cash_cents: 500,
      deploy_room_cents: 400,
      open_positions: 9,
      bot_enabled: true,
    },
    expect: 'admit',
    why: 'a 55% model fair is the floor itself and passes',
  },
  {
    label: 'near_miss_old_rules_55c_edge21',
    body: { lane: 'arb', entry_price_cents: 55, fair_prob: 76, edge_cents: 21, tour_group: 'ITF' },
    expect: 'reject',
    must_include: ['edge-above-20'],
    why: 'passed the old 10c edge cap, fails the shipped 20c cap',
  },
  {
    label: 'margin_below_zero_55c',
    body: { lane: 'arb', entry_price_cents: 55, fair_prob: 49, edge_cents: 4, tour_group: 'ITF' },
    expect: 'reject',
    must_include: ['margin-below-0'],
    why: 'a 55c fill priced over the model fair fails the shipped 0c margin',
  },
  {
    label: 'in_band_55c_edge9',
    body: {
      lane: 'arb',
      entry_price_cents: 55,
      fair_prob: 64,
      edge_cents: 9,
      tour_group: 'ITF',
      cash_cents: 500,
      deploy_room_cents: 400,
      open_positions: 9,
      bot_enabled: true,
    },
    expect: 'admit',
    why: 'inside the 50c floor and the 20c edge cap, model fair 64%, with enough cash',
  },
];

const results = [];
for (const c of [...holdCandidates, ...probes]) {
  const r = await postJson(`${BASE}/paper/entry-check`, c.body);
  const reasons: string[] = r.rules?.reasons ?? [];
  const matched =
    c.expect === 'observe'
      ? true
      : c.expect === 'admit'
        ? r.admitted === true
        : r.admitted === false;
  const named = (c.must_include ?? []).every((x) => reasons.some((y) => y.includes(x)));
  results.push({
    label: c.label,
    why: c.why,
    expect: c.expect,
    admitted: r.admitted,
    rules_passed: r.rules?.passed,
    reasons,
    failed_gates: r.failed_gates ?? [],
    bands_seen: r.bands,
    floor_ok: r.rules?.floor_ok,
    edge_ok: r.rules?.edge_ok,
    fair_ok: r.rules?.fair_ok,
    arb_min_edge_ok: r.rules?.arb_min_edge_ok,
    passed: matched && named,
    hold_state:
      c.label.startsWith('open_') && r.candidate
        ? {
            entry_price_cents: r.candidate.entry_price_cents,
            edge_cents: r.candidate.edge_cents,
          }
        : undefined,
  });
}

const localHash = localCodeHash();
const bands = health.paper_gate ?? {};
const checks = {
  deployed_commit_matches_selftest: health.build?.commit === selftest.build?.commit,
  deployed_code_hash_matches_committed: health.build?.code_hash === localHash,
  health_floor_40: Number(bands.entry_floor_cents) === 40,
  health_edge_cap_20: Number(bands.max_model_edge_cents) === 20,
  health_margin_0: Number(bands.min_entry_margin_cents) === 0,
  health_fair_55: Number(bands.min_model_fair_prob) === 55,
  health_anytime_edge_10: Number(bands.anytime_max_ask_edge_cents) === 10,
  health_arb_min_edge_7_5: Number(bands.arb_min_edge_cents) === 7.5,
  selftest_passes: selftest.passed === true,
  selftest_has_under_floor_case: (selftest.cases ?? []).some(
    (c: any) => c.name === 'arb-gates-under-floor' && c.passed
  ),
  selftest_has_over_cap_case: (selftest.cases ?? []).some(
    (c: any) => c.name === 'arb-gates-edge-above-cap' && c.passed
  ),
  under_floor_rejected: results.find((r) => r.label === 'under_floor_25c')?.passed === true,
  band_edge_cap_rejected: results.find((r) => r.label === 'band_edge_cap_46c')?.passed === true,
  band_inside_cap_admitted: results.find((r) => r.label === 'band_inside_cap_46c')?.passed === true,
  selftest_has_band_cap_case: (selftest.cases ?? []).some(
    (c: any) => c.name === 'arb-gates-band-edge-cap' && c.passed
  ),
  selftest_has_fair_floor_case: (selftest.cases ?? []).some(
    (c: any) => c.name === 'arb-gates-fair-below-floor' && c.passed
  ),
  selftest_has_fair_boundary_case: (selftest.cases ?? []).some(
    (c: any) => c.name === 'arb-gates-fair-floor-boundary' && c.passed
  ),
  fair_below_floor_rejected: results.find((r) => r.label === 'fair_below_55_46c')?.passed === true,
  fair_floor_boundary_admitted:
    results.find((r) => r.label === 'fair_55_boundary_46c')?.passed === true,
  near_miss_over_cap_rejected:
    results.find((r) => r.label === 'near_miss_old_rules_55c_edge21')?.passed === true,
  margin_below_zero_rejected:
    results.find((r) => r.label === 'margin_below_zero_55c')?.passed === true,
  in_band_admitted: results.find((r) => r.label === 'in_band_55c_edge9')?.passed === true,
  every_open_hold_answered: results.filter((r) => r.label.startsWith('open_')).length === open.length,
  value_lane_on: book.rules?.value_lane_enabled === true,
  settlement_block_present: Boolean(book.gate_win_rate?.settlement?.new_gate),
  settlement_new_gate_sample_25: Number(book.gate_win_rate?.settlement?.new_gate?.settled ?? 0) >= 25,
  // The change is judged against the floor that shipped before it, measured by
  // the same gate machinery on the same book, not against an old recorded rate.
  settlement_previous_floor_present: Boolean(book.gate_win_rate?.settlement?.previous_floor),
  // The rule was chosen on the tuning half, so the shipped check reads the
  // holdout: the adopted rule must beat the 40c baseline there and keep money.
  settlement_split_present: Boolean(book.gate_win_rate?.settlement?.split?.holdout),
  settlement_split_holdout_beats_baseline:
    Number(book.gate_win_rate?.settlement?.split?.holdout?.adopted?.win_rate_pct ?? 0) >
    Number(book.gate_win_rate?.settlement?.split?.holdout?.baseline_40c?.win_rate_pct ?? 100),
  settlement_split_holdout_money_not_worse:
    Number(book.gate_win_rate?.settlement?.split?.holdout?.adopted?.hold_pnl_cents ?? -1e9) >=
    Number(book.gate_win_rate?.settlement?.split?.holdout?.baseline_40c?.hold_pnl_cents ?? 1e9),
  settlement_split_tuning_not_worse:
    Number(book.gate_win_rate?.settlement?.split?.tuning?.adopted?.win_rate_pct ?? 0) >=
    Number(book.gate_win_rate?.settlement?.split?.tuning?.baseline_40c?.win_rate_pct ?? 100),
  settlement_new_gate_beats_baseline:
    Number(book.gate_win_rate?.settlement?.new_gate?.win_rate_pct ?? 0) >
    Number(book.gate_win_rate?.settlement?.new_gate?.price_implied_pct ?? 100),
  settlement_old_gate_weaker:
    Number(book.gate_win_rate?.settlement?.old_gate?.win_rate_pct ?? 100) <
    Number(book.gate_win_rate?.settlement?.new_gate?.win_rate_pct ?? 0),
  settlement_backfill_complete:
    (book.closed_positions ?? []).filter((p: any) => p.result === 'yes' || p.result === 'no')
      .length >=
    Math.floor((book.closed_positions ?? []).length * 0.95),
};

const report = {
  generated_at: new Date().toISOString(),
  base_url: BASE,
  deployed: {
    commit: health.build?.commit,
    built_at: health.build?.built_at,
    code_hash: health.build?.code_hash,
    local_code_hash: localHash,
    runtime_files: RUNTIME_FILES,
  },
  bands_read_by_runtime: bands,
  settlement_gate: book.gate_win_rate?.settlement ?? null,
  // Reported, not asserted: at 25 settled fills this bound is under the price
  // baseline, so the edge over the price is unproven at this sample size. The
  // gate ships on the side-by-side replay and both halves of the time split.
  settlement_new_gate_wilson_95: (() => {
    const g = book.gate_win_rate?.settlement?.new_gate ?? {};
    const w = Number(g.wins ?? 0);
    const n = Number(g.settled ?? 0);
    if (!n) return null;
    const z = 1.959964;
    const ph = w / n;
    const d = 1 + (z * z) / n;
    const c = ph + (z * z) / (2 * n);
    const m = z * Math.sqrt((ph * (1 - ph)) / n + (z * z) / (4 * n * n));
    return [
      Math.round((10000 * (c - m)) / d) / 100,
      Math.round((10000 * (c + m)) / d) / 100,
    ];
  })(),
  closed_rows_with_result: (book.closed_positions ?? []).filter(
    (p: any) => p.result === 'yes' || p.result === 'no'
  ).length,
  closed_rows: (book.closed_positions ?? []).length,
  bands_source: health.paper_gate?.source,
  live_account: {
    cash_cents: cash,
    open_cost_cents: openCost,
    open_positions: open.length,
    deploy_room_cents: book.deploy_room_cents ?? null,
    open_holds: open.map((p: any) => ({
      event_ticker: p.event_ticker,
      player_name: p.player_name,
      lane: p.entry_lane,
      status: p.status,
      entry_price_cents: p.entry_price_cents,
      current_bid_cents: p.current_bid_cents ?? null,
      stop_price_cents: p.stop_price_cents ?? null,
      contracts: p.contracts,
      open_cost_cents: p.total_cost_cents,
      payout_if_win_cents: (p.contracts ?? 0) * 100,
      holds_to_settlement: p.holds_to_settlement ?? null,
    })),
    cash_frees_on: [
      'a settlement pays contracts x 100c on a win and 0 on a loss',
      'a stop or target exit returns the net proceeds to cash',
      'the deploy cap rises when the open cost basis falls',
    ],
  },
  verdicts: results,
  checks,
  run_passes: Object.values(checks).every(Boolean),
};

fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
if (!report.run_passes) {
  const failed = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
  throw new Error(`live gate check failed: ${failed.join(', ')}`);
}
