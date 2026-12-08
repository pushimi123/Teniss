import React from 'react';
import { Bell, BellOff, BellRing, TrendingUp, X } from 'lucide-react';
import type {
  BetAlertItem,
  BrowserNotificationPermission,
  NotificationPrefs,
} from '../hooks/useBetNotifications';
import { formatClockTime } from '../utils/format';

interface AlertControlPanelProps {
  prefs: NotificationPrefs;
  permission: BrowserNotificationPermission;
  alerts: BetAlertItem[];
  onUpdatePrefs: (patch: Partial<NotificationPrefs>) => void;
  onRequestPermission: () => void;
  onSendTestAlert: () => void;
  onClearAlerts: () => void;
  onSelectAlert: (alert: BetAlertItem) => void;
  onClose: () => void;
}

export const AlertControlPanel: React.FC<AlertControlPanelProps> = ({
  prefs,
  permission,
  alerts,
  onUpdatePrefs,
  onRequestPermission,
  onSendTestAlert,
  onClearAlerts,
  onSelectAlert,
  onClose,
}) => {
  const edgeOptions = [8, 12, 15, 20, 25];
  const shiftOptions = [3, 5, 8, 10];

  return (
    <section
      aria-label="Push alert settings and history"
      className="bg-white border border-slate-200 rounded-xl overflow-hidden"
    >
      <div className="px-5 py-3.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <BellRing className="w-4 h-4 text-emerald-700 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">
              Web Push & Threshold Alerts
            </h2>
            <p className="text-[11px] text-slate-500">
              Triggers browser notifications and live alerts on Best Bets and AI probability swings
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={onSendTestAlert}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-lg hover:bg-slate-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            Send Test Alert
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close alert settings"
            className="p-1.5 text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 rounded-lg transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div className="p-5 grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-6">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div className="min-w-0">
              <div className="text-xs font-semibold text-slate-900">
                Browser Push Permission
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                {permission === 'granted' &&
                  'Browser notifications granted — desktop/OS alerts fire automatically.'}
                {permission === 'default' &&
                  'Click Enable Browser Push to allow OS alerts even while working in other tabs.'}
                {permission === 'denied' &&
                  'Browser notifications are blocked in site/iframe settings — in-app toast alerts remain active.'}
                {permission === 'unsupported' &&
                  'Web Notification API is unavailable here — in-app toast alerts remain active.'}
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {permission === 'default' && (
                <button
                  type="button"
                  onClick={onRequestPermission}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Bell className="w-3.5 h-3.5" />
                  <span>Enable Browser Push</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => onUpdatePrefs({ alertsActive: !prefs.alertsActive })}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  prefs.alertsActive
                    ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                    : 'bg-slate-100 border-slate-200 text-slate-600'
                }`}
              >
                {prefs.alertsActive ? (
                  <>
                    <BellRing className="w-3.5 h-3.5" />
                    <span>Monitor Active</span>
                  </>
                ) : (
                  <>
                    <BellOff className="w-3.5 h-3.5" />
                    <span>Monitor Paused</span>
                  </>
                )}
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-900">
                Best Bet Edge Threshold
              </label>
              <p className="text-[11px] text-slate-500">
                Notify when Model Fair − Kalshi Ask reaches:
              </p>
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
                {edgeOptions.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => onUpdatePrefs({ minEdgeCents: val })}
                    className={`px-2.5 py-1 text-xs font-mono tabular-nums font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      prefs.minEdgeCents === val
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    +{val}¢
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="block text-xs font-semibold text-slate-900">
                AI / Model Shift Threshold
              </label>
              <p className="text-[11px] text-slate-500">
                Notify when AI or model win prob swings by:
              </p>
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg w-fit">
                {shiftOptions.map((val) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => onUpdatePrefs({ minProbShiftPct: val })}
                    className={`px-2.5 py-1 text-xs font-mono tabular-nums font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      prefs.minProbShiftPct === val
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    ±{val}%
                  </button>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="border border-slate-200 rounded-lg overflow-hidden flex flex-col">
          <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-800">
              Recent Alert Log ({alerts.length})
            </span>
            {alerts.length > 0 && (
              <button
                type="button"
                onClick={onClearAlerts}
                className="text-[11px] font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
              >
                Clear
              </button>
            )}
          </div>

          {alerts.length === 0 ? (
            <div className="p-5 text-center text-xs text-slate-500 my-auto">
              No threshold alerts triggered yet. Click <strong>Send Test Alert</strong> to preview
              push delivery, or keep auto-refresh active.
            </div>
          ) : (
            <div className="divide-y divide-slate-100 max-h-[190px] overflow-y-auto">
              {alerts.map((item) => {
                const canJump = Boolean(item.marketTicker && item.seriesTicker);
                return (
                  <button
                    key={item.id}
                    type="button"
                    disabled={!canJump}
                    onClick={() => canJump && onSelectAlert(item)}
                    className={`w-full text-left px-3.5 py-2.5 text-xs transition-colors ${
                      canJump ? 'hover:bg-slate-50 cursor-pointer' : 'cursor-default'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-slate-900 truncate flex items-center gap-1.5">
                        {item.kind === 'prob_shift' || item.kind === 'surge_alert' ? (
                          <TrendingUp className="w-3.5 h-3.5 text-emerald-700 shrink-0" />
                        ) : (
                          <BellRing className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                        )}
                        <span className="truncate">{item.title}</span>
                      </span>
                      <span className="font-mono tabular-nums text-[10px] text-slate-400 shrink-0">
                        {formatClockTime(item.createdAt)}
                      </span>
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-600 line-clamp-2">{item.body}</p>
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};

interface AlertToastStackProps {
  toasts: BetAlertItem[];
  onDismiss: (id: string) => void;
  onSelectToast: (item: BetAlertItem) => void;
}

export const AlertToastStack: React.FC<AlertToastStackProps> = ({
  toasts,
  onDismiss,
  onSelectToast,
}) => {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-5 right-5 z-50 w-[calc(100vw-2.5rem)] max-w-sm space-y-2 pointer-events-none"
    >
      {toasts.map((toast) => {
        const canJump = Boolean(toast.marketTicker && toast.seriesTicker);
        const isShift = toast.kind === 'prob_shift' || toast.kind === 'surge_alert';
        return (
          <div
            key={toast.id}
            className="pointer-events-auto bg-white border border-slate-200 rounded-xl shadow-md p-3.5 flex items-start gap-2.5"
          >
            {isShift ? (
              <TrendingUp className="w-4 h-4 text-emerald-700 mt-0.5 shrink-0" />
            ) : (
              <BellRing className="w-4 h-4 text-amber-600 mt-0.5 shrink-0" />
            )}

            <button
              type="button"
              disabled={!canJump}
              onClick={() => canJump && onSelectToast(toast)}
              className={`min-w-0 flex-1 text-left ${canJump ? 'cursor-pointer' : 'cursor-default'}`}
            >
              <p className="text-xs font-semibold text-slate-900 truncate">{toast.title}</p>
              <p className="mt-0.5 text-[11px] text-slate-600 leading-snug">{toast.body}</p>
              {canJump && (
                <span className="mt-1 inline-block text-[11px] font-medium text-emerald-700">
                  Open match breakdown
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              aria-label="Dismiss notification"
              className="p-1 text-slate-400 hover:text-slate-700 rounded-md transition-colors shrink-0 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
};
