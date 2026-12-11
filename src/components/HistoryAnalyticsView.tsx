import React, { useMemo, useState } from 'react';
import type {
  PaperPortfolioResponse,
  PaperTradeExecution,
  PlayerHistoryStat,
  PredictionLedgerResponse,
  TennisAnalyticsResponse,
} from '../types/kalshi';
import {
  formatCents,
  formatContracts,
  formatPlayerStatParts,
  formatShortDateTime,
  formatUsdShort,
} from '../utils/format';
import {
  cleanPlayerName,
  formatPlayerShortName,
  normalizeTennisName,
  tennisNamesMatch,
} from '../utils/tennisNames';

interface HistoryAnalyticsViewProps {
  analytics: TennisAnalyticsResponse | null;
  ledger: PredictionLedgerResponse | null;
  portfolio?: PaperPortfolioResponse | null;
  loading: boolean;
  error: string | null;
  searchQuery: string;
  selectedTicker: string | null;
  onSelectMarket: (ticker: string, seriesTicker: string) => void;
  onRetry: () => void;
}

type HistorySubTab = 'ledger' | 'portfolio' | 'matches' | 'players';
type OutcomeFilter = 'ALL' | 'graded' | 'right' | 'wrong' | 'pending';

export const HistoryAnalyticsView: React.FC<HistoryAnalyticsViewProps> = ({
  analytics,
  ledger,
  portfolio,
  loading,
  error,
  searchQuery,
  selectedTicker,
  onSelectMarket,
  onRetry,
}) => {
  const [subTab, setSubTab] = useState<HistorySubTab>('ledger');
  const [outcomeFilter, setOutcomeFilter] = useState<OutcomeFilter>('graded');
  const [hoverBucketIdx, setHoverBucketIdx] = useState<number | null>(null);
  const [hoverTrendIdx, setHoverTrendIdx] = useState<number | null>(null);
  const [tourFilter, setTourFilter] = useState<string>('ALL');

  const ledgerBaseFiltered = useMemo(() => {
    const list = ledger?.records || [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((r) => {
      if (tourFilter !== 'ALL' && r.tour_group !== tourFilter) return false;
      if (!q) return true;
      return (
        r.title.toLowerCase().includes(q) ||
        r.player_a_name.toLowerCase().includes(q) ||
        r.player_b_name.toLowerCase().includes(q) ||
        r.predicted_winner.toLowerCase().includes(q) ||
        (r.actual_winner && r.actual_winner.toLowerCase().includes(q)) ||
        r.event_ticker.toLowerCase().includes(q)
      );
    });
  }, [ledger, searchQuery, tourFilter]);

  const outcomeCounts = useMemo(() => {
    let right = 0;
    let wrong = 0;
    let pending = 0;
    let walkover = 0;
    for (const r of ledgerBaseFiltered) {
      if (r.status === 'right') right += 1;
      else if (r.status === 'wrong') wrong += 1;
      else if (r.status === 'walkover') walkover += 1;
      else pending += 1;
    }
    return {
      all: ledgerBaseFiltered.length,
      graded: right + wrong,
      right,
      wrong,
      pending,
      walkover,
    };
  }, [ledgerBaseFiltered]);

  const filteredLedger = useMemo(() => {
    return ledgerBaseFiltered.filter((r) => {
      if (outcomeFilter === 'ALL') return true;
      if (outcomeFilter === 'graded') return r.status === 'right' || r.status === 'wrong';
      return r.status === outcomeFilter;
    });
  }, [ledgerBaseFiltered, outcomeFilter]);

  const filteredMatches = useMemo(() => {
    const list = analytics?.matches || [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((m) => {
      if (tourFilter !== 'ALL' && m.tour_group !== tourFilter) return false;
      if (!q) return true;
      return (
        m.title.toLowerCase().includes(q) ||
        m.winner.toLowerCase().includes(q) ||
        m.loser.toLowerCase().includes(q) ||
        m.event_ticker.toLowerCase().includes(q) ||
        m.series_title.toLowerCase().includes(q)
      );
    });
  }, [analytics, searchQuery, tourFilter]);

  const filteredPlayers = useMemo(() => {
    const list = analytics?.player_stats || [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((p) => {
      if (tourFilter !== 'ALL' && !p.tours.includes(tourFilter)) return false;
      if (!q) return true;
      return (
        p.player.toLowerCase().includes(q) ||
        (p.bio?.country && p.bio.country.toLowerCase().includes(q))
      );
    });
  }, [analytics, searchQuery, tourFilter]);

  const playerLookup = useMemo(() => {
    const map = new Map<string, PlayerHistoryStat>();
    for (const p of analytics?.player_stats || []) {
      map.set(normalizeTennisName(p.player), p);
    }
    return map;
  }, [analytics]);

  const filteredPortfolioTrades = useMemo(() => {
    const list = portfolio?.trade_history || [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((tr) => {
      if (tourFilter !== 'ALL' && tr.tour_group !== tourFilter) return false;
      if (!q) return true;
      return (
        tr.player_name.toLowerCase().includes(q) ||
        tr.opponent_name.toLowerCase().includes(q) ||
        tr.market_ticker.toLowerCase().includes(q) ||
        tr.event_ticker.toLowerCase().includes(q) ||
        tr.action.toLowerCase().includes(q) ||
        tr.note.toLowerCase().includes(q)
      );
    });
  }, [portfolio?.trade_history, searchQuery, tourFilter]);

  const calibrationGeometry = useMemo(() => {
    const buckets = analytics?.calibration_buckets || [];
    const width = 460;
    const height = 220;
    const padL = 42;
    const padR = 18;
    const padT = 18;
    const padB = 34;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    const toX = (pct: number) => padL + (pct / 100) * innerW;
    const toY = (pct: number) => padT + ((100 - pct) / 100) * innerH;

    const activeBuckets = buckets.filter((b) => b.sample_size > 0);
    const points = activeBuckets.map((b, idx) => ({
      idx,
      bucket: b,
      x: toX(b.predicted_avg),
      y: toY(b.actual_win_rate),
    }));

    const lineD = points
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ');

    return { width, height, padL, padR, padT, padB, innerW, innerH, toX, toY, points, lineD };
  }, [analytics]);

  const learningCurveGeometry = useMemo(() => {
    const pts = ledger?.accuracy_trend || [];
    const width = 460;
    const height = 200;
    const padL = 42;
    const padR = 18;
    const padT = 16;
    const padB = 30;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    const allVals = pts.flatMap((p) => [p.model_accuracy, p.kalshi_accuracy]);
    const minY = allVals.length > 0 ? Math.max(0, Math.floor((Math.min(...allVals) - 8) / 5) * 5) : 30;
    const maxY = allVals.length > 0 ? Math.min(100, Math.ceil((Math.max(...allVals) + 8) / 5) * 5) : 100;
    const spanY = Math.max(20, maxY - minY);

    const toX = (idx: number) =>
      pts.length <= 1 ? padL + innerW / 2 : padL + (idx / (pts.length - 1)) * innerW;
    const toY = (pct: number) => padT + ((maxY - pct) / spanY) * innerH;

    const plotted = pts.map((p, idx) => ({
      idx,
      point: p,
      x: toX(idx),
      yModel: toY(p.model_accuracy),
      yKalshi: toY(p.kalshi_accuracy),
    }));

    const modelPath = plotted
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yModel.toFixed(1)}`)
      .join(' ');
    const kalshiPath = plotted
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.yKalshi.toFixed(1)}`)
      .join(' ');

    const yTicks = [minY, Math.round((minY + maxY) / 2), maxY];

    return { width, height, padL, padR, padT, padB, plotted, modelPath, kalshiPath, yTicks, toY };
  }, [ledger]);

  if (loading && !analytics && !ledger) {
    return (
      <div className="space-y-4">
        <div className="h-24 bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="h-64 bg-white border border-slate-200 rounded-xl animate-pulse" />
          <div className="h-64 bg-white border border-slate-200 rounded-xl animate-pulse" />
        </div>
        <div className="h-80 bg-white border border-slate-200 rounded-xl animate-pulse" />
      </div>
    );
  }

  if (error && !analytics && !ledger) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-3">
        <p className="text-sm font-semibold text-red-700">Unable to load model ledger & analytics</p>
        <p className="text-xs text-slate-600">{error}</p>
        <button
          type="button"
          onClick={onRetry}
          className="px-4 py-2 text-xs font-medium text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer"
        >
          Retry
        </button>
      </div>
    );
  }

  const overview = analytics?.overview;
  const tour_stats = analytics?.tour_stats || [];
  const maxTourVol = Math.max(1, ...tour_stats.map((t) => t.total_volume));
  const hoveredPoint =
    hoverBucketIdx !== null
      ? calibrationGeometry.points.find((p) => p.idx === hoverBucketIdx) || null
      : null;
  const hoveredTrend =
    hoverTrendIdx !== null
      ? learningCurveGeometry.plotted.find((p) => p.idx === hoverTrendIdx) || null
      : null;

  const maxWeightAbs = Math.max(
    1,
    ...(ledger?.weights || []).map((w) => Math.max(Math.abs(w.current_weight), Math.abs(w.initial_weight)))
  );

  return (
    <div className="space-y-6">
      {ledger && (
        <>
          <div className="bg-white border border-slate-200 rounded-xl grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 divide-y md:divide-y-0 md:divide-x divide-slate-200">
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Scored Live Rate</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-emerald-700">
                {ledger.scored_live?.win_rate_pct !== null &&
                ledger.scored_live?.win_rate_pct !== undefined
                  ? `${ledger.scored_live.win_rate_pct}%`
                  : '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
                {ledger.scored_live
                  ? `${ledger.scored_live.wins}W–${ledger.scored_live.losses}L · n=${ledger.scored_live.n} · pre-match flag-true`
                  : '—'}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">All Graded Rows</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {ledger.summary.accuracy_pct !== null ? `${ledger.summary.accuracy_pct}%` : '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
                {ledger.summary.right_count} right · {ledger.summary.wrong_count} wrong (Kalshi{' '}
                {ledger.summary.kalshi_baseline_accuracy_pct ?? '—'}%) · includes post-start
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Pending Live Predictions</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {ledger.summary.pending_count}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
                {ledger.summary.graded_count} graded · {ledger.summary.walkover_count} walkover
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Model Brier Error</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {ledger.summary.avg_brier_error !== null
                  ? ledger.summary.avg_brier_error.toFixed(4)
                  : '—'}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
                Kalshi baseline{' '}
                {ledger.summary.kalshi_avg_brier_error !== null
                  ? ledger.summary.kalshi_avg_brier_error.toFixed(4)
                  : '—'}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Online Learning Loop</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {ledger.summary.learning_updates} updates
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
                Current streak {ledger.summary.current_streak}
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
            <section className="bg-white border border-slate-200 rounded-xl p-5">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-slate-900">
                    Self-Learning Accuracy Trajectory
                  </h3>
                  <p className="mt-0.5 text-xs text-slate-500">
                    Cumulative right/wrong accuracy of all graded rows (not the scored live rate) vs. Kalshi implied favorite
                  </p>
                </div>
                {hoveredTrend && (
                  <div className="text-right text-xs font-mono tabular-nums shrink-0">
                    <div className="font-semibold text-emerald-700">
                      Step {hoveredTrend.point.label}: {hoveredTrend.point.model_accuracy}%
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Kalshi {hoveredTrend.point.kalshi_accuracy}%
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-4">
                {learningCurveGeometry.plotted.length === 0 ? (
                  <p className="py-12 text-xs text-slate-400 text-center max-w-sm mx-auto">
                    {ledger.summary.pending_count} live match predictions are locked and monitored
                    every 10s. The accuracy trajectory populates automatically as live matches finish
                    and settle on Kalshi.
                  </p>
                ) : (
                  <>
                    <svg
                      viewBox={`0 0 ${learningCurveGeometry.width} ${learningCurveGeometry.height}`}
                      className="w-full h-auto overflow-visible select-none"
                      onMouseLeave={() => setHoverTrendIdx(null)}
                    >
                      {learningCurveGeometry.yTicks.map((val) => {
                        const y = learningCurveGeometry.toY(val);
                        return (
                          <g key={val}>
                            <line
                              x1={learningCurveGeometry.padL}
                              x2={learningCurveGeometry.width - learningCurveGeometry.padR}
                              y1={y}
                              y2={y}
                              stroke="#e2e8f0"
                              strokeDasharray="3 3"
                            />
                            <text
                              x={learningCurveGeometry.padL - 8}
                              y={y + 3.5}
                              textAnchor="end"
                              className="fill-slate-400 text-[10px] font-mono tabular-nums"
                            >
                              {val}%
                            </text>
                          </g>
                        );
                      })}

                      {learningCurveGeometry.kalshiPath && (
                        <path
                          d={learningCurveGeometry.kalshiPath}
                          fill="none"
                          stroke="#94a3b8"
                          strokeWidth="1.6"
                          strokeDasharray="4 3"
                        />
                      )}
                      {learningCurveGeometry.modelPath && (
                        <path
                          d={learningCurveGeometry.modelPath}
                          fill="none"
                          stroke="#15803d"
                          strokeWidth="2.3"
                          strokeLinejoin="round"
                          strokeLinecap="round"
                        />
                      )}

                      {learningCurveGeometry.plotted.map((p) => (
                        <circle
                          key={p.point.step}
                          cx={p.x}
                          cy={p.yModel}
                          r={hoverTrendIdx === p.idx ? 5 : 3.2}
                          fill="#15803d"
                          stroke="#ffffff"
                          strokeWidth="1.5"
                          className="cursor-pointer"
                          onMouseEnter={() => setHoverTrendIdx(p.idx)}
                        />
                      ))}
                    </svg>
                    <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                      <span>Solid green: Learned SGD model accuracy</span>
                      <span>Dashed slate: Kalshi odds favorite baseline</span>
                    </div>
                  </>
                )}
              </div>
            </section>

            <section className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Learned Signal Weights (Online Gradient Updates)
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Updated automatically after every settled right/wrong prediction via L2-regularized
                  logistic SGD
                </p>
              </div>

              <div className="mt-4 space-y-3.5">
                {ledger.weights.map((w) => {
                  const pct = Math.min(100, (Math.abs(w.current_weight) / maxWeightAbs) * 100);
                  const initPct = Math.min(100, (Math.abs(w.initial_weight) / maxWeightAbs) * 100);
                  return (
                    <div key={w.key} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-slate-900">{w.label}</span>
                        <div className="font-mono tabular-nums flex items-center gap-2.5">
                          <span className="text-slate-400">init {w.initial_weight.toFixed(3)}</span>
                          <span className="font-semibold text-slate-900">
                            {w.current_weight.toFixed(3)}
                          </span>
                          <span
                            className={`text-[11px] font-medium ${
                              w.delta > 0
                                ? 'text-emerald-700'
                                : w.delta < 0
                                  ? 'text-red-700'
                                  : 'text-slate-400'
                            }`}
                          >
                            {w.delta > 0 ? `+${w.delta.toFixed(3)}` : w.delta.toFixed(3)}
                          </span>
                        </div>
                      </div>
                      <div className="relative h-2 w-full bg-slate-100 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-emerald-700 rounded-full transition-all duration-300"
                          style={{ width: `${Math.max(4, pct)}%` }}
                        />
                        <div
                          className="absolute inset-y-0 w-0.5 bg-slate-500"
                          style={{ left: `${initPct}%` }}
                          title={`Initial weight ${w.initial_weight.toFixed(3)}`}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-500 font-mono tabular-nums">
                <span>Vertical tick marks initial prior weight</span>
                <span>Last update: {formatShortDateTime(ledger.updated_at)}</span>
              </div>
            </section>
          </div>
        </>
      )}

      {overview && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          <section className="bg-white border border-slate-200 rounded-xl p-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-semibold text-slate-900">
                  Pre-Match Odds Calibration Curve
                </h3>
                <p className="mt-0.5 text-xs text-slate-500">
                  Realized win rate of all graded rows vs. Kalshi opening implied probability across{' '}
                  {overview.calibrated_sample_size} sampled matches
                </p>
              </div>
              {hoveredPoint && (
                <div className="text-right text-xs font-mono tabular-nums">
                  <div className="font-semibold text-slate-900">
                    {hoveredPoint.bucket.bucket}: {hoveredPoint.bucket.actual_win_rate}% won
                  </div>
                  <div className="text-[11px] text-slate-500">
                    n={hoveredPoint.bucket.sample_size} · bias{' '}
                    {hoveredPoint.bucket.bias >= 0
                      ? `+${hoveredPoint.bucket.bias}%`
                      : `${hoveredPoint.bucket.bias}%`}
                  </div>
                </div>
              )}
            </div>

            <div className="mt-4">
              <svg
                viewBox={`0 0 ${calibrationGeometry.width} ${calibrationGeometry.height}`}
                className="w-full h-auto overflow-visible select-none"
                onMouseLeave={() => setHoverBucketIdx(null)}
              >
                {[0, 25, 50, 75, 100].map((pct) => {
                  const y = calibrationGeometry.toY(pct);
                  const x = calibrationGeometry.toX(pct);
                  return (
                    <g key={pct}>
                      <line
                        x1={calibrationGeometry.padL}
                        x2={calibrationGeometry.width - calibrationGeometry.padR}
                        y1={y}
                        y2={y}
                        stroke="#e2e8f0"
                        strokeDasharray="3 3"
                      />
                      <text
                        x={calibrationGeometry.padL - 8}
                        y={y + 3.5}
                        textAnchor="end"
                        className="fill-slate-400 text-[10px] font-mono tabular-nums"
                      >
                        {pct}%
                      </text>
                      <text
                        x={x}
                        y={calibrationGeometry.height - 10}
                        textAnchor="middle"
                        className="fill-slate-400 text-[10px] font-mono tabular-nums"
                      >
                        {pct}%
                      </text>
                    </g>
                  );
                })}

                <line
                  x1={calibrationGeometry.toX(0)}
                  y1={calibrationGeometry.toY(0)}
                  x2={calibrationGeometry.toX(100)}
                  y2={calibrationGeometry.toY(100)}
                  stroke="#94a3b8"
                  strokeWidth="1.5"
                  strokeDasharray="5 4"
                />

                {calibrationGeometry.lineD && (
                  <path
                    d={calibrationGeometry.lineD}
                    fill="none"
                    stroke="#15803d"
                    strokeWidth="2.2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                  />
                )}

                {calibrationGeometry.points.map((pt) => {
                  const isHover = hoverBucketIdx === pt.idx;
                  return (
                    <g
                      key={pt.bucket.bucket}
                      onMouseEnter={() => setHoverBucketIdx(pt.idx)}
                      className="cursor-pointer"
                    >
                      <circle
                        cx={pt.x}
                        cy={pt.y}
                        r={isHover ? 6.5 : 5}
                        fill="#15803d"
                        stroke="#ffffff"
                        strokeWidth="2"
                      />
                    </g>
                  );
                })}
              </svg>
              <div className="mt-1 flex items-center justify-between text-[11px] text-slate-500">
                <span>
                  Favorite win rate {overview.favorite_win_rate ?? '—'}% · Upset rate{' '}
                  {overview.upset_rate ?? '—'}%
                </span>
                <span>Avg swing {formatCents(overview.avg_in_play_swing)}</span>
              </div>
            </div>
          </section>

          <section className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Tour Volume, Upset Rate & Volatility
              </h3>
              <p className="mt-0.5 text-xs text-slate-500">
                Empirical breakdown by tour across {overview.total_settled_matches} settled matches
              </p>
            </div>

            <div className="mt-4 space-y-3.5">
              {tour_stats.map((t) => {
                const widthPct = Math.max(4, (t.total_volume / maxTourVol) * 100);
                return (
                  <div key={t.tour_group} className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <div className="flex items-center gap-2">
                        <span className="font-medium text-slate-900">{t.tour_group}</span>
                        <span className="text-slate-400" aria-hidden="true">
                          ·
                        </span>
                        <span className="font-mono tabular-nums text-slate-500">
                          {t.matches_count} matches
                        </span>
                      </div>
                      <div className="font-mono tabular-nums text-slate-700 flex items-center gap-3">
                        <span>
                          {t.upset_rate !== null ? `Upset ${t.upset_rate}%` : 'No swing sample'}
                        </span>
                        <span className="font-semibold text-slate-900">
                          {formatContracts(t.total_volume)}
                        </span>
                      </div>
                    </div>
                    <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden">
                      <div
                        className="h-full bg-emerald-700 rounded-full"
                        style={{ width: `${widthPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="mt-5 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
              <span>Total Settled Volume</span>
              <span className="font-semibold text-slate-900">
                {formatContracts(overview.total_historical_volume)} contracts
              </span>
            </div>
          </section>
        </div>
      )}

      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        <div className="px-5 py-3.5 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3 bg-slate-50/50">
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
              <button
                type="button"
                onClick={() => setSubTab('ledger')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  subTab === 'ledger'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Right / Wrong Ledger ({filteredLedger.length})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('portfolio')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  subTab === 'portfolio'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Portfolio Trades ({filteredPortfolioTrades.length})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('matches')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  subTab === 'matches'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Settled Matches ({filteredMatches.length})
              </button>
              <button
                type="button"
                onClick={() => setSubTab('players')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  subTab === 'players'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Player W–L ({filteredPlayers.length})
              </button>
            </div>

            {subTab === 'ledger' && (
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto">
                {(
                  [
                    { id: 'graded', label: `Graded (${outcomeCounts.graded})` },
                    { id: 'right', label: `Right (${outcomeCounts.right})` },
                    { id: 'wrong', label: `Wrong (${outcomeCounts.wrong})` },
                    { id: 'pending', label: `Pending (${outcomeCounts.pending})` },
                    { id: 'ALL', label: `All (${outcomeCounts.all})` },
                  ] as Array<{ id: OutcomeFilter; label: string }>
                ).map((o) => (
                  <button
                    key={o.id}
                    type="button"
                    onClick={() => setOutcomeFilter(o.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      outcomeFilter === o.id
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {o.label}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg overflow-x-auto">
            {['ALL', 'ATP', 'WTA', 'Challenger', 'ITF', 'Team & Exhibition'].map((tour) => (
              <button
                key={tour}
                type="button"
                onClick={() => setTourFilter(tour)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  tourFilter === tour
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                {tour === 'ALL' ? 'All Tours' : tour}
              </button>
            ))}
          </div>
        </div>

        {subTab === 'ledger' && (
          <div className="overflow-x-auto max-h-[560px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 z-10">
                <tr className="text-[11px] font-medium text-slate-500">
                  <th className="py-2.5 px-4">Matchup & Angle</th>
                  <th className="py-2.5 px-4">Predicted Pick</th>
                  <th className="py-2.5 px-4 text-right">Model vs Kalshi</th>
                  <th className="py-2.5 px-4">Actual Winner</th>
                  <th className="py-2.5 px-4">Outcome</th>
                  <th className="py-2.5 px-4 text-right">Brier Err</th>
                  <th className="py-2.5 px-4 text-right">Tracked</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredLedger.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-slate-500">
                      No prediction records match your current filter.
                    </td>
                  </tr>
                ) : (
                  filteredLedger.map((r) => {
                    const isSelected = selectedTicker === r.player_a_ticker;
                    const pA = cleanPlayerName(r.player_a_name);
                    const pB = cleanPlayerName(r.player_b_name);
                    const predWinner = cleanPlayerName(r.predicted_winner);
                    const actualWinner = r.actual_winner ? cleanPlayerName(r.actual_winner) : null;
                    const pickedA = tennisNamesMatch(predWinner, pA);
                    const pickProb = pickedA
                      ? r.predicted_prob_a
                      : Math.round((100 - r.predicted_prob_a) * 10) / 10;
                    const kalshiPickProb = pickedA
                      ? r.kalshi_prob_a
                      : Math.round((100 - r.kalshi_prob_a) * 10) / 10;

                    return (
                      <tr
                        key={r.event_ticker}
                        onClick={() => onSelectMarket(r.player_a_ticker, r.series_ticker)}
                        className={`transition-colors cursor-pointer ${
                          isSelected ? 'bg-emerald-50/70' : 'hover:bg-slate-50'
                        }`}
                      >
                        <td className="py-2.5 px-4">
                          <div className="font-medium text-slate-900">{r.title}</div>
                          <div className="text-[11px] text-slate-500">
                            {r.tour_group}
                            <span className="mx-1.5" aria-hidden="true">
                              ·
                            </span>
                            {r.top_angle}
                            <span className="mx-1.5" aria-hidden="true">
                              ·
                            </span>
                            <span className="font-mono text-slate-400">
                              {r.source === 'live_auto' ? 'Live Auto' : 'Walk-Forward'}
                            </span>
                          </div>
                          {(r.player_a_stats || r.player_b_stats) && (
                            <div className="mt-1 space-y-0.5 text-[10px] font-mono text-slate-400">
                              {r.player_a_stats && formatPlayerStatParts(r.player_a_stats).length > 0 && (
                                <div className="truncate">
                                  <span className="font-sans font-medium text-slate-600">
                                    {pA}:
                                  </span>{' '}
                                  {formatPlayerStatParts(r.player_a_stats).slice(0, 6).join(' · ')}
                                </div>
                              )}
                              {r.player_b_stats && formatPlayerStatParts(r.player_b_stats).length > 0 && (
                                <div className="truncate">
                                  <span className="font-sans font-medium text-slate-600">
                                    {pB}:
                                  </span>{' '}
                                  {formatPlayerStatParts(r.player_b_stats).slice(0, 6).join(' · ')}
                                </div>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-4 font-medium text-slate-900 whitespace-nowrap">
                          {predWinner}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                          <span className="font-sans text-slate-500 mr-1.5">
                            {formatPlayerShortName(predWinner)}
                          </span>
                          <span className="font-semibold text-slate-900">{pickProb}%</span>
                          <span className="text-slate-400"> vs {kalshiPickProb}¢</span>
                        </td>
                        <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                          {actualWinner || 'In Play / Open'}
                        </td>
                        <td className="py-2.5 px-4 whitespace-nowrap font-semibold">
                          {r.status === 'right' && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px]">
                              Right
                            </span>
                          )}
                          {r.status === 'wrong' && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded bg-red-50 text-red-700 border border-red-200 text-[11px]">
                              Wrong
                            </span>
                          )}
                          {r.status === 'pending' && (
                            <span className="text-slate-500 font-medium">Pending</span>
                          )}
                          {r.status === 'walkover' && (
                            <span className="inline-flex items-center px-2 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[11px]">
                              Walkover
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                          {r.brier_error !== null ? r.brier_error.toFixed(3) : '—'}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                          {formatShortDateTime(r.graded_at || r.created_at)}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {subTab === 'portfolio' && (
          <div className="overflow-x-auto max-h-[560px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 z-10">
                <tr className="text-[11px] font-medium text-slate-500">
                  <th className="py-2.5 px-4">Time</th>
                  <th className="py-2.5 px-3">Type</th>
                  <th className="py-2.5 px-4">Match & Player</th>
                  <th className="py-2.5 px-3 text-right">Size</th>
                  <th className="py-2.5 px-3 text-right">Price</th>
                  <th className="py-2.5 px-3 text-right">Fee</th>
                  <th className="py-2.5 px-3 text-right">Cash Impact</th>
                  <th className="py-2.5 px-4 text-right">Realized P&L</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredPortfolioTrades.length === 0 ? (
                  <tr>
                    <td colSpan={8} className="py-8 text-center text-slate-500">
                      No paper trading executions match your current filter.
                    </td>
                  </tr>
                ) : (
                  filteredPortfolioTrades.map((tr: PaperTradeExecution) => {
                    const isEntry = tr.action === 'BUY';
                    const isWin = tr.action === 'TAKE_PROFIT' || tr.action === 'SETTLED_WIN';
                    const isLoss = tr.action === 'STOP_LOSS' || tr.action === 'SETTLED_LOSS';
                    const badgeCls = isEntry
                      ? 'bg-sky-50 text-sky-800 border-sky-200'
                      : isWin
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : isLoss
                          ? 'bg-red-50 text-red-800 border-red-200'
                          : 'bg-slate-100 text-slate-700 border-slate-200';

                    return (
                      <tr
                        key={tr.id}
                        onClick={() => onSelectMarket(tr.market_ticker, tr.series_ticker)}
                        className="hover:bg-slate-50 cursor-pointer transition-colors"
                      >
                        <td className="py-2.5 px-4 whitespace-nowrap text-slate-500 font-mono text-[11px]">
                          {formatShortDateTime(tr.ts)}
                        </td>
                        <td className="py-2.5 px-3 whitespace-nowrap">
                          <span className={`inline-block px-2 py-0.5 text-[10px] font-bold rounded border ${badgeCls}`}>
                            {tr.action.replace('_', ' ')}
                          </span>
                        </td>
                        <td className="py-2.5 px-4">
                          <div className="font-semibold text-slate-900">
                            {tr.player_name} <span className="font-normal text-slate-500">vs {tr.opponent_name}</span>
                          </div>
                          <div className="text-[11px] text-slate-500 truncate max-w-[340px]">
                            <span className="font-medium text-slate-600 mr-1.5">{tr.tour_group}</span>
                            {tr.note}
                          </div>
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 font-semibold">
                          {tr.contracts}x
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-900 font-medium">
                          {tr.price_cents}¢
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500">
                          {formatUsdShort(tr.fee_cents)}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right font-mono tabular-nums font-semibold ${
                            tr.net_cash_impact_cents > 0
                              ? 'text-emerald-700'
                              : tr.net_cash_impact_cents < 0
                                ? 'text-slate-700'
                                : 'text-slate-500'
                          }`}
                        >
                          {tr.net_cash_impact_cents >= 0 ? '+' : ''}
                          {formatUsdShort(tr.net_cash_impact_cents)}
                        </td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums whitespace-nowrap">
                          {tr.realized_pnl_cents !== null ? (
                            <span
                              className={`font-bold ${
                                tr.realized_pnl_cents > 0
                                  ? 'text-emerald-700'
                                  : tr.realized_pnl_cents < 0
                                    ? 'text-red-700'
                                    : 'text-slate-600'
                              }`}
                            >
                              {tr.realized_pnl_cents >= 0 ? '+' : ''}
                              {formatUsdShort(tr.realized_pnl_cents)}
                              {tr.roi_pct !== null && (
                                <span className="text-[10px] ml-1 font-normal text-slate-500">
                                  ({tr.roi_pct >= 0 ? '+' : ''}
                                  {tr.roi_pct}%)
                                </span>
                              )}
                            </span>
                          ) : (
                            <span className="text-slate-400 font-mono">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {subTab === 'matches' && (
          <div className="overflow-x-auto max-h-[540px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 z-10">
                <tr className="text-[11px] font-medium text-slate-500">
                  <th className="py-2.5 px-4">Matchup</th>
                  <th className="py-2.5 px-4">Tour</th>
                  <th className="py-2.5 px-4">Winner</th>
                  <th className="py-2.5 px-4 text-right">Pre-Match</th>
                  <th className="py-2.5 px-4 text-right">Swing</th>
                  <th className="py-2.5 px-4 text-right">Volume</th>
                  <th className="py-2.5 px-4 text-right">Settled</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredMatches.map((m) => {
                  const isSelected = m.winner_ticker !== null && selectedTicker === m.winner_ticker;
                  const winName = cleanPlayerName(m.winner);
                  const loseName = m.loser && m.loser !== '—' ? cleanPlayerName(m.loser) : '—';
                  const winStats = playerLookup.get(normalizeTennisName(winName));
                  const loseStats = loseName !== '—' ? playerLookup.get(normalizeTennisName(loseName)) : undefined;
                  return (
                    <tr
                      key={m.event_ticker}
                      onClick={() =>
                        m.winner_ticker && onSelectMarket(m.winner_ticker, m.series_ticker)
                      }
                      className={`transition-colors cursor-pointer ${
                        isSelected ? 'bg-emerald-50/70' : 'hover:bg-slate-50'
                      }`}
                    >
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-slate-900">{m.title}</div>
                        <div className="font-mono text-[11px] text-slate-400 flex flex-wrap items-center gap-x-2">
                          <span>{m.event_ticker}</span>
                          {winStats && (
                            <span>
                              · {formatPlayerShortName(winName)} Elo {Math.round(winStats.elo_rating)} ({winStats.wins}W–{winStats.losses}L)
                            </span>
                          )}
                          {loseStats && (
                            <span>
                              · {formatPlayerShortName(loseName)} Elo {Math.round(loseStats.elo_rating)} ({loseStats.wins}W–{loseStats.losses}L)
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">
                        {m.tour_group}
                      </td>
                      <td className="py-2.5 px-4 whitespace-nowrap">
                        <span
                          className={`font-medium ${
                            m.is_walkover ? 'text-amber-700' : 'text-emerald-700'
                          }`}
                        >
                          {winName}
                        </span>
                        {m.is_upset && (
                          <span className="ml-1.5 text-[11px] text-amber-700 font-medium">
                            · Upset
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {m.winner_pre_match_prob !== null ? (
                          <span>
                            <span className="font-sans text-slate-500 mr-1.5">
                              {formatPlayerShortName(winName)}
                            </span>
                            {m.winner_pre_match_prob}¢
                          </span>
                        ) : m.is_walkover ? (
                          'Walkover'
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                        {m.in_play_swing !== null ? formatCents(m.in_play_swing) : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                        {formatContracts(m.total_volume)}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatShortDateTime(m.settled_ts)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        {subTab === 'players' && (
          <div className="overflow-x-auto max-h-[540px] overflow-y-auto">
            <table className="w-full text-left border-collapse">
              <thead className="sticky top-0 bg-slate-50 border-b border-slate-200 z-10">
                <tr className="text-[11px] font-medium text-slate-500">
                  <th className="py-2.5 px-4">Player</th>
                  <th className="py-2.5 px-4">Tours</th>
                  <th className="py-2.5 px-4 text-right">Elo</th>
                  <th className="py-2.5 px-4 text-right">Rank / Peak</th>
                  <th className="py-2.5 px-4 text-right">2026 Season / Prize</th>
                  <th className="py-2.5 px-4">Bio (Age · Ht · Wt · Hand)</th>
                  <th className="py-2.5 px-4 text-right">Kalshi W–L</th>
                  <th className="py-2.5 px-4 text-right">Win %</th>
                  <th className="py-2.5 px-4 text-right">WO</th>
                  <th className="py-2.5 px-4 text-right">Settled Vol</th>
                  <th className="py-2.5 px-4 text-right">Last Match</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {filteredPlayers.map((p) => {
                  const bioParts = [
                    p.bio?.age ? `Age ${p.bio.age}` : null,
                    p.bio?.height_display || (p.bio?.height_inches ? `${p.bio.height_inches}"` : null),
                    p.bio?.weight_lbs ? `${p.bio.weight_lbs} lb` : null,
                    p.bio?.hand || null,
                    p.bio?.debut_year ? `Pro ${p.bio.debut_year}` : null,
                  ].filter(Boolean);

                  return (
                    <tr key={p.player} className="hover:bg-slate-50 transition-colors">
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-slate-900 whitespace-nowrap">{p.player}</div>
                        {p.bio?.country && (
                          <div className="text-[11px] text-slate-400">{p.bio.country}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">
                        {p.tours.join(' · ')}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                        {Math.round(p.elo_rating)}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {p.bio?.rank
                          ? `#${p.bio.rank}${p.bio.career_high_rank ? ` (Pk #${p.bio.career_high_rank})` : ''}`
                          : p.bio?.career_high_rank
                            ? `Pk #${p.bio.career_high_rank}`
                            : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700 whitespace-nowrap">
                        {p.bio?.season_wins !== null &&
                        p.bio?.season_wins !== undefined &&
                        p.bio?.season_losses !== null &&
                        p.bio?.season_losses !== undefined
                          ? `${p.bio.season_wins}–${p.bio.season_losses}${p.bio.season_prize_usd ? ` · ${formatUsdShort(p.bio.season_prize_usd)}` : ''}`
                          : p.bio?.season_prize_usd
                            ? formatUsdShort(p.bio.season_prize_usd)
                            : '—'}
                      </td>
                      <td className="py-2.5 px-4 font-mono text-[11px] text-slate-600 whitespace-nowrap">
                        {bioParts.length > 0 ? bioParts.join(' · ') : '—'}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-900 whitespace-nowrap">
                        {p.wins}–{p.losses}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700">
                        {p.win_rate}%
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500">
                        {p.walkovers}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-700">
                        {formatContracts(p.total_volume)}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                        {formatShortDateTime(p.last_match_date)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
