// Observed execution of the arb exit rule with real elapsed time.
//
// The driver starts from an empty paper book and runs the shipped
// runPaperTradingTick in two processes:
//   1. entry  three recorded-quote markets. The engine crosses each Ask,
//             pays the taker fee and sets exit_style from
//             shared/arb-exit-bands.json.
//   2. exit   after the real clock has passed the 20 minute fallback, the
//             engine sees the same book. The 20-29c positions rest an Ask
//             Sell at fair-1c: one fills as a maker order, the other misses
//             and times out at the Bid. The 30-60c position stays settlement.
// No position is injected or edited. The only thing the driver writes is the
// empty book at the start; every position below comes from an engine tick.
//
// The report prints contracts, notional, fees and the arithmetic per trade,
// then checks that every realized value recomputes and that their sum equals
// the realized total the engine reports.
//
// Run: npx tsx scripts/arb-maker-execution.ts

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = process.cwd();
const portfolioPath = path.join(root, 'data/paper_portfolio.json');
const archivePath = path.join(root, 'data/paper_archive.jsonl');
const outputPath = path.join(root, 'out/arb-maker-execution-1210.json');
const rulePath = path.join(root, 'shared/arb-exit-bands.json');
const rule = JSON.parse(fs.readFileSync(rulePath, 'utf8'));

// The fallback is 20 minutes. Wait a little past it so the exit tick is
// unambiguously after the deadline.
const WAIT_MS = 21 * 60 * 1000;

const SPECS = [
  { key: 'fill', event: 'KXFIXTURE-MAKER-FILL', a: 'Fill Player', b: 'Other One', fair: 41, ask: 25, bid: 24, exitBid: 40 },
  { key: 'timeout', event: 'KXFIXTURE-MAKER-TIMEOUT', a: 'Timeout Player', b: 'Other Two', fair: 42, ask: 26, bid: 25, exitBid: 30 },
  { key: 'settlement', event: 'KXFIXTURE-SETTLEMENT', a: 'Settle Player', b: 'Other Three', fair: 45, ask: 35, bid: 34, exitBid: 40 },
];

function market(event: string, name: string, bid: number, ask: number) {
  return {
    ticker: `${event}-${name.split(' ')[0].toUpperCase()}`,
    event_ticker: event,
    series_ticker: 'KXITFMATCH',
    title: name,
    yes_sub_title: name,
    yes_bid: bid,
    yes_ask: ask,
    yes_bid_size: 40,
    yes_ask_size: 50,
    last_price: bid,
    price_delta: 0,
    volume: 1200,
    status: 'open',
  };
}

