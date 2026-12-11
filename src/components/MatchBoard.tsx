import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, BellRing, Sparkles, TrendingUp } from 'lucide-react';
import type { KalshiEvent, KalshiTrade } from '../types/kalshi';
import type { BestBetSignal } from '../utils/bestBets';
import {
  formatCents,
  formatClockTime,
  formatContracts,
  formatExactContracts,
  formatPlayerStatParts,
  formatProb,
  formatShortDateTime,
} from '../utils/format';
import { cleanPlayerName, formatPlayerShortName, tennisNamesMatch } from '../utils/tennisNames';

interface MatchBoardProps {
  events: KalshiEvent[];
  selectedTicker: string | null;
  onSelectMarket: (ticker: string, seriesTicker: string) => void;
  onPredictEvent: (event: KalshiEvent) => void;
  bestBets?: BestBetSignal[];
  bestBetsOnly?: boolean;
  onToggleBestBetsOnly?: () => void;
  onSelectBestBet?: (bet: BestBetSignal) => void;
  recentTrades: KalshiTrade[];
  tickerToPlayer: Record<string, string>;
  loading: boolean;
  emptyMessage: string;
}

export const MatchBoard: React.FC<MatchBoardProps> = ({
  events,
  selectedTicker,
  onSelectMarket,
  onPredictEvent,
  bestBets = [],
  bestBetsOnly = false,
  onToggleBestBetsOnly,
  onSelectBestBet,
  recentTrades,
  tickerToPlayer,
  loading,
  emptyMessage,
}) => {
  const prevPricesRef = useRef<Map<string, number>>(new Map());
  const [flashMap, setFlashMap] = useState<Record<string, 'up' | 'down'>>({});

  const bestBetByEvent = useMemo(
    () => new Map(bestBets.map((b) => [b.eventTicker, b])),
    [bestBets]
  );
  const bestBetByMarket = useMemo(
    () => new Map(bestBets.map((b) => [b.marketTicker, b])),
    [bestBets]
  );

  useEffect(() => {
    const nextFlash: Record<string, 'up' | 'down'> = {};
    const prevMap = prevPricesRef.current;

    for (const ev of events) {
      for (const m of ev.markets) {
        const current = m.last_price ?? m.yes_bid;
        if (current === null) continue;
        const prev = prevMap.get(m.ticker);
        if (prev !== undefined && prev !== current) {
          nextFlash[m.ticker] = current > prev ? 'up' : 'down';
        }
        prevMap.set(m.ticker, current);
      }
    }

    if (Object.keys(nextFlash).length > 0) {
      setFlashMap(nextFlash);
      const timer = window.setTimeout(() => setFlashMap({}), 1100);
      return () => window.clearTimeout(timer);
    }
  }, [events]);

  if (loading && events.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="p-5 space-y-3">
            <div className="h-3 w-48 bg-slate-100 rounded animate-pulse" />
            <div className="h-5 w-72 bg-slate-100 rounded animate-pulse" />
            <div className="space-y-2 pt-1">
              <div className="h-10 bg-slate-100 rounded-lg animate-pulse" />
              <div className="h-10 bg-slate-100 rounded-lg animate-pulse" />
            </div>
          </div>
        ))}
      </div>
    );
  }

  if (events.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-10 text-center">
        <p className="text-sm font-semibold text-slate-900">No matching tennis markets</p>
        <p className="mt-1 text-xs text-slate-500 max-w-md mx-auto">{emptyMessage}</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {bestBets.length > 0 && (
        <section className="bg-white border border-amber-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 bg-amber-50/70 border-b border-amber-200/80 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <BellRing className="w-4 h-4 text-amber-600 shrink-0" />
              <div className="min-w-0">
                <h2 className="text-sm font-semibold text-slate-900">
                  Best Bets Available ({bestBets.length})
                </h2>
                <p className="text-[11px] text-slate-600">
                  Highest-edge liquid contracts where model win probability exceeds Kalshi ask price
                </p>
              </div>
            </div>
            {onToggleBestBetsOnly && (
              <button
                type="button"
                onClick={onToggleBestBetsOnly}
                className="px-3 py-1.5 text-xs font-medium text-amber-900 bg-white border border-amber-300 rounded-lg hover:bg-amber-100/60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                {bestBetsOnly ? 'Show All Matches' : 'Filter Board to Best Bets'}
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 divide-y md:divide-y-0 md:gap-px md:bg-slate-200/70">
            {bestBets.map((bet) => {
              const isActive = selectedTicker === bet.marketTicker;
              return (
                <button
                  key={bet.marketTicker}
                  type="button"
                  onClick={() =>
                    onSelectBestBet
                      ? onSelectBestBet(bet)
                      : onSelectMarket(bet.marketTicker, bet.seriesTicker)
                  }
                  className={`text-left px-4 py-3 transition-colors cursor-pointer ${
                    isActive
                      ? 'bg-emerald-50/80 hover:bg-emerald-50'
                      : 'bg-white hover:bg-amber-50/40'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <BellRing className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                      <span className="font-mono text-[11px] font-semibold text-amber-700 shrink-0">
                        #{bet.rank}
                      </span>
                      <span className="text-xs font-semibold text-slate-900 truncate">
                        {bet.playerName}
                      </span>
                      {bet.isSurging && (
                        <span className="text-[10px] font-mono font-bold text-emerald-700 uppercase shrink-0">
                          · {bet.surgeUrgency || 'Surge'}
                        </span>
                      )}
                    </div>
                    <span className="font-mono tabular-nums text-xs font-semibold text-emerald-700 whitespace-nowrap shrink-0">
                      +{bet.edgeCents}¢ Edge
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] font-mono tabular-nums text-slate-500">
                    <span>
                      Model <strong className="text-slate-800">{bet.modelProb}%</strong>
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      Ask <strong className="text-slate-800">{bet.askPrice}¢</strong>
                    </span>
                    {bet.exitTargetCents !== undefined && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>
                          Exit <strong className="text-emerald-700">{bet.exitTargetCents}¢</strong>
                        </span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span className="font-sans truncate max-w-[160px]">
                      {bet.eventTitle} ({bet.tourGroup})
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        </section>
      )}

      <div className="bg-white border border-slate-200 rounded-xl divide-y divide-slate-200 overflow-hidden">
        {events.map((ev) => {
          const eventBestBet = bestBetByEvent.get(ev.event_ticker);
          return (
          <section key={ev.event_ticker} className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium text-slate-700">{ev.series_title}</span>
                <span aria-hidden="true">·</span>
                <span>{ev.tour_group}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  24h Vol {formatContracts(ev.total_volume_24h)}
                </span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums">
                  OI {formatContracts(ev.total_open_interest)}
                </span>
              </div>
              <span className="font-mono text-[11px] text-slate-400">
                {ev.strike_date ? formatShortDateTime(ev.strike_date) : ev.event_ticker}
              </span>
            </div>

            <div className="mt-1.5 flex items-center justify-between gap-3">
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-slate-900">{ev.title}</h3>
                {eventBestBet && (
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs font-medium text-amber-800">
                    <BellRing className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                    <span>
                      Best Bet #{eventBestBet.rank}: {eventBestBet.playerName}
                    </span>
                    <span className="text-amber-400" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono tabular-nums text-[11px] text-emerald-700 font-semibold">
                      Model {eventBestBet.modelProb}% vs Ask {eventBestBet.askPrice}¢ (+{eventBestBet.edgeCents}¢)
                    </span>
                  </div>
                )}
              </div>
              {ev.markets.length >= 2 && (
                <button
                  type="button"
                  onClick={() => onPredictEvent(ev)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg hover:bg-emerald-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Full Breakdown</span>
                </button>
              )}
            </div>

            {ev.auto_prediction && (
              <div className="mt-2.5 px-3.5 py-2.5 bg-slate-50 border border-slate-200 rounded-lg space-y-2 text-xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
                    <span className="font-semibold text-emerald-800">
                      {ev.auto_prediction.in_play_progression === 'In-Play Dynamic'
                        ? 'In-Play Dynamic'
                        : ev.auto_prediction.locked
                          ? 'Locked Pick'
                          : 'Model Pick'}
                      : {cleanPlayerName(ev.auto_prediction.predicted_winner)}
                    </span>
                    {ev.auto_prediction.live_score && (
                      <>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-mono font-semibold text-slate-900">
                          {ev.auto_prediction.match_state === 'in' ? 'LIVE ' : ''}
                          {ev.auto_prediction.live_score}
                        </span>
                      </>
                    )}
                    {ev.gate_blocker && ev.auto_prediction.match_state === 'in' && (
                      <>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <span
                          className="font-mono text-[11px] px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800"
                          title="The last scan did not take this live pick because the model's confidence is under the floor."
                        >
                          {`gate: ${ev.gate_blocker.blocker
                            .replace(/^confidence-/, 'confidence ')
                            .replace(/-below-(\d+)$/, ' below $1%')}`}
                        </span>
                      </>
                    )}
                    {ev.auto_prediction.espn_live_stats?.summary && (
                      <>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-mono text-[11px] text-slate-600">
                          ESPN {ev.auto_prediction.espn_live_stats.summary}
                        </span>
                      </>
                    )}
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono tabular-nums text-slate-700">
                      <span className="font-sans text-slate-600">
                        {formatPlayerShortName(ev.auto_prediction.player_a_name)}{' '}
                      </span>
                      <span className="font-semibold text-slate-900">
                        {ev.auto_prediction.player_a_prob}%
                      </span>
                      <span className="text-slate-400"> (Kalshi {ev.auto_prediction.player_a_kalshi}¢)</span>
                    </span>
                    <span className="text-slate-300" aria-hidden="true">
                      vs
                    </span>
                    <span className="font-mono tabular-nums text-slate-700">
                      <span className="font-sans text-slate-600">
                        {formatPlayerShortName(ev.auto_prediction.player_b_name)}{' '}
                      </span>
                      <span className="font-semibold text-slate-900">
                        {ev.auto_prediction.player_b_prob}%
                      </span>
                      <span className="text-slate-400"> (Kalshi {ev.auto_prediction.player_b_kalshi}¢)</span>
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums shrink-0">
                    <span
                      className={`font-semibold ${
                        ev.auto_prediction.best_edge_cents > 0
                          ? 'text-emerald-700'
                          : 'text-slate-600'
                      }`}
                    >
                      <span className="font-sans font-normal text-slate-500">Best Edge: </span>
                      {formatPlayerShortName(ev.auto_prediction.best_edge_player)}{' '}
                      {ev.auto_prediction.best_edge_cents > 0
                        ? `+${ev.auto_prediction.best_edge_cents}¢`
                        : `${ev.auto_prediction.best_edge_cents}¢`}
                    </span>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-sans text-slate-500">
                      {ev.auto_prediction.top_angle}
                    </span>
                    {(ev.auto_prediction.h2h_a_wins > 0 || ev.auto_prediction.h2h_b_wins > 0) && (
                      <>
                        <span className="text-slate-300" aria-hidden="true">
                          ·
                        </span>
                        <span className="text-slate-600">
                          H2H {ev.auto_prediction.h2h_a_wins}–{ev.auto_prediction.h2h_b_wins}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {(ev.auto_prediction.suggested_odds || ev.auto_prediction.surge_alert?.is_surging) && (
                  <div className="pt-1.5 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                    {ev.auto_prediction.suggested_odds && (
                      <div className="text-slate-700 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span className="font-sans font-semibold text-slate-900">
                          {ev.auto_prediction.suggested_odds.suggested_action}:{' '}
                          {cleanPlayerName(ev.auto_prediction.suggested_odds.favored_player)}
                        </span>
                        <span>
                          Bid {ev.auto_prediction.suggested_odds.suggested_bid_cents}¢ / Ask{' '}
                          {ev.auto_prediction.suggested_odds.market_ask_cents}¢
                        </span>
                        <span className="text-emerald-700 font-semibold">
                          Exit {ev.auto_prediction.suggested_odds.exit_target_cents}¢
                        </span>
                        <span className="text-red-700">
                          Stop {ev.auto_prediction.suggested_odds.stop_loss_cents}¢
                        </span>
                      </div>
                    )}
                    {ev.auto_prediction.surge_alert?.is_surging && (
                      <div className="inline-flex items-center gap-1.5 text-emerald-800 font-semibold">
                        <TrendingUp className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        <span className="font-sans">
                          {ev.auto_prediction.surge_alert.urgency} Surge:{' '}
                          {cleanPlayerName(ev.auto_prediction.surge_alert.player_name)}
                        </span>
                        <span>
                          ({ev.auto_prediction.surge_alert.current_kalshi_prob}¢ →{' '}
                          {ev.auto_prediction.surge_alert.projected_target_prob}%)
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="mt-3 border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden">
              <div className="grid grid-cols-[minmax(0,1.6fr)_90px_84px_76px_76px] gap-2 px-3.5 py-2 bg-slate-50 text-[11px] font-medium text-slate-500">
                <span>Outcome</span>
                <span className="text-right">Yes Bid / Ask</span>
                <span className="text-right">Last (Prob)</span>
                <span className="text-right">24h Δ</span>
                <span className="text-right">24h Vol</span>
              </div>

              {ev.markets.map((m) => {
                const isSelected = selectedTicker === m.ticker;
                const prob = m.last_price ?? m.yes_bid ?? 0;
                const delta = m.price_delta;
                const label = cleanPlayerName(m.yes_sub_title || m.title);
                const flash = flashMap[m.ticker];
                const auto = ev.auto_prediction;
                const matchedStats = auto
                  ? tennisNamesMatch(auto.player_a_name, label)
                    ? auto.player_a_stats
                    : tennisNamesMatch(auto.player_b_name, label)
                      ? auto.player_b_stats
                      : null
                  : null;
                const statParts = formatPlayerStatParts(matchedStats);
                const marketBestBet = bestBetByMarket.get(m.ticker);

                return (
                  <button
                    key={m.ticker}
                    type="button"
                    onClick={() => onSelectMarket(m.ticker, ev.series_ticker)}
                    className={`w-full text-left grid grid-cols-[minmax(0,1.6fr)_90px_84px_76px_76px] gap-2 px-3.5 py-2.5 items-center transition-colors duration-300 cursor-pointer ${
                      flash === 'up'
                        ? 'bg-emerald-100/70'
                        : flash === 'down'
                          ? 'bg-red-100/70'
                          : isSelected
                            ? 'bg-emerald-50/70 hover:bg-emerald-50'
                            : marketBestBet
                              ? 'bg-amber-50/45 hover:bg-amber-50/75'
                              : 'bg-white hover:bg-slate-50'
                    }`}
                  >
                    <div className="min-w-0 pr-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-sm font-medium text-slate-900 truncate">
                            {label}
                          </span>
                          {marketBestBet && (
                            <span className="inline-flex items-center gap-1 text-[11px] font-mono font-semibold text-amber-700 whitespace-nowrap shrink-0">
                              <BellRing className="w-3 h-3 text-amber-600" aria-label="Best Bet" />
                              <span>+{marketBestBet.edgeCents}¢</span>
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] font-mono text-slate-400 hidden sm:inline shrink-0">
                          {m.ticker.split('-').slice(-1)[0]}
                        </span>
                      </div>
                      {statParts.length > 0 && (
                        <div className="mt-0.5 text-[11px] font-mono text-slate-500 leading-snug line-clamp-2">
                          {statParts.join(' · ')}
                        </div>
                      )}
                      <div className="mt-1.5 h-1.5 w-full bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className={`h-full rounded-full ${
                            isSelected ? 'bg-emerald-700' : 'bg-emerald-600/80'
                          }`}
                          style={{ width: `${Math.max(2, Math.min(100, prob))}%` }}
                        />
                      </div>
                    </div>

                    <div className="text-right font-mono tabular-nums text-xs">
                      <span className="font-semibold text-emerald-700">
                        {formatCents(m.yes_bid)}
                      </span>
                      <span className="text-slate-300 mx-1">/</span>
                      <span className="text-slate-600">{formatCents(m.yes_ask)}</span>
                    </div>

                    <div className="text-right font-mono tabular-nums text-xs">
                      <span className="font-semibold text-slate-900">
                        {formatCents(m.last_price)}
                      </span>
                      <span className="block text-[11px] text-slate-500">
                        {formatProb(m.last_price ?? m.yes_bid)}
                      </span>
                    </div>

                    <div className="text-right font-mono tabular-nums text-xs">
                      {delta === null || delta === 0 ? (
                        <span className="text-slate-400">0¢</span>
                      ) : delta > 0 ? (
                        <span className="inline-flex items-center justify-end gap-0.5 text-emerald-700 font-medium">
                          <ArrowUpRight className="w-3 h-3" />+{delta}¢
                        </span>
                      ) : (
                        <span className="inline-flex items-center justify-end gap-0.5 text-red-700 font-medium">
                          <ArrowDownRight className="w-3 h-3" />
                          {delta}¢
                        </span>
                      )}
                    </div>

                    <div className="text-right font-mono tabular-nums text-xs text-slate-600">
                      {formatContracts(m.volume_24h)}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
          );
        })}
      </div>

      {recentTrades.length > 0 && (
        <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-slate-900">Recent Tennis Tape</h3>
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              Latest {recentTrades.length} fills
            </span>
          </div>
          <div className="px-5 py-2 border-b border-slate-100 bg-slate-50 grid grid-cols-[72px_minmax(0,1fr)_52px_64px_76px] gap-3 text-[11px] font-medium text-slate-500">
            <span>Time</span>
            <span>Player / Contract</span>
            <span>Side</span>
            <span className="text-right">Price</span>
            <span className="text-right">Contracts</span>
          </div>
          <div className="divide-y divide-slate-100 max-h-[320px] overflow-y-auto">
            {recentTrades.slice(0, 20).map((tr) => {
              const playerName = tickerToPlayer[tr.ticker];
              return (
                <button
                  key={tr.trade_id}
                  type="button"
                  onClick={() => onSelectMarket(tr.ticker, tr.ticker.split('-')[0])}
                  className="w-full text-left px-5 py-2.5 grid grid-cols-[72px_minmax(0,1fr)_52px_64px_76px] gap-3 items-center text-xs hover:bg-slate-50 transition-colors cursor-pointer"
                >
                  <span className="font-mono tabular-nums text-slate-500">
                    {formatClockTime(tr.created_time)}
                  </span>
                  <div className="min-w-0">
                    <div className="font-medium text-slate-900 truncate">
                      {playerName || tr.ticker}
                    </div>
                    {playerName && (
                      <div className="font-mono text-[11px] text-slate-400 truncate">
                        {tr.ticker}
                      </div>
                    )}
                  </div>
                  <span
                    className={`font-mono font-semibold ${
                      tr.taker_side === 'yes' ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {tr.taker_side === 'yes' ? 'YES' : 'NO'}
                  </span>
                  <span className="text-right font-mono tabular-nums font-semibold text-slate-900">
                    {formatCents(tr.yes_price)}
                  </span>
                  <span className="text-right font-mono tabular-nums text-slate-600">
                    {formatExactContracts(tr.count)}
                  </span>
                </button>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
};
