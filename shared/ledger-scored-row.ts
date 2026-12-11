// The scored row for a tennis event is the first prediction written before the
// match starts. Later scans, in-play re-predictions and the settlement job may
// add the result, but must not move the prediction. The server write paths and
// scripts/model-backtest.mjs use this one rule, so a scored row cannot drift
// between the live book and the yardstick.

export const SCORED_PREDICTION_FIELDS = [
  'predicted_prob_a',
  'predicted_winner',
  'kalshi_prob_a',
  'edge_cents',
  'features',
  'pre_match_form_adjustment',
  'match_state',
  'live_score',
  'created_at',
  'scored',
  'scored_at',
] as const;

export type ScoredRowLike = { scored?: boolean } & Record<string, unknown>;

// A row is frozen unless it is explicitly marked as a post-start row. Legacy
// rows have no flag; they are frozen too, because the scoring rule reads them
// as pre-match. Only rows created after the match start may still change.
export function scoredPredictionIsFrozen(row: { scored?: boolean }): boolean {
  return row.scored !== false;
}

// Apply a later write to a ledger row. Prediction fields of a frozen row are
// refused; the result fields (status, actual_winner, brier_error, graded_at,
// player stats) pass through. Returns the refused keys so a caller or a test
// can show that the later write did not move the scored prediction.
export function applyScoredPredictionPatch(
  target: ScoredRowLike,
  patch: Record<string, unknown>
): string[] {
  const refused: string[] = [];
  const frozen = scoredPredictionIsFrozen(target);
  for (const [key, value] of Object.entries(patch)) {
    if (frozen && (SCORED_PREDICTION_FIELDS as readonly string[]).includes(key)) {
      refused.push(key);
      continue;
    }
    target[key] = value;
  }
  return refused;
}

// The first write is marked scored only when the feed says the match has not
// started. A live or finished match is marked unscored. An unknown state stays
// undefined: the row is neither claimed as scored nor thrown away, and the
// timestamp rule in ledgerRowIsScored decides it.
export function firstPredictionScoredFlag(
  state: string | null | undefined
): boolean | undefined {
  if (state === 'pre') return true;
  if (state === 'in' || state === 'post') return false;
  return undefined;
}

// The scoring rule. Only a row whose flag is true is scored. There is no
// timestamp fallback: the flag is derived once from the row's own first-write
// time and the feed state, and the scorer cannot disagree with it.
// scripts/model-backtest.mjs states the same rule inline because it is a plain
// Node script.
export function ledgerRowIsScored(row: { scored?: boolean; [key: string]: unknown }): boolean {
  return row.scored === true;
}

// Apply the committed legacy flag map to rows that have no flag yet. It never
// changes a probability, winner, edge, features or created_at, and it is
// idempotent: a flagged row is skipped. Returns the number of rows changed.
export function applyScoredFlagMap<
  T extends { event_ticker: string; created_at?: string; scored?: boolean; scored_at?: string | null },
>(
  rows: T[],
  map: Record<string, { scored: boolean | null; scored_at?: string | null }>
): number {
  let changed = 0;
  for (const row of rows) {
    if (row.scored !== undefined) continue;
    const entry = map[row.event_ticker];
    if (!entry || entry.scored === null) continue;
    row.scored = entry.scored;
    row.scored_at = entry.scored ? entry.scored_at ?? row.created_at ?? null : null;
    changed += 1;
  }
  return changed;
}

// Older builds and concurrent scans left more than one row for an event. Keep
// the earliest row (or an already scored one) as the only possible scored row
// and mark the rest unscored, so the scoring path cannot use them. Rows are
// changed in place and returned in their original order.
export function markLaterDuplicateRowsUnscored<
  T extends { event_ticker: string; created_at: string; scored?: boolean },
>(rows: T[]): T[] {
  const byEvent = new Map<string, T[]>();
  for (const row of rows) {
    const list = byEvent.get(row.event_ticker);
    if (list) list.push(row);
    else byEvent.set(row.event_ticker, [row]);
  }
  for (const list of byEvent.values()) {
    if (list.length < 2) continue;
    const ordered = [...list].sort(
      (a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)
    );
    const keep = ordered.find((r) => r.scored === true) ?? ordered[0];
    for (const row of list) {
      // The first row owns the event. A second row is unscored even if an
      // earlier scan had marked it scored, so one event can never score twice.
      if (row !== keep) row.scored = false;
    }
  }
  return rows;
}