function event(spec: (typeof SPECS)[number], exit: boolean) {
  const aBid = exit ? spec.exitBid : spec.bid;
  const bAsk = 100 - spec.bid;
  return {
    event_ticker: spec.event,
    series_ticker: 'KXITFMATCH',
    tour_group: 'ITF',
    title: `${spec.a} vs ${spec.b}`,
    total_volume_24h: 5000,
    markets: [
      market(spec.event, spec.a, aBid, aBid + 1),
      market(spec.event, spec.b, bAsk - 1, bAsk),
    ],
    auto_prediction: {
      player_a_name: spec.a,
      player_b_name: spec.b,
      player_a_prob: spec.fair,
      player_b_prob: 100 - spec.fair,
      player_a_kalshi: spec.ask,
      player_b_kalshi: 100 - spec.ask,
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

const phase = process.env.ARB_FIXTURE_PHASE;

async function runPhase() {
  const server = await import('../server.ts');
  const events = SPECS.map((s) => event(s, phase === 'exit'));
  await server.runPaperTradingTick(events as never);
  process.exit(0);
}

function readState() {
  return JSON.parse(fs.readFileSync(portfolioPath, 'utf8'));
}

function child(phaseName: 'entry' | 'exit') {
  execFileSync('npx', ['tsx', fileURLToPath(import.meta.url)], {
    cwd: root,
    env: {
      ...process.env,
      PORT: '0',
      PAPER_FIXTURE: '1',
      ARB_FIXTURE_PHASE: phaseName,
    },
    stdio: 'inherit',
  });
}

function tradeRow(p: Record<string, any>) {
  const contracts = Number(p.contracts);
  const entryPrice = Number(p.entry_price_cents);
  const entryFee = Number(p.entry_fee_cents);
  const entryNotional = contracts * entryPrice;
  const totalCost = Number(p.total_cost_cents);
  const open = p.status === 'open';
  const exitPrice = open ? null : Number(p.exit_price_cents);
  const exitFee = open ? null : Number(p.exit_fee_cents);
  const exitNotional = open ? null : contracts * exitPrice!;
  const engineRealized = open ? null : Number(p.realized_pnl_cents);
  const recomputed = open ? null : exitNotional! - exitFee! - totalCost;
  return {
    position_id: p.id,
    event_ticker: p.event_ticker,
    player_name: p.player_name,
    exit_style: p.exit_style,
    status: p.status,
    contracts,
    entry_price_cents: entryPrice,
    entry_fee_cents: entryFee,
    entry_notional_cents: entryNotional,
    total_cost_cents: totalCost,
    total_cost_reconciles: entryNotional + entryFee === totalCost,
    exit_price_cents: exitPrice,
    exit_fee_cents: exitFee,
    exit_notional_cents: exitNotional,
    engine_realized_pnl_cents: engineRealized,
    recomputed_realized_pnl_cents: recomputed,
    reconciles: open ? true : engineRealized === recomputed,
    formula: open
      ? 'open'
      : `${contracts} x ${exitPrice} - ${exitFee} - (${contracts} x ${entryPrice} + ${entryFee}) = ${recomputed}`,
  };
}

async function driver() {
  const backupPortfolio = fs.existsSync(portfolioPath)
    ? fs.readFileSync(portfolioPath, 'utf8')
    : null;
  const backupArchive = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : null;

  try {
    const nowIso = new Date().toISOString();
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
      updated_at: nowIso,
    };
    fs.mkdirSync(path.dirname(portfolioPath), { recursive: true });
    fs.writeFileSync(portfolioPath, JSON.stringify(empty, null, 2), 'utf8');
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath);

    child('entry');
    const afterEntry = readState();
    if (afterEntry.open_positions.length !== 3) {
      throw new Error(`entry phase opened ${afterEntry.open_positions.length} positions, expected 3`);
    }
    const entryTickAt = afterEntry.last_tick_at as string;
    const waitMs = Date.parse(entryTickAt) + WAIT_MS - Date.now();
    console.log(`entry tick ${entryTickAt}; waiting ${Math.ceil(waitMs / 1000)}s for the 20 minute fallback`);
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));

    child('exit');
    const final = readState();
    const exitTickAt = final.last_tick_at as string;
    const elapsedMs = Date.parse(exitTickAt) - Date.parse(entryTickAt);
    if (elapsedMs <= 20 * 60 * 1000) {
      throw new Error(`tick span ${elapsedMs} ms is not over 20 minutes`);
    }

    const fixtureIds = new Set(SPECS.map((s) => s.event));
    const positions = [...final.closed_positions, ...final.open_positions].filter((p: Record<string, unknown>) =>
      fixtureIds.has(String(p.event_ticker))
    );
    const rows = positions.map((p) => tradeRow(p));
    const closed = rows.filter((r) => r.status !== 'open');
    const sumRealized = closed.reduce((sum, r) => sum + (r.engine_realized_pnl_cents ?? 0), 0);
    const engineRealized = Number(final.realized_pnl_cents);
    const allReconcile = rows.every((r) => r.reconciles && r.total_cost_reconciles);

    const report = {
      generated_at: new Date().toISOString(),
      source: 'shipped runPaperTradingTick, engine-placed entries, recorded quotes, real elapsed time',
      rule_file: 'shared/arb-exit-bands.json',
      rule: rule.bands,
      floor: rule.floor_decision,
      timing: {
        entry_tick_at: entryTickAt,
        exit_tick_at: exitTickAt,
        elapsed_ms: elapsedMs,
        over_20_min: elapsedMs > 20 * 60 * 1000,
      },
      trades: rows,
      checks: {
        all_rows_reconcile: allReconcile,
        sum_trade_realized_cents: sumRealized,
        engine_realized_cents: engineRealized,
        sum_matches_engine: sumRealized === engineRealized,
        entry_fees_paid_cents: rows.reduce((s, r) => s + r.entry_fee_cents, 0),
        exit_fees_paid_cents: closed.reduce((s, r) => s + (r.exit_fee_cents ?? 0), 0),
      },
      open_after: final.open_positions.map((p: Record<string, unknown>) => ({
        event_ticker: p.event_ticker,
        exit_style: p.exit_style,
        status: p.status,
      })),
      cash_cents: final.cash_cents,
    };
    fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(JSON.stringify(report, null, 2));
    if (!allReconcile || sumRealized !== engineRealized) {
      throw new Error('reconciliation failed');
    }
  } finally {
    if (backupPortfolio !== null) fs.writeFileSync(portfolioPath, backupPortfolio, 'utf8');
    if (backupArchive !== null) fs.writeFileSync(archivePath, backupArchive, 'utf8');
    else if (fs.existsSync(archivePath)) fs.rmSync(archivePath);
  }
}

if (phase === 'entry' || phase === 'exit') {
  runPhase().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  driver().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
