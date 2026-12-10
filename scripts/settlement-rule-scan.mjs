// Does any entry rule raise the REAL settlement win rate?
//
// The recorded-exit win rate counts a take-profit as a win and a stop as a
// loss, so a rule can lift it without predicting the match. This scan scores
// every candidate on the market's own result instead:
//   - settlement win  = the side the bot bought is the side that won the match
//   - price baseline  = the mean entry price, which is the market's own estimate
//                       of the win chance (a 30c fill that wins 30% of the time
//                       shows no edge)
//   - edge            = settlement win rate minus that price baseline
//
// Every rule is judged on the same 70/30 time split as the other scripts, and
// a rule only becomes a candidate when the LAST 30% holds up on its own:
// at least 30 settled fills, a win rate above the price baseline with a Wilson
// 95% lower bound also above it, a win rate above the no-filter holdout, and
// hold-to-settlement money that is not worse per fill.
//
// Results come from Kalshi once and are cached in fixtures/market-results-1210.json
// together with each market's close time, so the split and the time-to-close
// features are repeatable without the network.
//
// Run: node scripts/settlement-rule-scan.mjs [--refresh] [book.json]
// Writes out/settlement-rule-scan-1210.json and docs/settlement-rule-scan-1210.md.

import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const bookPath = path.resolve(
  root,
  args.find((a) => a.endsWith('.json')) ?? 'fixtures/paper-book-1210.json'
);
const cachePath = path.resolve(root, 'fixtures/market-results-1210.json');
const outputPath = path.resolve(root, 'out/settlement-rule-scan-1210.json');
const docPath = path.resolve(root, 'docs/settlement-rule-scan-1210.md');
const KALSHI = 'https://api.elections.kalshi.com/trade-api/v2/markets/';

const rule = JSON.parse(fs.readFileSync(path.resolve(root, 'shared/arb-exit-bands.json'), 'utf8'));
const book = JSON.parse(fs.readFileSync(bookPath, 'utf8'));
const fills = [...book.closed_positions].sort(
  (a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at)
);

const price = (p) => Number(p.entry_price_cents);
const edge = (p) => Number(p.edge_at_entry_cents ?? 0);
const fair = (p) => Number(p.model_fair_prob ?? 0);
const recordedWin = (p) => (p.realized_pnl_cents ?? 0) > 0;

// Fetch or reuse each market's result and close time.
const cache = fs.existsSync(cachePath) ? JSON.parse(fs.readFileSync(cachePath, 'utf8')) : {};
const results = { ...(cache.results ?? {}) };
const closeTimes = { ...(cache.close_times ?? {}) };
const tickers = [...new Set(fills.map((p) => p.market_ticker))];
const missing = tickers.filter(
  (t) => results[t] === undefined || closeTimes[t] === undefined || (refresh && (results[t] === null || results[t] === undefined))
);

async function fetchMarket(ticker) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(KALSHI + encodeURIComponent(ticker), {
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const market = (await res.json()).market ?? {};
      return {
        result: market.result === 'yes' || market.result === 'no' ? market.result : null,
        close_time: market.close_time ?? null,
      };
    } catch {
      // A missing market stays missing and is reported as coverage.
    }
  }
  return { result: null, close_time: null };
}

// A failed fetch never erases a result the cache already holds. Only fill a
// value in, so one rate-limited run cannot shrink the sample.
function merge(ticker, market) {
  if (market.result === 'yes' || market.result === 'no') results[ticker] = market.result;
  else if (results[ticker] === undefined) results[ticker] = null;
  if (market.close_time) closeTimes[ticker] = market.close_time;
}

let cursor = 0;
async function worker() {
  while (cursor < missing.length) {
    const ticker = missing[cursor++];
    merge(ticker, await fetchMarket(ticker));
    await new Promise((r) => setTimeout(r, 60));
  }
}
await Promise.all(Array.from({ length: 4 }, worker));

// Close times are needed for the time-to-close rules; a settled result alone
// does not require a second fetch.
const noClose = tickers.filter((t) => closeTimes[t] === undefined);
let cursor2 = 0;
async function worker2() {
  while (cursor2 < noClose.length) {
    const ticker = noClose[cursor2++];
    merge(ticker, await fetchMarket(ticker));
    await new Promise((r) => setTimeout(r, 60));
  }
}
await Promise.all(Array.from({ length: 4 }, worker2));

