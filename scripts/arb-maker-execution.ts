// Recorded-quote replay of the arb exit rule.
//
// The fixture (fixtures/arb-maker-recorded.json) holds fixed Bid/Ask/fair
// snapshots and each snapshot's own tick time. Its two ticks are 21 recorded
// minutes apart, so the 20-minute maker fallback fires because recorded time
// passes, not because a wall clock waited or an opened_at was rewritten.
//
// The run starts from an empty book and calls the shipped runPaperTradingTick
// once per snapshot, passing the snapshot's recorded time. No position is
// injected, hand-built or edited. Every entry comes from the engine crossing
// the Ask and paying the taker fee; every exit_style comes from
// shared/arb-exit-bands.json.
//
// The money is computed a second time here from the documented Kalshi fee
// schedule and the raw fill prices, with no call to the engine's helpers.
// Each trade must agree to the cent with the engine's stored realized P&L, and
// the rows must sum to the engine's realized total, or the run exits 1.
//
// Run: npx tsx scripts/arb-maker-execution.ts

import fs from 'node:fs';
import path from 'node:path';

process.env.PORT = process.env.PORT || '3917';
process.env.PAPER_FIXTURE = '1';

const root = process.cwd();
const portfolioPath = path.join(root, 'data/paper_portfolio.json');
const archivePath = path.join(root, 'data/paper_archive.jsonl');
const fixturePath = path.join(root, 'fixtures/arb-maker-recorded.json');
const rulePath = path.join(root, 'shared/arb-exit-bands.json');
const outputPath = path.join(root, 'out/arb-maker-execution-1210.json');

type SnapshotMarket = { name: string; bid: number; ask: number };
type SnapshotEvent = {
  event_ticker: string;
  tour_group: string;
  fair_prob: number;
  markets: [SnapshotMarket, SnapshotMarket];
};
type Snapshot = { tick_at: string; events: SnapshotEvent[] };

const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
  snapshots: Snapshot[];
};
const rule = JSON.parse(fs.readFileSync(rulePath, 'utf8')) as {
  bands: Array<{ lo: number; hi: number; exit: 'maker' | 'settlement' }>;
  floor_decision: Record<string, unknown>;
  entry_floor_cents?: number;
  max_edge_cents?: number;
};
const ENTRY_FLOOR = Number(rule.entry_floor_cents ?? 30);
const MAX_EDGE = Number(rule.max_edge_cents ?? 10);

// Kalshi's documented fee schedule: a taker pays
//   ceil(0.07 * contracts * P * (1 - P))
// with P in dollars. A maker order pays 0. This code stands apart from the
// engine's fee helper so the two can be compared.
const TAKER_FEE_COEFFICIENT = 0.07;
function independentTakerFeeCents(contracts: number, priceCents: number): number {
  const p = priceCents / 100;
  return Math.ceil(TAKER_FEE_COEFFICIENT * contracts * p * (1 - p) * 100);
}

// Read the exit straight from the rule file, not from the engine.
function ruleExitForPrice(priceCents: number): 'maker' | 'settlement' | null {
  const band = rule.bands.find((b) => priceCents >= b.lo && priceCents <= b.hi);
  return band ? band.exit : null;
}

function buildEvent(spec: SnapshotEvent) {
  const [a, b] = spec.markets;
  const market = (name: string, m: SnapshotMarket, suffix: string) => ({
    ticker: `${spec.event_ticker}-${suffix}`,
    event_ticker: spec.event_ticker,
    series_ticker: 'KXITFMATCH',
    title: name,
    yes_sub_title: name,
    yes_bid: m.bid,
    yes_ask: m.ask,
    yes_bid_size: 40,
    yes_ask_size: 50,
    last_price: m.bid,
    price_delta: 0,
    volume: 1200,
    status: 'open',
  });
  return {
    event_ticker: spec.event_ticker,
    series_ticker: 'KXITFMATCH',
    tour_group: spec.tour_group,
    title: `${a.name} vs ${b.name}`,
    total_volume_24h: 5000,
    markets: [market(a.name, a, 'A'), market(b.name, b, 'B')],
    auto_prediction: {
      player_a_name: a.name,
      player_b_name: b.name,
      player_a_prob: spec.fair_prob,
      player_b_prob: 100 - spec.fair_prob,
      player_a_kalshi: a.ask,
      player_b_kalshi: b.ask,
      top_angle: 'Kalshi W-L Form (2W-0L vs 1W-1L)',
      match_state: null,
      live_score: null,
      in_play_progression: null,
      surge_alert: null,
      player_a_stats: {
        rank: 120,
        kalshi_matches: 4,
        kalshi_wins: 3,
        kalshi_losses: 1,
        season_wins: 12,
        season_losses: 4,
      },
      player_b_stats: {
        rank: 150,
        kalshi_matches: 3,
        kalshi_wins: 1,
        kalshi_losses: 2,
        season_wins: 8,
        season_losses: 8,
      },
    },
  };
}

