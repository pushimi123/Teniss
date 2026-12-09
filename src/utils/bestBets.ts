import type { KalshiEvent } from '../types/kalshi';
import { cleanPlayerName, tennisNamesMatch } from './tennisNames';

export interface BestBetSignal {
  rank: number;
  eventTicker: string;
  marketTicker: string;
  seriesTicker: string;
  eventTitle: string;
  tourGroup: string;
  playerName: string;
  modelProb: number;
  askPrice: number;
  bidPrice: number;
  edgeCents: number;
  isWinnerPick: boolean;
  volume24h: number;
  topAngle: string;
  score: number;
  isSurging?: boolean;
  surgeUrgency?: 'Imminent' | 'Accelerating' | 'Watch';
  suggestedAction?: string;
  exitTargetCents?: number;
  stopLossCents?: number;
}

/**
 * Identifies the highest-conviction, liquid, tradable value bets across open 2-player matches.
 * Filters out illiquid 0-volume/wide-spread books and settled/garbage-time contracts (<10c or >90c ask)
 * so only genuine actionable opportunities are flagged.
 */
export function computeBestBets(events: KalshiEvent[], maxCount = 6): BestBetSignal[] {
  const candidates: Omit<BestBetSignal, 'rank'>[] = [];

  for (const ev of events) {
    if (ev.tour_group === 'Grand Slam & Futures' || !ev.auto_prediction || ev.markets.length < 2) {
      continue;
    }

    const auto = ev.auto_prediction;
    let bestSideForEvent: Omit<BestBetSignal, 'rank'> | null = null;

    for (const m of ev.markets) {
      const cleanLabel = cleanPlayerName(m.yes_sub_title || m.title);
      const isA = tennisNamesMatch(cleanLabel, auto.player_a_name);
      const isB = tennisNamesMatch(cleanLabel, auto.player_b_name);
      if (!isA && !isB) continue;

      const modelProb = isA ? auto.player_a_prob : auto.player_b_prob;
      const askPrice =
        m.yes_ask !== null && m.yes_ask > 0 && m.yes_ask < 100
          ? m.yes_ask
          : m.last_price !== null && m.last_price > 0
            ? m.last_price
            : m.yes_bid !== null && m.yes_bid > 0
              ? m.yes_bid
              : null;
      const bidPrice = m.yes_bid ?? 0;

      if (askPrice === null || askPrice < 10 || askPrice > 90) continue;

      const spread =
        m.yes_ask !== null && m.yes_bid !== null ? m.yes_ask - m.yes_bid : 99;
      const isLiquid =
        ev.total_volume_24h >= 50 || ev.total_open_interest >= 100 || spread <= 15;
      if (!isLiquid) continue;

      if (modelProb < 40) continue;
      if (askPrice < 30 || askPrice > 60) continue;
      // The actual entry is near the bid, so require the bid in the same band.
      if (bidPrice < 30 || bidPrice > 60) continue;
      const edgeCents = Math.round((modelProb - askPrice) * 10) / 10;
      if (edgeCents < 8) continue;
      if (edgeCents > 25) continue;

      const isWinnerPick = tennisNamesMatch(auto.predicted_winner, cleanLabel);
      const surgeMatch =
        auto.surge_alert?.is_surging &&
        tennisNamesMatch(auto.surge_alert.player_name, cleanLabel)
          ? auto.surge_alert
          : null;
      const surgeBonus =
        surgeMatch?.urgency === 'Imminent' ? 8 : surgeMatch?.urgency === 'Accelerating' ? 5 : 0;

      const score =
        edgeCents +
        (isWinnerPick ? 10 : 0) +
        surgeBonus +
        Math.min(8, Math.log10((ev.total_volume_24h || 0) + 1) * 1.5);

      const suggestedMatchesPick =
        auto.suggested_odds &&
        tennisNamesMatch(auto.suggested_odds.favored_player, cleanLabel);

      const candidate: Omit<BestBetSignal, 'rank'> = {
        eventTicker: ev.event_ticker,
        marketTicker: m.ticker,
        seriesTicker: ev.series_ticker,
        eventTitle: ev.title,
        tourGroup: ev.tour_group,
        playerName: cleanLabel,
        modelProb,
        askPrice,
        bidPrice,
        edgeCents,
        isWinnerPick,
        volume24h: ev.total_volume_24h,
        topAngle: auto.top_angle,
        score: Math.round(score * 10) / 10,
        isSurging: Boolean(surgeMatch),
        surgeUrgency: surgeMatch?.urgency,
        suggestedAction: suggestedMatchesPick ? auto.suggested_odds?.suggested_action : undefined,
        exitTargetCents: suggestedMatchesPick ? auto.suggested_odds?.exit_target_cents : undefined,
        stopLossCents: suggestedMatchesPick ? auto.suggested_odds?.stop_loss_cents : undefined,
      };

      if (!bestSideForEvent || candidate.score > bestSideForEvent.score) {
        bestSideForEvent = candidate;
      }
    }

    if (bestSideForEvent) {
      candidates.push(bestSideForEvent);
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, maxCount).map((item, idx) => ({
    ...item,
    rank: idx + 1,
  }));
}