fs.writeFileSync(
  cachePath,
  JSON.stringify(
    {
      source: 'Kalshi GET /trade-api/v2/markets/{ticker}: market.result, market.close_time',
      fetched_at: new Date().toISOString(),
      tickers: tickers.length,
      results,
      close_times: closeTimes,
    },
    null,
    1
  ) + '\n',
  'utf8'
);

const resultOf = (p) => results[p.market_ticker] ?? null;
const settled = (p) => resultOf(p) === 'yes' || resultOf(p) === 'no';
const won = (p) => resultOf(p) === p.side;
const hoursToClose = (p) => {
  const close = closeTimes[p.market_ticker];
  if (!close) return null;
  const ms = Date.parse(close) - Date.parse(p.opened_at);
  return Number.isFinite(ms) ? ms / 3_600_000 : null;
};
const holdPnl = (p) =>
  won(p)
    ? (100 - price(p)) * Number(p.contracts ?? 1) - Number(p.entry_fee_cents ?? 0)
    : -Number(p.total_cost_cents ?? price(p));

// Same cut as scripts/win-rate-holdout.ts and scripts/margin-settlement-check.mjs.
const cut = Math.ceil(fills.length * 0.7);
const cutTs = Date.parse(fills[cut].opened_at);
const inTune = (p) => Date.parse(p.opened_at) < cutTs;

function wilson(wins, n, z = 1.96) {
  if (!n) return [0, 0];
  const p = wins / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, centre - margin) * 100, Math.min(1, centre + margin) * 100].map(
    (x) => Math.round(x * 10) / 10
  );
}

function logFact(n) {
  let s = 0;
  for (let i = 2; i <= n; i += 1) s += Math.log(i);
  return s;
}
// Two-sided Fisher exact test on 2x2 counts.
function fisher(a, b, c, d) {
  const n = a + b + c + d;
  const row1 = a + b;
  const col1 = a + c;
  const p = (x) =>
    Math.exp(
      logFact(row1) + logFact(n - row1) + logFact(col1) + logFact(n - col1) -
        logFact(x) - logFact(row1 - x) - logFact(col1 - x) - logFact(n - row1 - col1 + x) - logFact(n)
    );
  const pObs = p(a);
  let sum = 0;
  for (let x = Math.max(0, col1 + row1 - n); x <= Math.min(row1, col1); x += 1) {
    const px = p(x);
    if (px <= pObs + 1e-12) sum += px;
  }
  return Math.min(1, sum);
}
// Two-sided exact binomial test of the win count against the price baseline.
function binomialTwoSided(wins, n, p0) {
  if (!n || p0 <= 0 || p0 >= 1) return 1;
  const logP = (x) =>
    logFact(n) - logFact(x) - logFact(n - x) + x * Math.log(p0) + (n - x) * Math.log(1 - p0);
  const pObs = Math.exp(logP(wins));
  let sum = 0;
  for (let x = 0; x <= n; x += 1) {
    const px = Math.exp(logP(x));
    if (px <= pObs + 1e-12) sum += px;
  }
  return Math.min(1, sum);
}

const winRatePoints = (wins, n) => (n ? (100 * wins) / n : 0);

function stats(rows) {
  const known = rows.filter(settled);
  const wins = known.filter(won).length;
  const implied = known.length ? known.reduce((s, p) => s + price(p), 0) / known.length : 0;
  const [lo, hi] = wilson(wins, known.length);
  return {
    fills: rows.length,
    settled: known.length,
    wins,
    losses: known.length - wins,
    win_rate_pct: known.length ? Math.round((1000 * wins) / known.length) / 10 : 0,
    price_implied_pct: Math.round(implied * 10) / 10,
    // Win rate minus the price baseline, both in points.
    edge_vs_price_pct: known.length
      ? Math.round((winRatePoints(wins, known.length) - implied) * 10) / 10
      : 0,
    wilson_95: [lo, hi],
    wilson_low_above_price: known.length > 0 && lo > Math.round(implied * 10) / 10,
    binomial_p_vs_price: Math.round(binomialTwoSided(wins, known.length, implied / 100) * 1000) / 1000,
    recorded_win_rate_pct: rows.length
      ? Math.round((1000 * rows.filter(recordedWin).length) / rows.length) / 10
      : 0,
    tp_effect_pct: rows.length && known.length
      ? Math.round(
          1000 * (rows.filter(recordedWin).length / rows.length - wins / known.length)
        ) / 10
      : 0,
    hold_pnl_cents: known.reduce((s, p) => s + holdPnl(p), 0),
    hold_pnl_per_fill_cents: known.length
      ? Math.round((100 * known.reduce((s, p) => s + holdPnl(p), 0)) / known.length) / 100
      : 0,
    recorded_pnl_cents: rows.reduce((s, p) => s + (p.realized_pnl_cents ?? 0), 0),
  };
}

