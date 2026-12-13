import React, { useMemo, useState } from 'react';
import {
  ArrowDownRight,
  ArrowUpRight,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  Filter,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import type {
  PaperPortfolioResponse,
  PaperPosition,
  PaperPositionStatus,
  PaperTradeAction,
  PaperTradeExecution,
} from '../types/kalshi';
import { formatRelativeSeconds, formatShortDateTime } from '../utils/format';

interface PaperTradingViewProps {
  portfolio: PaperPortfolioResponse | null;
  loading: boolean;
  actionPending: boolean;
  selectedTicker: string | null;
  onSelectMarket: (ticker: string, seriesTicker: string) => void;
  onToggleBot: () => void;
  onRunTick: () => void;
  onResetPortfolio: () => void;
}

type PortfolioTab = 'all' | 'open' | 'closed';

function holdDuration(openedAt: string, closedAt: string | null): string {
  if (!closedAt) return '—';
  const ms = Date.parse(closedAt) - Date.parse(openedAt);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m ${totalSeconds % 60}s`;
}

function formatUsdCents(cents: number, signed = false): string {
  const absDollars = (Math.abs(cents) / 100).toFixed(2);
  if (cents < 0) return `-$${absDollars}`;
  if (signed && cents > 0) return `+$${absDollars}`;
  return `$${absDollars}`;
}

// A settlement position takes its target when the bid pays it and has no stop:
// it rides to the result only while the target is unmet. The server marks every
// such lane with exit_style 'settlement', so one check keeps the page from
// showing a stop that the exit engine will never use.
function holdsToResult(pos: PaperPosition): boolean {
  return pos.exit_style === 'settlement';
}

function actionMeta(action: PaperTradeAction): { label: string; badgeCls: string } {
  switch (action) {
    case 'BUY':
      return { label: 'BUY YES', badgeCls: 'bg-sky-50 text-sky-800 border-sky-200' };
    case 'TAKE_PROFIT':
      return { label: 'TAKE-PROFIT', badgeCls: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'STOP_LOSS':
      return { label: 'STOP-LOSS', badgeCls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'TRAILING_STOP':
      return { label: 'TRAILING STOP', badgeCls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'TIMEOUT_EXIT':
      return { label: 'MAKER TIMEOUT', badgeCls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'SETTLED_WIN':
      return { label: 'SETTLED WIN', badgeCls: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'SETTLED_LOSS':
      return { label: 'SETTLED LOSS', badgeCls: 'bg-red-50 text-red-800 border-red-200' };
    case 'VOID_REFUND':
      return { label: 'VOID REFUND', badgeCls: 'bg-slate-100 text-slate-700 border-slate-200' };
    default:
      return { label: action, badgeCls: 'bg-slate-100 text-slate-700 border-slate-200' };
  }
}

function statusMeta(status: PaperPositionStatus): { label: string; cls: string } {
  switch (status) {
    case 'settled_win':
      return { label: 'Settled Win', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'exited_tp':
      return { label: 'Take-Profit', cls: 'bg-emerald-50 text-emerald-800 border-emerald-200' };
    case 'settled_loss':
      return { label: 'Settled Loss', cls: 'bg-red-50 text-red-800 border-red-200' };
    case 'exited_sl':
      return { label: 'Stop-Loss', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'exited_trail':
      return { label: 'Trailing Stop', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'exited_timeout':
      return { label: 'Maker Timeout', cls: 'bg-amber-50 text-amber-800 border-amber-200' };
    case 'void_refund':
      return { label: 'Void Refund', cls: 'bg-slate-100 text-slate-700 border-slate-200' };
    default:
      return { label: 'Open', cls: 'bg-sky-50 text-sky-800 border-sky-200' };
  }
}

export const PaperTradingView: React.FC<PaperTradingViewProps> = ({
  portfolio,
  loading,
  actionPending,
  selectedTicker,
  onSelectMarket,
  onToggleBot,
  onRunTick,
  onResetPortfolio,
}) => {
  const [activeTab, setActiveTab] = useState<PortfolioTab>('all');
  const [confirmReset, setConfirmReset] = useState(false);
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [tourFilter, setTourFilter] = useState<string>('ALL');
  const [expandedClosedId, setExpandedClosedId] = useState<string | null>(null);

  const equityChart = useMemo(() => {
    const pts = portfolio?.equity_curve || [];
    const width = 640;
    const height = 185;
    const padL = 52;
    const padR = 16;
    const padT = 16;
    const padB = 26;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    const baseline = portfolio?.starting_bankroll_cents ?? 1000;
    const values = pts.map((p) => p.equity_cents);
    values.push(baseline);

    const rawMin = Math.min(...values);
    const rawMax = Math.max(...values);
    const padRange = Math.max(40, Math.round((rawMax - rawMin) * 0.25));
    const minY = Math.max(0, rawMin - padRange);
    const maxY = rawMax + padRange;
    const spanY = Math.max(50, maxY - minY);

    const toX = (idx: number) =>
      pts.length <= 1 ? padL + innerW / 2 : padL + (idx / (pts.length - 1)) * innerW;
    const toY = (cents: number) => padT + ((maxY - cents) / spanY) * innerH;

    const plotted = pts.map((pt, idx) => ({
      idx,
      point: pt,
      x: toX(idx),
      y: toY(pt.equity_cents),
    }));

    const lineD = plotted
      .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
      .join(' ');

    const baselineY = toY(baseline);
    const areaD =
      plotted.length > 1
        ? `${lineD} L ${plotted[plotted.length - 1].x.toFixed(1)} ${(padT + innerH).toFixed(1)} L ${plotted[0].x.toFixed(1)} ${(padT + innerH).toFixed(1)} Z`
        : '';

    const yTicks = [minY, Math.round((minY + maxY) / 2), maxY];

    return { width, height, padL, padR, padT, padB, innerW, innerH, baselineY, plotted, lineD, areaD, yTicks, toY };
  }, [portfolio]);

  // Derived & Filtered Trade History
  const filteredTrades = useMemo(() => {
    const all = portfolio?.trade_history || [];
    const q = searchQuery.trim().toLowerCase();
    return all.filter((tr) => {
      if (tourFilter !== 'ALL' && tr.tour_group !== tourFilter) return false;
      if (!q) return true;
      return (
        tr.player_name.toLowerCase().includes(q) ||
        tr.opponent_name.toLowerCase().includes(q) ||
        tr.event_ticker.toLowerCase().includes(q) ||
        tr.market_ticker.toLowerCase().includes(q) ||
        tr.action.toLowerCase().includes(q) ||
        tr.note.toLowerCase().includes(q)
      );
    });
  }, [portfolio?.trade_history, searchQuery, tourFilter]);

  // Derived & Filtered Open Positions
  const filteredOpen = useMemo(() => {
    const all = portfolio?.open_positions || [];
    const q = searchQuery.trim().toLowerCase();
    return all.filter((pos) => {
      if (tourFilter !== 'ALL' && pos.tour_group !== tourFilter) return false;
      if (!q) return true;
      return (
        pos.player_name.toLowerCase().includes(q) ||
        pos.opponent_name.toLowerCase().includes(q) ||
        pos.title.toLowerCase().includes(q) ||
        pos.market_ticker.toLowerCase().includes(q)
      );
    });
  }, [portfolio?.open_positions, searchQuery, tourFilter]);

  // Derived & Filtered Closed Positions
  const filteredClosed = useMemo(() => {
    const all = portfolio?.closed_positions || [];
    const q = searchQuery.trim().toLowerCase();
    return all.filter((pos) => {
      if (tourFilter !== 'ALL' && pos.tour_group !== tourFilter) return false;
      if (!q) return true;
      return (
        pos.player_name.toLowerCase().includes(q) ||
        pos.opponent_name.toLowerCase().includes(q) ||
        pos.title.toLowerCase().includes(q) ||
        pos.market_ticker.toLowerCase().includes(q)
      );
    });
  }, [portfolio?.closed_positions, searchQuery, tourFilter]);

  const handleExportCsv = () => {
    const trades = portfolio?.trade_history || [];
    if (trades.length === 0) return;
    const header = [
      'Trade ID',
      'Timestamp',
      'Action',
      'Player',
      'Opponent',
      'Tour',
      'Contracts',
      'Price (cents)',
      'Fee ($)',
      'Cash Impact ($)',
      'Realized P&L ($)',
      'ROI %',
      'Market Ticker',
      'Notes',
    ].join(',');

    const rows = trades.map((t) =>
      [
        t.id,
        `"${t.ts}"`,
        t.action,
        `"${t.player_name}"`,
        `"${t.opponent_name}"`,
        t.tour_group,
        t.contracts,
        t.price_cents,
        (t.fee_cents / 100).toFixed(2),
        (t.net_cash_impact_cents / 100).toFixed(2),
        t.realized_pnl_cents !== null ? (t.realized_pnl_cents / 100).toFixed(2) : '',
        t.roi_pct !== null ? t.roi_pct : '',
        t.market_ticker,
        `"${t.note.replace(/"/g, '""')}"`,
      ].join(',')
    );

    const blob = new Blob([[header, ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `court_tape_paper_trades_${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (loading && !portfolio) {
    return (
      <div className="space-y-4">
        <div className="h-24 bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="h-56 bg-white border border-slate-200 rounded-xl animate-pulse" />
        <div className="h-64 bg-white border border-slate-200 rounded-xl animate-pulse" />
      </div>
    );
  }

  if (!portfolio) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-3">
        <p className="text-sm font-semibold text-slate-800">Paper trading engine unavailable</p>
        <button
          type="button"
          onClick={onRunTick}
          className="px-4 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 cursor-pointer"
        >
          Initialize $10.00 Portfolio
        </button>
      </div>
    );
  }

  const netPositive = portfolio.net_pnl_cents >= 0;
  const deployedPct =
    portfolio.book_equity_cents > 0
      ? Math.round(
          ((portfolio.open_positions.reduce((s, p) => s + p.total_cost_cents, 0)) /
            portfolio.book_equity_cents) *
            100
        )
      : 0;
  const hoveredPt =
    hoverIdx !== null ? equityChart.plotted.find((p) => p.idx === hoverIdx) || null : null;

  const allTradesCount = portfolio.trade_history?.length || 0;
  const openCount = portfolio.open_positions.length;
  const closedCount = portfolio.closed_positions.length;

  return (
    <div className="space-y-5">
      {/* Control Header */}
      <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2.5">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 text-xs font-semibold rounded-md border ${
                portfolio.bot_enabled
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : 'bg-slate-100 text-slate-700 border-slate-200'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  portfolio.bot_enabled ? 'bg-emerald-600 animate-pulse' : 'bg-slate-400'
                }`}
              />
              {portfolio.bot_enabled ? 'Autonomous Paper Bot Active' : 'Bot Paused'}
            </span>
            <span className="text-xs text-slate-500 font-mono tabular-nums">
              {portfolio.last_tick_at
                ? `Last scan ${formatRelativeSeconds(portfolio.last_tick_at)}`
                : 'Awaiting first scan'}
            </span>
          </div>
          {portfolio.last_action_summary && (
            <p className="text-xs text-slate-600 leading-relaxed">{portfolio.last_action_summary}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={actionPending}
            onClick={onToggleBot}
            className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border transition-colors cursor-pointer disabled:opacity-50 ${
              portfolio.bot_enabled
                ? 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                : 'bg-emerald-700 border-emerald-700 text-white hover:bg-emerald-800'
            }`}
          >
            {portfolio.bot_enabled ? <Pause className="w-3.5 h-3.5" /> : <Play className="w-3.5 h-3.5" />}
            <span>{portfolio.bot_enabled ? 'Pause Entries' : 'Resume Bot'}</span>
          </button>

          <button
            type="button"
            disabled={actionPending}
            onClick={onRunTick}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-slate-900 rounded-lg hover:bg-slate-800 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${actionPending ? 'animate-spin' : ''}`} />
            <span>Scan & Trade Now</span>
          </button>

          {!confirmReset ? (
            <button
              type="button"
              disabled={actionPending}
              onClick={() => setConfirmReset(true)}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 hover:text-red-700 transition-colors cursor-pointer disabled:opacity-50"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset $10</span>
            </button>
          ) : (
            <div className="inline-flex items-center gap-1.5 bg-red-50 border border-red-200 rounded-lg px-2 py-1">
              <span className="text-[11px] font-medium text-red-800">Reset to $10.00?</span>
              <button
                type="button"
                disabled={actionPending}
                onClick={() => {
                  setConfirmReset(false);
                  onResetPortfolio();
                }}
                className="px-2 py-1 text-[11px] font-semibold bg-red-700 text-white rounded hover:bg-red-800 cursor-pointer"
              >
                Confirm
              </button>
              <button
                type="button"
                onClick={() => setConfirmReset(false)}
                className="px-2 py-1 text-[11px] font-medium text-slate-600 hover:text-slate-900 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      </section>

      {/* Portfolio KPI Grid */}
      <section className="bg-white border border-slate-200 rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
        <div className="p-4 sm:p-5">
          <div className="text-xs text-slate-500">Total Equity ($10 Start)</div>
          <div className="mt-1 flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono tabular-nums text-slate-900">
              {formatUsdCents(portfolio.total_equity_cents)}
            </span>
            <span
              className={`inline-flex items-center gap-0.5 text-xs font-mono font-semibold tabular-nums ${
                netPositive ? 'text-emerald-700' : 'text-red-700'
              }`}
            >
              {netPositive ? <TrendingUp className="w-3.5 h-3.5" /> : <TrendingDown className="w-3.5 h-3.5" />}
              {formatUsdCents(portfolio.net_pnl_cents, true)} ({portfolio.roi_pct >= 0 ? '+' : ''}
              {portfolio.roi_pct}%)
            </span>
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="text-xs text-slate-500">Cash / Open MTM Value</div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
            {formatUsdCents(portfolio.cash_cents)}{' '}
            <span className="text-slate-400 font-normal">/</span>{' '}
            {formatUsdCents(portfolio.open_market_value_cents)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            {deployedPct}% capital deployed · {portfolio.stats.open_count} open ·{' '}
            {portfolio.rules.max_open_positions >= 100000 ? 'unlimited slots' : `${portfolio.rules.max_open_positions} slots`}
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="text-xs text-slate-500">Paper Fill Win Rate & Profit Factor</div>
          <div className="mt-1 text-lg font-semibold font-mono tabular-nums text-slate-900">
            {portfolio.stats.win_rate_pct !== null ? `${portfolio.stats.win_rate_pct}%` : '—'}
            <span className="ml-2 text-xs font-normal text-slate-500">
              PF{' '}
              {portfolio.stats.profit_factor !== null
                ? portfolio.stats.profit_factor >= 99
                  ? '∞'
                  : portfolio.stats.profit_factor.toFixed(2)
                : '—'}
            </span>
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            {portfolio.stats.wins}W–{portfolio.stats.losses}L · {portfolio.stats.take_profit_wins} take-profit
            wins · {portfolio.stats.early_sl} SL · {portfolio.stats.break_even} flat ·{' '}
            {portfolio.stats.closed_count} closed
          </div>
        </div>

        <div className="p-4 sm:p-5">
          <div className="text-xs text-slate-500">Realized P&L / Taker Fees</div>
          <div
            className={`mt-1 text-lg font-semibold font-mono tabular-nums ${
              portfolio.realized_pnl_cents >= 0 ? 'text-emerald-700' : 'text-red-700'
            }`}
          >
            {formatUsdCents(portfolio.realized_pnl_cents, true)}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 font-mono tabular-nums">
            Kalshi fees paid: {formatUsdCents(portfolio.total_fees_cents)}
          </div>
          <div className="mt-0.5 text-[10px] text-slate-400 font-mono tabular-nums">
            Archive: {portfolio.archive_stats?.archived_positions ?? 0} closed records saved
          </div>
        </div>
      </section>

      {/* Equity Curve + Risk Rules */}
      <section className="grid grid-cols-1 xl:grid-cols-[minmax(0,1.6fr)_minmax(260px,1fr)] gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5">
          <div className="flex items-center justify-between gap-3 mb-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Portfolio Equity Curve</h2>
              <p className="text-xs text-slate-500">
                Real live Bid mark-to-market minus Kalshi taker exit fees vs $10.00 baseline
              </p>
            </div>
            {hoveredPt && (
              <div className="text-right text-xs font-mono tabular-nums">
                <div className="font-semibold text-slate-900">
                  {formatUsdCents(hoveredPt.point.equity_cents)}
                </div>
                <div className="text-[11px] text-slate-500">
                  {formatShortDateTime(hoveredPt.point.ts)}
                </div>
              </div>
            )}
          </div>

          <div className="w-full overflow-x-auto">
            <svg
              viewBox={`0 0 ${equityChart.width} ${equityChart.height}`}
              className="w-full h-auto min-w-[420px]"
              onMouseLeave={() => setHoverIdx(null)}
            >
              {equityChart.yTicks.map((tick) => {
                const y = equityChart.toY(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={equityChart.padL}
                      x2={equityChart.width - equityChart.padR}
                      y1={y}
                      y2={y}
                      stroke="#e2e8f0"
                      strokeWidth={1}
                    />
                    <text
                      x={equityChart.padL - 8}
                      y={y + 4}
                      textAnchor="end"
                      className="fill-slate-500 text-[10px] font-mono"
                    >
                      {formatUsdCents(tick)}
                    </text>
                  </g>
                );
              })}

              {/* $10.00 Baseline */}
              <line
                x1={equityChart.padL}
                x2={equityChart.width - equityChart.padR}
                y1={equityChart.baselineY}
                y2={equityChart.baselineY}
                stroke="#94a3b8"
                strokeDasharray="4 4"
                strokeWidth={1.25}
              />

              {equityChart.areaD && (
                <path
                  d={equityChart.areaD}
                  fill={netPositive ? 'rgba(4, 120, 87, 0.08)' : 'rgba(185, 28, 28, 0.08)'}
                />
              )}

              {equityChart.lineD && (
                <path
                  d={equityChart.lineD}
                  fill="none"
                  stroke={netPositive ? '#047857' : '#b91c1c'}
                  strokeWidth={2.2}
                />
              )}

              {equityChart.plotted.map((pt) => (
                <g key={pt.idx}>
                  <circle
                    cx={pt.x}
                    cy={pt.y}
                    r={hoverIdx === pt.idx ? 4.5 : equityChart.plotted.length <= 20 ? 3 : 2}
                    fill={pt.point.equity_cents >= 1000 ? '#047857' : '#b91c1c'}
                    className="cursor-pointer"
                    onMouseEnter={() => setHoverIdx(pt.idx)}
                  />
                  <rect
                    x={pt.x - 8}
                    y={equityChart.padT}
                    width={16}
                    height={equityChart.innerH}
                    fill="transparent"
                    className="cursor-pointer"
                    onMouseEnter={() => setHoverIdx(pt.idx)}
                  />
                </g>
              ))}
            </svg>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-emerald-700" />
            <h2 className="text-sm font-semibold text-slate-900">Disciplined Risk & Fill Rules</h2>
          </div>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-2.5 text-xs">
            <div>
              <dt className="text-slate-500">Entry / Exit Pricing</dt>
              <dd className="font-mono font-semibold text-slate-900">
                Buy now at Ask (taker fee) · target or settlement exit
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Min Ask Edge / EV</dt>
              <dd className="font-mono font-semibold text-slate-900">
                +{portfolio.rules.min_ask_edge_cents}¢ / +{portfolio.rules.min_expected_roi_pct}% · buy-now lane +
                {portfolio.rules.instant_min_net_ev_cents ?? 2}¢ net EV
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Price & Spread Gate</dt>
              <dd className="font-mono font-semibold text-slate-900">
                {portfolio.rules.price_range_cents[0]}¢–{portfolio.rules.price_range_cents[1]}¢ (≤
                {portfolio.rules.max_spread_cents}¢) · buy-now lane: same price band · favourite lane:
                75¢–92¢, ≤3¢ spread, no edge or EV floor
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Sizing (Half-Kelly)</dt>
              <dd className="font-mono font-semibold text-slate-900">
                Max {portfolio.rules.max_risk_per_trade_pct}% / trade
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Exposure Cap</dt>
              <dd className="font-mono font-semibold text-slate-900">
                {portfolio.rules.max_deployed_pct}% max ·{' '}
                {portfolio.rules.max_open_positions >= 100000
                  ? 'unlimited positions'
                  : `${portfolio.rules.max_open_positions} positions`}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Value Lane</dt>
              <dd className="font-mono font-semibold text-slate-900">
                {portfolio.rules.value_lane_enabled === false
                  ? 'Off · no profitable replay setting'
                  : `On · same ${portfolio.rules.arb_entry_floor_cents ?? 40}¢ gate · pick confidence ≥68% · holds to result`}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Cross-Feed Arb Lane</dt>
              <dd className="font-mono font-semibold text-slate-900">
                {portfolio.rules.arb_lane_enabled === false
                  ? 'Off'
                  : `On · ${portfolio.rules.arb_entry_floor_cents ?? 40}¢–${
                      (portfolio.rules.arb_price_range_cents ?? portfolio.rules.price_range_cents)[1]
                    }¢ · model fair ≥${portfolio.rules.min_model_fair_prob ?? 50}% · edge cap ${
                      portfolio.rules.arb_max_edge_cents ?? 20
                    }¢ · ≤${portfolio.rules.arb_max_spread_cents ?? 3}¢ spread · ${
                      (portfolio.rules.arb_exit_bands ?? [])
                        .filter(
                          (b) =>
                            b.exit === 'maker' &&
                            b.hi >= (portfolio.rules.arb_entry_floor_cents ?? 30) &&
                            b.lo <=
                              (portfolio.rules.arb_price_range_cents ?? [0, 100])[1]
                        )
                        .map((b) => `maker ${b.lo}–${b.hi}¢`)
                        .join(', ') || 'hold to settlement'
                    }`}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Settlement Arb Fills</dt>
              <dd className="font-mono font-semibold text-slate-900">
                {portfolio.arb_exit_tags?.first_settlement ? (
                  <>
                    {portfolio.arb_exit_tags.first_settlement.market_ticker} @{' '}
                    {portfolio.arb_exit_tags.first_settlement.entry_price_cents}¢ ·{' '}
                    {formatShortDateTime(portfolio.arb_exit_tags.first_settlement.opened_at)}
                  </>
                ) : (
                  <>
                    None tagged yet · {portfolio.arb_exit_tags?.settlement_count ?? 0} tagged settlement /{' '}
                    {portfolio.arb_exit_tags?.maker_count ?? 0} maker /{' '}
                    {portfolio.arb_exit_tags?.legacy_settlement_count ?? 0} older arb fills held to
                    settlement
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Any-Time Lane</dt>
              <dd className="font-mono font-semibold text-slate-900">
                {portfolio.rules.anytime_enabled === false
                  ? 'Off'
                  : `Surge · ${(portfolio.rules.anytime_price_bands ?? [[30, 65]])
                      .map(([lo, hi]) => `${lo}–${hi}¢`)
                      .join(' / ')} · ≤${portfolio.rules.anytime_max_spread_cents ?? 4}¢ spread · ≥${
                      portfolio.rules.anytime_min_ask_depth ?? 50
                    } depth · ask edge ≤${portfolio.rules.anytime_max_ask_edge_cents ?? 15}¢`}
              </dd>
            </div>
            <div>
              <dt className="text-slate-500">Kalshi Taker Fee</dt>
              <dd className="font-mono font-semibold text-slate-900">7%·p·(1-p) modeled</dd>
            </div>
          </dl>
          <p className="text-[11px] text-slate-500 leading-relaxed pt-1 border-t border-slate-100">
Gate from 11 Dec: the entry price must be at least 40¢, the model must rate the side a favourite (55% or more), a plain value pick must reach 68% model confidence, the model edge may not exceed 10¢, and there is no extra fair margin. The confidence gate is measured on 139 settled picks that join a finished feed match: the 60–67.9% band wins 59% and the 68% band wins 86%, so the value lane abstains under 68%. On the 70/30 holdout that is 82.6% at the 60% floor and 88.2% at 68% (23 and 17 picks). The edge cap stays at 10¢ because a wider gap is model error, not confidence. A 40¢+ fill on the arb or value lane holds to the match result, so its recorded win is the settled win. The surge lane keeps its 8¢ gap over the bid and its own 10¢ ask-edge cap. The arb lane is a price gap, not a model pick, so the confidence gate does not touch it. Set PAPER_MIN_PICK_CONFIDENCE=0 to turn the gate off.
          </p>
          {portfolio?.gate_win_rate && (
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Replay of the closed book: the current rules accept{' '}
              {portfolio.gate_win_rate.accepted_all_lanes.fills} fills and win{' '}
              {portfolio.gate_win_rate.accepted_all_lanes.win_rate_pct}% of them (
              {portfolio.gate_win_rate.accepted_all_lanes.wins}W–
              {portfolio.gate_win_rate.accepted_all_lanes.losses}L). All{' '}
              {portfolio.gate_win_rate.all_fills.fills} closed fills win{' '}
              {portfolio.gate_win_rate.all_fills.win_rate_pct}%. A take-profit exit counts
              as a win here; a void refund and a break-even exit count as neither.
            </p>
          )}
          {portfolio?.gate_win_rate?.settlement && (
            <p className="text-[11px] text-slate-600 leading-relaxed">
              Real match results on the closed book: the current gate won{' '}
              {portfolio.gate_win_rate.settlement.new_gate.wins} of{' '}
              {portfolio.gate_win_rate.settlement.new_gate.settled} settled fills (
              {portfolio.gate_win_rate.settlement.new_gate.win_rate_pct}%) against a{' '}
              {portfolio.gate_win_rate.settlement.new_gate.price_implied_pct}% price baseline,
              and paid {portfolio.gate_win_rate.settlement.new_gate.hold_pnl_cents >= 0 ? '+' : ''}
              {portfolio.gate_win_rate.settlement.new_gate.hold_pnl_cents}¢ if every fill were held.
              The old 30¢/8¢ gate won {portfolio.gate_win_rate.settlement.old_gate.wins} of{' '}
              {portfolio.gate_win_rate.settlement.old_gate.settled} (
              {portfolio.gate_win_rate.settlement.old_gate.win_rate_pct}%). Every closed fill won{' '}
              {portfolio.gate_win_rate.settlement.all_fills.wins} of{' '}
              {portfolio.gate_win_rate.settlement.all_fills.settled} (
              {portfolio.gate_win_rate.settlement.all_fills.win_rate_pct}%). This line counts
              only fills that reached the match result, so a take-profit exit is not in it.
            </p>
          )}
        </div>
      </section>

      {/* Unified Portfolio History & Trades Ledger */}
      <section className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs">
        {/* Table Controls & Subtabs */}
        <div className="p-4 sm:p-5 border-b border-slate-200 flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
                { id: 'all', label: 'All Executions & Fills', count: allTradesCount },
                { id: 'open', label: 'Open Positions', count: openCount },
                { id: 'closed', label: 'Closed & Settled', count: closedCount },
              ] as Array<{ id: PortfolioTab; label: string; count: number }>
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id)}
                className={`inline-flex items-center gap-2 px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors cursor-pointer ${
                  activeTab === t.id
                    ? 'bg-slate-900 text-white shadow-xs'
                    : 'bg-slate-100 text-slate-600 hover:bg-slate-200 hover:text-slate-900'
                }`}
              >
                <span>{t.label}</span>
                <span
                  className={`px-1.5 py-0.2 rounded-full font-mono text-[10px] ${
                    activeTab === t.id ? 'bg-slate-800 text-slate-200' : 'bg-slate-200 text-slate-700'
                  }`}
                >
                  {t.count}
                </span>
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Filter trades..."
                className="pl-8 pr-3 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-slate-900"
              />
            </div>

            <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg text-xs">
              <Filter className="w-3 h-3 text-slate-400 ml-1.5 mr-0.5" />
              {['ALL', 'ITF', 'Challenger', 'ATP', 'WTA'].map((tour) => (
                <button
                  key={tour}
                  type="button"
                  onClick={() => setTourFilter(tour)}
                  className={`px-2 py-0.5 text-[11px] font-medium rounded transition-colors cursor-pointer ${
                    tourFilter === tour
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tour}
                </button>
              ))}
            </div>

            {allTradesCount > 0 && (
              <button
                type="button"
                onClick={handleExportCsv}
                title="Download complete paper trade ledger as CSV"
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-slate-500" />
                <span className="hidden sm:inline">Export CSV</span>
              </button>
            )}
          </div>
        </div>

        {/* TAB 1: ALL EXECUTIONS / TRADE ACTIVITY LOG */}
        {activeTab === 'all' && (
          <div>
            {filteredTrades.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500 space-y-1">
                <Clock className="w-5 h-5 text-slate-400 mx-auto mb-2" />
                <p className="font-semibold text-slate-700">No trade executions match your filters.</p>
                <p>The bot continuously checks open Kalshi markets every 10s for +6¢ edge opportunities.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                      <th className="py-2.5 px-4">Time</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-4">Match & Player</th>
                      <th className="py-2.5 px-3 text-right">Size</th>
                      <th className="py-2.5 px-3 text-right">Fill Price</th>
                      <th className="py-2.5 px-3 text-right">Fee</th>
                      <th className="py-2.5 px-3 text-right">Cash Impact</th>
                      <th className="py-2.5 px-4 text-right">Realized P&L</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {filteredTrades.map((tr: PaperTradeExecution) => {
                      const meta = actionMeta(tr.action);
                      const isEntry = tr.action === 'BUY';
                      return (
                        <tr
                          key={tr.id}
                          onClick={() => onSelectMarket(tr.market_ticker, tr.series_ticker)}
                          className="hover:bg-slate-50 cursor-pointer transition-colors group"
                        >
                          <td className="py-2.5 px-4 whitespace-nowrap text-slate-500 font-mono text-[11px]">
                            {formatShortDateTime(tr.ts)}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span
                              className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold rounded border ${meta.badgeCls}`}
                            >
                              {isEntry ? (
                                <ArrowDownRight className="w-3 h-3 text-sky-600" />
                              ) : (
                                <ArrowUpRight className="w-3 h-3" />
                              )}
                              <span>{meta.label}</span>
                            </span>
                          </td>
                          <td className="py-2.5 px-4">
                            <div className="font-semibold text-slate-900 group-hover:text-emerald-700 transition-colors">
                              {tr.player_name}{' '}
                              <span className="font-normal text-slate-500">vs {tr.opponent_name}</span>
                            </div>
                            <div className="text-[11px] text-slate-500 truncate max-w-[360px]">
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
                            {formatUsdCents(tr.fee_cents)}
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
                            {formatUsdCents(tr.net_cash_impact_cents, true)}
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
                                {formatUsdCents(tr.realized_pnl_cents, true)}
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
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* TAB 2: OPEN POSITIONS */}
        {activeTab === 'open' && (
          <div>
            {filteredOpen.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No open positions currently match your filter.
              </div>
            ) : (
              <div className="divide-y divide-slate-100">
                {filteredOpen.map((pos: PaperPosition) => {
                  const isSelected = selectedTicker === pos.market_ticker;
                  const pnl = pos.unrealized_pnl_cents ?? 0;
                  return (
                    <button
                      key={pos.id}
                      type="button"
                      onClick={() => onSelectMarket(pos.market_ticker, pos.series_ticker)}
                      className={`w-full text-left px-4 sm:px-5 py-3.5 transition-colors cursor-pointer hover:bg-slate-50 ${
                        isSelected ? 'bg-emerald-50/50' : ''
                      }`}
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-semibold text-slate-900">
                              {pos.contracts}x {pos.player_name} YES
                            </span>
                            <span className="px-1.5 py-0.5 text-[10px] font-medium bg-slate-100 text-slate-700 rounded">
                              {pos.tour_group}
                            </span>
                            {pos.entry_lane === 'arb' && (
                              <span
                                className={`px-1.5 py-0.5 text-[10px] font-semibold rounded border ${
                                  pos.exit_style === 'settlement'
                                    ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                                    : pos.exit_style === 'maker'
                                      ? 'bg-violet-50 text-violet-700 border-violet-200'
                                      : 'bg-white text-slate-500 border-slate-200'
                                }`}
                              >
                                {pos.exit_style === 'settlement'
                                  ? 'ARB · settlement hold'
                                  : pos.exit_style === 'maker'
                                    ? 'ARB · maker exit 20m'
                                    : 'ARB · exit untagged'}
                              </span>
                            )}
                            <span className="text-xs text-slate-500 truncate">
                              vs {pos.opponent_name}
                            </span>
                          </div>
                          <p className="mt-1 text-[11px] text-slate-500 line-clamp-1">{pos.rationale}</p>
                          {pos.hold_reason && (
                            <p className="mt-1 inline-flex flex-wrap items-center gap-1 px-1.5 py-0.5 rounded border border-amber-200 bg-amber-50 text-[10px] text-amber-800">
                              <span className="font-semibold">Holding past target</span>
                              <span>· {pos.hold_reason}</span>
                              {pos.trailing_stop_cents != null && (
                                <span className="text-slate-600">
                                  · trailing stop {pos.trailing_stop_cents}¢
                                </span>
                              )}
                            </p>
                          )}
                        </div>

                        <div className="flex items-center gap-5 shrink-0 font-mono tabular-nums">
                          <div className="text-right">
                            <div className="text-[11px] text-slate-500">Entry / Cost</div>
                            <div className="text-xs font-semibold text-slate-900">
                              {pos.entry_price_cents}¢ · {formatUsdCents(pos.total_cost_cents)}
                            </div>
                          </div>

                          <div className="text-right">
                            <div className="text-[11px] text-slate-500">Live Bid / Target / SL</div>
                            <div className="text-xs font-medium text-slate-800">
                              <span className="font-semibold">
                                {pos.current_bid_cents !== null ? `${pos.current_bid_cents}¢` : '—'}
                              </span>{' '}
                              {holdsToResult(pos) ? (
                                <span className="text-slate-500">
                                  / take profit {pos.target_exit_cents}¢ / no stop
                                </span>
                              ) : (
                                <>
                                  <span className="text-slate-400">/</span>{' '}
                                  <span className="text-emerald-700">
                                    {pos.target_exit_cents}¢
                                  </span>{' '}
                                  <span className="text-slate-400">/</span>{' '}
                                  <span className="text-amber-700">{pos.stop_loss_cents}¢</span>
                                </>
                              )}
                            </div>
                          </div>

                          <div className="text-right min-w-[74px]">
                            <div className="text-[11px] text-slate-500">Net MTM</div>
                            <div
                              className={`text-xs font-bold ${
                                pnl >= 0 ? 'text-emerald-700' : 'text-red-700'
                              }`}
                            >
                              {formatUsdCents(pnl, true)}
                            </div>
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {/* TAB 3: CLOSED & SETTLED */}
        {activeTab === 'closed' && (
          <div>
            {filteredClosed.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-500">
                No closed trades match your filter. Trades will settle automatically as matches finish or hit Take-Profit / Stop-Loss levels.
              </div>
            ) : (
              <>
                <div className="px-4 sm:px-5 py-2.5 border-b border-slate-100 bg-slate-50/60 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 font-mono tabular-nums">
                  <span>
                    {filteredClosed.length} of {portfolio.stats.closed_count} closed records shown ·{' '}
                    {portfolio.stats.total_executions} executions kept · nothing trimmed
                  </span>
                  <span>
                    Archive: {portfolio.archive_stats?.archived_positions ?? 0} positions ·{' '}
                    {portfolio.archive_stats?.archived_snapshots ?? 0} snapshots
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                        <th className="py-2.5 px-4">Outcome</th>
                        <th className="py-2.5 px-3">Match, Side & Timing</th>
                        <th className="py-2.5 px-3 text-right">Size</th>
                        <th className="py-2.5 px-3 text-right">Entry Cost</th>
                        <th className="py-2.5 px-3 text-right">Entry → Exit</th>
                        <th className="py-2.5 px-3 text-right">Exit Value</th>
                        <th className="py-2.5 px-3 text-right">Fees</th>
                        <th className="py-2.5 px-4 text-right">Net P&L</th>
                        <th className="py-2.5 px-3" />
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredClosed.map((pos) => {
                        const meta = statusMeta(pos.status);
                        const pnl = pos.realized_pnl_cents ?? 0;
                        const totalFees = pos.entry_fee_cents + pos.exit_fee_cents;
                        const exitValue =
                          pos.exit_price_cents !== null ? pos.contracts * pos.exit_price_cents : 0;
                        const isExpanded = expandedClosedId === pos.id;
                        const roi =
                          pos.total_cost_cents > 0
                            ? Math.round((pnl / pos.total_cost_cents) * 1000) / 10
                            : null;
                        return (
                          <React.Fragment key={pos.id}>
                            <tr
                              onClick={() => onSelectMarket(pos.market_ticker, pos.series_ticker)}
                              className="hover:bg-slate-50 cursor-pointer transition-colors"
                            >
                              <td className="py-2.5 px-4 whitespace-nowrap align-top">
                                <span
                                  className={`inline-block px-2 py-0.5 text-[11px] font-semibold rounded border ${meta.cls}`}
                                >
                                  {meta.label}
                                </span>
                              </td>
                              <td className="py-2.5 px-3 align-top">
                                <div className="font-semibold text-slate-900">
                                  {pos.player_name}{' '}
                                  <span className="font-normal text-slate-500">YES vs {pos.opponent_name}</span>
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {pos.tour_group} · {pos.title}
                                </div>
                                <div className="text-[10px] text-slate-400 font-mono tabular-nums">
                                  Opened {formatShortDateTime(pos.opened_at)} → Closed{' '}
                                  {pos.closed_at ? formatShortDateTime(pos.closed_at) : '—'} · held{' '}
                                  {holdDuration(pos.opened_at, pos.closed_at)}
                                </div>
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 align-top">
                                {pos.contracts}x
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 align-top">
                                {formatUsdCents(pos.total_cost_cents)}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 align-top">
                                {pos.entry_price_cents}¢ →{' '}
                                {pos.exit_price_cents !== null ? `${pos.exit_price_cents}¢` : '—'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-800 align-top">
                                {formatUsdCents(exitValue)}
                              </td>
                              <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-500 align-top">
                                {formatUsdCents(totalFees)}
                              </td>
                              <td
                                className={`py-2.5 px-4 text-right font-mono font-bold tabular-nums align-top ${
                                  pnl > 0 ? 'text-emerald-700' : pnl < 0 ? 'text-red-700' : 'text-slate-600'
                                }`}
                              >
                                {formatUsdCents(pnl, true)}
                                {roi !== null && (
                                  <span className="block text-[10px] font-normal text-slate-500">
                                    {roi >= 0 ? '+' : ''}
                                    {roi}%
                                  </span>
                                )}
                              </td>
                              <td className="py-2.5 px-3 text-right align-top">
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setExpandedClosedId(isExpanded ? null : pos.id);
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-1 text-[10px] font-medium text-slate-600 bg-white border border-slate-200 rounded hover:bg-slate-100 transition-colors cursor-pointer whitespace-nowrap"
                                >
                                  {isExpanded ? (
                                    <ChevronUp className="w-3 h-3" />
                                  ) : (
                                    <ChevronDown className="w-3 h-3" />
                                  )}
                                  Details
                                </button>
                              </td>
                            </tr>
                            {isExpanded && (
                              <tr className="bg-slate-50/70">
                                <td colSpan={9} className="px-4 sm:px-5 py-3">
                                  <div className="grid grid-cols-2 md:grid-cols-4 gap-x-5 gap-y-2 text-[11px]">
                                    <div>
                                      <div className="text-slate-500">Model fair prob at entry</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {pos.model_fair_prob}%
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Kalshi mid at entry</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {pos.kalshi_mid_at_entry}¢
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Edge at entry</div>
                                      <div className="font-mono font-semibold text-emerald-700">
                                        +{pos.edge_at_entry_cents}¢
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Target / Stop-Loss</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {holdsToResult(pos)
                                          ? `${pos.target_exit_cents}¢ / none — no stop-loss`
                                          : `${pos.target_exit_cents}¢ / ${pos.stop_loss_cents}¢`}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Entry fee / Exit fee</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {formatUsdCents(pos.entry_fee_cents)} /{' '}
                                        {formatUsdCents(pos.exit_fee_cents)}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Order / Fill style</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {pos.order_type || '—'} · {pos.execution_style || '—'}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Arb exit plan</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {pos.entry_lane === 'arb'
                                          ? pos.exit_style === 'settlement'
                                            ? 'settlement · hold to result'
                                            : pos.exit_style === 'maker'
                                              ? 'maker · sell at fair − 1¢ · 20m timeout'
                                              : 'untagged (pre-rule entry)'
                                          : 'n/a'}
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Fees saved / spread captured</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {formatUsdCents(pos.maker_fee_saved_cents ?? 0)} /{' '}
                                        {pos.spread_captured_cents ?? 0}¢
                                      </div>
                                    </div>
                                    <div>
                                      <div className="text-slate-500">Last bid / ask before close</div>
                                      <div className="font-mono font-semibold text-slate-900">
                                        {pos.current_bid_cents !== null ? `${pos.current_bid_cents}¢` : '—'}{' '}
                                        / {pos.current_ask_cents !== null ? `${pos.current_ask_cents}¢` : '—'}
                                      </div>
                                    </div>
                                  </div>
                                  <p className="mt-2 text-[11px] text-slate-600 leading-relaxed">
                                    <span className="font-semibold text-slate-800">Entry rationale:</span>{' '}
                                    {pos.rationale}
                                  </p>
                                  <p className="mt-1 text-[10px] text-slate-400 font-mono break-all">
                                    Market {pos.market_ticker} · Event {pos.event_ticker} · Series{' '}
                                    {pos.series_ticker} · Position {pos.id}
                                  </p>
                                </td>
                              </tr>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
