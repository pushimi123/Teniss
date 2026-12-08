import React from 'react';
import type { KalshiSeries } from '../types/kalshi';
import { formatShortDateTime } from '../utils/format';

interface SeriesDirectoryProps {
  series: KalshiSeries[];
  loading: boolean;
  onFilterBySeries: (seriesTitle: string) => void;
}

export const SeriesDirectory: React.FC<SeriesDirectoryProps> = ({
  series,
  loading,
  onFilterBySeries,
}) => {
  if (loading && series.length === 0) {
    return (
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-2">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="h-10 bg-slate-100 rounded animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-medium text-slate-500">
              <th className="py-2.5 px-4">Series Title</th>
              <th className="py-2.5 px-4">Ticker</th>
              <th className="py-2.5 px-4">Group</th>
              <th className="py-2.5 px-4">Cadence</th>
              <th className="py-2.5 px-4 text-right">Open Events</th>
              <th className="py-2.5 px-4 text-right">Last Updated</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {series.map((s) => (
              <tr
                key={s.ticker}
                onClick={() => onFilterBySeries(s.ticker)}
                className="hover:bg-slate-50 transition-colors cursor-pointer"
              >
                <td className="py-2.5 px-4 font-medium text-slate-900">{s.title}</td>
                <td className="py-2.5 px-4 font-mono text-slate-600">{s.ticker}</td>
                <td className="py-2.5 px-4 text-slate-600 whitespace-nowrap">{s.tour_group}</td>
                <td className="py-2.5 px-4 text-slate-500 capitalize">{s.frequency}</td>
                <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                  {s.open_event_count ? (
                    <span className="font-semibold text-emerald-700">{s.open_event_count}</span>
                  ) : (
                    <span className="text-slate-400">0</span>
                  )}
                </td>
                <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-500 whitespace-nowrap">
                  {formatShortDateTime(s.last_updated_ts)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};
