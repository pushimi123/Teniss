import React, { useMemo, useState } from 'react';
import type { KalshiCandle } from '../types/kalshi';
import { formatCents, formatExactContracts } from '../utils/format';

interface PriceChartProps {
  candles: KalshiCandle[];
  interval: number;
  onIntervalChange: (interval: number) => void;
  playerName?: string;
  loading?: boolean;
}

export const PriceChart: React.FC<PriceChartProps> = ({
  candles,
  interval,
  onIntervalChange,
  playerName,
  loading = false,
}) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const validCandles = useMemo(
    () =>
      candles.filter(
        (c) =>
          c.close !== null ||
          c.yes_bid_close !== null ||
          c.yes_ask_close !== null
      ),
    [candles]
  );

  const chartData = useMemo(() => {
    const width = 560;
    const height = 210;
    const padL = 36;
    const padR = 14;
    const padT = 14;
    const padB = 28;
    const innerW = width - padL - padR;
    const innerH = height - padT - padB;

    if (validCandles.length === 0) {
      return { width, height, padL, padR, padT, padB, innerW, innerH, points: [], pathD: '', areaD: '', minP: 0, maxP: 100 };
    }

    const prices = validCandles.map((c) => c.close ?? c.yes_bid_close ?? 50);
    const rawMin = Math.min(...prices);
    const rawMax = Math.max(...prices);
    const minP = Math.max(0, Math.floor((rawMin - 5) / 5) * 5);
    const maxP = Math.min(100, Math.ceil((rawMax + 5) / 5) * 5);
    const span = Math.max(10, maxP - minP);

    const points = validCandles.map((c, idx) => {
      const price = c.close ?? c.yes_bid_close ?? 50;
      const x =
        validCandles.length === 1
          ? padL + innerW / 2
          : padL + (idx / (validCandles.length - 1)) * innerW;
      const y = padT + ((maxP - price) / span) * innerH;
      return { x, y, price, candle: c };
    });

    const pathD = points
      .map((pt, i) => `${i === 0 ? 'M' : 'L'} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`)
      .join(' ');

    const areaD =
      points.length > 0
        ? `${pathD} L ${points[points.length - 1].x.toFixed(1)} ${(padT + innerH).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padT + innerH).toFixed(1)} Z`
        : '';

    return { width, height, padL, padR, padT, padB, innerW, innerH, points, pathD, areaD, minP, maxP };
  }, [validCandles]);

  const activePoint =
    hoverIdx !== null && chartData.points[hoverIdx]
      ? chartData.points[hoverIdx]
      : chartData.points[chartData.points.length - 1] || null;

  const yTicks = [chartData.maxP, Math.round((chartData.maxP + chartData.minP) / 2), chartData.minP];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3">
        <div className="text-xs text-slate-600 font-mono tabular-nums">
          {activePoint ? (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              {playerName && (
                <span className="font-sans font-semibold text-slate-900">{playerName}</span>
              )}
              <span className="font-semibold text-emerald-700">
                {formatCents(activePoint.price)}
              </span>
              <span className="text-slate-400">·</span>
              <span>
                {new Date(activePoint.candle.end_period_ts * 1000).toLocaleString('en-US', {
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: false,
                })}
              </span>
              <span className="text-slate-400">·</span>
              <span>Vol {formatExactContracts(activePoint.candle.volume)}</span>
            </div>
          ) : (
            <span>No candlestick ticks in window</span>
          )}
        </div>

        <div className="flex items-center gap-1 p-0.5 bg-slate-100 rounded-lg shrink-0">
          {[
            { label: '1m', value: 1 },
            { label: '1h', value: 60 },
            { label: '1d', value: 1440 },
          ].map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => onIntervalChange(opt.value)}
              className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                interval === opt.value
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {loading && validCandles.length === 0 ? (
        <div className="h-[210px] rounded-lg bg-slate-50 border border-slate-200 animate-pulse" />
      ) : validCandles.length === 0 ? (
        <div className="h-[210px] rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-center text-xs text-slate-500">
          No historical price candles available for this timeframe.
        </div>
      ) : (
        <div className="relative border border-slate-200 rounded-lg bg-white p-2">
          <svg
            viewBox={`0 0 ${chartData.width} ${chartData.height}`}
            className="w-full h-auto overflow-visible select-none"
            onMouseLeave={() => setHoverIdx(null)}
          >
            <defs>
              <linearGradient id="kalshiProbFill" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="#15803d" stopOpacity="0.16" />
                <stop offset="100%" stopColor="#15803d" stopOpacity="0.01" />
              </linearGradient>
            </defs>

            {yTicks.map((tick, i) => {
              const span = Math.max(10, chartData.maxP - chartData.minP);
              const y = chartData.padT + ((chartData.maxP - tick) / span) * chartData.innerH;
              return (
                <g key={`${tick}-${i}`}>
                  <line
                    x1={chartData.padL}
                    x2={chartData.width - chartData.padR}
                    y1={y}
                    y2={y}
                    stroke="#e2e8f0"
                    strokeDasharray="3 3"
                  />
                  <text
                    x={chartData.padL - 6}
                    y={y + 3.5}
                    textAnchor="end"
                    className="fill-slate-400 text-[10px] font-mono tabular-nums"
                  >
                    {tick}¢
                  </text>
                </g>
              );
            })}

            {chartData.areaD && (
              <path d={chartData.areaD} fill="url(#kalshiProbFill)" />
            )}

            {chartData.pathD && (
              <path
                d={chartData.pathD}
                fill="none"
                stroke="#15803d"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            )}

            {activePoint && (
              <>
                <line
                  x1={activePoint.x}
                  x2={activePoint.x}
                  y1={chartData.padT}
                  y2={chartData.padT + chartData.innerH}
                  stroke="#94a3b8"
                  strokeDasharray="2 2"
                />
                <circle
                  cx={activePoint.x}
                  cy={activePoint.y}
                  r="4"
                  fill="#15803d"
                  stroke="#ffffff"
                  strokeWidth="2"
                />
              </>
            )}

            {chartData.points.map((pt, idx) => (
              <rect
                key={pt.candle.end_period_ts}
                x={pt.x - Math.max(4, chartData.innerW / Math.max(chartData.points.length, 1) / 2)}
                y={chartData.padT}
                width={Math.max(8, chartData.innerW / Math.max(chartData.points.length, 1))}
                height={chartData.innerH}
                fill="transparent"
                onMouseEnter={() => setHoverIdx(idx)}
              />
            ))}
          </svg>
        </div>
      )}
    </div>
  );
};