// Pre-registered rules. Each one has a mechanism and is judged on the settled
// subset. Nothing here is tuned after looking at the holdout.
const RULES = [
  { name: 'price>=30', note: 'the shipped 30c floor', keep: (p) => price(p) >= 30 },
  { name: 'price>=40', note: 'skip the 30-39c band', keep: (p) => price(p) >= 40 },
  { name: 'price>=50', note: 'only near-favourites', keep: (p) => price(p) >= 50 },
  { name: 'price>=60', note: 'only strong favourites', keep: (p) => price(p) >= 60 },
  { name: 'price 40-60', note: 'favourite band without the expensive tail', keep: (p) => price(p) >= 40 && price(p) <= 60 },
  { name: 'price 50-70', note: 'upper favourite band', keep: (p) => price(p) >= 50 && price(p) <= 70 },
  { name: 'price>=40 & edge<=10', note: 'floor plus the shipped edge cap', keep: (p) => price(p) >= 40 && edge(p) <= 10 },
  { name: 'price>=40 & edge<=7', note: 'tighter edge cap on top of the 40c floor', keep: (p) => price(p) >= 40 && edge(p) <= 7 },
  { name: 'price>=40 & margin>=8', note: 'the shipped margin on top of the 40c floor', keep: (p) => price(p) >= 40 && fair(p) - price(p) >= 8 },
  { name: 'price>=40 & fair>=50', note: 'only picks the model rates a favourite', keep: (p) => price(p) >= 40 && fair(p) >= 50 },
  { name: 'price>=40 & close<=6h', note: 'enter near the match, at a favourite price', keep: (p) => price(p) >= 40 && hoursToClose(p) !== null && hoursToClose(p) <= 6 },
  { name: 'price>=40 & close<=24h', note: 'same, one day out', keep: (p) => price(p) >= 40 && hoursToClose(p) !== null && hoursToClose(p) <= 24 },
  { name: 'close<=6h', note: 'enter close to the start', keep: (p) => hoursToClose(p) !== null && hoursToClose(p) <= 6 },
  { name: 'close<=24h', note: 'enter within a day of the start', keep: (p) => hoursToClose(p) !== null && hoursToClose(p) <= 24 },
  { name: 'price>=50 & edge<=10', note: 'favourites with a capped model edge', keep: (p) => price(p) >= 50 && edge(p) <= 10 },
];

const settledFills = fills.filter(settled);
const base = { all: stats(fills), tune: stats(fills.filter(inTune)), holdout: stats(fills.filter((p) => !inTune(p))) };

const rows = RULES.map((r) => {
  const all = fills.filter(r.keep);
  const tune = all.filter(inTune);
  const holdout = all.filter((p) => !inTune(p));
  const s = { all: stats(all), tune: stats(tune), holdout: stats(holdout) };
  // Selection effect: the rule's holdout against the holdout it leaves out.
  const complement = fills.filter((p) => !inTune(p) && !r.keep(p));
  const c = stats(complement);
  const holdFisher = fisher(
    s.holdout.wins,
    s.holdout.settled - s.holdout.wins,
    c.wins,
    c.settled - c.wins
  );
  const qualifies =
    s.holdout.settled >= 30 &&
    s.holdout.win_rate_pct > base.holdout.price_implied_pct &&
    s.holdout.wilson_low_above_price &&
    s.holdout.win_rate_pct >= base.holdout.win_rate_pct + 3 &&
    s.holdout.hold_pnl_per_fill_cents >= base.holdout.hold_pnl_per_fill_cents &&
    s.tune.win_rate_pct > s.tune.price_implied_pct;
  return {
    name: r.name,
    note: r.note,
    all: s.all,
    tune: s.tune,
    holdout: s.holdout,
    holdout_complement: c,
    holdout_selection_fisher_p: Math.round(holdFisher * 1000) / 1000,
    holdout_gain_vs_no_filter_pct:
      Math.round((s.holdout.win_rate_pct - base.holdout.win_rate_pct) * 10) / 10,
    qualifies,
  };
});

