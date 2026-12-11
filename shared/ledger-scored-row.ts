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

// The scoring rule. A row is eligible when it is not marked unscored and it was
// written before the match started. A row with no start time stays eligible,
// as it did before. scripts/model-backtest.mjs states the same rule inline
// because it is a plain Node script.
export function ledgerRowIsScored(
  row: { scored?: boolean; created_at?: string },
  matchStartIso?: string | null
): boolean {
  if (row.scored === false) return false;
  if (!row.created_at || !matchStartIso) return true;
  return Date.parse(row.created_at) < Date.parse(matchStartIso);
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
