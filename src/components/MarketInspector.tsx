import React from 'react';
import {
  Activity,
  BellRing,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Gauge,
  Newspaper,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Target,
  TrendingUp,
} from 'lucide-react';
import type {
  KalshiEvent,
  MarketDetailResponse,
  MatchPredictionResponse,
  PlayerRecentMatchItem,
} from '../types/kalshi';
import type { BestBetSignal } from '../utils/bestBets';
import {
  formatCents,
  formatClockTime,
  formatContracts,
  formatExactContracts,
  formatProb,
  formatShortDateTime,
  formatUsdShort,
} from '../utils/format';
import { cleanPlayerName, formatPlayerShortName } from '../utils/tennisNames';
import { PriceChart } from './PriceChart';

export type InspectorTab = 'orderbook' | 'chart' | 'trades' | 'h2h' | 'predict' | 'rules';

interface MarketInspectorProps {
  detail: MarketDetailResponse | null;
  selectedEvent: KalshiEvent | null;
  selectedBestBet?: BestBetSignal | null;
  loading: boolean;
  error: string | null;
  selectedTicker: string | null;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
  interval: number;
  onIntervalChange: (interval: number) => void;
  onRefresh: () => void;
  prediction: MatchPredictionResponse | null;
  predictionLoading: boolean;
  predictionError: string | null;
  onRunPrediction: (event: KalshiEvent, includeWebAi?: boolean) => void;
}