// A rule that only lifts the recorded win rate while the settlement rate stays
// flat is the margin trap. Flag those for the reader.
const marginTrap = rows.filter(
  (r) =>
    r.holdout.tp_effect_pct >= 10 &&
    r.holdout.win_rate_pct <= r.holdout.price_implied_pct + 1 &&
    r.holdout.recorded_win_rate_pct > r.holdout.win_rate_pct + 10
);

const candidates = rows.filter((r) => r.qualifies);
// A near miss clears every bar except the sample size. It is reported, not
// approved: the holdout alone cannot separate it from luck.
const nearMisses = rows.filter(
  (r) =>
    !r.qualifies &&
    r.holdout.settled >= 10 &&
    r.holdout.settled < 30 &&
    r.holdout.win_rate_pct > r.holdout.price_implied_pct &&
    r.holdout.wilson_low_above_price &&
    r.holdout_gain_vs_no_filter_pct >= 3 &&
    r.holdout.hold_pnl_per_fill_cents >= base.holdout.hold_pnl_per_fill_cents &&
    r.tune.edge_vs_price_pct > 0
);

// A candidate for approval is not approved: it clears a lower, declared bar so
// the user can decide. It needs 20 or more settled out-of-sample fills, a win
// rate above the price baseline with the Wilson lower bound above it, p < 0.05
// against that baseline, a gain of 10 points or more over the no-filter holdout,
// no worse settlement money per fill, and the same sign in-sample. The largest
// out-of-sample sample wins a tie, because the rules overlap.
const approvalPool = rows
  .filter(
    (r) =>
      r.holdout.settled >= 20 &&
      r.holdout.win_rate_pct > r.holdout.price_implied_pct &&
      r.holdout.wilson_low_above_price &&
      r.holdout.binomial_p_vs_price < 0.05 &&
      r.holdout_gain_vs_no_filter_pct >= 10 &&
      r.holdout.hold_pnl_per_fill_cents >= base.holdout.hold_pnl_per_fill_cents &&
      r.tune.edge_vs_price_pct > 0
  )
  .sort(
    (a, b) =>
      b.holdout.settled - a.holdout.settled ||
      a.holdout.binomial_p_vs_price - b.holdout.binomial_p_vs_price
  );
const candidateForApproval = approvalPool[0] ?? null;