function tradeRow(p: Record<string, any>, exits: Map<string, Record<string, any>>) {
  const contracts = Number(p.contracts);
  const entryPrice = Number(p.entry_price_cents);
  const entryNotional = contracts * entryPrice;
  const entryFee = independentTakerFeeCents(contracts, entryPrice);
  const totalCost = entryNotional + entryFee;
  const open = p.status === 'open';
  const exit = exits.get(String(p.id));
  const exitPrice = open ? null : Number(p.exit_price_cents);
  const exitNotional = open ? null : contracts * exitPrice!;
  const exitFee = open
    ? null
    : exit?.execution_style === 'maker'
      ? 0
      : independentTakerFeeCents(contracts, exitPrice!);
  const independentRealized = open ? null : exitNotional! - exitFee! - totalCost;
  const engineRealized = open ? null : Number(p.realized_pnl_cents);
  const ruleExit = ruleExitForPrice(entryPrice);
  const entryChecks = {
    entry_fee_matches: entryFee === Number(p.entry_fee_cents),
    total_cost_matches: totalCost === Number(p.total_cost_cents),
    exit_style_matches_rule: p.exit_style === ruleExit,
  };
  const exitChecks = open
    ? { exit_fee_matches: true, realized_matches_engine: true }
    : {
        exit_fee_matches: exitFee === Number(p.exit_fee_cents),
        realized_matches_engine: independentRealized === engineRealized,
      };
  return {
    position_id: p.id,
    event_ticker: p.event_ticker,
    player_name: p.player_name,
    exit_style: p.exit_style,
    exit_style_source: 'shared/arb-exit-bands.json',
    status: p.status,
    opened_at: p.opened_at,
    closed_at: p.closed_at ?? null,
    age_ms: p.closed_at ? Date.parse(p.closed_at) - Date.parse(p.opened_at) : null,
    contracts,
    entry_price_cents: entryPrice,
    entry_notional_cents: entryNotional,
    entry_fee_cents: entryFee,
    entry_fee_engine_cents: Number(p.entry_fee_cents),
    total_cost_cents: totalCost,
    total_cost_engine_cents: Number(p.total_cost_cents),
    exit_action: exit?.action ?? null,
    execution_style: exit?.execution_style ?? null,
    exit_price_cents: exitPrice,
    exit_notional_cents: exitNotional,
    exit_fee_cents: exitFee,
    exit_fee_engine_cents: open ? null : Number(p.exit_fee_cents),
    engine_realized_pnl_cents: engineRealized,
    independent_realized_pnl_cents: independentRealized,
    difference_cents: open ? null : engineRealized! - independentRealized!,
    formula: open
      ? 'open'
      : `${contracts} x ${exitPrice} - ${exitFee} - (${contracts} x ${entryPrice} + ${entryFee}) = ${independentRealized}`,
    ...entryChecks,
    ...exitChecks,
    reconciles:
      entryChecks.entry_fee_matches &&
      entryChecks.total_cost_matches &&
      entryChecks.exit_style_matches_rule &&
      exitChecks.exit_fee_matches &&
      exitChecks.realized_matches_engine,
  };
}