export const MarketInspector: React.FC<MarketInspectorProps> = ({
  detail,
  selectedEvent,
  selectedBestBet = null,
  loading,
  error,
  selectedTicker,
  activeTab,
  onTabChange,
  interval,
  onIntervalChange,
  onRefresh,
  prediction,
  predictionLoading,
  predictionError,
  onRunPrediction,
}) => {
  const [trendHoverIdx, setTrendHoverIdx] = React.useState<number | null>(null);
  const [showConfidenceDrivers, setShowConfidenceDrivers] = React.useState<boolean>(false);

  React.useEffect(() => {
    setTrendHoverIdx(null);
  }, [selectedEvent?.event_ticker]);

  if (!selectedTicker) {
    return (
      <aside className="bg-white border border-slate-200 rounded-xl p-6 text-center">
        <p className="text-sm font-medium text-slate-900">Select a player contract</p>
        <p className="mt-1 text-xs text-slate-500">
          Click any player outcome row on the left to inspect its live Kalshi order book, live
          stats, price history, trade tape, or run a multi-angle match prediction.
        </p>
      </aside>
    );
  }

  if (loading && !detail) {
    return (
      <aside className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="h-5 w-48 bg-slate-100 rounded animate-pulse" />
        <div className="h-4 w-64 bg-slate-100 rounded animate-pulse" />
        <div className="grid grid-cols-4 gap-2 pt-2">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="h-12 bg-slate-100 rounded-lg animate-pulse" />
          ))}
        </div>
        <div className="h-64 bg-slate-100 rounded-lg animate-pulse" />
      </aside>
    );
  }

  if (error && !detail) {
    return (
      <aside className="bg-white border border-slate-200 rounded-xl p-6 space-y-3">
        <p className="text-sm font-semibold text-red-700">Failed to load market feed</p>
        <p className="text-xs text-slate-600">{error}</p>
        <button
          type="button"
          onClick={onRefresh}
          className="px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
        >
          Retry
        </button>
      </aside>
    );
  }

  if (!detail) return null;

  const { market, orderbook, trades, candlesticks, live_stats, player_profile, player_history } = detail;
  const playerName = cleanPlayerName(market.yes_sub_title || market.title);
  const shortName = formatPlayerShortName(playerName);
  const maxBidTotal = Math.max(1, ...orderbook.yes_bids.map((l) => l.total));
  const maxAskTotal = Math.max(1, ...orderbook.yes_asks.map((l) => l.total));

  const canPredict = Boolean(selectedEvent && selectedEvent.markets.length >= 2);
  const matchingPrediction =
    prediction && selectedEvent && prediction.event_ticker === selectedEvent.event_ticker
      ? prediction
      : null;

  return (
    <aside className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="p-5 border-b border-slate-200 space-y-3.5">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs text-slate-500 font-mono truncate">{market.ticker}</p>
            <h2 className="mt-1 text-lg font-semibold text-slate-900 leading-snug">
              {playerName}
            </h2>
            <p className="mt-0.5 text-xs text-slate-500">
              {market.status === 'active' ? 'Open Trading' : market.status}
              <span className="mx-1.5" aria-hidden="true">
                ·
              </span>
              {shortName} Implied {formatProb(market.last_price ?? orderbook.best_yes_bid)}
            </p>
            {selectedBestBet && (
              <div className="mt-1.5 flex items-center gap-1.5 text-xs font-medium text-amber-800">
                <BellRing className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                <span className="truncate">
                  Best Bet #{selectedBestBet.rank}: {selectedBestBet.playerName} (+{selectedBestBet.edgeCents}¢ vs Ask {selectedBestBet.askPrice}¢)
                </span>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onRefresh}
            aria-label="Refresh contract"
            className="p-2 text-slate-500 hover:text-slate-900 hover:bg-slate-100 rounded-lg transition-colors shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="grid grid-cols-4 border border-slate-200 rounded-lg divide-x divide-slate-200 bg-slate-50/70">
          <div className="px-3 py-2">
            <div className="text-[11px] text-slate-500 truncate">{shortName} Bid</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-emerald-700">
              {formatCents(orderbook.best_yes_bid)}
            </div>
          </div>
          <div className="px-3 py-2">
            <div className="text-[11px] text-slate-500 truncate">{shortName} Ask</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-red-700">
              {formatCents(orderbook.best_yes_ask)}
            </div>
          </div>
          <div className="px-3 py-2">
            <div className="text-[11px] text-slate-500 truncate">{shortName} Last</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-900">
              {formatCents(market.last_price)}
            </div>
          </div>
          <div className="px-3 py-2">
            <div className="text-[11px] text-slate-500">Spread</div>
            <div className="mt-0.5 text-sm font-semibold font-mono tabular-nums text-slate-700">
              {orderbook.spread !== null ? formatCents(orderbook.spread) : '—'}
            </div>
          </div>
        </div>

        <div className="grid grid-cols-4 border border-slate-200 rounded-lg divide-x divide-slate-200 bg-white">
          <div className="px-2.5 py-2">
            <div className="text-[10px] text-slate-500">Book Pressure</div>
            <div className="mt-0.5 text-xs font-semibold font-mono tabular-nums text-slate-900">
              {live_stats?.book_imbalance_pct !== null && live_stats?.book_imbalance_pct !== undefined
                ? `${live_stats.book_imbalance_pct}% Yes`
                : '—'}
            </div>
          </div>
          <div className="px-2.5 py-2">
            <div className="text-[10px] text-slate-500">Taker Flow</div>
            <div className="mt-0.5 text-xs font-semibold font-mono tabular-nums text-slate-900">
              {live_stats?.taker_yes_pct !== null && live_stats?.taker_yes_pct !== undefined
                ? `${live_stats.taker_yes_pct}% Yes`
                : '—'}
            </div>
          </div>
          <div className="px-2.5 py-2">
            <div className="text-[10px] text-slate-500">Session Range</div>
            <div className="mt-0.5 text-xs font-semibold font-mono tabular-nums text-slate-900">
              {live_stats?.session_low !== null &&
              live_stats?.session_low !== undefined &&
              live_stats?.session_high !== null &&
              live_stats?.session_high !== undefined
                ? `${live_stats.session_low}–${live_stats.session_high}¢`
                : '—'}
            </div>
          </div>
          <div className="px-2.5 py-2">
            <div className="text-[10px] text-slate-500">24h Turnover</div>
            <div className="mt-0.5 text-xs font-semibold font-mono tabular-nums text-slate-900">
              {live_stats?.turnover_ratio !== null && live_stats?.turnover_ratio !== undefined
                ? `${live_stats.turnover_ratio}x`
                : '—'}
            </div>
          </div>
        </div>

        {(player_profile || player_history) &&
          (player_profile?.rank ||
            player_profile?.career_high_rank ||
            player_history?.elo_rating ||
            player_history?.matches ||
            player_profile?.season_wins !== null ||
            player_profile?.season_prize_usd ||
            player_profile?.age ||
            player_profile?.height_display ||
            player_profile?.weight_lbs ||
            player_profile?.hand ||
            player_profile?.country ||
            player_profile?.debut_year ||
            player_profile?.recent_espn_match) && (
            <div className="text-xs text-slate-600 flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5">
              <span className="font-medium text-slate-900">
                {player_profile?.name || player_history?.player || playerName}
              </span>
              {player_profile?.rank ? (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums text-emerald-700 font-medium">
                    {player_profile.tour || 'Tour'} #{player_profile.rank}
                    {player_profile.ranking_points
                      ? ` (${player_profile.ranking_points.toLocaleString('en-US')} pts)`
                      : ''}
                  </span>
                </>
              ) : player_profile?.career_high_rank ? (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums text-emerald-700 font-medium">
                    Peak #{player_profile.career_high_rank}
                  </span>
                </>
              ) : null}
              {player_profile?.rank &&
                player_profile.career_high_rank &&
                player_profile.career_high_rank < player_profile.rank && (
                  <>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono tabular-nums">
                      Peak #{player_profile.career_high_rank}
                    </span>
                  </>
                )}
              {player_history && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums text-slate-800">
                    Elo {Math.round(player_history.elo_rating)}
                  </span>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">
                    Kalshi {player_history.wins}W–{player_history.losses}L ({player_history.win_rate}%)
                  </span>
                </>
              )}
              {player_profile?.season_wins !== null &&
                player_profile?.season_wins !== undefined &&
                player_profile?.season_losses !== null &&
                player_profile?.season_losses !== undefined && (
                  <>
                    <span className="text-slate-300" aria-hidden="true">
                      ·
                    </span>
                    <span className="font-mono tabular-nums">
                      Season {player_profile.season_wins}W–{player_profile.season_losses}L
                      {player_profile.season_titles ? ` (${player_profile.season_titles} Titles)` : ''}
                    </span>
                  </>
                )}
              {player_profile?.season_prize_usd && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">
                    Prize {formatUsdShort(player_profile.season_prize_usd)}
                  </span>
                </>
              )}
              {player_profile?.country && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span>{player_profile.country}</span>
                </>
              )}
              {player_profile?.age && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">Age {player_profile.age}</span>
                </>
              )}
              {(player_profile?.height_display || player_profile?.height_inches) && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">
                    {player_profile.height_display || `${player_profile.height_inches}"`}
                  </span>
                </>
              )}
              {player_profile?.weight_lbs && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">{player_profile.weight_lbs} lbs</span>
                </>
              )}
              {player_profile?.hand && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span>{player_profile.hand}-hand</span>
                </>
              )}
              {player_profile?.debut_year && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <span className="font-mono tabular-nums">Pro {player_profile.debut_year}</span>
                </>
              )}
              {player_profile?.wiki_url && (
                <>
                  <span className="text-slate-300" aria-hidden="true">
                    ·
                  </span>
                  <a
                    href={player_profile.wiki_url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-emerald-700 hover:underline inline-flex items-center gap-0.5"
                  >
                    Wiki <ExternalLink className="w-2.5 h-2.5" />
                  </a>
                </>
              )}
              {player_profile?.recent_espn_match && (
                <div className="w-full text-[11px] text-slate-500 mt-0.5">
                  Recent Tour Result: {player_profile.recent_espn_match.tournament} vs{' '}
                  {player_profile.recent_espn_match.opponent}
                  {player_profile.recent_espn_match.score
                    ? ` (${player_profile.recent_espn_match.score})`
                    : ''}
                </div>
              )}
            </div>
          )}
      </div>

      <div className="px-4 pt-2 border-b border-slate-200 flex items-center gap-1 overflow-x-auto bg-slate-50/50">
        {(
          [
            { id: 'orderbook', label: 'Order Book' },
            { id: 'chart', label: 'Chart' },
            { id: 'trades', label: `Tape (${trades.length})` },
            { id: 'h2h', label: 'Head-to-Head' },
            { id: 'predict', label: 'Predict & Edge' },
            { id: 'rules', label: 'Rules' },
          ] as Array<{ id: InspectorTab; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => onTabChange(tab.id)}
            className={`px-2.5 py-2 text-xs font-medium border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
              activeTab === tab.id
                ? 'border-emerald-700 text-slate-900'
                : 'border-transparent text-slate-500 hover:text-slate-900'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="p-5">
        {activeTab === 'orderbook' && (
          <div className="space-y-5">
            <div className="flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
              <span>
                {shortName} Yes Depth: {formatExactContracts(orderbook.yes_depth_total)}
              </span>
              <span>No Depth: {formatExactContracts(orderbook.no_depth_total)}</span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                  <span>{shortName} Yes Bids</span>
                  <span className="font-mono">Price · Size</span>
                </div>
                <div className="divide-y divide-slate-100">
                  {orderbook.yes_bids.length === 0 ? (
                    <p className="py-4 text-xs text-slate-400 text-center">No resting Yes bids</p>
                  ) : (
                    orderbook.yes_bids.slice(0, 10).map((lvl) => (
                      <div
                        key={`yb-${lvl.price}`}
                        className="relative flex items-center justify-between py-1.5 px-1.5 text-xs font-mono tabular-nums"
                      >
                        <div
                          className="absolute inset-y-0 left-0 bg-emerald-50 pointer-events-none"
                          style={{ width: `${Math.min(100, (lvl.total / maxBidTotal) * 100)}%` }}
                        />
                        <span className="relative font-semibold text-emerald-700">
                          {formatCents(lvl.price)}
                        </span>
                        <span className="relative text-slate-700">
                          {formatExactContracts(lvl.size)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div>
                <div className="flex items-center justify-between pb-2 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                  <span>{shortName} Yes Asks</span>
                  <span className="font-mono">Price · Size</span>
                </div>
                <div className="divide-y divide-slate-100">
                  {orderbook.yes_asks.length === 0 ? (
                    <p className="py-4 text-xs text-slate-400 text-center">No resting Yes asks</p>
                  ) : (
                    orderbook.yes_asks.slice(0, 10).map((lvl) => (
                      <div
                        key={`ya-${lvl.price}`}
                        className="relative flex items-center justify-between py-1.5 px-1.5 text-xs font-mono tabular-nums"
                      >
                        <div
                          className="absolute inset-y-0 right-0 bg-red-50 pointer-events-none"
                          style={{ width: `${Math.min(100, (lvl.total / maxAskTotal) * 100)}%` }}
                        />
                        <span className="relative font-semibold text-red-700">
                          {formatCents(lvl.price)}
                        </span>
                        <span className="relative text-slate-700">
                          {formatExactContracts(lvl.size)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'chart' && (
          <PriceChart
            candles={candlesticks}
            interval={interval}
            onIntervalChange={onIntervalChange}
            playerName={playerName}
            loading={loading}
          />
        )}

        {activeTab === 'trades' && (
          <div>
            {trades.length === 0 ? (
              <p className="py-8 text-xs text-slate-500 text-center">
                No recent executions recorded on this contract.
              </p>
            ) : (
              <div className="max-h-[340px] overflow-y-auto divide-y divide-slate-100">
                <div className="grid grid-cols-[64px_minmax(0,1fr)_44px_60px_68px] gap-2 pb-2 text-[11px] font-medium text-slate-500">
                  <span>Time</span>
                  <span>Player</span>
                  <span>Side</span>
                  <span className="text-right">Price</span>
                  <span className="text-right">Size</span>
                </div>
                {trades.map((tr) => (
                  <div
                    key={tr.trade_id}
                    className="grid grid-cols-[64px_minmax(0,1fr)_44px_60px_68px] gap-2 py-2 text-xs items-center"
                  >
                    <span className="font-mono tabular-nums text-slate-500">
                      {formatClockTime(tr.created_time)}
                    </span>
                    <span className="font-medium text-slate-900 truncate">{shortName}</span>
                    <span
                      className={`font-mono font-semibold ${
                        tr.taker_side === 'yes' ? 'text-emerald-700' : 'text-red-700'
                      }`}
                    >
                      {tr.taker_side === 'yes' ? 'YES' : 'NO'}
                    </span>
                    <span className="text-right font-mono tabular-nums text-slate-900 font-medium">
                      {formatCents(tr.yes_price)}
                    </span>
                    <span className="text-right font-mono tabular-nums text-slate-700">
                      {formatExactContracts(tr.count)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {activeTab === 'h2h' && (
          <div className="space-y-4">
            {!canPredict ? (
              <div className="py-6 text-center space-y-2">
                <p className="text-xs font-medium text-slate-900">
                  Head-to-Head comparison requires a 2-player match
                </p>
                <p className="text-xs text-slate-500">
                  Select any live head-to-head match on the left to compare recent win/loss records
                  and previous encounters.
                </p>
              </div>
            ) : predictionLoading && !matchingPrediction ? (
              <div className="space-y-3 py-4">
                <div className="h-16 bg-slate-100 rounded-lg animate-pulse" />
                <div className="h-44 bg-slate-100 rounded-lg animate-pulse" />
                <div className="h-32 bg-slate-100 rounded-lg animate-pulse" />
              </div>
            ) : predictionError && !matchingPrediction ? (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
                {predictionError}
              </div>
            ) : !matchingPrediction ? (
              <div className="border border-slate-200 rounded-lg p-4 bg-slate-50/70 text-xs text-slate-600">
                Fetching Head-to-Head statistics, recent match records, and previous encounters...
              </div>
            ) : (
              (() => {
                const pA = matchingPrediction.player_a;
                const pB = matchingPrediction.player_b;
                const h2h = matchingPrediction.h2h;
                const recentA = h2h?.player_a_recent_matches || [];
                const recentB = h2h?.player_b_recent_matches || [];
                const encounters = h2h?.previous_encounters || [];

                const summarizeRecent = (items: PlayerRecentMatchItem[]) => {
                  const wins = items.filter((m) => m.won === true).length;
                  const losses = items.filter((m) => m.won === false).length;
                  if (wins + losses === 0) return '—';
                  const seq = items
                    .filter((m) => m.won !== null)
                    .slice(0, 5)
                    .map((m) => (m.won ? 'W' : 'L'))
                    .join('');
                  return `${wins}W–${losses}L${seq ? ` (${seq})` : ''}`;
                };

                const statsRows = [
                  {
                    label: 'H2H Series Wins',
                    a: `${h2h?.player_a_wins ?? 0}`,
                    b: `${h2h?.player_b_wins ?? 0}`,
                  },
                  {
                    label: 'Recent Match W–L',
                    a: summarizeRecent(recentA),
                    b: summarizeRecent(recentB),
                  },
                  {
                    label: 'Kalshi Settled W–L',
                    a: pA.historical_record
                      ? `${pA.historical_record.wins}W–${pA.historical_record.losses}L (${pA.historical_record.win_rate}%)`
                      : '0W–0L',
                    b: pB.historical_record
                      ? `${pB.historical_record.wins}W–${pB.historical_record.losses}L (${pB.historical_record.win_rate}%)`
                      : '0W–0L',
                  },
                  {
                    label: 'Kalshi Elo Rating',
                    a: pA.historical_record ? `${Math.round(pA.historical_record.elo_rating)}` : '—',
                    b: pB.historical_record ? `${Math.round(pB.historical_record.elo_rating)}` : '—',
                  },
                  {
                    label: 'ESPN Rank / Peak',
                    a: pA.bio?.rank
                      ? `#${pA.bio.rank}${pA.bio.career_high_rank ? ` (Pk #${pA.bio.career_high_rank})` : ''}`
                      : pA.bio?.career_high_rank
                        ? `Peak #${pA.bio.career_high_rank}`
                        : '—',
                    b: pB.bio?.rank
                      ? `#${pB.bio.rank}${pB.bio.career_high_rank ? ` (Pk #${pB.bio.career_high_rank})` : ''}`
                      : pB.bio?.career_high_rank
                        ? `Peak #${pB.bio.career_high_rank}`
                        : '—',
                  },
                  {
                    label: 'Season W–L & Titles',
                    a:
                      pA.bio?.season_wins !== null && pA.bio?.season_wins !== undefined
                        ? `${pA.bio.season_wins}W–${pA.bio.season_losses ?? 0}L${pA.bio.season_titles ? ` · ${pA.bio.season_titles}T` : ''}`
                        : '—',
                    b:
                      pB.bio?.season_wins !== null && pB.bio?.season_wins !== undefined
                        ? `${pB.bio.season_wins}W–${pB.bio.season_losses ?? 0}L${pB.bio.season_titles ? ` · ${pB.bio.season_titles}T` : ''}`
                        : '—',
                  },
                  {
                    label: 'Season Prize $',
                    a: formatUsdShort(pA.bio?.season_prize_usd),
                    b: formatUsdShort(pB.bio?.season_prize_usd),
                  },
                  {
                    label: 'Age / Ht / Wt / Hand',
                    a: `${pA.bio?.age ?? '—'} / ${pA.bio?.height_display || (pA.bio?.height_inches ? `${pA.bio.height_inches}"` : '—')} / ${pA.bio?.weight_lbs ? `${pA.bio.weight_lbs}lb` : '—'} / ${pA.bio?.hand ?? '—'}`,
                    b: `${pB.bio?.age ?? '—'} / ${pB.bio?.height_display || (pB.bio?.height_inches ? `${pB.bio.height_inches}"` : '—')} / ${pB.bio?.weight_lbs ? `${pB.bio.weight_lbs}lb` : '—'} / ${pB.bio?.hand ?? '—'}`,
                  },
                ];

                return (
                  <>
                    <div className="border border-slate-200 rounded-lg p-3.5 bg-slate-50/70 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900 truncate">
                          {pA.name}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {pA.bio?.country || pA.bio?.tour || 'Player A'}
                        </div>
                      </div>
                      <div className="text-center shrink-0 px-2">
                        <div className="text-base font-bold font-mono tabular-nums text-slate-900">
                          {h2h?.player_a_wins ?? 0} – {h2h?.player_b_wins ?? 0}
                        </div>
                        <div className="text-[10px] text-slate-500 uppercase tracking-wide">
                          Head-to-Head
                        </div>
                      </div>
                      <div className="min-w-0 text-right">
                        <div className="text-xs font-semibold text-slate-900 truncate">
                          {pB.name}
                        </div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {pB.bio?.country || pB.bio?.tour || 'Player B'}
                        </div>
                      </div>
                    </div>

                    <div className="border border-slate-200 rounded-lg overflow-hidden">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                          <tr>
                            <th className="py-2 px-3 truncate">{pA.name.split(' ').slice(-1)[0]}</th>
                            <th className="py-2 px-2 text-center text-slate-400">H2H Stat</th>
                            <th className="py-2 px-3 text-right truncate">
                              {pB.name.split(' ').slice(-1)[0]}
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100 font-mono tabular-nums text-[11px]">
                          {statsRows.map((row) => (
                            <tr key={row.label}>
                              <td className="py-2 px-3 text-slate-800">{row.a}</td>
                              <td className="py-2 px-2 text-center font-sans text-slate-500">
                                {row.label}
                              </td>
                              <td className="py-2 px-3 text-right text-slate-800">{row.b}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    <div className="border border-slate-200 rounded-lg overflow-hidden">
                      <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px] font-medium text-slate-600">
                        <span>Previous Encounters ({encounters.length})</span>
                        <span className="font-mono text-slate-400">Kalshi + ESPN</span>
                      </div>
                      {encounters.length === 0 ? (
                        <p className="p-3.5 text-xs text-slate-500 text-center">
                          No previous ATP/WTA or Kalshi head-to-head encounters recorded between{' '}
                          {pA.name} and {pB.name}.
                        </p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-left border-collapse text-xs">
                            <thead className="border-b border-slate-100 text-[10px] font-medium text-slate-400">
                              <tr>
                                <th className="py-1.5 px-3">Date</th>
                                <th className="py-1.5 px-2">Tournament</th>
                                <th className="py-1.5 px-2">Winner</th>
                                <th className="py-1.5 px-3 text-right">Score / Odds</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100 text-[11px]">
                              {encounters.map((enc, idx) => (
                                <tr key={`${enc.event_ticker || enc.date || idx}`}>
                                  <td className="py-2 px-3 font-mono tabular-nums text-slate-500 whitespace-nowrap">
                                    {enc.date ? formatShortDateTime(enc.date) : '—'}
                                  </td>
                                  <td className="py-2 px-2 text-slate-700">
                                    <div className="truncate max-w-[130px]">{enc.tournament}</div>
                                    {enc.round && (
                                      <div className="text-[10px] text-slate-400 truncate max-w-[130px]">
                                        {enc.round}
                                      </div>
                                    )}
                                  </td>
                                  <td className="py-2 px-2 font-medium text-emerald-700 whitespace-nowrap">
                                    {enc.winner}
                                    {enc.is_walkover && (
                                      <span className="ml-1 text-[10px] text-amber-700">· WO</span>
                                    )}
                                  </td>
                                  <td className="py-2 px-3 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                                    {enc.score
                                      ? enc.score
                                      : enc.winner_pre_match_prob !== null &&
                                          enc.winner_pre_match_prob !== undefined
                                        ? `Pre ${enc.winner_pre_match_prob}¢`
                                        : enc.source}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>

                    {[
                      { player: pA, matches: recentA },
                      { player: pB, matches: recentB },
                    ].map(({ player, matches }) => (
                      <div
                        key={player.ticker}
                        className="border border-slate-200 rounded-lg overflow-hidden"
                      >
                        <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px]">
                          <span className="font-medium text-slate-800 truncate">
                            {player.name} — Recent Matches
                          </span>
                          <span className="font-mono tabular-nums text-slate-500 shrink-0 ml-2">
                            {summarizeRecent(matches)}
                          </span>
                        </div>
                        {matches.length === 0 ? (
                          <p className="p-3 text-[11px] text-slate-500 text-center">
                            No recent settled Kalshi or ESPN tour matches recorded.
                          </p>
                        ) : (
                          <div className="overflow-x-auto max-h-[220px] overflow-y-auto">
                            <table className="w-full text-left border-collapse text-[11px]">
                              <thead className="sticky top-0 bg-white border-b border-slate-100 text-[10px] font-medium text-slate-400">
                                <tr>
                                  <th className="py-1.5 px-3">Res</th>
                                  <th className="py-1.5 px-2">Opponent</th>
                                  <th className="py-1.5 px-2">Event</th>
                                  <th className="py-1.5 px-3 text-right">Score / Date</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100">
                                {matches.map((m, idx) => (
                                  <tr key={`${player.ticker}-${m.event_ticker || m.date || idx}`}>
                                    <td className="py-1.5 px-3 font-mono font-semibold whitespace-nowrap">
                                      {m.won === true ? (
                                        <span className="text-emerald-700">W</span>
                                      ) : m.won === false ? (
                                        <span className="text-red-700">L</span>
                                      ) : (
                                        <span className="text-amber-700">WO</span>
                                      )}
                                    </td>
                                    <td className="py-1.5 px-2 font-medium text-slate-900 truncate max-w-[115px]">
                                      {m.opponent}
                                    </td>
                                    <td className="py-1.5 px-2 text-slate-600 truncate max-w-[110px]">
                                      {m.tournament}
                                    </td>
                                    <td className="py-1.5 px-3 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                                      {m.score
                                        ? m.score
                                        : m.pre_match_prob !== null && m.pre_match_prob !== undefined
                                          ? `${m.pre_match_prob}¢`
                                          : formatShortDateTime(m.date)}
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    ))}
                  </>
                );
              })()
            )}
          </div>
        )}

        {activeTab === 'predict' && (
          <div className="space-y-4">
            {!canPredict ? (
              <div className="py-6 text-center space-y-2">
                <p className="text-xs font-medium text-slate-900">
                  Match predictor requires a 2-player head-to-head event
                </p>
                <p className="text-xs text-slate-500">
                  Select any live match from the Live Matches tab to run multi-angle tennis
                  modeling and live internet research.
                </p>
              </div>
            ) : (
              <>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-slate-900 truncate">
                      {selectedEvent?.title}
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Multi-angle tennis model (rankings, form, variance, flow + web intel)
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={predictionLoading}
                    onClick={() => selectedEvent && onRunPrediction(selectedEvent, true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    <Sparkles className={`w-3.5 h-3.5 ${predictionLoading ? 'animate-spin' : ''}`} />
                    <span>
                      {predictionLoading ? 'Analyzing...' : 'Enrich w/ Web Search'}
                    </span>
                  </button>
                </div>

                {predictionLoading && !matchingPrediction && (
                  <div className="space-y-3 py-4">
                    <div className="h-24 bg-slate-100 rounded-lg animate-pulse" />
                    <div className="h-20 bg-slate-100 rounded-lg animate-pulse" />
                    <div className="h-28 bg-slate-100 rounded-lg animate-pulse" />
                  </div>
                )}

                {predictionError && (
                  <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-xs text-red-800">
                    {predictionError}
                  </div>
                )}

                {!predictionLoading && !matchingPrediction && !predictionError && (
                  <div className="border border-slate-200 rounded-lg p-4 bg-slate-50/70 text-xs text-slate-600 space-y-2">
                    <p className="font-medium text-slate-900">Syncing multi-angle forecast</p>
                    <p>
                      Predictions are evaluated automatically from learned feature weights, ATP/WTA
                      rankings, settled Kalshi history, tour variance, and live order flow.
                    </p>
                  </div>
                )}

                {matchingPrediction && (
                  <div className="space-y-4">
                    {/* Live Surge Alert Banner */}
                    {matchingPrediction.surge_alert?.is_surging && (
                      <div className="border border-emerald-300 bg-emerald-50/90 rounded-lg p-3.5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <TrendingUp className="w-4 h-4 text-emerald-700 shrink-0" />
                            <span className="text-xs font-bold text-emerald-950 truncate">
                              {matchingPrediction.surge_alert.urgency} Percentage Surge:{' '}
                              {cleanPlayerName(matchingPrediction.surge_alert.player_name)}
                            </span>
                          </div>
                          <span className="font-mono tabular-nums text-xs font-bold text-emerald-800 whitespace-nowrap shrink-0">
                            {matchingPrediction.surge_alert.current_kalshi_prob}¢ →{' '}
                            {matchingPrediction.surge_alert.projected_target_prob}% (+
                            {matchingPrediction.surge_alert.expected_gain_cents}¢)
                          </span>
                        </div>
                        <p className="text-[11px] text-emerald-900 leading-snug">
                          {matchingPrediction.surge_alert.trigger_reason}
                        </p>
                      </div>
                    )}

                    {/* Actionable Bet & Exit Strategy Card */}
                    {matchingPrediction.suggested_odds && (
                      <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <Target className="w-4 h-4 text-emerald-700 shrink-0" />
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs font-semibold text-slate-900 truncate">
                                  Suggested Bet: {cleanPlayerName(matchingPrediction.suggested_odds.favored_player)}
                                </span>
                                <span
                                  className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-xs border ${
                                    matchingPrediction.suggested_odds.suggested_action === 'Strong Buy' ||
                                    matchingPrediction.suggested_odds.suggested_action === 'Value Buy'
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                      : matchingPrediction.suggested_odds.suggested_action === 'Avoid'
                                        ? 'bg-red-50 text-red-800 border-red-300'
                                        : 'bg-slate-100 text-slate-700 border-slate-300'
                                  }`}
                                >
                                  {matchingPrediction.suggested_odds.suggested_action}
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-500">
                                {matchingPrediction.in_play_progression || 'Pre-Match Prior'} · Fair{' '}
                                {matchingPrediction.suggested_odds.fair_prob}% ({matchingPrediction.suggested_odds.decimal_odds}x /{' '}
                                {matchingPrediction.suggested_odds.moneyline})
                              </p>
                            </div>
                          </div>
                          <div className="text-right font-mono tabular-nums text-xs shrink-0">
                            <span className="text-[10px] text-slate-400 block font-sans">EXPECTED ROI</span>
                            <span
                              className={`font-bold ${
                                matchingPrediction.suggested_odds.expected_roi_pct > 0
                                  ? 'text-emerald-700'
                                  : 'text-slate-600'
                              }`}
                            >
                              {matchingPrediction.suggested_odds.expected_roi_pct > 0
                                ? `+${matchingPrediction.suggested_odds.expected_roi_pct}%`
                                : `${matchingPrediction.suggested_odds.expected_roi_pct}%`}
                            </span>
                          </div>
                        </div>

                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono tabular-nums text-[11px]">
                          <div className="p-2 bg-slate-50 rounded border border-slate-100">
                            <span className="text-[10px] text-slate-400 block font-sans">LIMIT BID / ASK</span>
                            <span className="font-semibold text-slate-900">
                              {matchingPrediction.suggested_odds.suggested_bid_cents}¢ /{' '}
                              {matchingPrediction.suggested_odds.market_ask_cents}¢
                            </span>
                          </div>
                          <div className="p-2 bg-emerald-50/70 rounded border border-emerald-200/70">
                            <span className="text-[10px] text-emerald-700 block font-sans">TAKE-PROFIT EXIT</span>
                            <span className="font-bold text-emerald-800">
                              {matchingPrediction.suggested_odds.exit_target_cents}¢
                            </span>
                          </div>
                          <div className="p-2 bg-red-50/60 rounded border border-red-200/70">
                            <span className="text-[10px] text-red-700 block font-sans">STOP-LOSS EXIT</span>
                            <span className="font-bold text-red-800">
                              {matchingPrediction.suggested_odds.stop_loss_cents}¢
                            </span>
                          </div>
                          <div className="p-2 bg-slate-50 rounded border border-slate-100">
                            <span className="text-[10px] text-slate-400 block font-sans">BANKROLL SIZING</span>
                            <span className="font-semibold text-slate-900 text-[10px]">
                              {matchingPrediction.suggested_odds.sizing_recommendation}
                            </span>
                          </div>
                        </div>

                        {matchingPrediction.suggested_odds.exit_rationale && (
                          <div className="p-2.5 bg-slate-50 rounded border border-slate-100 text-[11px] text-slate-700 leading-snug">
                            {matchingPrediction.suggested_odds.exit_rationale}
                          </div>
                        )}
                      </div>
                    )}

                    {/* Prediction Confidence Meter */}
                    {matchingPrediction.confidence_meter && (
                      <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Gauge className="w-4 h-4 text-slate-700 shrink-0" />
                            <div>
                              <div className="flex items-center gap-2">
                                <span className="text-xs font-semibold text-slate-900">
                                  Prediction Confidence Meter
                                </span>
                                <span
                                  className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider rounded-xs border ${
                                    matchingPrediction.confidence_meter.rating === 'High'
                                      ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                      : matchingPrediction.confidence_meter.rating === 'Medium'
                                        ? 'bg-amber-50 text-amber-800 border-amber-300'
                                        : 'bg-slate-100 text-slate-700 border-slate-300'
                                  }`}
                                >
                                  {matchingPrediction.confidence_meter.rating} Confidence
                                </span>
                              </div>
                              <p className="text-[11px] text-slate-500">
                                Statistical significance vs. Kalshi market odds (Score: {matchingPrediction.confidence_meter.score}/100)
                              </p>
                            </div>
                          </div>
                          <div className="text-right font-mono tabular-nums text-xs">
                            <span className="text-slate-400 text-[10px] block font-sans">MARKET DIVERGENCE</span>
                            <span className="font-semibold text-slate-900">
                              {matchingPrediction.confidence_meter.market_variance_cents}¢ gap
                            </span>
                          </div>
                        </div>

                        {/* 3-segment visual meter bar */}
                        <div className="space-y-1 pt-1">
                          <div className="relative h-4 w-full bg-slate-100 rounded-sm overflow-hidden flex border border-slate-200/80">
                            {/* Low: 0-39% */}
                            <div className="w-[40%] h-full bg-slate-200/90 border-r border-white/80 relative flex items-center justify-center">
                              <span className="text-[9px] font-medium text-slate-600 uppercase tracking-tight">Low (0–39)</span>
                            </div>
                            {/* Medium: 40-67% */}
                            <div className="w-[28%] h-full bg-amber-200/90 border-r border-white/80 relative flex items-center justify-center">
                              <span className="text-[9px] font-medium text-amber-900 uppercase tracking-tight">Medium (40–67)</span>
                            </div>
                            {/* High: 68-100% */}
                            <div className="w-[32%] h-full bg-emerald-200 relative flex items-center justify-center">
                              <span className="text-[9px] font-medium text-emerald-900 uppercase tracking-tight">High (68–100)</span>
                            </div>

                            {/* Pointer marker pin */}
                            <div
                              className="absolute top-0 bottom-0 w-2 bg-slate-950 shadow-md transform -translate-x-1/2 transition-all duration-300 z-10 rounded-xs"
                              style={{ left: `${Math.max(2, Math.min(98, matchingPrediction.confidence_meter.score))}%` }}
                              title={`Confidence Score: ${matchingPrediction.confidence_meter.score}/100`}
                            />
                          </div>

                          {/* Statistical significance metrics */}
                          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1 font-mono tabular-nums text-[11px]">
                            <div className="p-2 bg-slate-50 rounded border border-slate-100">
                              <span className="text-[10px] text-slate-400 block font-sans">Z-SCORE (SE)</span>
                              <span className="font-semibold text-slate-900">{matchingPrediction.confidence_meter.z_score} σ</span>
                            </div>
                            <div className="p-2 bg-slate-50 rounded border border-slate-100">
                              <span className="text-[10px] text-slate-400 block font-sans">P-VALUE (SIG)</span>
                              <span className="font-semibold text-slate-900">p ≈ {matchingPrediction.confidence_meter.p_value_approx}</span>
                            </div>
                            <div className="p-2 bg-slate-50 rounded border border-slate-100">
                              <span className="text-[10px] text-slate-400 block font-sans">CALIBRATED N</span>
                              <span className="font-semibold text-slate-900">{matchingPrediction.confidence_meter.sample_size_learned} matches</span>
                            </div>
                            <div className="p-2 bg-slate-50 rounded border border-slate-100">
                              <span className="text-[10px] text-slate-400 block font-sans">SIGNAL CONSENSUS</span>
                              <span className="font-semibold text-slate-900">
                                {matchingPrediction.confidence_meter.signal_agreement_count}/{matchingPrediction.confidence_meter.total_signals_tested} agree
                              </span>
                            </div>
                          </div>
                        </div>

                        {/* Verdict summary */}
                        <div className="p-2.5 bg-slate-50 rounded border border-slate-100 text-xs text-slate-700 leading-relaxed">
                          {matchingPrediction.confidence_meter.verdict_summary}
                        </div>

                        {/* Expandable statistical drivers */}
                        {matchingPrediction.confidence_meter.drivers && matchingPrediction.confidence_meter.drivers.length > 0 && (
                          <div className="pt-0.5">
                            <button
                              type="button"
                              onClick={() => setShowConfidenceDrivers((prev) => !prev)}
                              className="flex items-center justify-between w-full text-[11px] font-semibold text-slate-600 hover:text-slate-900 py-1 transition-colors cursor-pointer"
                            >
                              <span>Statistical Significance Drivers ({matchingPrediction.confidence_meter.drivers.length} factors)</span>
                              <span className="text-slate-400 flex items-center gap-1">
                                {showConfidenceDrivers ? (
                                  <>
                                    <span>Hide</span>
                                    <ChevronUp className="w-3.5 h-3.5" />
                                  </>
                                ) : (
                                  <>
                                    <span>Breakdown</span>
                                    <ChevronDown className="w-3.5 h-3.5" />
                                  </>
                                )}
                              </span>
                            </button>
                            {showConfidenceDrivers && (
                              <div className="mt-2 space-y-1.5 pt-1 border-t border-slate-100">
                                {matchingPrediction.confidence_meter.drivers.map((drv) => (
                                  <div
                                    key={drv.label}
                                    className="flex items-start justify-between gap-2 p-2 rounded bg-slate-50 text-xs"
                                  >
                                    <div className="min-w-0">
                                      <div className="font-medium text-slate-900 text-[11px]">{drv.label}</div>
                                      <div className="text-[11px] text-slate-600 leading-snug">{drv.detail}</div>
                                    </div>
                                    <span
                                      className={`text-[10px] font-mono px-1.5 py-0.5 rounded-xs shrink-0 ${
                                        drv.impact === 'positive'
                                          ? 'bg-emerald-100 text-emerald-800'
                                          : drv.impact === 'negative'
                                            ? 'bg-red-100 text-red-800'
                                            : 'bg-slate-200 text-slate-700'
                                      }`}
                                    >
                                      {drv.impact === 'positive' ? '+Advantage' : drv.impact === 'negative' ? '-Vol Risk' : 'Neutral'}
                                    </span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    <div className="border border-slate-200 rounded-lg overflow-hidden">
                      <div className="grid grid-cols-[minmax(0,1.25fr)_58px_66px_58px_54px] gap-1.5 px-3 py-2 bg-slate-50 border-b border-slate-200 text-[11px] font-medium text-slate-500">
                        <span>Player</span>
                        <span className="text-right">Kalshi</span>
                        <span className="text-right">Angle</span>
                        <span className="text-right">Web AI</span>
                        <span className="text-right">Edge</span>
                      </div>
                      {[matchingPrediction.player_a, matchingPrediction.player_b].map((pl) => {
                        const edge = pl.edge_cents;
                        return (
                          <div
                            key={pl.ticker}
                            className="grid grid-cols-[minmax(0,1.25fr)_58px_66px_58px_54px] gap-1.5 px-3 py-2.5 border-b last:border-b-0 border-slate-100 items-center text-xs"
                          >
                            <div className="min-w-0">
                              <div className="font-medium text-slate-900 truncate">{pl.name}</div>
                              <div className="text-[11px] font-mono text-slate-400 truncate">
                                {pl.bio?.rank
                                  ? `#${pl.bio.rank} · `
                                  : pl.bio?.career_high_rank
                                    ? `Peak #${pl.bio.career_high_rank} · `
                                    : ''}
                                {pl.historical_record
                                  ? `Elo ${Math.round(pl.historical_record.elo_rating)} · ${pl.historical_record.wins}W–${pl.historical_record.losses}L Kalshi`
                                  : 'No Kalshi history'}
                                {pl.bio?.season_wins !== null &&
                                pl.bio?.season_wins !== undefined &&
                                pl.bio?.season_losses !== null &&
                                pl.bio?.season_losses !== undefined
                                  ? ` · Season ${pl.bio.season_wins}–${pl.bio.season_losses}`
                                  : ''}
                                {pl.bio?.season_prize_usd
                                  ? ` · ${formatUsdShort(pl.bio.season_prize_usd)}`
                                  : ''}
                              </div>
                            </div>
                            <div className="text-right font-mono tabular-nums text-slate-700">
                              {pl.kalshi_implied_prob}%
                            </div>
                            <div className="text-right font-mono tabular-nums font-medium text-slate-900">
                              {pl.independent_model_prob}%
                            </div>
                            <div className="text-right font-mono tabular-nums font-semibold text-slate-900">
                              {pl.ai_predicted_prob !== null ? `${pl.ai_predicted_prob}%` : '—'}
                            </div>
                            <div className="text-right font-mono tabular-nums font-semibold">
                              {edge > 0 ? (
                                <span className="text-emerald-700">+{edge}¢</span>
                              ) : edge < 0 ? (
                                <span className="text-red-700">{edge}¢</span>
                              ) : (
                                <span className="text-slate-500">0¢</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    {(() => {
                      const pA = matchingPrediction.player_a;
                      const pB = matchingPrediction.player_b;
                      const bestPlayer = pA.edge_cents >= pB.edge_cents ? pA : pB;
                      const hasWebAi = pA.ai_predicted_prob !== null && pB.ai_predicted_prob !== null;

                      const trend = matchingPrediction.win_prob_trend_1h || [];
                      const width = 560;
                      const height = 156;
                      const padL = 36;
                      const padR = 14;
                      const padT = 12;
                      const padB = 24;
                      const innerW = width - padL - padR;
                      const innerH = height - padT - padB;

                      const allVals = trend.flatMap((pt) => [pt.model_prob_a, pt.kalshi_prob_a]);
                      const rawMin = allVals.length > 0 ? Math.min(...allVals) : 20;
                      const rawMax = allVals.length > 0 ? Math.max(...allVals) : 80;
                      const minP = Math.max(0, Math.floor((rawMin - 6) / 5) * 5);
                      const maxP = Math.min(100, Math.ceil((rawMax + 6) / 5) * 5);
                      const spanP = Math.max(10, maxP - minP);

                      const mappedPts = trend.map((pt, idx) => {
                        const x =
                          trend.length <= 1
                            ? padL + innerW / 2
                            : padL + (idx / (trend.length - 1)) * innerW;
                        const yModel = padT + ((maxP - pt.model_prob_a) / spanP) * innerH;
                        const yKalshi = padT + ((maxP - pt.kalshi_prob_a) / spanP) * innerH;
                        return { ...pt, x, yModel, yKalshi };
                      });

                      const modelPath = mappedPts
                        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.yModel.toFixed(1)}`)
                        .join(' ');
                      const kalshiPath = mappedPts
                        .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.yKalshi.toFixed(1)}`)
                        .join(' ');
                      const modelArea =
                        mappedPts.length > 1
                          ? `${modelPath} L ${mappedPts[mappedPts.length - 1].x.toFixed(1)} ${(padT + innerH).toFixed(1)} L ${mappedPts[0].x.toFixed(1)} ${(padT + innerH).toFixed(1)} Z`
                          : '';

                      const activeIdx =
                        trendHoverIdx !== null && mappedPts[trendHoverIdx]
                          ? trendHoverIdx
                          : mappedPts.length - 1;
                      const activePt = mappedPts[activeIdx] || null;
                      const delta1h =
                        trend.length >= 2
                          ? Math.round((trend[trend.length - 1].model_prob_a - trend[0].model_prob_a) * 10) / 10
                          : null;
                      const yTicks = [maxP, Math.round((maxP + minP) / 2), minP];
                      const fiftyY =
                        50 >= minP && 50 <= maxP
                          ? padT + ((maxP - 50) / spanP) * innerH
                          : null;

                      return (
                        <div className="space-y-4">
                          {/* Model / AI vs Kalshi Implied Comparison Bar Chart */}
                          <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-3">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <p className="text-xs font-semibold text-slate-900">
                                  Model / AI vs. Kalshi Implied Probability
                                </p>
                                <p className="text-[11px] text-slate-500">
                                  Gap highlights potential value betting opportunities vs. market odds
                                </p>
                              </div>
                              <div className="text-right font-mono tabular-nums text-[11px]">
                                {bestPlayer.edge_cents >= 2 ? (
                                  <span className="font-semibold text-emerald-700">
                                    Best Value: {bestPlayer.name} +{bestPlayer.edge_cents}¢
                                  </span>
                                ) : (
                                  <span className="text-slate-500">Markets Tightly Aligned</span>
                                )}
                              </div>
                            </div>

                            <div className="space-y-3 pt-1">
                              {[pA, pB].map((pl) => {
                                const fairWidth = Math.max(2, Math.min(100, pl.blended_fair_prob));
                                const kalshiWidth = Math.max(2, Math.min(100, pl.kalshi_implied_prob));
                                const isValue = pl.edge_cents >= 2;
                                return (
                                  <div key={`bar-${pl.ticker}`} className="space-y-1.5">
                                    <div className="flex items-center justify-between gap-2 text-xs">
                                      <span className="font-semibold text-slate-900 truncate">
                                        {pl.name}
                                      </span>
                                      <span
                                        className={`font-mono tabular-nums text-[11px] font-semibold whitespace-nowrap ${
                                          isValue
                                            ? 'text-emerald-700'
                                            : pl.edge_cents < 0
                                              ? 'text-red-700'
                                              : 'text-slate-500'
                                        }`}
                                      >
                                        {pl.edge_cents > 0
                                          ? `+${pl.edge_cents}¢ Value`
                                          : pl.edge_cents < 0
                                            ? `${pl.edge_cents}¢ Below`
                                            : '0¢ Aligned'}
                                      </span>
                                    </div>

                                    <div className="space-y-1">
                                      <div className="grid grid-cols-[88px_1fr_44px] items-center gap-2 text-[11px]">
                                        <span className="text-slate-600 truncate">
                                          {hasWebAi ? 'Web AI + Model' : 'Learned Model'}
                                        </span>
                                        <div className="relative h-3 bg-slate-100 rounded-xs overflow-hidden">
                                          <div
                                            aria-hidden="true"
                                            className="absolute inset-y-0 left-1/2 w-px bg-slate-300/80 z-10"
                                          />
                                          <div
                                            className="h-full bg-emerald-700 transition-all duration-300"
                                            style={{ width: `${fairWidth}%` }}
                                          />
                                        </div>
                                        <span className="text-right font-mono tabular-nums font-semibold text-emerald-700">
                                          {pl.blended_fair_prob}%
                                        </span>
                                      </div>

                                      <div className="grid grid-cols-[88px_1fr_44px] items-center gap-2 text-[11px]">
                                        <span className="text-slate-500 truncate">Kalshi Implied</span>
                                        <div className="relative h-3 bg-slate-100 rounded-xs overflow-hidden">
                                          <div
                                            aria-hidden="true"
                                            className="absolute inset-y-0 left-1/2 w-px bg-slate-300/80 z-10"
                                          />
                                          <div
                                            className="h-full bg-slate-400 transition-all duration-300"
                                            style={{ width: `${kalshiWidth}%` }}
                                          />
                                        </div>
                                        <span className="text-right font-mono tabular-nums text-slate-600">
                                          {pl.kalshi_implied_prob}%
                                        </span>
                                      </div>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>

                            <div className="flex items-center justify-between pt-1 border-t border-slate-100 text-[10px] font-mono text-slate-400">
                              <div className="flex items-center gap-3">
                                <span className="inline-flex items-center gap-1.5 text-slate-600">
                                  <span className="inline-block w-2.5 h-2.5 bg-emerald-700 rounded-xs" />
                                  {hasWebAi ? 'Web AI + Model Fair' : 'Model Fair'}
                                </span>
                                <span className="inline-flex items-center gap-1.5 text-slate-500">
                                  <span className="inline-block w-2.5 h-2.5 bg-slate-400 rounded-xs" />
                                  Kalshi Implied
                                </span>
                              </div>
                              <span>50% dashed parity center</span>
                            </div>
                          </div>

                          {/* Historical Win Probability Trend (Last 1h) */}
                          <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-xs font-semibold text-slate-900 truncate">
                                  {pA.name} Win Prob — Last 1h
                                </p>
                                <p className="text-[11px] font-mono tabular-nums text-slate-500">
                                  {activePt ? (
                                    <>
                                      <span>{activePt.label}</span>
                                      <span className="mx-1.5 text-slate-300">·</span>
                                      <span className="text-emerald-700 font-semibold">
                                        Model {activePt.model_prob_a}%
                                      </span>
                                      <span className="mx-1.5 text-slate-300">·</span>
                                      <span>Kalshi {activePt.kalshi_prob_a}%</span>
                                      <span className="mx-1.5 text-slate-300">·</span>
                                      <span
                                        className={
                                          activePt.edge_a >= 0 ? 'text-emerald-700' : 'text-red-700'
                                        }
                                      >
                                        {activePt.edge_a > 0 ? `+${activePt.edge_a}¢` : `${activePt.edge_a}¢`}
                                      </span>
                                    </>
                                  ) : (
                                    <span>Waiting for live ticks</span>
                                  )}
                                </p>
                              </div>

                              <div className="flex items-center gap-3 text-[10px] font-mono tabular-nums text-slate-500 shrink-0">
                                {delta1h !== null && (
                                  <span
                                    className={
                                      delta1h > 0
                                        ? 'text-emerald-700 font-semibold'
                                        : delta1h < 0
                                          ? 'text-red-700 font-semibold'
                                          : 'text-slate-500'
                                    }
                                  >
                                    1h Δ {delta1h > 0 ? `+${delta1h}%` : `${delta1h}%`}
                                  </span>
                                )}
                                <span className="inline-flex items-center gap-1">
                                  <span className="inline-block w-3 h-0.5 bg-emerald-700" />
                                  Model
                                </span>
                                <span className="inline-flex items-center gap-1">
                                  <span className="inline-block w-3 h-0.5 border-t border-dashed border-slate-400" />
                                  Kalshi
                                </span>
                              </div>
                            </div>

                            {mappedPts.length >= 2 ? (
                              <svg
                                viewBox={`0 0 ${width} ${height}`}
                                className="w-full h-auto overflow-visible select-none"
                                onMouseLeave={() => setTrendHoverIdx(null)}
                              >
                                <defs>
                                  <linearGradient id="winProbTrendFill" x1="0" y1="0" x2="0" y2="1">
                                    <stop offset="0%" stopColor="#15803d" stopOpacity="0.16" />
                                    <stop offset="100%" stopColor="#15803d" stopOpacity="0.01" />
                                  </linearGradient>
                                </defs>

                                {yTicks.map((tick, idx) => {
                                  const y = padT + ((maxP - tick) / spanP) * innerH;
                                  return (
                                    <g key={`ytick-${tick}-${idx}`}>
                                      <line
                                        x1={padL}
                                        x2={width - padR}
                                        y1={y}
                                        y2={y}
                                        stroke="#e2e8f0"
                                        strokeDasharray="3 3"
                                      />
                                      <text
                                        x={padL - 6}
                                        y={y + 3.5}
                                        textAnchor="end"
                                        className="fill-slate-400 text-[10px] font-mono tabular-nums"
                                      >
                                        {tick}%
                                      </text>
                                    </g>
                                  );
                                })}

                                {fiftyY !== null && (
                                  <line
                                    x1={padL}
                                    x2={width - padR}
                                    y1={fiftyY}
                                    y2={fiftyY}
                                    stroke="#cbd5e1"
                                    strokeDasharray="2 2"
                                  />
                                )}

                                {modelArea && <path d={modelArea} fill="url(#winProbTrendFill)" />}

                                <path
                                  d={kalshiPath}
                                  fill="none"
                                  stroke="#94a3b8"
                                  strokeWidth="1.5"
                                  strokeDasharray="4 3"
                                  strokeLinejoin="round"
                                  strokeLinecap="round"
                                />

                                <path
                                  d={modelPath}
                                  fill="none"
                                  stroke="#15803d"
                                  strokeWidth="2"
                                  strokeLinejoin="round"
                                  strokeLinecap="round"
                                />

                                {[0, Math.floor(mappedPts.length / 2), mappedPts.length - 1]
                                  .filter((v, i, arr) => arr.indexOf(v) === i && mappedPts[v])
                                  .map((idx) => (
                                    <text
                                      key={`xlabel-${idx}`}
                                      x={mappedPts[idx].x}
                                      y={height - 6}
                                      textAnchor={
                                        idx === 0
                                          ? 'start'
                                          : idx === mappedPts.length - 1
                                            ? 'end'
                                            : 'middle'
                                      }
                                      className="fill-slate-400 text-[10px] font-mono tabular-nums"
                                    >
                                      {mappedPts[idx].label}
                                    </text>
                                  ))}

                                {activePt && (
                                  <>
                                    <line
                                      x1={activePt.x}
                                      x2={activePt.x}
                                      y1={padT}
                                      y2={padT + innerH}
                                      stroke="#94a3b8"
                                      strokeDasharray="2 2"
                                    />
                                    <circle
                                      cx={activePt.x}
                                      cy={activePt.yKalshi}
                                      r="3"
                                      fill="#94a3b8"
                                      stroke="#ffffff"
                                      strokeWidth="1.5"
                                    />
                                    <circle
                                      cx={activePt.x}
                                      cy={activePt.yModel}
                                      r="4"
                                      fill="#15803d"
                                      stroke="#ffffff"
                                      strokeWidth="2"
                                    />
                                  </>
                                )}

                                {mappedPts.map((pt, idx) => (
                                  <rect
                                    key={`hover-${pt.ts}-${idx}`}
                                    x={pt.x - Math.max(4, innerW / Math.max(mappedPts.length, 1) / 2)}
                                    y={padT}
                                    width={Math.max(8, innerW / Math.max(mappedPts.length, 1))}
                                    height={innerH}
                                    fill="transparent"
                                    onMouseEnter={() => setTrendHoverIdx(idx)}
                                  />
                                ))}
                              </svg>
                            ) : (
                              <div className="py-5 px-3 bg-slate-50 border border-slate-100 rounded-md text-center text-[11px] text-slate-500">
                                Monitoring live 10s ticks — no multi-point Kalshi 1m trade candles recorded in the last hour yet.
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Court Conditions & Surface Dynamics Card */}
                    {matchingPrediction.match_intel && (
                      <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="font-semibold text-slate-900">
                              Surface & Venue Intelligence
                            </span>
                            <span className="font-mono text-[10px] text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded-xs border border-emerald-200">
                              {matchingPrediction.match_intel.surface_speed}
                            </span>
                          </div>
                          <span className="text-[11px] font-mono text-slate-500">
                            {matchingPrediction.tour_group} Tour
                          </span>
                        </div>

                        <p className="text-slate-700 leading-relaxed text-[11px]">
                          {matchingPrediction.match_intel.court_conditions}
                        </p>

                        <div className="p-2.5 bg-slate-50 rounded border border-slate-100 text-[11px] text-slate-600 leading-relaxed">
                          <span className="font-medium text-slate-900 block mb-0.5">Court Dynamics:</span>
                          {matchingPrediction.match_intel.venue_notes}
                        </div>

                        {matchingPrediction.match_intel.key_matchup_dynamics && matchingPrediction.match_intel.key_matchup_dynamics.length > 0 && (
                          <div className="space-y-1 pt-0.5">
                            <span className="font-semibold text-slate-800 text-[11px] block">
                              Tactical Matchup Angles:
                            </span>
                            <div className="space-y-1">
                              {matchingPrediction.match_intel.key_matchup_dynamics.map((item, idx) => (
                                <div key={idx} className="flex items-start gap-1.5 text-[11px] text-slate-600">
                                  <span className="text-emerald-700 font-bold">›</span>
                                  <span>{item}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}

                        {matchingPrediction.match_intel.recent_news_headlines && matchingPrediction.match_intel.recent_news_headlines.length > 0 && (
                          <div className="space-y-1 pt-1 border-t border-slate-100">
                            <span className="font-semibold text-slate-800 text-[11px] flex items-center gap-1.5">
                              <Newspaper className="w-3.5 h-3.5 text-slate-500" />
                              Recent News & Tour Status:
                            </span>
                            <div className="space-y-1">
                              {matchingPrediction.match_intel.recent_news_headlines.map((item, idx) => (
                                <div key={idx} className="flex items-start gap-1.5 text-[11px] text-slate-600">
                                  <span className="text-slate-400 font-bold">•</span>
                                  <span>{item}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Serve, Return & Clutch Statistics Comparison Table */}
                    {(() => {
                      const intelA = matchingPrediction.player_a.intel;
                      const intelB = matchingPrediction.player_b.intel;
                      if (!intelA && !intelB) return null;

                      const surfaceLabel = intelA?.surface.surface?.split(' ')[0] || 'Surface';
                      const metrics = [
                        {
                          label: '1st Serve In %',
                          valA: intelA?.serve.first_serve_pct,
                          valB: intelB?.serve.first_serve_pct,
                          unit: '%',
                          higherIsBetter: true,
                        },
                        {
                          label: '1st Serve Win %',
                          valA: intelA?.serve.first_serve_win_pct,
                          valB: intelB?.serve.first_serve_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                          highlight: true,
                        },
                        {
                          label: '2nd Serve Win %',
                          valA: intelA?.serve.second_serve_win_pct,
                          valB: intelB?.serve.second_serve_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                        },
                        {
                          label: 'Aces / Match',
                          valA: intelA?.serve.aces_per_match,
                          valB: intelB?.serve.aces_per_match,
                          unit: '',
                          higherIsBetter: true,
                        },
                        {
                          label: 'Double Faults / Match',
                          valA: intelA?.serve.double_faults_per_match,
                          valB: intelB?.serve.double_faults_per_match,
                          unit: '',
                          higherIsBetter: false,
                        },
                        {
                          label: 'Service Hold %',
                          valA: intelA?.serve.service_hold_pct,
                          valB: intelB?.serve.service_hold_pct,
                          unit: '%',
                          higherIsBetter: true,
                          highlight: true,
                        },
                        {
                          label: '1st Return Win %',
                          valA: intelA?.return_stats.first_serve_return_win_pct,
                          valB: intelB?.return_stats.first_serve_return_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                        },
                        {
                          label: '2nd Return Win %',
                          valA: intelA?.return_stats.second_serve_return_win_pct,
                          valB: intelB?.return_stats.second_serve_return_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                        },
                        {
                          label: 'Break Points Converted %',
                          valA: intelA?.return_stats.break_points_converted_pct,
                          valB: intelB?.return_stats.break_points_converted_pct,
                          unit: '%',
                          higherIsBetter: true,
                          highlight: true,
                        },
                        {
                          label: 'Break Points Saved %',
                          valA: intelA?.return_stats.break_points_saved_pct,
                          valB: intelB?.return_stats.break_points_saved_pct,
                          unit: '%',
                          higherIsBetter: true,
                          highlight: true,
                        },
                        {
                          label: 'Return Games Won %',
                          valA: intelA?.return_stats.return_games_won_pct,
                          valB: intelB?.return_stats.return_games_won_pct,
                          unit: '%',
                          higherIsBetter: true,
                          highlight: true,
                        },
                        {
                          label: `${surfaceLabel} Win Rate`,
                          valA: intelA?.surface.surface_win_pct,
                          valB: intelB?.surface.surface_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                          subA: intelA?.surface.surface_wins !== null ? `${intelA?.surface.surface_wins}W–${intelA?.surface.surface_losses}L` : undefined,
                          subB: intelB?.surface.surface_wins !== null ? `${intelB?.surface.surface_wins}W–${intelB?.surface.surface_losses}L` : undefined,
                        },
                        {
                          label: 'Tiebreak Win %',
                          valA: intelA?.surface.tiebreak_win_pct,
                          valB: intelB?.surface.tiebreak_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                        },
                        {
                          label: 'Deciding Set Win %',
                          valA: intelA?.surface.deciding_set_win_pct,
                          valB: intelB?.surface.deciding_set_win_pct,
                          unit: '%',
                          higherIsBetter: true,
                        },
                      ];

                      return (
                        <div className="border border-slate-200 rounded-lg overflow-hidden text-xs bg-white space-y-0">
                          <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <span className="font-semibold text-slate-900 block">
                                Serve, Return & Pressure Statistics
                              </span>
                              <span className="text-[11px] text-slate-500 block">
                                Model estimates. Not ESPN match data. These values do not change the probability.
                              </span>
                            </div>
                            <div className="flex items-center gap-2">
                              {intelA?.fatigue_and_schedule_rating && (
                                <span className="text-[10px] font-mono px-2 py-0.5 rounded-xs bg-slate-100 text-slate-700 border border-slate-200">
                                  {matchingPrediction.player_a.name.split(' ').slice(-1)[0]}: {intelA.fatigue_and_schedule_rating}
                                </span>
                              )}
                              {intelB?.fatigue_and_schedule_rating && (
                                <span className="text-[10px] font-mono px-2 py-0.5 rounded-xs bg-slate-100 text-slate-700 border border-slate-200">
                                  {matchingPrediction.player_b.name.split(' ').slice(-1)[0]}: {intelB.fatigue_and_schedule_rating}
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="grid grid-cols-[1fr_auto_1fr] gap-2 px-3.5 py-2 bg-slate-100/70 border-b border-slate-200 text-[11px] font-semibold text-slate-700">
                            <span className="truncate">{matchingPrediction.player_a.name}</span>
                            <span className="font-mono text-slate-400 text-[10px] uppercase tracking-wider">Metrics</span>
                            <span className="truncate text-right">{matchingPrediction.player_b.name}</span>
                          </div>

                          <div className="divide-y divide-slate-100">
                            {metrics.map((m) => {
                              const hasBoth = m.valA !== null && m.valA !== undefined && m.valB !== null && m.valB !== undefined;
                              const aBetter = hasBoth && (m.higherIsBetter ? m.valA! > m.valB! : m.valA! < m.valB!);
                              const bBetter = hasBoth && (m.higherIsBetter ? m.valB! > m.valA! : m.valB! < m.valA!);
                              const sum = hasBoth ? (m.valA! + m.valB!) : 100;
                              const pctA = hasBoth && sum > 0 ? Math.round((m.valA! / sum) * 100) : 50;

                              return (
                                <div
                                  key={m.label}
                                  className={`grid grid-cols-[1fr_auto_1fr] gap-2 px-3.5 py-2 items-center text-xs ${
                                    m.highlight ? 'bg-slate-50/40' : ''
                                  }`}
                                >
                                  {/* Player A Value */}
                                  <div className="flex items-center gap-2 min-w-0">
                                    <span
                                      className={`font-mono tabular-nums text-[11px] ${
                                        aBetter
                                          ? 'font-bold text-emerald-700'
                                          : 'text-slate-700'
                                      }`}
                                    >
                                      {m.valA !== null && m.valA !== undefined ? `${m.valA}${m.unit}` : '—'}
                                      {m.subA && (
                                        <span className="text-[10px] text-slate-400 ml-1 font-normal">
                                          ({m.subA})
                                        </span>
                                      )}
                                    </span>
                                    {aBetter && (
                                      <span className="text-[9px] font-bold text-emerald-800 uppercase tracking-tighter bg-emerald-50 px-1 py-0.2 rounded-xs border border-emerald-200 hidden sm:inline-block">
                                        Adv
                                      </span>
                                    )}
                                  </div>

                                  {/* Center metric label & balance bar */}
                                  <div className="text-center px-1 min-w-[130px] sm:min-w-[170px]">
                                    <div className="text-[10px] font-sans font-medium text-slate-500 truncate mb-0.5">
                                      {m.label}
                                    </div>
                                    {hasBoth && (
                                      <div className="relative h-1.5 w-full bg-slate-100 rounded-xs overflow-hidden flex">
                                        <div
                                          className={`h-full transition-all duration-300 ${
                                            aBetter ? 'bg-emerald-700' : 'bg-slate-300'
                                          }`}
                                          style={{ width: `${pctA}%` }}
                                        />
                                        <div
                                          className={`h-full transition-all duration-300 ${
                                            bBetter ? 'bg-emerald-700' : 'bg-slate-300'
                                          }`}
                                          style={{ width: `${100 - pctA}%` }}
                                        />
                                      </div>
                                    )}
                                  </div>

                                  {/* Player B Value */}
                                  <div className="flex items-center justify-end gap-2 min-w-0 text-right">
                                    {bBetter && (
                                      <span className="text-[9px] font-bold text-emerald-800 uppercase tracking-tighter bg-emerald-50 px-1 py-0.2 rounded-xs border border-emerald-200 hidden sm:inline-block">
                                        Adv
                                      </span>
                                    )}
                                    <span
                                      className={`font-mono tabular-nums text-[11px] ${
                                        bBetter
                                          ? 'font-bold text-emerald-700'
                                          : 'text-slate-700'
                                      }`}
                                    >
                                      {m.valB !== null && m.valB !== undefined ? `${m.valB}${m.unit}` : '—'}
                                      {m.subB && (
                                        <span className="text-[10px] text-slate-400 ml-1 font-normal">
                                          ({m.subB})
                                        </span>
                                      )}
                                    </span>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      );
                    })()}

                    {/* Live Score, Fatigue & Tour Travel Load Card */}
                    {(matchingPrediction.live_score ||
                      matchingPrediction.match_intel?.fatigue_travel_a ||
                      matchingPrediction.match_intel?.fatigue_travel_b) && (
                      <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Activity className="w-4 h-4 text-slate-700 shrink-0" />
                            <span className="font-semibold text-slate-900">
                              Live Match State, Fatigue & Travel Load
                            </span>
                          </div>
                          {matchingPrediction.live_score ? (
                            <span className="font-mono font-semibold text-emerald-800">
                              {matchingPrediction.match_state === 'in' ? 'LIVE ' : ''}
                              {matchingPrediction.live_score}
                              {matchingPrediction.match_intel?.match_status_detail
                                ? ` · ${matchingPrediction.match_intel.match_status_detail}`
                                : ''}
                            </span>
                          ) : (
                            <span className="text-[11px] font-mono text-slate-500">
                              {matchingPrediction.in_play_progression || 'Pre-Match Prior'}
                            </span>
                          )}
                        </div>

                        {typeof matchingPrediction.pre_match_form_adjustment === 'number' &&
                          matchingPrediction.pre_match_form_adjustment !== 0 && (
                            <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 bg-slate-50 border border-slate-100 rounded-md text-[11px] font-mono tabular-nums">
                              <span className="text-slate-700">
                                <span className="font-sans font-semibold text-slate-900">
                                  Pre-match form input:
                                </span>{' '}
                                ESPN season W-L, Kalshi W-L, surface record and H2H
                              </span>
                              <span
                                className={
                                  matchingPrediction.pre_match_form_adjustment >= 0
                                    ? 'text-emerald-700 font-semibold'
                                    : 'text-red-700 font-semibold'
                                }
                              >
                                Model adjust{' '}
                                {matchingPrediction.pre_match_form_adjustment >= 0 ? '+' : ''}
                                {matchingPrediction.pre_match_form_adjustment} pts
                              </span>
                            </div>
                          )}

                        {matchingPrediction.espn_match_stats?.summary && (
                          <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 bg-slate-50 border border-slate-100 rounded-md text-[11px] font-mono tabular-nums">
                            <span className="text-slate-700">
                              <span className="font-sans font-semibold text-slate-900">ESPN live stats:</span>{' '}
                              {matchingPrediction.espn_match_stats.summary}
                            </span>
                            <span
                              className={
                                matchingPrediction.espn_match_stats.adjustment >= 0
                                  ? 'text-emerald-700 font-semibold'
                                  : 'text-red-700 font-semibold'
                              }
                            >
                              Model adjust{' '}
                              {matchingPrediction.espn_match_stats.adjustment >= 0 ? '+' : ''}
                              {matchingPrediction.espn_match_stats.adjustment} pts
                            </span>
                          </div>
                        )}

                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                          {[
                            {
                              name: cleanPlayerName(matchingPrediction.player_a.name),
                              ft: matchingPrediction.match_intel?.fatigue_travel_a,
                            },
                            {
                              name: cleanPlayerName(matchingPrediction.player_b.name),
                              ft: matchingPrediction.match_intel?.fatigue_travel_b,
                            },
                          ].map(
                            (item) =>
                              item.ft && (
                                <div
                                  key={item.name}
                                  className="p-2.5 bg-slate-50 border border-slate-100 rounded-md space-y-1"
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <span className="font-semibold text-slate-900 truncate">
                                      {item.name}
                                    </span>
                                    <span
                                      className={`font-mono text-[10px] font-bold px-1.5 py-0.5 rounded-xs border shrink-0 ${
                                        item.ft.fatigue_rating === 'Fresh'
                                          ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                                          : item.ft.fatigue_rating === 'Normal'
                                            ? 'bg-slate-100 text-slate-700 border-slate-200'
                                            : 'bg-amber-50 text-amber-800 border-amber-200'
                                      }`}
                                    >
                                      {item.ft.fatigue_rating}
                                    </span>
                                  </div>
                                  <div className="font-mono tabular-nums text-[11px] text-slate-600">
                                    {item.ft.matches_last_7d} matches (7d) · {item.ft.matches_last_14d}{' '}
                                    (14d) ·{' '}
                                    {item.ft.days_since_last_match !== null
                                      ? `${item.ft.days_since_last_match}d rest`
                                      : 'rest unrecorded'}
                                  </div>
                                  <p className="text-[11px] text-slate-500 leading-snug">
                                    {item.ft.travel_note}
                                  </p>
                                </div>
                              )
                          )}
                        </div>
                      </div>
                    )}

                    <div className="border border-slate-200 rounded-lg p-3 bg-slate-50/60 space-y-1.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-900">
                          Tennis Variance Profile: {matchingPrediction.variance_profile.variance_tier}
                        </span>
                        <span className="font-mono tabular-nums text-[11px] text-slate-600">
                          Fair: {formatPlayerShortName(matchingPrediction.player_a.name)}{' '}
                          {matchingPrediction.player_a.blended_fair_prob}% /{' '}
                          {formatPlayerShortName(matchingPrediction.player_b.name)}{' '}
                          {matchingPrediction.player_b.blended_fair_prob}%
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-500 font-mono tabular-nums flex flex-wrap gap-x-2.5 gap-y-1">
                        <span>
                          Tour Upset {matchingPrediction.variance_profile.tour_upset_rate ?? '—'}%
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          Avg Swing {matchingPrediction.variance_profile.tour_avg_swing ?? '—'}¢
                        </span>
                        {matchingPrediction.variance_profile.tour_walkover_rate !== null && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span>
                              Walkover {matchingPrediction.variance_profile.tour_walkover_rate}%
                            </span>
                          </>
                        )}
                      </div>
                    </div>

                    <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                      <div className="px-3 py-2 bg-slate-50 text-[11px] font-medium text-slate-500 flex justify-between">
                        <span>Independent Non-Odds Signals</span>
                        <span>Favors · Weight</span>
                      </div>
                      {matchingPrediction.independent_angles.map((ang) => (
                        <div key={ang.angle} className="px-3 py-2 text-xs space-y-0.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-medium text-slate-900">{ang.angle}</span>
                            <span className="font-mono text-[11px] text-emerald-700 whitespace-nowrap shrink-0">
                              {ang.favors} · {ang.weight}
                            </span>
                          </div>
                          <p className="text-[11px] text-slate-600">{ang.detail}</p>
                        </div>
                      ))}
                    </div>

                    <div className="border border-slate-200 rounded-lg overflow-hidden text-xs">
                      <div className="px-3 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-[11px] font-medium text-slate-500 gap-2">
                        <span className="truncate">{matchingPrediction.player_a.name}</span>
                        <span className="shrink-0 text-slate-400">Tale of the Tape</span>
                        <span className="truncate text-right">{matchingPrediction.player_b.name}</span>
                      </div>
                      <div className="divide-y divide-slate-100">
                        {[
                          {
                            label: 'ESPN Rank / Pts',
                            a: matchingPrediction.player_a.bio?.rank
                              ? `#${matchingPrediction.player_a.bio.rank}${matchingPrediction.player_a.bio.ranking_points ? ` (${matchingPrediction.player_a.bio.ranking_points.toLocaleString('en-US')})` : ''}`
                              : 'Outside Top-150',
                            b: matchingPrediction.player_b.bio?.rank
                              ? `#${matchingPrediction.player_b.bio.rank}${matchingPrediction.player_b.bio.ranking_points ? ` (${matchingPrediction.player_b.bio.ranking_points.toLocaleString('en-US')})` : ''}`
                              : 'Outside Top-150',
                          },
                          {
                            label: 'Career-High Rank',
                            a: matchingPrediction.player_a.bio?.career_high_rank
                              ? `Peak #${matchingPrediction.player_a.bio.career_high_rank}`
                              : '—',
                            b: matchingPrediction.player_b.bio?.career_high_rank
                              ? `Peak #${matchingPrediction.player_b.bio.career_high_rank}`
                              : '—',
                          },
                          {
                            label: 'Kalshi Elo Rating',
                            a: matchingPrediction.player_a.historical_record
                              ? `${Math.round(matchingPrediction.player_a.historical_record.elo_rating)}`
                              : '—',
                            b: matchingPrediction.player_b.historical_record
                              ? `${Math.round(matchingPrediction.player_b.historical_record.elo_rating)}`
                              : '—',
                          },
                          {
                            label: 'Kalshi Settled W–L',
                            a: matchingPrediction.player_a.historical_record
                              ? `${matchingPrediction.player_a.historical_record.wins}W–${matchingPrediction.player_a.historical_record.losses}L (${matchingPrediction.player_a.historical_record.win_rate}%)`
                              : '0W–0L',
                            b: matchingPrediction.player_b.historical_record
                              ? `${matchingPrediction.player_b.historical_record.wins}W–${matchingPrediction.player_b.historical_record.losses}L (${matchingPrediction.player_b.historical_record.win_rate}%)`
                              : '0W–0L',
                          },
                          {
                            label: 'Kalshi Settled Vol',
                            a: matchingPrediction.player_a.historical_record
                              ? formatContracts(matchingPrediction.player_a.historical_record.total_volume)
                              : '0',
                            b: matchingPrediction.player_b.historical_record
                              ? formatContracts(matchingPrediction.player_b.historical_record.total_volume)
                              : '0',
                          },
                          {
                            label: 'Kalshi H2H',
                            a: `${matchingPrediction.h2h?.player_a_wins ?? 0} wins`,
                            b: `${matchingPrediction.h2h?.player_b_wins ?? 0} wins`,
                          },
                          {
                            label: '2026 Tour W–L & Titles',
                            a:
                              matchingPrediction.player_a.bio?.season_wins !== null &&
                              matchingPrediction.player_a.bio?.season_wins !== undefined
                                ? `${matchingPrediction.player_a.bio.season_wins}W–${matchingPrediction.player_a.bio.season_losses ?? 0}L${matchingPrediction.player_a.bio.season_titles ? ` · ${matchingPrediction.player_a.bio.season_titles}T` : ''}`
                                : '—',
                            b:
                              matchingPrediction.player_b.bio?.season_wins !== null &&
                              matchingPrediction.player_b.bio?.season_wins !== undefined
                                ? `${matchingPrediction.player_b.bio.season_wins}W–${matchingPrediction.player_b.bio.season_losses ?? 0}L${matchingPrediction.player_b.bio.season_titles ? ` · ${matchingPrediction.player_b.bio.season_titles}T` : ''}`
                                : '—',
                          },
                          {
                            label: '2026 Season Prize $',
                            a: formatUsdShort(matchingPrediction.player_a.bio?.season_prize_usd),
                            b: formatUsdShort(matchingPrediction.player_b.bio?.season_prize_usd),
                          },
                          {
                            label: 'Age / Pro Debut',
                            a: `${matchingPrediction.player_a.bio?.age ?? '—'} / ${matchingPrediction.player_a.bio?.debut_year ?? '—'}`,
                            b: `${matchingPrediction.player_b.bio?.age ?? '—'} / ${matchingPrediction.player_b.bio?.debut_year ?? '—'}`,
                          },
                          {
                            label: 'Height / Weight',
                            a: `${matchingPrediction.player_a.bio?.height_display || (matchingPrediction.player_a.bio?.height_inches ? `${matchingPrediction.player_a.bio.height_inches}"` : '—')} / ${matchingPrediction.player_a.bio?.weight_lbs ? `${matchingPrediction.player_a.bio.weight_lbs} lb` : '—'}`,
                            b: `${matchingPrediction.player_b.bio?.height_display || (matchingPrediction.player_b.bio?.height_inches ? `${matchingPrediction.player_b.bio.height_inches}"` : '—')} / ${matchingPrediction.player_b.bio?.weight_lbs ? `${matchingPrediction.player_b.bio.weight_lbs} lb` : '—'}`,
                          },
                          {
                            label: 'Hand / Country',
                            a: `${matchingPrediction.player_a.bio?.hand ?? '—'} / ${matchingPrediction.player_a.bio?.country ?? '—'}`,
                            b: `${matchingPrediction.player_b.bio?.hand ?? '—'} / ${matchingPrediction.player_b.bio?.country ?? '—'}`,
                          },
                          {
                            label: 'Recent ESPN Match',
                            a: matchingPrediction.player_a.bio?.recent_espn_match
                              ? `${matchingPrediction.player_a.bio.recent_espn_match.won === true ? 'W' : matchingPrediction.player_a.bio.recent_espn_match.won === false ? 'L' : 'Played'} vs ${matchingPrediction.player_a.bio.recent_espn_match.opponent}`
                              : '—',
                            b: matchingPrediction.player_b.bio?.recent_espn_match
                              ? `${matchingPrediction.player_b.bio.recent_espn_match.won === true ? 'W' : matchingPrediction.player_b.bio.recent_espn_match.won === false ? 'L' : 'Played'} vs ${matchingPrediction.player_b.bio.recent_espn_match.opponent}`
                              : '—',
                          },
                          {
                            label: 'Book Pressure',
                            a:
                              matchingPrediction.player_a.live_stats?.book_imbalance_pct !== null &&
                              matchingPrediction.player_a.live_stats?.book_imbalance_pct !== undefined
                                ? `${matchingPrediction.player_a.live_stats.book_imbalance_pct}% Yes`
                                : '—',
                            b:
                              matchingPrediction.player_b.live_stats?.book_imbalance_pct !== null &&
                              matchingPrediction.player_b.live_stats?.book_imbalance_pct !== undefined
                                ? `${matchingPrediction.player_b.live_stats.book_imbalance_pct}% Yes`
                                : '—',
                          },
                          {
                            label: 'Taker Buy Flow',
                            a:
                              matchingPrediction.player_a.live_stats?.taker_yes_pct !== null &&
                              matchingPrediction.player_a.live_stats?.taker_yes_pct !== undefined
                                ? `${matchingPrediction.player_a.live_stats.taker_yes_pct}% Yes`
                                : '—',
                            b:
                              matchingPrediction.player_b.live_stats?.taker_yes_pct !== null &&
                              matchingPrediction.player_b.live_stats?.taker_yes_pct !== undefined
                                ? `${matchingPrediction.player_b.live_stats.taker_yes_pct}% Yes`
                                : '—',
                          },
                          {
                            label: '24h Session Range',
                            a:
                              matchingPrediction.player_a.live_stats?.session_low !== null &&
                              matchingPrediction.player_a.live_stats?.session_low !== undefined &&
                              matchingPrediction.player_a.live_stats?.session_high !== null &&
                              matchingPrediction.player_a.live_stats?.session_high !== undefined
                                ? `${matchingPrediction.player_a.live_stats.session_low}–${matchingPrediction.player_a.live_stats.session_high}¢`
                                : '—',
                            b:
                              matchingPrediction.player_b.live_stats?.session_low !== null &&
                              matchingPrediction.player_b.live_stats?.session_low !== undefined &&
                              matchingPrediction.player_b.live_stats?.session_high !== null &&
                              matchingPrediction.player_b.live_stats?.session_high !== undefined
                                ? `${matchingPrediction.player_b.live_stats.session_low}–${matchingPrediction.player_b.live_stats.session_high}¢`
                                : '—',
                          },
                        ].map((row) => (
                          <div
                            key={row.label}
                            className="grid grid-cols-[1fr_auto_1fr] gap-2 px-3 py-2 items-center font-mono tabular-nums text-[11px]"
                          >
                            <span className="text-slate-800 truncate">{row.a}</span>
                            <span className="font-sans text-slate-400 px-1">{row.label}</span>
                            <span className="text-right text-slate-800 truncate">{row.b}</span>
                          </div>
                        ))}
                      </div>
                    </div>

                    {matchingPrediction.ai_analysis.status === 'error' ? (
                      <div className="p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-900 space-y-1">
                        <p className="font-semibold">Web-search synthesis unavailable</p>
                        <p>{matchingPrediction.ai_analysis.error_message}</p>
                      </div>
                    ) : (
                      <div className="space-y-3 text-xs">
                        <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-lg space-y-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-slate-900">
                              {matchingPrediction.ai_analysis.model === 'learned-online-model'
                                ? `Learned Model Pick: ${matchingPrediction.ai_analysis.predicted_winner}`
                                : `Web AI Pick: ${matchingPrediction.ai_analysis.predicted_winner}`}
                            </span>
                            {matchingPrediction.ai_analysis.confidence_tier && (
                              <span className="font-mono text-[11px] text-emerald-700 font-medium">
                                {matchingPrediction.ai_analysis.confidence_tier} Confidence
                              </span>
                            )}
                          </div>
                          <p className="text-slate-700 leading-relaxed">
                            {matchingPrediction.ai_analysis.summary}
                          </p>
                        </div>

                        {(matchingPrediction.ai_analysis.form_and_h2h ||
                          matchingPrediction.ai_analysis.style_and_serve_return ||
                          matchingPrediction.ai_analysis.surface_and_conditions ||
                          matchingPrediction.ai_analysis.injury_and_schedule_notes) && (
                          <div className="divide-y divide-slate-100 border border-slate-200 rounded-lg">
                            {matchingPrediction.ai_analysis.form_and_h2h && (
                              <div className="p-3">
                                <span className="font-medium text-slate-900 block">
                                  Form, Rankings & Head-to-Head
                                </span>
                                <span className="mt-0.5 text-slate-600 block leading-relaxed">
                                  {matchingPrediction.ai_analysis.form_and_h2h}
                                </span>
                              </div>
                            )}
                            {matchingPrediction.ai_analysis.style_and_serve_return && (
                              <div className="p-3">
                                <span className="font-medium text-slate-900 block">
                                  Serve/Return Style & Variance Risks
                                </span>
                                <span className="mt-0.5 text-slate-600 block leading-relaxed">
                                  {matchingPrediction.ai_analysis.style_and_serve_return}
                                </span>
                              </div>
                            )}
                            {matchingPrediction.ai_analysis.surface_and_conditions && (
                              <div className="p-3">
                                <span className="font-medium text-slate-900 block">
                                  Surface & Venue Conditions
                                </span>
                                <span className="mt-0.5 text-slate-600 block leading-relaxed">
                                  {matchingPrediction.ai_analysis.surface_and_conditions}
                                </span>
                              </div>
                            )}
                            {matchingPrediction.ai_analysis.injury_and_schedule_notes && (
                              <div className="p-3">
                                <span className="font-medium text-slate-900 block">
                                  Fitness & Schedule Load
                                </span>
                                <span className="mt-0.5 text-slate-600 block leading-relaxed">
                                  {matchingPrediction.ai_analysis.injury_and_schedule_notes}
                                </span>
                              </div>
                            )}
                          </div>
                        )}

                        {matchingPrediction.ai_analysis.key_factors.length > 0 && (
                          <div className="border border-slate-200 rounded-lg divide-y divide-slate-100">
                            <div className="px-3 py-2 bg-slate-50 text-[11px] font-medium text-slate-500 flex justify-between">
                              <span>Web Signal</span>
                              <span>Favors · Impact</span>
                            </div>
                            {matchingPrediction.ai_analysis.key_factors.map((kf, idx) => (
                              <div
                                key={`${kf.factor}-${idx}`}
                                className="px-3 py-2 flex items-start justify-between gap-3"
                              >
                                <span className="text-slate-700">{kf.factor}</span>
                                <span className="text-slate-500 font-mono text-[11px] whitespace-nowrap shrink-0">
                                  {kf.favors} · {kf.impact}
                                </span>
                              </div>
                            ))}
                          </div>
                        )}

                        {matchingPrediction.ai_analysis.sources.length > 0 && (
                          <div className="space-y-1.5 pt-1">
                            <div className="text-[11px] font-medium text-slate-500">
                              Web Search Grounding Sources
                            </div>
                            <div className="space-y-1">
                              {matchingPrediction.ai_analysis.sources.map((src) => (
                                <a
                                  key={src.uri}
                                  href={src.uri}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="flex items-center justify-between gap-2 text-[11px] text-emerald-700 hover:underline truncate"
                                >
                                  <span className="truncate">{src.title}</span>
                                  <ExternalLink className="w-3 h-3 shrink-0" />
                                </a>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Always-Visible Verified Data Sources */}
                    {matchingPrediction.verified_sources && matchingPrediction.verified_sources.length > 0 && (
                      <div className="border border-slate-200 rounded-lg p-3.5 bg-white space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-900 flex items-center gap-1.5">
                            <ShieldAlert className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                            Verified Data & Exchange Sources ({matchingPrediction.verified_sources.length})
                          </span>
                          <span className="text-[10px] font-mono text-slate-400">Live Telemetry</span>
                        </div>
                        <div className="divide-y divide-slate-100">
                          {matchingPrediction.verified_sources.map((src) => (
                            <a
                              key={src.uri}
                              href={src.uri}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="py-1.5 flex items-center justify-between gap-2 text-[11px] text-slate-700 hover:text-emerald-700 transition-colors"
                            >
                              <span className="truncate flex items-center gap-2 min-w-0">
                                <span className="font-mono text-[10px] text-slate-400 shrink-0">
                                  [{src.category}]
                                </span>
                                <span className="truncate font-medium">{src.title}</span>
                              </span>
                              <ExternalLink className="w-3 h-3 text-slate-400 shrink-0" />
                            </a>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {activeTab === 'rules' && (
          <div className="space-y-3 text-xs text-slate-600 leading-relaxed">
            <p className="text-slate-900 font-medium">Settlement Criteria</p>
            <p>{market.rules_primary || 'Official governing tennis federation final result.'}</p>
            <div className="pt-3 border-t border-slate-100 grid grid-cols-2 gap-3 font-mono tabular-nums text-[11px]">
              <div>
                <span className="text-slate-400 block">Expected Expiry</span>
                <span className="text-slate-700">
                  {formatShortDateTime(market.expected_expiration_time)}
                </span>
              </div>
              <div>
                <span className="text-slate-400 block">Last Contract Update</span>
                <span className="text-slate-700">{formatShortDateTime(market.updated_time)}</span>
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
};
