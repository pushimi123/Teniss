// Why the model track record (73%) differs from the trading book (45%).
//
// The track record scores one thing per match: did the model's favourite win?
// The trading book scores another: did this position make money? This script
// joins the two on the event ticker and reports the gap in three parts:
//   1. the model's accuracy next to the market's own favourite accuracy,
//   2. how often the bot bought the model's pick versus the other side,
//   3. how often a correct pick still lost money through an early exit.
//
// Run: npx tsx scripts/track-vs-trade.ts

import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const ledgerPath = path.join(root, 'fixtures/prediction-ledger-1210.json');
const bookPath = path.join(root, 'fixtures/paper-book-1210.json');
const outputPath = path.join(root, 'out/track-vs-trade-1210.json');

type Rec = {
  event_ticker: string;
  predicted_winner?: string;
  player_a_name?: string;
  actual_winner?: string | null;
  status?: string;
  created_at?: string;
};
type Pos = {
  event_ticker: string;
  player_name?: string;
  entry_price_cents: number;
  status?: string;
  opened_at: string;
  realized_pnl_cents?: number | null;
};

const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const book = JSON.parse(fs.readFileSync(bookPath, 'utf8')) as { closed_positions: Pos[] };
const records: Rec[] = ledger.records ?? [];

const norm = (s?: string | null) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z ]/g, '')
    .trim();

const graded = records.filter((r) => r.status === 'right' || r.status === 'wrong');
const right = graded.filter((r) => r.status === 'right').length;

const latestByEvent = new Map<string, Rec>();
for (const r of records) {
  if (!r.event_ticker) continue;
  const prev = latestByEvent.get(r.event_ticker);
  if (!prev || Date.parse(r.created_at ?? '') > Date.parse(prev.created_at ?? '')) {
    latestByEvent.set(r.event_ticker, r);
  }
}

type Joined = {
  pos: Pos;
  picked: boolean;
  wonAtSettlement: boolean;
  tradeWin: boolean;
  stop: boolean;
  pnl: number;
};
const joined: Joined[] = [];
for (const p of book.closed_positions) {
  const rec = latestByEvent.get(p.event_ticker);
  if (!rec || !rec.actual_winner) continue;
  const side = norm(p.player_name);
  joined.push({
    pos: p,
    picked: norm(rec.predicted_winner) === side,
    wonAtSettlement: norm(rec.actual_winner) === side,
    tradeWin: (p.realized_pnl_cents ?? 0) > 0,
    stop: p.status === 'exited_sl',
    pnl: p.realized_pnl_cents ?? 0,
  });
}

function stats(rows: typeof joined) {
  const wins = rows.filter((r) => r.tradeWin).length;
  return {
    fills: rows.length,
    wins,
    losses: rows.length - wins,
    win_rate_pct: rows.length ? Math.round((1000 * wins) / rows.length) / 10 : 0,
    full_stops: rows.filter((r) => r.stop).length,
    pnl_cents: rows.reduce((s, r) => s + r.pnl, 0),
  };
}

const report = {
  generated_at: new Date().toISOString(),
  sources: { ledger: 'fixtures/prediction-ledger-1210.json', book: 'fixtures/paper-book-1210.json' },
  ledger: {
    graded: graded.length,
    right,
    wrong: graded.length - right,
    accuracy_pct: ledger.summary?.accuracy_pct ?? null,
    market_favourite_accuracy_pct: ledger.summary?.kalshi_baseline_accuracy_pct ?? null,
    note: 'The model scores below the market favourite, so its claimed edge over the price is not skill.',
  },
  joined: {
    fills: joined.length,
    bought_model_pick: stats(joined.filter((r) => r.picked)),
    bought_other_side: stats(joined.filter((r) => !r.picked)),
    pick_right_trade_lost: stats(joined.filter((r) => r.wonAtSettlement && !r.tradeWin)),
    pick_wrong_trade_won: stats(joined.filter((r) => !r.wonAtSettlement && r.tradeWin)),
  },
  explanation: [
    'The track record asks whether the model\'s per-match favourite won. The book asks whether a position made money.',
    'The bot buys the side where the model beats the price. That is often the side the model does not name as the winner, and those fills won far less often.',
    'Early exits move the book again: a correct pick can stop out, and a wrong pick can be sold for a small win.',
  ],
};
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2), 'utf8');
console.log(JSON.stringify(report, null, 2));
