import { useCallback, useEffect, useRef, useState } from 'react';
import type { KalshiEvent, MatchPredictionResponse } from '../types/kalshi';
import type { BestBetSignal } from '../utils/bestBets';
import { cleanPlayerName, tennisNamesMatch } from '../utils/tennisNames';

export type BrowserNotificationPermission = NotificationPermission | 'unsupported';

export interface NotificationPrefs {
  alertsActive: boolean;
  pushEnabled: boolean;
  minEdgeCents: number;
  minProbShiftPct: number;
}

export interface BetAlertItem {
  id: string;
  kind: 'best_bet' | 'prob_shift' | 'surge_alert' | 'test';
  title: string;
  body: string;
  playerName: string;
  eventTicker?: string;
  marketTicker?: string;
  seriesTicker?: string;
  createdAt: string;
  read: boolean;
}

const PREFS_STORAGE_KEY = 'courttape_alert_prefs_v1';

const DEFAULT_PREFS: NotificationPrefs = {
  alertsActive: true,
  pushEnabled: true,
  minEdgeCents: 15,
  minProbShiftPct: 5,
};

function loadStoredPrefs(): NotificationPrefs {
  if (typeof window === 'undefined') return DEFAULT_PREFS;
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<NotificationPrefs>;
    return {
      alertsActive: typeof parsed.alertsActive === 'boolean' ? parsed.alertsActive : true,
      pushEnabled: typeof parsed.pushEnabled === 'boolean' ? parsed.pushEnabled : true,
      minEdgeCents:
        typeof parsed.minEdgeCents === 'number' && parsed.minEdgeCents >= 5
          ? parsed.minEdgeCents
          : 15,
      minProbShiftPct:
        typeof parsed.minProbShiftPct === 'number' && parsed.minProbShiftPct >= 1
          ? parsed.minProbShiftPct
          : 5,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function getBrowserPermission(): BrowserNotificationPermission {
  if (typeof window === 'undefined' || !('Notification' in window)) {
    return 'unsupported';
  }
  return window.Notification.permission;
}

interface BaselineSnapshot {
  playerAName: string;
  modelProbA: number;
  blendedProbA: number;
  aiProbA: number | null;
}

interface UseBetNotificationsParams {
  events: KalshiEvent[];
  bestBets: BestBetSignal[];
  prediction: MatchPredictionResponse | null;
  onJumpToMarket: (marketTicker: string, seriesTicker: string) => void;
}

export function useBetNotifications({
  events,
  bestBets,
  prediction,
  onJumpToMarket,
}: UseBetNotificationsParams) {
  const [prefs, setPrefs] = useState<NotificationPrefs>(() => loadStoredPrefs());
  const [permission, setPermission] = useState<BrowserNotificationPermission>(() =>
    getBrowserPermission()
  );
  const [alerts, setAlerts] = useState<BetAlertItem[]>([]);
  const [toasts, setToasts] = useState<BetAlertItem[]>([]);

  const initializedBoardRef = useRef(false);
  const alertedBestBetsRef = useRef<Map<string, { edge: number; at: number }>>(new Map());
  const baselineByEventRef = useRef<Map<string, BaselineSnapshot>>(new Map());
  const shiftCooldownRef = useRef<Map<string, number>>(new Map());
  const surgeCooldownRef = useRef<Map<string, number>>(new Map());
  const lastAiAlertKeyRef = useRef<string | null>(null);
  const onJumpRef = useRef(onJumpToMarket);

  useEffect(() => {
    onJumpRef.current = onJumpToMarket;
  }, [onJumpToMarket]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota restrictions
    }
  }, [prefs]);

  const dispatchAlert = useCallback(
    (item: Omit<BetAlertItem, 'id' | 'createdAt' | 'read'>, forcePush = false) => {
      const fullItem: BetAlertItem = {
        ...item,
        playerName: cleanPlayerName(item.playerName),
        id: `${item.kind}-${item.eventTicker || 'global'}-${Date.now()}-${Math.random()
          .toString(36)
          .slice(2, 6)}`,
        createdAt: new Date().toISOString(),
        read: false,
      };

      setAlerts((prev) => [fullItem, ...prev].slice(0, 40));
      setToasts((prev) => [fullItem, ...prev].slice(0, 3));

      window.setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== fullItem.id));
      }, 9000);

      const currentPerm = getBrowserPermission();
      setPermission(currentPerm);
      if (
        (prefs.pushEnabled || forcePush) &&
        currentPerm === 'granted' &&
        typeof window !== 'undefined' &&
        'Notification' in window
      ) {
        try {
          const notif = new window.Notification(fullItem.title, {
            body: fullItem.body,
            tag: fullItem.eventTicker ? `courttape-${fullItem.kind}-${fullItem.eventTicker}` : fullItem.id,
          });
          notif.onclick = () => {
            try {
              window.focus();
            } catch {
              // Ignore focus errors in sandboxed iframes
            }
            if (fullItem.marketTicker && fullItem.seriesTicker) {
              onJumpRef.current(fullItem.marketTicker, fullItem.seriesTicker);
            }
            notif.close();
          };
        } catch {
          // Graceful fallback to in-app toast if browser blocks Notification constructor in iframe
        }
      }
    },
    [prefs.pushEnabled]
  );

  const requestBrowserPermission = useCallback(async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setPermission('unsupported');
      return 'unsupported' as const;
    }
    try {
      const res = await window.Notification.requestPermission();
      setPermission(res);
      if (res === 'granted') {
        setPrefs((prev) => ({ ...prev, alertsActive: true, pushEnabled: true }));
        dispatchAlert(
          {
            kind: 'test',
            playerName: 'CourtTape Push Alerts',
            title: 'CourtTape Browser Alerts Active',
            body: `Alerts enabled for Best Bets (>= +${prefs.minEdgeCents}¢ edge), imminent surges, and AI probability shifts (>= ${prefs.minProbShiftPct}%).`,
          },
          true
        );
      }
      return res;
    } catch {
      const fallbackPerm = getBrowserPermission();
      setPermission(fallbackPerm);
      return fallbackPerm;
    }
  }, [dispatchAlert, prefs.minEdgeCents, prefs.minProbShiftPct]);

  const sendTestAlert = useCallback(() => {
    const sample = bestBets[0];
    if (sample) {
      dispatchAlert(
        {
          kind: 'best_bet',
          playerName: sample.playerName,
          eventTicker: sample.eventTicker,
          marketTicker: sample.marketTicker,
          seriesTicker: sample.seriesTicker,
          title: `Best Bet #${sample.rank}: ${sample.playerName}`,
          body: `${sample.playerName} · Model ${sample.modelProb}% vs Ask ${sample.askPrice}¢ (+${sample.edgeCents}¢ edge) in ${sample.eventTitle}`,
        },
        true
      );
      return;
    }

    dispatchAlert(
      {
        kind: 'test',
        playerName: 'CourtTape Threshold Monitor',
        title: 'Test Alert: Threshold Monitor Active',
        body: `Monitoring live matches for Best Bets (>= +${prefs.minEdgeCents}¢), surges, and AI shifts (>= ${prefs.minProbShiftPct}%).`,
      },
      true
    );
  }, [bestBets, dispatchAlert, prefs.minEdgeCents, prefs.minProbShiftPct]);

  // Monitor live board for Best Bets, imminent surges, and model probability shifts every 10s refresh
  useEffect(() => {
    if (events.length === 0) return;
    const nowMs = Date.now();

    if (!initializedBoardRef.current) {
      initializedBoardRef.current = true;
      for (const b of bestBets) {
        if (b.edgeCents >= prefs.minEdgeCents) {
          alertedBestBetsRef.current.set(b.eventTicker, { edge: b.edgeCents, at: nowMs });
        }
      }
      for (const ev of events) {
        if (!ev.auto_prediction) continue;
        baselineByEventRef.current.set(ev.event_ticker, {
          playerAName: cleanPlayerName(ev.auto_prediction.player_a_name),
          modelProbA: ev.auto_prediction.player_a_prob,
          blendedProbA: ev.auto_prediction.player_a_prob,
          aiProbA: null,
        });
        if (ev.auto_prediction.surge_alert?.is_surging && ev.auto_prediction.surge_alert.urgency === 'Imminent') {
          const sa = ev.auto_prediction.surge_alert;
          const pName = cleanPlayerName(sa.player_name);
          surgeCooldownRef.current.set(ev.event_ticker, nowMs);
          if (prefs.alertsActive) {
            dispatchAlert({
              kind: 'surge_alert',
              playerName: pName,
              eventTicker: ev.event_ticker,
              marketTicker: sa.player_ticker,
              seriesTicker: ev.series_ticker,
              title: `Imminent Surge: ${pName} (${sa.current_kalshi_prob}¢ -> ${sa.projected_target_prob}%)`,
              body: `${sa.trigger_reason} · ${ev.title}`,
            });
          }
        }
      }
      return;
    }

    if (!prefs.alertsActive) return;

    // 1. Check Best Bet threshold crossings
    for (const bet of bestBets) {
      if (bet.edgeCents < prefs.minEdgeCents) continue;
      const prevAlert = alertedBestBetsRef.current.get(bet.eventTicker);
      const isNewQualification = !prevAlert;
      const isSignificantEdgeJump =
        prevAlert &&
        bet.edgeCents - prevAlert.edge >= 5 &&
        nowMs - prevAlert.at >= 3 * 60 * 1000;

      if (isNewQualification || isSignificantEdgeJump) {
        alertedBestBetsRef.current.set(bet.eventTicker, { edge: bet.edgeCents, at: nowMs });
        dispatchAlert({
          kind: 'best_bet',
          playerName: bet.playerName,
          eventTicker: bet.eventTicker,
          marketTicker: bet.marketTicker,
          seriesTicker: bet.seriesTicker,
          title: `Best Bet #${bet.rank}: ${bet.playerName} (+${bet.edgeCents}¢)`,
          body: `${bet.playerName} · Model ${bet.modelProb}% vs Kalshi Ask ${bet.askPrice}¢${bet.exitTargetCents ? ` · Exit ${bet.exitTargetCents}¢` : ''} in ${bet.eventTitle}`,
        });
      }
    }

    // 2. Check Percentage Surge alerts & AI/model probability shifts on tracked events
    for (const ev of events) {
      const auto = ev.auto_prediction;
      if (!auto) continue;

      if (auto.surge_alert?.is_surging && (auto.surge_alert.urgency === 'Imminent' || auto.surge_alert.urgency === 'Accelerating')) {
        const lastSurgeAt = surgeCooldownRef.current.get(ev.event_ticker) || 0;
        if (nowMs - lastSurgeAt >= 4 * 60 * 1000) {
          surgeCooldownRef.current.set(ev.event_ticker, nowMs);
          const sa = auto.surge_alert;
          const pName = cleanPlayerName(sa.player_name);
          dispatchAlert({
            kind: 'surge_alert',
            playerName: pName,
            eventTicker: ev.event_ticker,
            marketTicker: sa.player_ticker,
            seriesTicker: ev.series_ticker,
            title: `${sa.urgency} Surge: ${pName} (+${sa.expected_gain_cents}¢ proj.)`,
            body: `${sa.current_kalshi_prob}¢ -> ${sa.projected_target_prob}% target · ${sa.trigger_reason}`,
          });
        }
      }

      const prev = baselineByEventRef.current.get(ev.event_ticker);
      const pANameClean = cleanPlayerName(auto.player_a_name);
      if (!prev) {
        baselineByEventRef.current.set(ev.event_ticker, {
          playerAName: pANameClean,
          modelProbA: auto.player_a_prob,
          blendedProbA: auto.player_a_prob,
          aiProbA: null,
        });
        continue;
      }

      const sameOrder = tennisNamesMatch(prev.playerAName, pANameClean);
      const prevProbAligned = sameOrder ? prev.modelProbA : Math.round((100 - prev.modelProbA) * 10) / 10;
      const delta = Math.round((auto.player_a_prob - prevProbAligned) * 10) / 10;

      if (Math.abs(delta) >= prefs.minProbShiftPct) {
        const lastShiftAt = shiftCooldownRef.current.get(ev.event_ticker) || 0;
        if (nowMs - lastShiftAt >= 2 * 60 * 1000) {
          shiftCooldownRef.current.set(ev.event_ticker, nowMs);
          baselineByEventRef.current.set(ev.event_ticker, {
            ...prev,
            playerAName: pANameClean,
            modelProbA: auto.player_a_prob,
          });
          const favName = cleanPlayerName(delta > 0 ? auto.player_a_name : auto.player_b_name);
          const favProb = delta > 0 ? auto.player_a_prob : auto.player_b_prob;
          const absDelta = Math.abs(delta);
          const marketTicker =
            ev.markets.find((m) =>
              tennisNamesMatch(cleanPlayerName(m.yes_sub_title || m.title), favName)
            )?.ticker || ev.markets[0]?.ticker;

          dispatchAlert({
            kind: 'prob_shift',
            playerName: favName,
            eventTicker: ev.event_ticker,
            marketTicker,
            seriesTicker: ev.series_ticker,
            title: `Model Shift: ${favName} +${absDelta}%`,
            body: `${favName} moved to ${favProb}% (${delta > 0 ? '+' : ''}${delta}% shift) in ${ev.title}`,
          });
        }
      }
    }
  }, [events, bestBets, prefs.alertsActive, prefs.minEdgeCents, prefs.minProbShiftPct, dispatchAlert]);

  // Monitor Web AI / MatchPredictionResponse surges, probability shifts & 1h trend
  useEffect(() => {
    if (!prediction || !prefs.alertsActive) return;
    const nowMs = Date.now();
    const pA = prediction.player_a;
    const pB = prediction.player_b;
    const prev = baselineByEventRef.current.get(prediction.event_ticker);
    const seriesTicker = pA.ticker.split('-')[0];

    if (prediction.surge_alert?.is_surging && (prediction.surge_alert.urgency === 'Imminent' || prediction.surge_alert.urgency === 'Accelerating')) {
      const lastSurgeAt = surgeCooldownRef.current.get(prediction.event_ticker) || 0;
      if (nowMs - lastSurgeAt >= 4 * 60 * 1000) {
        const sa = prediction.surge_alert;
        const pName = cleanPlayerName(sa.player_name);
        surgeCooldownRef.current.set(prediction.event_ticker, nowMs);
        dispatchAlert({
          kind: 'surge_alert',
          playerName: pName,
          eventTicker: prediction.event_ticker,
          marketTicker: sa.player_ticker,
          seriesTicker,
          title: `${sa.urgency} Surge: ${pName} (+${sa.expected_gain_cents}¢ proj.)`,
          body: `${sa.current_kalshi_prob}¢ -> ${sa.projected_target_prob}% target · ${sa.trigger_reason}`,
        });
      }
    }

    if (pA.ai_predicted_prob !== null) {
      const divergence = Math.round((pA.ai_predicted_prob - pA.independent_model_prob) * 10) / 10;
      const aiKey = `${prediction.event_ticker}:${prediction.generated_at}`;
      if (Math.abs(divergence) >= prefs.minProbShiftPct && lastAiAlertKeyRef.current !== aiKey) {
        lastAiAlertKeyRef.current = aiKey;
        const favored = divergence > 0 ? pA : pB;
        const absDiff = Math.abs(divergence);
        dispatchAlert({
          kind: 'prob_shift',
          playerName: favored.name,
          eventTicker: prediction.event_ticker,
          marketTicker: favored.ticker,
          seriesTicker,
          title: `AI Prob Shift: ${favored.name} (+${absDiff}%)`,
          body: `${favored.name} Web AI ${favored.ai_predicted_prob}% vs Model ${favored.independent_model_prob}% (Blended ${favored.blended_fair_prob}%)`,
        });
        baselineByEventRef.current.set(prediction.event_ticker, {
          playerAName: pA.name,
          modelProbA: pA.independent_model_prob,
          blendedProbA: pA.blended_fair_prob,
          aiProbA: pA.ai_predicted_prob,
        });
        return;
      }
    }

    if (prev) {
      const sameOrder = tennisNamesMatch(prev.playerAName, pA.name);
      const prevBlended = sameOrder
        ? prev.blendedProbA
        : Math.round((100 - prev.blendedProbA) * 10) / 10;
      const shift = Math.round((pA.blended_fair_prob - prevBlended) * 10) / 10;
      if (Math.abs(shift) >= prefs.minProbShiftPct) {
        const lastShiftAt = shiftCooldownRef.current.get(prediction.event_ticker) || 0;
        if (nowMs - lastShiftAt >= 2 * 60 * 1000) {
          shiftCooldownRef.current.set(prediction.event_ticker, nowMs);
          baselineByEventRef.current.set(prediction.event_ticker, {
            playerAName: pA.name,
            modelProbA: pA.independent_model_prob,
            blendedProbA: pA.blended_fair_prob,
            aiProbA: pA.ai_predicted_prob,
          });
          const favored = shift > 0 ? pA : pB;
          const absShift = Math.abs(shift);
          dispatchAlert({
            kind: 'prob_shift',
            playerName: favored.name,
            eventTicker: prediction.event_ticker,
            marketTicker: favored.ticker,
            seriesTicker,
            title: `Fair Prob Shift: ${favored.name} +${absShift}%`,
            body: `${favored.name} shifted to ${favored.blended_fair_prob}% vs Kalshi ${favored.kalshi_implied_prob}%`,
          });
          return;
        }
      }
    }

    const trend = prediction.win_prob_trend_1h || [];
    if (trend.length >= 2) {
      const delta1h = Math.round((trend[trend.length - 1].model_prob_a - trend[0].model_prob_a) * 10) / 10;
      if (Math.abs(delta1h) >= prefs.minProbShiftPct) {
        const lastShiftAt = shiftCooldownRef.current.get(prediction.event_ticker) || 0;
        if (nowMs - lastShiftAt >= 5 * 60 * 1000) {
          shiftCooldownRef.current.set(prediction.event_ticker, nowMs);
          const mover = delta1h > 0 ? pA : pB;
          const abs1h = Math.abs(delta1h);
          dispatchAlert({
            kind: 'prob_shift',
            playerName: mover.name,
            eventTicker: prediction.event_ticker,
            marketTicker: mover.ticker,
            seriesTicker,
            title: `1h AI Prob Shift: ${mover.name} (+${abs1h}%)`,
            body: `${mover.name} moved ${delta1h > 0 ? '+' : ''}${delta1h}% over last hour (${mover.blended_fair_prob}% fair vs ${mover.kalshi_implied_prob}% Kalshi)`,
          });
        }
      }
    }
  }, [prediction, prefs.alertsActive, prefs.minProbShiftPct, dispatchAlert]);

  const updatePrefs = useCallback((patch: Partial<NotificationPrefs>) => {
    setPrefs((prev) => ({ ...prev, ...patch }));
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const markAllRead = useCallback(() => {
    setAlerts((prev) => prev.map((a) => (a.read ? a : { ...a, read: true })));
  }, []);

  const clearAlerts = useCallback(() => {
    setAlerts([]);
    setToasts([]);
  }, []);

  const unreadCount = alerts.filter((a) => !a.read).length;

  return {
    prefs,
    permission,
    alerts,
    toasts,
    unreadCount,
    updatePrefs,
    requestBrowserPermission,
    sendTestAlert,
    dismissToast,
    markAllRead,
    clearAlerts,
  };
}
