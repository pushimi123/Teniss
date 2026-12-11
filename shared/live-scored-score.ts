// The published live scored number. It reads only rows whose scored flag is
// true and joins them to the same settled-event set and finished feed matches
// as scripts/model-backtest.mjs. There is no timestamp fallback: a row that is
// not flagged true is never scored, even if its created_at looks pre-match.
//
// The join index is a committed snapshot of the settled events and the feed
// matches (fixtures/scored-join-index-1211.json), so the Worker can compute the
// same population as the offline yardstick without the 9 MB settled snapshot.

export type LiveScoredRow = {
  event_ticker: string;
  player_a_name: string;
  player_b_name: string;
  created_at: string;
  predicted_prob_a: number;
  kalshi_prob_a: number;
  actual_winner: string | null;
  scored?: boolean;
};

export type ScoredJoinIndex = {
  settled_events: string[];
  feed_matches: Array<{ player_a: string; player_b: string; start_ts: string | null }>;
};

const MONTHS: Record<string, string> = {
  JAN: '01',
  FEB: '02',
  MAR: '03',
  APR: '04',
  MAY: '05',
  JUN: '06',
  JUL: '07',
  AUG: '08',
  SEP: '09',
  OCT: '10',
  NOV: '11',
  DEC: '12',
};

// Same rules as scripts/model-backtest.mjs and src/utils/tennisNames.ts.
function normalizeName(s: string | null | undefined): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z ]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
}

function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const pa = na.split(' ');
  const pb = nb.split(' ');
  if (pa.length < 2 || pb.length < 2) return false;
  if (pa[pa.length - 1] === pb[pb.length - 1] && pa[0][0] === pb[0][0]) return true;
  if (pa[0] === pb[pb.length - 1] && pa[1][0] === pb[0][0]) return true;
  if (pb[0] === pa[pa.length - 1] && pb[1][0] === pa[0][0]) return true;
  return false;
}

function playersMatch(
  feed: { player_a: string; player_b: string },
  aName: string,
  bName: string
): boolean {
  return (
    (namesMatch(feed.player_a, aName) && namesMatch(feed.player_b, bName)) ||
    (namesMatch(feed.player_a, bName) && namesMatch(feed.player_b, aName))
  );
}

// The event ticker carries the match day, e.g. -26DEC11WISMCH.
function tickerDay(ticker: string): string | null {
  const m = /-(\d{2})([A-Z]{3})(\d{2})[A-Z]/.exec(String(ticker || ''));
  return m && MONTHS[m[2]] ? `20${m[1]}-${MONTHS[m[2]]}-${m[3]}` : null;
}

function round(x: number, d = 1): number {
  const s = 10 ** d;
  return Math.round(x * s) / s;
}

export function computeLiveScoredScore(rows: LiveScoredRow[], index: ScoredJoinIndex) {
  const settled = new Set(index.settled_events);
  const feed = index.feed_matches;
  const graded = rows.filter(
    (r) =>
      r.actual_winner &&
      Number.isFinite(r.predicted_prob_a) &&
      Number.isFinite(r.kalshi_prob_a)
  );

  const joined: Array<LiveScoredRow & { feed: { start_ts: string | null } }> = [];
  for (const r of graded) {
    if (!settled.has(r.event_ticker)) continue;
    const day = tickerDay(r.event_ticker);
    const matches = feed.filter((m) => playersMatch(m, r.player_a_name, r.player_b_name));
    const sameDay = day
      ? matches.filter((m) => m.start_ts && m.start_ts.slice(0, 10) === day)
      : [];
    const feedMatch = sameDay[0] ?? matches[0];
    if (!feedMatch) continue;
    joined.push({ ...r, feed: feedMatch });
  }

  // One row per event: the earliest flag-true row. A later duplicate cannot
  // score even if an older build marked it scored.
  const eligible: typeof joined = [];
  const firstByEvent = new Map<string, (typeof joined)[number]>();
  let duplicateRows = 0;
  for (const r of joined) {
    if (r.scored !== true) continue;
    const prev = firstByEvent.get(r.event_ticker);
    if (!prev) {
      firstByEvent.set(r.event_ticker, r);
      eligible.push(r);
      continue;
    }
    duplicateRows += 1;
    if (Date.parse(r.created_at) < Date.parse(prev.created_at)) {
      eligible[eligible.indexOf(prev)] = r;
      firstByEvent.set(r.event_ticker, r);
    }
  }

  const postStart = joined.filter(
    (r) => r.feed.start_ts && Date.parse(r.created_at) >= Date.parse(r.feed.start_ts)
  );
  const flagTruePostStart = eligible.filter(
    (r) => r.feed.start_ts && Date.parse(r.created_at) >= Date.parse(r.feed.start_ts)
  );
  const wins = eligible.filter(
    (r) => (r.actual_winner === r.player_a_name) === (r.predicted_prob_a >= 50)
  ).length;
  const brier =
    eligible.length > 0
      ? eligible.reduce((acc, r) => {
          const y = r.actual_winner === r.player_a_name ? 1 : 0;
          return acc + (r.predicted_prob_a / 100 - y) ** 2;
        }, 0) / eligible.length
      : null;

  return {
    rule: 'scored === true only; no timestamp fallback',
    ledger_rows_total: rows.length,
    graded_rows: graded.length,
    scored_true_rows: rows.filter((r) => r.scored === true).length,
    scored_false_rows: rows.filter((r) => r.scored === false).length,
    unflagged_rows: rows.filter((r) => r.scored === undefined).length,
    joined_rows: joined.length,
    eligible_rows: eligible.length,
    post_start_rows: postStart.length,
    flag_true_post_start_rows: flagTruePostStart.length,
    duplicate_rows_dropped: duplicateRows,
    wins,
    losses: eligible.length - wins,
    win_rate_pct: eligible.length > 0 ? round((100 * wins) / eligible.length, 1) : null,
    brier: brier === null ? null : round(brier, 4),
    n: eligible.length,
  };
}