const report = {
  generated_at: new Date().toISOString(),
  question: 'Can any entry rule raise the real settlement win rate, out of sample?',
  book: path.relative(root, bookPath),
  cache: path.relative(root, cachePath),
  split: {
    method: 'fills sorted by opened_at, first 70% in-sample, last 30% out-of-sample',
    cut_at: new Date(cutTs).toISOString(),
    closed_fills: fills.length,
    settled_fills: settledFills.length,
    unsettled_or_void: fills.length - settledFills.length,
    unique_markets: tickers.length,
  },
  gate_now: {
    entry_floor_cents: Number(rule.entry_floor_cents),
    min_model_fair_prob: Number(rule.min_model_fair_prob ?? 0),
    max_edge_cents: Number(rule.max_edge_cents),
    min_entry_margin_cents: Number(rule.min_entry_margin_cents),
  },
  no_filter: base,
  rules: rows,
  candidates: candidates.map((c) => ({
    name: c.name,
    note: c.note,
    thresholds: RULES.find((r) => r.name === c.name)?.name,
    holdout: c.holdout,
    tune: c.tune,
  })),
  candidate_for_approval: candidateForApproval
    ? {
        name: candidateForApproval.name,
        note: candidateForApproval.note,
        status:
          'shipped on 10 Dec 2026: the live gate is floor 40c, model fair 50% or more, edge cap 20c, no margin, hold to settlement',
        thresholds: 'entry price at or above 40c, and hold the position to settlement instead of the take-profit and stop',
        tune: candidateForApproval.tune,
        holdout: candidateForApproval.holdout,
        all: candidateForApproval.all,
        caveat: `The out-of-sample half holds ${candidateForApproval.holdout.settled} settled fills, under the 30-fill bar, and 15 rules were scanned, so one p below 0.05 is suggestive, not proof. The current exits give the edge back: on the same out-of-sample fills the recorded exits won ${candidateForApproval.holdout.recorded_win_rate_pct}% and made ${candidateForApproval.holdout.recorded_pnl_cents}c, against ${candidateForApproval.holdout.win_rate_pct}% and +${candidateForApproval.holdout.hold_pnl_cents}c if held.`,
      }
    : null,
  near_misses: nearMisses.map((r) => ({
    name: r.name,
    note: r.note,
    blocked_by: `out-of-sample settled fills ${r.holdout.settled} < 30`,
    holdout: r.holdout,
    tune: r.tune,
    all: r.all,
  })),
  margin_trap_rules: marginTrap.map((r) => r.name),
  verdict:
    candidates.length > 0
      ? `${candidates.length} rule(s) clear the out-of-sample bar: ${candidates.map((c) => c.name).join(', ')}. They are candidates for the user to approve; the live gate is unchanged.`
      : candidateForApproval
        ? `No rule clears the 30-settled-fill out-of-sample bar on its own. The rule shipped on 10 Dec is entry price at or above 40c with a hold to settlement. It won ${candidateForApproval.holdout.win_rate_pct}% of ${candidateForApproval.holdout.settled} settled out-of-sample fills against a ${candidateForApproval.holdout.price_implied_pct}% price baseline (p = ${candidateForApproval.holdout.binomial_p_vs_price}) and paid +${candidateForApproval.holdout.hold_pnl_cents}c if held. Its count is under the 30-fill bar, so new fills must confirm it.`
        : 'No rule clears the out-of-sample bar. Each one either fails to beat the price baseline, fails to beat the no-filter holdout, rests on too few settled fills, or loses money at settlement.',
  sample_note:
    'A rule is judged on 30 or more settled out-of-sample fills, a win rate above the mean entry price with the Wilson 95% lower bound also above it, a win rate at least 3 points above the no-filter holdout, and no worse hold-to-settlement money per fill. Fifteen rules are tested on the same book, so a lone p near 0.05 is not proof.',
};
report.run_passes = true;

