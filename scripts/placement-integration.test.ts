// Integration test: the real gate, then the real tick, on a fresh event and on
// an event the book already holds. No decision logic is mocked: the test calls
// the same `paperArbGateResults` the live tick calls and the same
// `runPaperTradingTick` the live route calls.
//
// Run: npx tsx scripts/placement-integration.test.ts
import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const bookPath = path.join(root, 'data/paper_portfolio.json');
const before = fs.readFileSync(bookPath);
process.env.PORT = '0';

type Position = { event_ticker: string; entry_price_cents: number; contracts: number; total_cost_cents: number; entry_lane?: string; opened_at: string };
const readBook = () => JSON.parse(fs.readFileSync(bookPath, 'utf8')) as { open_positions: Position[]; closed_positions: Position[] };

// A real board event, retuned to a qualifying candidate: 46c ask, model fair
// 54%, edge 8c. That is inside the 40c floor, the 50% fair floor, the 20c cap,
// the 0c margin and the 10c band cap under 50c.
const board = JSON.parse(fs.readFileSync(path.join(root, 'out/board-1210.json'), 'utf8'));
const template = (board.events as any[]).find((e) => e.markets?.length === 2 && e.auto_prediction);
if (!template) throw new Error('no template event in out/board-1210.json');

const stamp = Date.now().toString(36).toUpperCase().slice(-6);
function eventAt(ticker: string, price: number, fair: number) {
  const ev = JSON.parse(JSON.stringify(template));
  ev.event_ticker = ticker;
  ev.title = 'Placement Test vs Duplicate Test';
  ev.markets[0].event_ticker = ticker;
  ev.markets[0].ticker = `${ticker}-AAA`;
  ev.markets[0].title = 'Placement Test wins';
  // The gate matches the market subtitle to the model's player names, so the
  // subtitle must carry the same name as the prediction row.
  ev.markets[0].yes_sub_title = 'Placement Test';
  ev.markets[0].no_sub_title = 'Placement Test';
  ev.markets[0].yes_ask = price;
  ev.markets[0].yes_bid = price - 1;
  ev.markets[0].yes_ask_size = 500;
  ev.markets[0].yes_bid_size = 500;
  ev.markets[1].event_ticker = ticker;
  ev.markets[1].ticker = `${ticker}-BBB`;
  ev.markets[1].yes_sub_title = 'Duplicate Test';
  ev.markets[1].no_sub_title = 'Duplicate Test';
  ev.markets[1].yes_ask = 100 - price;
  ev.markets[1].yes_bid = 100 - price - 1;
  ev.markets[1].yes_ask_size = 500;
  ev.markets[1].yes_bid_size = 500;
  ev.auto_prediction.player_a_name = 'Placement Test';
  ev.auto_prediction.player_b_name = 'Duplicate Test';
  ev.auto_prediction.player_a_prob = fair;
  ev.auto_prediction.player_b_prob = 100 - fair;
  ev.auto_prediction.player_a_kalshi = price + 0.5;
  ev.auto_prediction.player_b_kalshi = 100 - price - 0.5;
  ev.auto_prediction.match_state = null;
  return ev;
}

const freshTicker = `KXITFWMATCH-26DEC11T${stamp}`;
const candidate = { entryPriceCents: 46, fairProb: 54, edgeCents: 8, tourGroup: 'ITF' };

const { runPaperTradingTick, paperArbGateResults } = await import('../server.ts');

const gate = (eventAlreadyTraded: boolean) =>
  paperArbGateResults({
    ...candidate,
    topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    askSize: 500,
    spreadCents: 1,
    botEnabled: true,
    openPositions: readBook().open_positions.length,
    eventAlreadyTraded,
    marketAlreadyWon: false,
    cashCents: readBook() ? 285 : 0,
    deployRoomCents: 180,
  });
const gateVerdict = (g: ReturnType<typeof gate>) => ({
  passed: g.every((x) => x.passed),
  failed_gate: g.find((x) => !x.passed)?.name ?? null,
  reason: g.find((x) => !x.passed)?.reason ?? null,
});

const report: Record<string, unknown> = {};
try {
  const freshGate = gate(false);
  const heldGate = gate(true);
  report.gate_on_fresh_event = gateVerdict(freshGate);
  report.gate_on_held_event = gateVerdict(heldGate);

  const beforeCount = readBook().open_positions.filter((p) => p.event_ticker === freshTicker).length;
  await runPaperTradingTick([eventAt(freshTicker, 46, 54)] as any);
  const afterFresh = readBook();
  const placed = afterFresh.open_positions.filter((p) => p.event_ticker === freshTicker);
  report.tick_on_fresh_event = {
    positions_before: beforeCount,
    positions_after: placed.length,
    position: placed[0]
      ? {
          ticker: placed[0].event_ticker,
          entry_price_cents: placed[0].entry_price_cents,
          contracts: placed[0].contracts,
          total_cost_cents: placed[0].total_cost_cents,
          lane: placed[0].entry_lane,
          opened_at: placed[0].opened_at,
        }
      : null,
  };

  // Same event again: the book now holds it, so the tick must not add a second
  // position. This is the live duplicate-suppression path.
  await runPaperTradingTick([eventAt(freshTicker, 46, 54)] as any);
  const afterSecond = readBook();
  report.tick_on_same_event_again = {
    positions_after_second_tick: afterSecond.open_positions.filter((p) => p.event_ticker === freshTicker).length,
    total_open_before: afterFresh.open_positions.length,
    total_open_after: afterSecond.open_positions.length,
  };

  const checks = {
    gate_passes_on_fresh_event: report.gate_on_fresh_event && (report.gate_on_fresh_event as any).passed === true,
    gate_blocks_held_event_at_event_fresh:
      (report.gate_on_held_event as any)?.failed_gate === 'event_fresh' &&
      (report.gate_on_held_event as any)?.reason === 'arb-event-already-traded',
    tick_places_one_position_on_fresh_event: (report.tick_on_fresh_event as any)?.positions_after === 1,
    placed_at_the_candidate_price: (report.tick_on_fresh_event as any)?.position?.entry_price_cents === 46,
    second_tick_adds_nothing: (report.tick_on_same_event_again as any)?.positions_after_second_tick === 1,
  };
  report.checks = checks;
  report.passed = Object.values(checks).every(Boolean);
} catch (err) {
  report.error = err instanceof Error ? `${err.message}\n${err.stack}` : String(err);
  report.passed = false;
} finally {
  fs.writeFileSync(bookPath, before);
}

const outPath = path.join(root, 'out/placement-integration-1210.json');
fs.writeFileSync(outPath, JSON.stringify({ generated_at: new Date().toISOString(), ...report }, null, 2));
console.log(JSON.stringify(report, null, 2));
console.log(report.passed ? 'placement test: PASS' : 'placement test: FAIL');
process.exit(report.passed ? 0 : 1);
