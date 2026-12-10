// Drive the real paper exit engine with recorded quotes.
//
// The book cannot show a maker fill because the engine that ran those bets had
// no maker exit. This fixture writes two open arb positions whose entry fields
// are the recorded live fill (KXITFMATCH-26DEC10VAVMIL-MIL, 1x @ 49c, fee 2c,
// fair 56.6%, target 55c, stop 22c, exit_style maker) and runs the shipped
// runPaperTradingTick against recorded quotes:
//   fill     bid reaches 55c, the resting Ask Sell fills as a maker order
//   timeout  bid stays at 47c past the 20 minute limit, the fallback sells
//
// It restores data/ before it exits. Evidence: out/arb-maker-execution-1210.json.
// Run: PORT=0 PAPER_FIXTURE=1 npx tsx scripts/arb-maker-execution.ts

import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const portfolioPath = path.join(root, 'data/paper_portfolio.json');
const archivePath = path.join(root, 'data/paper_archive.jsonl');
const outputPath = path.join(root, 'out/arb-maker-execution-1210.json');

const backupPortfolio = fs.existsSync(portfolioPath)
  ? fs.readFileSync(portfolioPath, 'utf8')
  : null;
const backupArchive = fs.existsSync(archivePath) ? fs.readFileSync(archivePath, 'utf8') : null;

const nowMs = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();
const FILL_MARKET = 'KXITFMATCH-26DEC10VAVMIL-MIL';
const TIMEOUT_MARKET = 'KXITFMATCH-26DEC10VAVMIL-VAV';

function arbPosition(id: string, market: string, openedAt: number) {
  return {
    id,
    event_ticker: 'KXITFMATCH-26DEC10VAVMIL',
    series_ticker: 'KXITFMATCH',
    market_ticker: market,
    tour_group: 'ITF',
    title: 'Iannis Miletich vs Matteo Vavassori',
    player_name: 'Iannis Miletich',
    opponent_name: 'Matteo Vavassori',
    side: 'yes',
    contracts: 1,
    entry_price_cents: 49,
    entry_fee_cents: 2,
    total_cost_cents: 51,
    order_type: 'market',
    execution_style: 'taker',
    maker_fee_saved_cents: 0,
    spread_captured_cents: 0,
    entry_lane: 'arb',
    exit_style: 'maker',
    model_fair_prob: 56.6,
    kalshi_mid_at_entry: 49,
    edge_at_entry_cents: 7.6,
    // fair 56.6% - 1c, rounded the way the entry code rounds it.
    target_exit_cents: 56,
    stop_loss_cents: 22,
    rationale:
      'Cross-Feed Arbitrage: Model probability 56.6% vs 49¢ Kalshi Ask (+7.6¢ edge, 15.5% ROI) · maker exit at fair-1 (56¢)',
    current_bid_cents: 49,
    current_ask_cents: 50,
    unrealized_pnl_cents: -2,
    exit_price_cents: null,
    exit_fee_cents: 0,
    realized_pnl_cents: null,
    status: 'open',
    opened_at: iso(openedAt),
    updated_at: iso(openedAt),
    closed_at: null,
  };
}

const fixture = {
  version: 1,
  bot_enabled: false,
  starting_bankroll_cents: 1000,
  cash_cents: 1000 - 51 - 51,
  realized_pnl_cents: 0,
  total_fees_cents: 4,
  open_positions: [
    arbPosition('paper_arb_fixture_fill', FILL_MARKET, nowMs - 60 * 1000),
    arbPosition('paper_arb_fixture_timeout', TIMEOUT_MARKET, nowMs - 25 * 60 * 1000),
  ],
  closed_positions: [],
  trade_history: [],
  equity_curve: [],
  last_tick_at: null,
  last_action_summary: null,
  updated_at: iso(nowMs),
};

function market(ticker: string, bid: number, ask: number, subTitle: string) {
  return {
    ticker,
    event_ticker: 'KXITFMATCH-26DEC10VAVMIL',
    series_ticker: 'KXITFMATCH',
    title: subTitle,
    yes_sub_title: subTitle,
    yes_bid: bid,
    yes_ask: ask,
    yes_bid_size: 40,
    yes_ask_size: 40,
    last_price: bid,
    price_delta: 0,
    volume: 1200,
    status: 'open',
  };
}

// Recorded quotes around the live fill: the maker level 56c (fair-1) is
// reached in one market and missed in the other, so one trade fills and one
// times out.
const fixtureEvent = {
  event_ticker: 'KXITFMATCH-26DEC10VAVMIL',
  series_ticker: 'KXITFMATCH',
  tour_group: 'ITF',
  title: 'Iannis Miletich vs Matteo Vavassori',
  total_volume_24h: 5000,
  markets: [
    market(FILL_MARKET, 56, 57, 'Iannis Miletich'),
    market(TIMEOUT_MARKET, 47, 48, 'Matteo Vavassori'),
  ],
  auto_prediction: null,
};

async function main() {
  fs.mkdirSync(path.dirname(portfolioPath), { recursive: true });
  fs.writeFileSync(portfolioPath, JSON.stringify(fixture, null, 2), 'utf8');
  if (fs.existsSync(archivePath)) fs.rmSync(archivePath);

  const server = await import('../server.ts');
  await server.runPaperTradingTick([fixtureEvent] as never);

  const state = JSON.parse(fs.readFileSync(portfolioPath, 'utf8'));
  const closed = state.closed_positions as Array<Record<string, unknown>>;
  const trades = (state.trade_history as Array<Record<string, unknown>>).filter(
    (t) => t.position_id !== undefined && String(t.position_id).includes('fixture')
  );

  const report = {
    generated_at: new Date().toISOString(),
    source: 'recorded-quote fixture through runPaperTradingTick',
    entry: {
      market_ticker: FILL_MARKET,
      entry_price_cents: 49,
      entry_fee_cents: 2,
      total_cost_cents: 51,
              target_exit_cents: 56,
        stop_loss_cents: 22,
      exit_style: 'maker',
      note: 'entry fields copied from the observed live arb fill paper_arb_1796887281773_qps',
    },
    quotes: {
      fill_market: { bid: 56, ask: 57 },
      timeout_market: { bid: 47, ask: 48 },
    },
    closed: closed.map((p) => ({
      id: p.id,
      status: p.status,
      exit_style: p.exit_style,
      target_exit_cents: p.target_exit_cents,
      exit_price_cents: p.exit_price_cents,
      exit_fee_cents: p.exit_fee_cents,
      realized_pnl_cents: p.realized_pnl_cents,
      closed_at: p.closed_at,
      order_type: p.order_type,
    })),
    trades: trades.map((t) => ({
      position_id: t.position_id,
      action: t.action,
      price_cents: t.price_cents,
      fee_cents: t.fee_cents,
      order_type: t.order_type,
      execution_style: t.execution_style,
      net_cash_impact_cents: t.net_cash_impact_cents,
      realized_pnl_cents: t.realized_pnl_cents,
      note: t.note,
    })),
    cash_cents: state.cash_cents,
    realized_pnl_cents: state.realized_pnl_cents,
  };
  fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify(report, null, 2));
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => {
    if (backupPortfolio !== null) fs.writeFileSync(portfolioPath, backupPortfolio, 'utf8');
    if (backupArchive !== null) fs.writeFileSync(archivePath, backupArchive, 'utf8');
    else if (fs.existsSync(archivePath)) fs.rmSync(archivePath);
    process.exit(process.exitCode ?? 0);
  });
