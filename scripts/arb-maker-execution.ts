// Observed execution of the arb exit rule with no injected position.
//
// The driver starts from an empty paper book and runs the shipped
// runPaperTradingTick twice, in two processes:
//   1. entry  three recorded-quote markets. The engine crosses each Ask,
//             pays the taker fee and sets exit_style from
//             shared/arb-exit-bands.json.
//   2. exit   recorded quotes. The 20-29c positions rest an Ask Sell at
//             fair-1c: one fills as a maker order, the other misses and
//             times out at the Bid. The 30-60c position stays settlement.
// The only test edit is moving the timeout position's opened_at back 21
// minutes between the processes, so the 20 minute rule can fire in one run.
// data/ is restored before the driver exits.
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

function shiftTimeoutPosition() {
  const state = readState();
  let shifted = 0;
  for (const p of state.open_positions) {
    if (p.event_ticker === 'KXFIXTURE-MAKER-TIMEOUT') {
      p.opened_at = new Date(Date.now() - 21 * 60 * 1000).toISOString();
      shifted += 1;
    }
  }
  fs.writeFileSync(portfolioPath, JSON.stringify(state, null, 2), 'utf8');
  return shifted;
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

async function driver() {
  const backupPortfolio = fs.existsSync(portfolioPath)
    ? fs.readFileSync(portfolioPath, 'utf8')
    : null;
  const backupArchive = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : null;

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
    console.error('entry phase did not open 3 positions', JSON.stringify(afterEntry, null, 2));
    process.exit(1);
  }
  const shifted = shiftTimeoutPosition();
  if (shifted !== 1) {
    console.error('could not shift the timeout position', shifted);
    process.exit(1);
  }

  child('exit');
  const final = readState();
  const fixtureIds = new Set(SPECS.map((s) => s.event));
  const positions = [...final.closed_positions, ...final.open_positions].filter((p: Record<string, unknown>) =>
    fixtureIds.has(String(p.event_ticker))
  );
  const trades = final.trade_history.filter((t: Record<string, unknown>) =>
    positions.some((p: Record<string, unknown>) => p.id === t.position_id)
  );

  const report = {
    generated_at: new Date().toISOString(),
    source: 'shipped runPaperTradingTick, engine-placed entries, recorded quotes',
    rule_file: 'shared/arb-exit-bands.json',
    rule: rule.bands,
    floor: rule.floor_decision,
    entries: positions.map((p: Record<string, unknown>) => ({
      event_ticker: p.event_ticker,
      player_name: p.player_name,
      entry_price_cents: p.entry_price_cents,
      entry_fee_cents: p.entry_fee_cents,
      total_cost_cents: p.total_cost_cents,
      target_exit_cents: p.target_exit_cents,
      stop_loss_cents: p.stop_loss_cents,
      exit_style: p.exit_style,
      status: p.status,
    })),
    trades: trades.map((t: Record<string, unknown>) => ({
      position_id: t.position_id,
      action: t.action,
      price_cents: t.price_cents,
      fee_cents: t.fee_cents,
      order_type: t.order_type ?? null,
      execution_style: t.execution_style ?? null,
      net_cash_impact_cents: t.net_cash_impact_cents,
      realized_pnl_cents: t.realized_pnl_cents,
      note: t.note,
    })),
    open_after: final.open_positions.map((p: Record<string, unknown>) => ({
      event_ticker: p.event_ticker,
      exit_style: p.exit_style,
      status: p.status,
      target_exit_cents: p.target_exit_cents,
    })),
    realized_pnl_cents: final.realized_pnl_cents,
    cash_cents: final.cash_cents,
  };
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));

  if (backupPortfolio !== null) fs.writeFileSync(portfolioPath, backupPortfolio, 'utf8');
  if (backupArchive !== null) fs.writeFileSync(archivePath, backupArchive, 'utf8');
  else if (fs.existsSync(archivePath)) fs.rmSync(archivePath);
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