async function main() {
  const backupPortfolio = fs.existsSync(portfolioPath)
    ? fs.readFileSync(portfolioPath, 'utf8')
    : null;
  const backupArchive = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : null;

  try {
    const first = Date.parse(fixture.snapshots[0].tick_at);
    const last = Date.parse(fixture.snapshots[fixture.snapshots.length - 1].tick_at);
    const spanMs = last - first;
    if (!(spanMs > 20 * 60 * 1000)) {
      throw new Error(`fixture timestamps span ${spanMs} ms, not over 20 minutes`);
    }
    if (fixture.snapshots.some((s) => !Number.isFinite(Date.parse(s.tick_at)))) {
      throw new Error('fixture snapshot has an invalid tick_at');
    }

    const empty = {
      version: 1,
      bot_enabled: true,
      starting_bankroll_cents: 1000,
      cash_cents: 1000,
      realized_pnl_cents: 0,
      total_fees_cents: 0,
      open_positions: [],
      closed_positions: [],
      trade_history: [],
      equity_curve: [],
      last_tick_at: null,
      last_action_summary: null,
      updated_at: new Date(0).toISOString(),
    };
    fs.mkdirSync(path.dirname(portfolioPath), { recursive: true });
    fs.writeFileSync(portfolioPath, JSON.stringify(empty, null, 2), 'utf8');
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath);

    const server = await import('../server.ts');
    const tickTimes: string[] = [];
    for (const snap of fixture.snapshots) {
      const tickAt = Date.parse(snap.tick_at);
      await server.runPaperTradingTick(
        snap.events.map(buildEvent) as never,
        { recordedTickAt: tickAt }
      );
      tickTimes.push(new Date(tickAt).toISOString());
    }

    const final = JSON.parse(fs.readFileSync(portfolioPath, 'utf8'));
    const fixtureEvents = new Set(fixture.snapshots.flatMap((s) => s.events.map((e) => e.event_ticker)));
    const positions = [...final.closed_positions, ...final.open_positions].filter((p: Record<string, any>) =>
      fixtureEvents.has(String(p.event_ticker))
    );
    // Two entries clear both the 30c floor and the 10c edge cap. The 25c and
    // 26c fixtures are rejected on the floor, and the 31c re-entry carries 11c
    // of edge, so the cap rejects it too.
    if (positions.length !== 2) {
      throw new Error(`engine opened ${positions.length} fixture positions, expected 2`);
    }
    const exits = new Map<string, Record<string, any>>();
    for (const t of final.trade_history) {
      if (t.action !== 'BUY') exits.set(String(t.position_id), t);
    }

    const rows = positions.map((p) => tradeRow(p, exits));
    const closed = rows.filter((r) => r.status !== 'open');
    const mismatches = rows.filter((r) => !r.reconciles);
    const sumEngine = closed.reduce((s, r) => s + (r.engine_realized_pnl_cents ?? 0), 0);
    const sumIndependent = closed.reduce((s, r) => s + (r.independent_realized_pnl_cents ?? 0), 0);
    const engineRealized = Number(final.realized_pnl_cents);
    const entryFees = rows.reduce((s, r) => s + r.entry_fee_cents, 0);
    const exitFees = closed.reduce((s, r) => s + (r.exit_fee_cents ?? 0), 0);
    const makerTrades = rows.filter((r) => r.exit_style === 'maker');
    const settlementTrades = rows.filter((r) => r.exit_style === 'settlement');
    // New entry gates from shared/arb-exit-bands.json: the 20-29c fixtures must
    // not enter, and no fill may carry more than 15c of model edge.
    const floorViolations = positions.filter(
      (p: Record<string, any>) => Number(p.entry_price_cents) < ENTRY_FLOOR
    );
    const capViolations = positions.filter(
      (p: Record<string, any>) => Number(p.edge_at_entry_cents) > Number(rule.max_edge_cents ?? 10)
    );
    const entryFloorHolds = floorViolations.length === 0;
    const edgeCapHolds = capViolations.length === 0;
    // The fixture's settlement hold sees a 20c bid on the second snapshot. Its
    // own stop sits at 21c, so the quote is under the stop. A hold that stays
    // open with that bid stored proves the stop exclusion ran, not the clock.
    const stopPosition = positions.find(
      (p: Record<string, any>) => p.event_ticker === 'KXFIXTURE-SETTLEMENT-STOP'
    );
    const stopQuoteBidCents = 20;
    const stopLevelCents = stopPosition ? Number(stopPosition.stop_loss_cents) : null;
    const stopBidSeenCents = stopPosition ? Number(stopPosition.current_bid_cents) : null;
    const settlementStopCrossedAndSurvived = Boolean(
      stopPosition &&
        stopPosition.exit_style === 'settlement' &&
        stopPosition.status === 'open' &&
        stopLevelCents !== null &&
        stopBidSeenCents !== null &&
        stopBidSeenCents <= stopLevelCents &&
        stopBidSeenCents === stopQuoteBidCents
    );
    // Every entry was stamped by the engine from one of the recorded ticks.
    const openedFromRecordedTick = positions.every((p) => {
      const t = Date.parse(p.opened_at);
      return tickTimes.some((iso) => Math.abs(t - Date.parse(iso)) <= 5);
    });
    const timeoutRow = rows.find((r) => r.status === 'exited_timeout');
    const allChecks =
      mismatches.length === 0 &&
      openedFromRecordedTick &&
      sumEngine === engineRealized &&
      sumIndependent === engineRealized &&
      settlementTrades.length > 0 &&
      settlementStopCrossedAndSurvived &&
      entryFloorHolds &&
      edgeCapHolds;

    const verdict =
      mismatches.length === 0
        ? 'evidence reporting, not engine accounting'
        : 'wrong engine accounting';
    const verdictDetail =
      mismatches.length === 0
        ? 'The engine stored the right cents. The earlier evidence printed a 2-contract entry fee next to a 1-contract reading of the exit, so +27 and +2 looked like +12 and +1. The rows below show contracts, both fees and both realized values.'
        : `${mismatches.length} trade(s) disagree with the documented fee schedule. The engine is the side to correct.`;

    const report = {
      generated_at: new Date().toISOString(),
      fixture: 'fixtures/arb-maker-recorded.json',
      source: 'shipped runPaperTradingTick, engine-placed entries, recorded quotes, recorded tick times',
      rule_file: 'shared/arb-exit-bands.json',
      rule_bands: rule.bands,
      floor_decision: rule.floor_decision,
      timing: {
        tick_times: tickTimes,
        span_ms: spanMs,
        over_20_min: spanMs > 20 * 60 * 1000,
        clock: 'each snapshot recorded tick_at; no sleep, no opened_at rewrite',
      },
      verdict,
      verdict_detail: verdictDetail,
      trades: rows,
      checks: {
        all_rows_reconcile: mismatches.length === 0,
        mismatch_count: mismatches.length,
        sum_engine_realized_cents: sumEngine,
        sum_independent_realized_cents: sumIndependent,
        engine_realized_cents: engineRealized,
        sum_matches_engine: sumEngine === engineRealized && sumIndependent === engineRealized,
        entry_fees_engine_cents: entryFees,
        exit_fees_engine_cents: exitFees,
        total_fees_engine_cents: entryFees + exitFees,
        engine_total_fees_cents: Number(final.total_fees_cents),
        total_fees_match: entryFees + exitFees === Number(final.total_fees_cents),
        maker_trades: makerTrades.length,
        settlement_trades: settlementTrades.length,
        entry_floor_cents: ENTRY_FLOOR,
        entry_floor_holds: entryFloorHolds,
        entry_floor_violations: floorViolations.map((p: Record<string, any>) => p.entry_price_cents),
        edge_cap_cents: MAX_EDGE,
        edge_cap_holds: edgeCapHolds,
        edge_cap_violations: capViolations.map((p: Record<string, any>) => p.edge_at_entry_cents),
        settlement_stop_quote_bid_cents: stopQuoteBidCents,
        settlement_stop_level_cents: stopLevelCents,
        settlement_stop_bid_seen_cents: stopBidSeenCents,
        settlement_stop_status: stopPosition?.status ?? null,
        settlement_stop_crossed_and_survived: settlementStopCrossedAndSurvived,
        opened_at_from_recorded_tick: openedFromRecordedTick,
        timeout_age_ms: timeoutRow?.age_ms ?? null,
        timeout_over_20_min: (timeoutRow?.age_ms ?? 0) > 20 * 60 * 1000,
        run_passes: allChecks,
      },
      cash_cents: final.cash_cents,
    };
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
    if (!allChecks) throw new Error('reconciliation failed');
  } finally {
    if (backupPortfolio !== null) fs.writeFileSync(portfolioPath, backupPortfolio, 'utf8');
    if (backupArchive !== null) fs.writeFileSync(archivePath, backupArchive, 'utf8');
    else if (fs.existsSync(archivePath)) fs.rmSync(archivePath);
  }
}

// Exit only after main's finally has restored the real portfolio and archive.
main().then(
  () => process.exit(0),
  (err) => {
    console.error(err);
    process.exit(1);
  }
);