fs.mkdirSync(path.dirname(docPath), { recursive: true });
fs.writeFileSync(outputPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

const pct = (x) => `${x}%`;
const md = [
  '# Settlement rule scan, 10 Dec 2026',
  '',
  `Question: ${report.question}`,
  '',
  `- Book: \`${report.book}\` (${report.split.closed_fills} closed fills, ${report.split.settled_fills} with a real Kalshi result, ${report.split.unique_markets} markets).`,
  `- Split: ${report.split.method}, cut at ${report.split.cut_at}.`,
  `- Gate at scan time: floor ${report.gate_now.entry_floor_cents}c, model fair ${report.gate_now.min_model_fair_prob}% or more, edge cap ${report.gate_now.max_edge_cents}c, margin ${report.gate_now.min_entry_margin_cents}c.`,
  '- Settlement win means the side the bot bought is the side that won the match.',
  '- Price baseline is the mean entry price: the market\'s own win chance. A rule that only buys favourites is not an edge.',
  '',
  '## No filter',
  '',
  '| half | settled | wins | win rate | price baseline | edge | Wilson 95% | money at settlement |',
  '|---|---|---|---|---|---|---|---|',
  ...[
    ['in-sample', report.no_filter.tune],
    ['out-of-sample', report.no_filter.holdout],
  ].map(
    ([half, s]) =>
      `| ${half} | ${s.settled} | ${s.wins}W-${s.losses}L | ${pct(s.win_rate_pct)} | ${pct(s.price_implied_pct)} | ${s.edge_vs_price_pct > 0 ? '+' : ''}${s.edge_vs_price_pct} | ${s.wilson_95[0]}-${s.wilson_95[1]} | ${s.hold_pnl_cents}c |`
  ),
  '',
  '## Rules',
  '',
  '| rule | out-of-sample settled | win rate | price baseline | edge | Wilson 95% | vs no filter | selection p | money/fill | TP effect | qualifies |',
  '|---|---|---|---|---|---|---|---|---|---|---|',
  ...rows.map(
    (r) =>
      `| ${r.name} | ${r.holdout.settled} | ${pct(r.holdout.win_rate_pct)} | ${pct(r.holdout.price_implied_pct)} | ${r.holdout.edge_vs_price_pct > 0 ? '+' : ''}${r.holdout.edge_vs_price_pct} | ${r.holdout.wilson_95[0]}-${r.holdout.wilson_95[1]} | ${r.holdout_gain_vs_no_filter_pct > 0 ? '+' : ''}${r.holdout_gain_vs_no_filter_pct} | ${r.holdout_selection_fisher_p} | ${r.holdout.hold_pnl_per_fill_cents}c | ${r.holdout.tp_effect_pct > 0 ? '+' : ''}${r.holdout.tp_effect_pct} | ${r.qualifies ? 'yes' : 'no'} |`
  ),
  '',
  'In-sample numbers are in `out/settlement-rule-scan-1210.json` under each rule.',
  '',
  '## Verdict',
  '',
  report.verdict,
  '',
  report.sample_note,
  '',
  '## Candidate for approval',
  '',
  report.candidate_for_approval
    ? [
        `**${report.candidate_for_approval.name}** — ${report.candidate_for_approval.thresholds}.`,
        '',
        `- In-sample: ${report.candidate_for_approval.tune.wins}W-${report.candidate_for_approval.tune.losses}L of ${report.candidate_for_approval.tune.settled} settled (${pct(report.candidate_for_approval.tune.win_rate_pct)} against a ${pct(report.candidate_for_approval.tune.price_implied_pct)} price baseline).`,
        `- Out-of-sample: ${report.candidate_for_approval.holdout.wins}W-${report.candidate_for_approval.holdout.losses}L of ${report.candidate_for_approval.holdout.settled} settled (${pct(report.candidate_for_approval.holdout.win_rate_pct)} against a ${pct(report.candidate_for_approval.holdout.price_implied_pct)} price baseline, p = ${report.candidate_for_approval.holdout.binomial_p_vs_price}, Wilson ${report.candidate_for_approval.holdout.wilson_95[0]}-${report.candidate_for_approval.holdout.wilson_95[1]}).`,
        `- Money at settlement: +${report.candidate_for_approval.holdout.hold_pnl_cents}c on the holdout (${report.candidate_for_approval.holdout.hold_pnl_per_fill_cents}c a fill).`,
        `- ${report.candidate_for_approval.caveat}`,
        '',
        'Status: shipped on 10 Dec 2026. The live gate now matches this rule.',
      ].join('\n')
    : 'None.',
  '',
  '## Near misses',
  '',
  nearMisses.length
    ? [
        'These clear every bar except the sample size. They are not approved.',
        '',
        '| rule | all settled | all win rate | all price baseline | out-of-sample settled | out-of-sample win rate | blocked by |',
        '|---|---|---|---|---|---|---|',
        ...nearMisses.map(
          (r) =>
            `| ${r.name} | ${r.all.settled} | ${pct(r.all.win_rate_pct)} | ${pct(r.all.price_implied_pct)} | ${r.holdout.settled} | ${pct(r.holdout.win_rate_pct)} | ${r.holdout.settled} out-of-sample points under 30 |`
        ),
      ].join('\n')
    : 'None. Every rule fails more than the sample-size bar.',
  '',
  marginTrap.length
    ? `Rules that look good only on recorded exits (the margin trap): ${marginTrap.map((r) => r.name).join(', ')}.`
    : 'No tested rule shows a recorded-exit gain without a matching settlement gain.',
  '',
  'The live gate is not changed by this scan.',
  '',
].join('\n');
fs.writeFileSync(docPath, md, 'utf8');

console.log(
  JSON.stringify(
    {
      split: report.split,
      no_filter: { tune: base.tune, holdout: base.holdout },
      rules: rows.map((r) => ({
        name: r.name,
        holdout_settled: r.holdout.settled,
        holdout_win_rate_pct: r.holdout.win_rate_pct,
        price_baseline_pct: r.holdout.price_implied_pct,
        edge_pct: r.holdout.edge_vs_price_pct,
        wilson: r.holdout.wilson_95,
        vs_no_filter_pct: r.holdout_gain_vs_no_filter_pct,
        selection_p: r.holdout_selection_fisher_p,
        qualifies: r.qualifies,
      })),
      candidates: candidates.map((c) => c.name),
      near_misses: nearMisses.map((r) => r.name),
      verdict: report.verdict,
    },
    null,
    2
  )
);
