import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Bell, BellRing, RefreshCw, Search, Wallet } from 'lucide-react';
import { AlertControlPanel, AlertToastStack } from './components/AlertControlPanel';
import { HistoryAnalyticsView } from './components/HistoryAnalyticsView';
import { MarketInspector, type InspectorTab } from './components/MarketInspector';
import { MatchBoard } from './components/MatchBoard';
import { PaperTradingView } from './components/PaperTradingView';
import { SeriesDirectory } from './components/SeriesDirectory';
import { useBetNotifications } from './hooks/useBetNotifications';
import type {
  KalshiEvent,
  KalshiSeries,
  KalshiTrade,
  MarketDetailResponse,
  MatchPredictionResponse,
  PaperPortfolioResponse,
  PredictionLedgerResponse,
  TennisAnalyticsResponse,
  TennisBoardResponse,
} from './types/kalshi';
import { computeBestBets } from './utils/bestBets';
import { formatContracts, formatRelativeSeconds } from './utils/format';
import { cleanPlayerName } from './utils/tennisNames';

type NavSection = 'live' | 'futures' | 'paper' | 'history' | 'directory';
type TourFilter = 'ALL' | 'Challenger' | 'ITF' | 'ATP' | 'WTA' | 'Team & Exhibition';

export default function App() {
  const [navSection, setNavSection] = useState<NavSection>('live');
  const [tourFilter, setTourFilter] = useState<TourFilter>('ALL');
  const [bestBetsOnly, setBestBetsOnly] = useState(false);
  const [alertsPanelOpen, setAlertsPanelOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [pollIntervalMs, setPollIntervalMs] = useState<number>(10000);

  const [openBoard, setOpenBoard] = useState<TennisBoardResponse | null>(null);
  const [analytics, setAnalytics] = useState<TennisAnalyticsResponse | null>(null);
  const [ledger, setLedger] = useState<PredictionLedgerResponse | null>(null);
  const [paperPortfolio, setPaperPortfolio] = useState<PaperPortfolioResponse | null>(null);
  const [paperLoading, setPaperLoading] = useState<boolean>(false);
  const [paperActionPending, setPaperActionPending] = useState<boolean>(false);
  const [seriesList, setSeriesList] = useState<KalshiSeries[]>([]);
  const [recentTrades, setRecentTrades] = useState<KalshiTrade[]>([]);

  const [boardLoading, setBoardLoading] = useState<boolean>(true);
  const [boardError, setBoardError] = useState<string | null>(null);
  const [analyticsLoading, setAnalyticsLoading] = useState<boolean>(false);
  const [analyticsError, setAnalyticsError] = useState<string | null>(null);

  const [selectedTicker, setSelectedTicker] = useState<string | null>(null);
  const [selectedSeriesTicker, setSelectedSeriesTicker] = useState<string | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('orderbook');
  const [candleInterval, setCandleInterval] = useState<number>(60);
  const [marketDetail, setMarketDetail] = useState<MarketDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState<boolean>(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [prediction, setPrediction] = useState<MatchPredictionResponse | null>(null);
  const [predictionLoading, setPredictionLoading] = useState<boolean>(false);
  const [predictionError, setPredictionError] = useState<string | null>(null);

  const initialAutoSelectDone = useRef(false);
  const lastAutoPredictedKey = useRef<string | null>(null);

  const fetchOpenBoard = useCallback(async (silent = false, fresh = false) => {
    if (!silent) setBoardLoading(true);
    setBoardError(null);
    try {
      const boardRes = await fetch(`/api/kalshi/tennis/board?status=open${fresh ? '&fresh=true' : ''}`);
      if (!boardRes.ok) {
        const errBody = await boardRes.json().catch(() => ({}));
        throw new Error(errBody.error || `Request failed (${boardRes.status})`);
      }

      const boardJson = (await boardRes.json()) as TennisBoardResponse;
      setOpenBoard(boardJson);

      const tradesRes = await fetch('/api/kalshi/tennis/trades');
      if (tradesRes.ok) {
        const tradesJson = (await tradesRes.json()) as { trades?: KalshiTrade[] };
        setRecentTrades(tradesJson.trades || []);
      }

      if (!initialAutoSelectDone.current && boardJson.events.length > 0) {
        const firstMatch =
          boardJson.events.find((e) => e.tour_group !== 'Grand Slam & Futures') ||
          boardJson.events[0];
        const firstMarket = firstMatch?.markets[0];
        if (firstMarket) {
          initialAutoSelectDone.current = true;
          setSelectedTicker(firstMarket.ticker);
          setSelectedSeriesTicker(firstMatch.series_ticker);
        }
      }
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : 'Unable to reach Kalshi market feed');
    } finally {
      setBoardLoading(false);
    }
  }, []);

  const fetchLedger = useCallback(async () => {
    try {
      const res = await fetch('/api/kalshi/tennis/predictions');
      if (!res.ok) return;
      const data = (await res.json()) as PredictionLedgerResponse;
      setLedger(data);
    } catch {
      // Keep prior ledger state on transient poll blip
    }
  }, []);

  // The poll response leaves out the closed fills, the executions and the
  // equity curve. Keep the copy the page already has, and load the full book
  // again only when history_meta.key says it changed.
  const paperHistory = useRef<{
    key: string | null;
    closed_positions: PaperPortfolioResponse['closed_positions'];
    trade_history: PaperPortfolioResponse['trade_history'];
    equity_curve: PaperPortfolioResponse['equity_curve'];
  } | null>(null);

  const paperFullLoadRef = useRef<Promise<void> | null>(null);

  const loadPaperHistory = useCallback(async () => {
    if (paperFullLoadRef.current) return paperFullLoadRef.current;
    const task = (async () => {
      try {
        // fast=1 still skips the board scan; history=1 adds the stored history.
        const res = await fetch('/api/kalshi/tennis/paper?fast=1&history=1');
        if (!res.ok) return;
        const data = (await res.json()) as PaperPortfolioResponse;
        paperHistory.current = {
          key: data.history_meta?.key ?? null,
          closed_positions: data.closed_positions,
          trade_history: data.trade_history,
          equity_curve: data.equity_curve,
        };
        setPaperPortfolio(data);
      } finally {
        paperFullLoadRef.current = null;
      }
    })();
    paperFullLoadRef.current = task;
    return task;
  }, []);

  const fetchPaperPortfolio = useCallback(async (silent = true) => {
    if (!silent) setPaperLoading(true);
    try {
      const res = await fetch('/api/kalshi/tennis/paper?fast=1');
      if (!res.ok) return;
      const data = (await res.json()) as PaperPortfolioResponse & {
        closed_positions?: PaperPortfolioResponse['closed_positions'];
        trade_history?: PaperPortfolioResponse['trade_history'];
        equity_curve?: PaperPortfolioResponse['equity_curve'];
      };
      if (Array.isArray(data.closed_positions)) {
        paperHistory.current = {
          key: data.history_meta?.key ?? null,
          closed_positions: data.closed_positions,
          trade_history: data.trade_history ?? [],
          equity_curve: data.equity_curve ?? [],
        };
        setPaperPortfolio(data as PaperPortfolioResponse);
        return;
      }
      const held = paperHistory.current;
      if (!held || held.key !== (data.history_meta?.key ?? null)) {
        await loadPaperHistory();
        return;
      }
      setPaperPortfolio({
        ...data,
        closed_positions: held.closed_positions,
        trade_history: held.trade_history,
        equity_curve: held.equity_curve,
      } as PaperPortfolioResponse);
    } catch {
      // Keep prior paper portfolio state on transient poll blip
    } finally {
      if (!silent) setPaperLoading(false);
    }
  }, [loadPaperHistory]);

  // A full book read replaces the stored history, so the key and the rows stay
  // in step with what the page shows.
  const applyPaperPayload = useCallback((data: PaperPortfolioResponse) => {
    if (Array.isArray(data.closed_positions)) {
      paperHistory.current = {
        key: data.history_meta?.key ?? null,
        closed_positions: data.closed_positions,
        trade_history: data.trade_history ?? [],
        equity_curve: data.equity_curve ?? [],
      };
    }
    setPaperPortfolio(data);
  }, []);

  const handleTogglePaperBot = useCallback(async () => {
    setPaperActionPending(true);
    try {
      const res = await fetch('/api/kalshi/tennis/paper/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (res.ok) {
        applyPaperPayload((await res.json()) as PaperPortfolioResponse);
      }
    } finally {
      setPaperActionPending(false);
    }
  }, [applyPaperPayload]);

  const handleRunPaperTick = useCallback(async () => {
    setPaperActionPending(true);
    try {
      const res = await fetch('/api/kalshi/tennis/paper/tick', { method: 'POST' });
      if (res.ok) {
        applyPaperPayload((await res.json()) as PaperPortfolioResponse);
      }
    } finally {
      setPaperActionPending(false);
    }
  }, [applyPaperPayload]);

  const handleResetPaperPortfolio = useCallback(async () => {
    setPaperActionPending(true);
    try {
      const res = await fetch('/api/kalshi/tennis/paper/reset', { method: 'POST' });
      if (res.ok) {
        applyPaperPayload((await res.json()) as PaperPortfolioResponse);
      }
    } finally {
      setPaperActionPending(false);
    }
  }, [applyPaperPayload]);

  const fetchAnalytics = useCallback(async (fresh = false) => {
    setAnalyticsLoading(true);
    setAnalyticsError(null);
    try {
      const res = await fetch(`/api/kalshi/tennis/analytics${fresh ? '?fresh=true' : ''}`);
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({}));
        throw new Error(errBody.error || `Request failed (${res.status})`);
      }
      const data = (await res.json()) as TennisAnalyticsResponse;
      setAnalytics(data);
    } catch (err) {
      setAnalyticsError(err instanceof Error ? err.message : 'Unable to compute tennis analytics');
    } finally {
      setAnalyticsLoading(false);
    }
  }, []);

  const fetchSeriesDirectory = useCallback(async () => {
    setBoardLoading(true);
    try {
      const res = await fetch('/api/kalshi/tennis/series');
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const data = (await res.json()) as { series?: KalshiSeries[] };
      setSeriesList(data.series || []);
    } catch (err) {
      setBoardError(err instanceof Error ? err.message : 'Unable to fetch series directory');
    } finally {
      setBoardLoading(false);
    }
  }, []);

  const fetchMarketDetail = useCallback(
    async (ticker: string, seriesTicker: string | null, interval: number, silent = false) => {
      if (!silent) setDetailLoading(true);
      setDetailError(null);
      try {
        const qs = new URLSearchParams({ interval: String(interval) });
        if (seriesTicker) qs.set('series_ticker', seriesTicker);
        const res = await fetch(
          `/api/kalshi/tennis/market/${encodeURIComponent(ticker)}?${qs.toString()}`
        );
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || `Request failed (${res.status})`);
        }
        const data = (await res.json()) as MarketDetailResponse;
        setMarketDetail(data);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : 'Unable to load market detail');
      } finally {
        setDetailLoading(false);
      }
    },
    []
  );

  const computeMatchPrediction = useCallback(
    async (event: KalshiEvent, includeWebAi = false, silent = false, openPredictTab = false) => {
      if (event.markets.length < 2) return;
      const mA = event.markets[0];
      const mB = event.markets[1];
      if (openPredictTab) {
        setSelectedTicker(mA.ticker);
        setSelectedSeriesTicker(event.series_ticker);
        setInspectorTab('predict');
      }
      if (!silent) setPredictionLoading(true);
      setPredictionError(null);

      try {
        const pAProb = mA.last_price ?? mA.yes_bid ?? 50;
        const pBProb = mB.last_price ?? mB.yes_bid ?? Math.max(1, 100 - pAProb);
        const res = await fetch('/api/predict/match', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event_ticker: event.event_ticker,
            series_ticker: event.series_ticker,
            title: event.title,
            tour_group: event.tour_group,
            include_web_ai: includeWebAi,
            player_a: {
              name: cleanPlayerName(mA.yes_sub_title || mA.title),
              ticker: mA.ticker,
              implied_prob: pAProb,
              volume_24h: mA.volume_24h,
            },
            player_b: {
              name: cleanPlayerName(mB.yes_sub_title || mB.title),
              ticker: mB.ticker,
              implied_prob: pBProb,
              volume_24h: mB.volume_24h,
            },
          }),
        });
        if (!res.ok) {
          const errBody = await res.json().catch(() => ({}));
          throw new Error(errBody.error || `Prediction request failed (${res.status})`);
        }
        const data = (await res.json()) as MatchPredictionResponse;
        setPrediction(data);
      } catch (err) {
        if (!silent) {
          setPredictionError(err instanceof Error ? err.message : 'Failed to run match prediction');
        }
      } finally {
        if (!silent) setPredictionLoading(false);
      }
    },
    []
  );

  const selectedEvent = useMemo(() => {
    if (!selectedTicker || !openBoard) return null;
    return (
      openBoard.events.find((ev) => ev.markets.some((m) => m.ticker === selectedTicker)) || null
    );
  }, [openBoard, selectedTicker]);

  useEffect(() => {
    fetchOpenBoard(false);
    fetchLedger();
    fetchPaperPortfolio(false);
  }, [fetchOpenBoard, fetchLedger, fetchPaperPortfolio]);

  useEffect(() => {
    if (navSection === 'history') {
      if (!analytics) fetchAnalytics(false);
      fetchLedger();
    } else if (navSection === 'paper') {
      fetchPaperPortfolio(false);
    } else if (navSection === 'directory' && seriesList.length === 0) {
      fetchSeriesDirectory();
    }
  }, [
    navSection,
    analytics,
    seriesList.length,
    fetchAnalytics,
    fetchLedger,
    fetchPaperPortfolio,
    fetchSeriesDirectory,
  ]);

  useEffect(() => {
    if (!selectedTicker) return;
    fetchMarketDetail(selectedTicker, selectedSeriesTicker, candleInterval, false);
  }, [selectedTicker, selectedSeriesTicker, candleInterval, fetchMarketDetail]);

  // Automatically compute multi-angle match prediction whenever a 2-player match is selected (no click required)
  useEffect(() => {
    if (!selectedEvent || selectedEvent.markets.length < 2) return;
    if (lastAutoPredictedKey.current === selectedEvent.event_ticker) return;
    lastAutoPredictedKey.current = selectedEvent.event_ticker;
    computeMatchPrediction(selectedEvent, false, false, false);
  }, [selectedEvent, computeMatchPrediction]);

  // Fast loop for the paper portfolio only. It never refetches the board or model ledger.
  // The hosting plan meters requests per day. A one-second loop spent the whole
  // daily budget on one open tab, so the page reloads every five seconds.
  useEffect(() => {
    const timer = window.setInterval(() => {
      fetchPaperPortfolio(true);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchPaperPortfolio]);

  // Market cadence loop for board, ledger, selected market and predictions.
  useEffect(() => {
    if (pollIntervalMs <= 0) return;
    const timer = window.setInterval(() => {
      fetchOpenBoard(true);
      fetchLedger();
      if (selectedTicker) {
        fetchMarketDetail(selectedTicker, selectedSeriesTicker, candleInterval, true);
      }
      if (
        selectedEvent &&
        selectedEvent.markets.length >= 2 &&
        (inspectorTab === 'predict' || inspectorTab === 'h2h')
      ) {
        computeMatchPrediction(selectedEvent, false, true, false);
      }
    }, pollIntervalMs);

    return () => window.clearInterval(timer);
  }, [
    pollIntervalMs,
    selectedTicker,
    selectedSeriesTicker,
    candleInterval,
    selectedEvent,
    inspectorTab,
    fetchOpenBoard,
    fetchLedger,
    fetchMarketDetail,
    computeMatchPrediction,
  ]);

  const handleSelectMarket = useCallback((ticker: string, seriesTicker: string) => {
    setSelectedTicker(ticker);
    setSelectedSeriesTicker(seriesTicker);
  }, []);

  const handleManualSync = useCallback(() => {
    fetchOpenBoard(false, true);
    fetchLedger();
    fetchPaperPortfolio(true);
    if (navSection === 'history') {
      fetchAnalytics(true);
    } else if (navSection === 'directory') {
      fetchSeriesDirectory();
    }
    if (selectedTicker) {
      fetchMarketDetail(selectedTicker, selectedSeriesTicker, candleInterval, false);
    }
  }, [
    navSection,
    selectedTicker,
    selectedSeriesTicker,
    candleInterval,
    fetchOpenBoard,
    fetchLedger,
    fetchPaperPortfolio,
    fetchAnalytics,
    fetchSeriesDirectory,
    fetchMarketDetail,
  ]);

  const tickerToPlayer = useMemo(() => {
    const map: Record<string, string> = {};
    for (const ev of openBoard?.events || []) {
      for (const m of ev.markets) {
        map[m.ticker] = cleanPlayerName(m.yes_sub_title || m.title);
      }
    }
    return map;
  }, [openBoard]);

  const allBestBets = useMemo(
    () => computeBestBets(openBoard?.events || [], 6),
    [openBoard]
  );

  const bestBetByEvent = useMemo(
    () => new Map(allBestBets.map((b) => [b.eventTicker, b])),
    [allBestBets]
  );

  const handleJumpToAlertMarket = useCallback((marketTicker: string, seriesTicker: string) => {
    setNavSection('live');
    setSelectedTicker(marketTicker);
    setSelectedSeriesTicker(seriesTicker);
    setInspectorTab('predict');
  }, []);

  const {
    prefs: alertPrefs,
    permission: notificationPermission,
    alerts,
    toasts,
    unreadCount,
    updatePrefs: updateAlertPrefs,
    requestBrowserPermission,
    sendTestAlert,
    dismissToast,
    markAllRead: markAllAlertsRead,
    clearAlerts,
  } = useBetNotifications({
    events: openBoard?.events || [],
    bestBets: allBestBets,
    prediction,
    onJumpToMarket: handleJumpToAlertMarket,
  });

  const filteredLiveEvents = useMemo(() => {
    const all = openBoard?.events || [];
    const q = searchQuery.trim().toLowerCase();

    const filtered = all.filter((ev) => {
      const isFutures = ev.tour_group === 'Grand Slam & Futures';
      if (navSection === 'live' && isFutures) return false;
      if (navSection === 'futures' && !isFutures) return false;

      if (navSection === 'live' && tourFilter !== 'ALL' && ev.tour_group !== tourFilter) {
        return false;
      }

      if (navSection === 'live' && bestBetsOnly && !bestBetByEvent.has(ev.event_ticker)) {
        return false;
      }

      if (!q) return true;
      return (
        ev.title.toLowerCase().includes(q) ||
        ev.event_ticker.toLowerCase().includes(q) ||
        ev.series_ticker.toLowerCase().includes(q) ||
        ev.series_title.toLowerCase().includes(q) ||
        ev.markets.some(
          (m) =>
            m.yes_sub_title.toLowerCase().includes(q) ||
            m.ticker.toLowerCase().includes(q)
        )
      );
    });

    if (navSection === 'live' && bestBetsOnly) {
      return [...filtered].sort((a, b) => {
        const ra = bestBetByEvent.get(a.event_ticker)?.rank ?? 999;
        const rb = bestBetByEvent.get(b.event_ticker)?.rank ?? 999;
        return ra - rb;
      });
    }

    return filtered;
  }, [openBoard, navSection, tourFilter, bestBetsOnly, bestBetByEvent, searchQuery]);

  const filteredSeries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return seriesList;
    return seriesList.filter(
      (s) =>
        s.title.toLowerCase().includes(q) ||
        s.ticker.toLowerCase().includes(q) ||
        s.tour_group.toLowerCase().includes(q)
    );
  }, [seriesList, searchQuery]);

  const activeEventsSummary = useMemo(() => {
    const evs: KalshiEvent[] =
      navSection === 'futures'
        ? (openBoard?.events || []).filter((e) => e.tour_group === 'Grand Slam & Futures')
        : (openBoard?.events || []).filter((e) => e.tour_group !== 'Grand Slam & Futures');

    return {
      eventsCount: evs.length,
      contractsCount: evs.reduce((acc, e) => acc + e.markets.length, 0),
      volume24h: evs.reduce((acc, e) => acc + e.total_volume_24h, 0),
      openInterest: evs.reduce((acc, e) => acc + e.total_open_interest, 0),
    };
  }, [openBoard, navSection]);

  const scoredLive = ledger?.scored_live ?? null;

  const learningStats = ledger?.summary
    ? {
        accuracyPct: ledger.summary.accuracy_pct,
        rightCount: ledger.summary.right_count,
        wrongCount: ledger.summary.wrong_count,
        pendingCount: ledger.summary.pending_count,
      }
    : openBoard?.learning_summary
      ? {
          accuracyPct: openBoard.learning_summary.accuracy_pct,
          rightCount: openBoard.learning_summary.correct_count,
          wrongCount: openBoard.learning_summary.wrong_count,
          pendingCount: openBoard.learning_summary.pending_count,
        }
      : null;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 flex flex-col">
      <header className="sticky top-0 z-30 bg-white/95 backdrop-blur border-b border-slate-200">
        <div className="max-w-[1400px] mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-4 sm:gap-6">
          <a
            href="#live"
            onClick={(e) => {
              e.preventDefault();
              setNavSection('live');
            }}
            className="font-display text-lg font-bold tracking-tight text-slate-900 whitespace-nowrap shrink-0"
          >
            CourtTape
          </a>

          <nav className="flex items-center gap-5 lg:gap-6 overflow-x-auto text-sm font-medium">
            {(
              [
                { id: 'live', label: 'Live Matches' },
                { id: 'futures', label: 'Futures & Props' },
                { id: 'paper', label: 'Paper Bot ($10)' },
                { id: 'history', label: 'Model & History' },
                { id: 'directory', label: 'Series Directory' },
              ] as Array<{ id: NavSection; label: string }>
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setNavSection(item.id)}
                className={`py-5 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer flex items-center gap-2 ${
                  navSection === item.id
                    ? 'border-emerald-700 text-slate-900'
                    : 'border-transparent text-slate-500 hover:text-slate-900'
                }`}
              >
                <span>{item.label}</span>
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setNavSection('paper')}
              title="Open $10.00 Paper Trading Portfolio"
              className={`inline-flex items-center gap-2.5 px-3 py-1.5 rounded-lg border text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                navSection === 'paper'
                  ? 'bg-slate-900 border-slate-900 text-white'
                  : 'bg-slate-50 border-slate-200 text-slate-900 hover:bg-slate-100 hover:border-slate-300'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  paperPortfolio?.bot_enabled === false
                    ? 'bg-slate-400'
                    : 'bg-emerald-500 animate-pulse'
                }`}
              />
              <Wallet
                className={`w-3.5 h-3.5 shrink-0 ${
                  navSection === 'paper' ? 'text-emerald-400' : 'text-emerald-700'
                }`}
              />
              <span className="font-medium hidden sm:inline">Bankroll</span>
              <span className="font-mono font-bold tabular-nums">
                ${((paperPortfolio?.total_equity_cents ?? 1000) / 100).toFixed(2)}
              </span>
              {paperPortfolio && (
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    paperPortfolio.net_pnl_cents >= 0
                      ? navSection === 'paper'
                        ? 'text-emerald-300'
                        : 'text-emerald-700'
                      : navSection === 'paper'
                        ? 'text-red-300'
                        : 'text-red-700'
                  }`}
                >
                  {paperPortfolio.net_pnl_cents >= 0 ? '+' : '-'}$
                  {(Math.abs(paperPortfolio.net_pnl_cents) / 100).toFixed(2)}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={handleManualSync}
              className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-700 rounded-lg hover:bg-emerald-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 ${
                  boardLoading || analyticsLoading ? 'animate-spin' : ''
                }`}
              />
              <span className="hidden sm:inline">Sync Markets</span>
            </button>
          </div>
        </div>
      </header>

      <main className="flex-1 max-w-[1400px] w-full mx-auto px-4 sm:px-6 lg:px-8 py-6 space-y-5">
        <section className="flex flex-col md:flex-row md:items-end justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 text-balance">
              {navSection === 'live' && 'Live Kalshi Tennis Markets'}
              {navSection === 'futures' && 'Grand Slam & Season Futures'}
              {navSection === 'paper' && '$10.00 Autonomous Paper Trading Portfolio'}
              {navSection === 'history' && 'Self-Learning Model, Calibration & Match Ledger'}
              {navSection === 'directory' && 'Kalshi Tennis Series Directory'}
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              {navSection === 'paper'
                ? 'Live Bid/Ask paper execution with Kalshi taker fees, Half-Kelly sizing, 1s portfolio marks, Take-Profit / Stop-Loss monitoring, and official settlement verification.'
                : navSection === 'history'
                  ? 'Live right/wrong prediction tracking, online SGD weight updates, historical probability calibration, and player win-loss records.'
                  : 'Auto-computed multi-angle tennis predictions, live Kalshi odds, order book depth, and continuous 1-second portfolio refresh.'}
            </p>
          </div>

          <div className="flex items-center gap-3 text-xs text-slate-600 font-mono tabular-nums shrink-0">
            {!boardError && (
              <span className="inline-flex items-center gap-1.5 text-emerald-700 font-medium">
                <span className="w-2 h-2 rounded-full bg-emerald-600 animate-pulse" />
                <span>
                  Paper 1s
                  {pollIntervalMs > 0 ? ` · Markets ${pollIntervalMs / 1000}s` : ' · Markets paused'}
                </span>
              </span>
            )}
            <span className="text-slate-300" aria-hidden="true">
              ·
            </span>
            <span>Updated {formatRelativeSeconds(openBoard?.fetched_at)}</span>
          </div>
        </section>

        {paperPortfolio && navSection !== 'paper' && (
          <section className="bg-slate-900 text-slate-100 border border-slate-800 rounded-xl px-4 sm:px-5 py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
              <div className="flex items-center gap-2">
                <span
                  className={`w-2 h-2 rounded-full ${
                    paperPortfolio.bot_enabled ? 'bg-emerald-400 animate-pulse' : 'bg-slate-500'
                  }`}
                />
                <span className="text-[11px] uppercase tracking-wider font-semibold text-slate-400">
                  $10 Paper Bankroll
                </span>
                <span className="text-base font-bold font-mono tabular-nums text-white">
                  ${(paperPortfolio.total_equity_cents / 100).toFixed(2)}
                </span>
                <span
                  className={`text-xs font-mono font-semibold tabular-nums ${
                    paperPortfolio.net_pnl_cents >= 0 ? 'text-emerald-400' : 'text-red-400'
                  }`}
                >
                  ({paperPortfolio.net_pnl_cents >= 0 ? '+' : '-'}$
                  {(Math.abs(paperPortfolio.net_pnl_cents) / 100).toFixed(2)} ·{' '}
                  {paperPortfolio.roi_pct >= 0 ? '+' : ''}
                  {paperPortfolio.roi_pct}%)
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs font-mono tabular-nums text-slate-300">
                <span>
                  Cash <strong className="text-white">${(paperPortfolio.cash_cents / 100).toFixed(2)}</strong>
                </span>
                <span className="text-slate-600">|</span>
                <span>
                  Open <strong className="text-white">{paperPortfolio.stats.open_count}</strong>{' '}
                  <span className="text-slate-400">
                    (${(paperPortfolio.open_market_value_cents / 100).toFixed(2)} MTM)
                  </span>
                </span>
                <span className="text-slate-600">|</span>
                <span>
                  Record{' '}
                  <strong className="text-white">
                    {paperPortfolio.stats.wins}W–{paperPortfolio.stats.losses}L
                  </strong>{' '}
                  <span className="text-slate-400">
                    (Realized {paperPortfolio.realized_pnl_cents >= 0 ? '+' : '-'}$
                    {(Math.abs(paperPortfolio.realized_pnl_cents) / 100).toFixed(2)})
                  </span>
                </span>
              </div>
            </div>

            <div className="flex items-center justify-between lg:justify-end gap-3 shrink-0">
              {paperPortfolio.last_action_summary && (
                <span className="text-[11px] text-slate-400 truncate max-w-[340px] hidden xl:inline">
                  {paperPortfolio.last_action_summary}
                </span>
              )}
              <button
                type="button"
                disabled={paperActionPending}
                onClick={() => void handleRunPaperTick()}
                className="px-2.5 py-1 text-[11px] font-semibold bg-slate-800 hover:bg-slate-700 border border-slate-700 rounded-md text-slate-200 transition-colors cursor-pointer disabled:opacity-50"
              >
                {paperActionPending ? 'Scanning...' : 'Scan Now'}
              </button>
              <button
                type="button"
                onClick={() => setNavSection('paper')}
                className="px-3 py-1 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-500 text-white rounded-md transition-colors cursor-pointer"
              >
                View Portfolio →
              </button>
            </div>
          </section>
        )}

        {navSection !== 'history' && navSection !== 'paper' && (
          <section className="bg-white border border-slate-200 rounded-xl grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200">
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">
                {navSection === 'directory' ? 'Tennis Series' : 'Events Listed'}
              </div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {navSection === 'directory'
                  ? seriesList.length
                  : activeEventsSummary.eventsCount}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">Active Contracts</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {activeEventsSummary.contractsCount}
              </div>
            </div>
            <div className="px-5 py-3.5">
              <div className="text-xs text-slate-500">24h Contract Volume</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-slate-900">
                {formatContracts(activeEventsSummary.volume24h)}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setNavSection('history')}
              className="px-5 py-3.5 text-left hover:bg-slate-50 transition-colors cursor-pointer"
            >
              <div className="text-xs text-slate-500">Scored Live Rate</div>
              <div className="mt-1 text-xl font-semibold font-mono tabular-nums text-emerald-700">
                {scoredLive?.win_rate_pct !== null && scoredLive?.win_rate_pct !== undefined
                  ? `${scoredLive.win_rate_pct}%`
                  : '—'}
                {scoredLive && (
                  <span className="ml-2 text-xs font-normal text-slate-500">
                    {scoredLive.wins}W–{scoredLive.losses}L · n={scoredLive.n}
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-[11px] text-slate-500">
                Pre-match, flag-true rows. All graded rows{' '}
                {learningStats?.accuracyPct !== null && learningStats?.accuracyPct !== undefined
                  ? `${learningStats.accuracyPct}%`
                  : '—'}
                {learningStats &&
                  ` (${learningStats.rightCount} right · ${learningStats.wrongCount} wrong)`}
              </div>
            </button>
          </section>
        )}

        {navSection !== 'paper' && (
          <section className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative w-full sm:w-72">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search player, tournament, or ticker..."
                className="w-full pl-9 pr-3 py-2 text-sm bg-white border border-slate-200 rounded-lg text-slate-900 placeholder:text-slate-400 focus:outline-none focus:border-emerald-700"
              />
            </div>

            {navSection === 'live' && (
              <>
                <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg overflow-x-auto">
                  {(
                    [
                      { id: 'ALL', label: 'All Tours' },
                      { id: 'Challenger', label: 'Challenger' },
                      { id: 'ITF', label: 'ITF' },
                      { id: 'ATP', label: 'ATP' },
                      { id: 'WTA', label: 'WTA' },
                      { id: 'Team & Exhibition', label: 'Team & Exhibition' },
                    ] as Array<{ id: TourFilter; label: string }>
                  ).map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      onClick={() => setTourFilter(t.id)}
                      className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        tourFilter === t.id
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  onClick={() => setBestBetsOnly((prev) => !prev)}
                  className={`inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    bestBetsOnly
                      ? 'bg-amber-50 border-amber-300 text-amber-900'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 hover:border-slate-300'
                  }`}
                >
                  <BellRing
                    className={`w-3.5 h-3.5 ${
                      allBestBets.length > 0 ? 'text-amber-600' : 'text-slate-400'
                    }`}
                  />
                  <span>Best Bets</span>
                  <span className="font-mono tabular-nums font-semibold text-amber-700">
                    ({allBestBets.length})
                  </span>
                </button>
              </>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                setAlertsPanelOpen((prev) => !prev);
                markAllAlertsRead();
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                alertsPanelOpen
                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900'
                  : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 hover:border-slate-300'
              }`}
            >
              {notificationPermission === 'granted' && alertPrefs.alertsActive ? (
                <BellRing className="w-3.5 h-3.5 text-emerald-700" />
              ) : (
                <Bell className="w-3.5 h-3.5 text-slate-500" />
              )}
              <span>Push Alerts</span>
              {unreadCount > 0 ? (
                <span className="font-mono tabular-nums font-semibold text-amber-700">
                  ({unreadCount})
                </span>
              ) : (
                <span className="font-mono text-[11px] text-slate-400">
                  {alertPrefs.alertsActive ? `+${alertPrefs.minEdgeCents}¢` : 'Off'}
                </span>
              )}
            </button>

            <span className="text-xs text-slate-500">Markets refresh:</span>
            <div className="flex items-center gap-1 p-1 bg-slate-200/70 rounded-lg">
              {[
                { label: '5s', ms: 5000 },
                { label: '10s', ms: 10000 },
                { label: '30s', ms: 30000 },
                { label: 'Paused', ms: 0 },
              ].map((cad) => (
                <button
                  key={cad.label}
                  type="button"
                  onClick={() => setPollIntervalMs(cad.ms)}
                  className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    pollIntervalMs === cad.ms
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {cad.label}
                </button>
              ))}
            </div>
          </div>
        </section>
        )}

        {alertsPanelOpen && navSection !== 'paper' && (
          <AlertControlPanel
            prefs={alertPrefs}
            permission={notificationPermission}
            alerts={alerts}
            onUpdatePrefs={updateAlertPrefs}
            onRequestPermission={() => void requestBrowserPermission()}
            onSendTestAlert={sendTestAlert}
            onClearAlerts={clearAlerts}
            onSelectAlert={(item) => {
              if (item.marketTicker && item.seriesTicker) {
                handleJumpToAlertMarket(item.marketTicker, item.seriesTicker);
              }
            }}
            onClose={() => setAlertsPanelOpen(false)}
          />
        )}

        {boardError && (
          <div className="bg-red-50 border border-red-200 rounded-xl px-4 py-3 flex items-center justify-between gap-4 text-xs text-red-800">
            <span>Kalshi API connection error: {boardError}</span>
            <button
              type="button"
              onClick={handleManualSync}
              className="px-3 py-1 font-semibold bg-white border border-red-200 rounded-md hover:bg-red-100 transition-colors shrink-0 cursor-pointer"
            >
              Retry
            </button>
          </div>
        )}

        {navSection === 'directory' ? (
          <SeriesDirectory
            series={filteredSeries}
            loading={boardLoading}
            onFilterBySeries={(ticker) => {
              setSearchQuery(ticker);
              setNavSection('live');
            }}
          />
        ) : (
          <div
            className={
              navSection === 'paper'
                ? 'grid grid-cols-1 gap-6 items-start'
                : 'grid grid-cols-1 lg:grid-cols-[minmax(0,1.45fr)_minmax(390px,1fr)] gap-6 items-start'
            }
          >
            <div className="min-w-0">
              {navSection === 'paper' ? (
                <PaperTradingView
                  portfolio={paperPortfolio}
                  loading={paperLoading}
                  actionPending={paperActionPending}
                  selectedTicker={selectedTicker}
                  onSelectMarket={(ticker, seriesTicker) => {
                    handleSelectMarket(ticker, seriesTicker);
                    setInspectorTab('predict');
                  }}
                  onToggleBot={() => void handleTogglePaperBot()}
                  onRunTick={() => void handleRunPaperTick()}
                  onResetPortfolio={() => void handleResetPaperPortfolio()}
                />
              ) : navSection === 'history' ? (
                <HistoryAnalyticsView
                  analytics={analytics}
                  ledger={ledger}
                  portfolio={paperPortfolio}
                  loading={analyticsLoading}
                  error={analyticsError}
                  searchQuery={searchQuery}
                  selectedTicker={selectedTicker}
                  onSelectMarket={(ticker, seriesTicker) => {
                    handleSelectMarket(ticker, seriesTicker);
                    setInspectorTab('chart');
                  }}
                  onRetry={() => {
                    fetchAnalytics(true);
                    fetchLedger();
                  }}
                />
              ) : (
                <MatchBoard
                  events={filteredLiveEvents}
                  selectedTicker={selectedTicker}
                  onSelectMarket={handleSelectMarket}
                  onPredictEvent={(ev) => computeMatchPrediction(ev, false, false, true)}
                  bestBets={navSection === 'live' ? allBestBets : []}
                  bestBetsOnly={bestBetsOnly}
                  onToggleBestBetsOnly={() => setBestBetsOnly((prev) => !prev)}
                  onSelectBestBet={(bet) => {
                    handleSelectMarket(bet.marketTicker, bet.seriesTicker);
                    setInspectorTab('predict');
                  }}
                  recentTrades={navSection === 'live' ? recentTrades : []}
                  tickerToPlayer={tickerToPlayer}
                  loading={boardLoading}
                  emptyMessage={
                    navSection === 'futures'
                      ? 'No open Grand Slam or season futures matched your filter.'
                      : bestBetsOnly
                        ? 'No Best Bets matched your current tour filter or search query. Clear the Best Bets filter or switch to All Tours.'
                        : 'No open match markets matched your current tour filter or search query. Try switching to All Tours or browsing Model & History.'
                  }
                />
              )}
            </div>

            <div className={navSection === 'paper' ? 'hidden' : 'lg:sticky lg:top-6'}>
              <MarketInspector
                detail={marketDetail}
                selectedEvent={selectedEvent}
                selectedBestBet={
                  selectedEvent ? bestBetByEvent.get(selectedEvent.event_ticker) || null : null
                }
                loading={detailLoading}
                error={detailError}
                selectedTicker={selectedTicker}
                activeTab={inspectorTab}
                onTabChange={setInspectorTab}
                interval={candleInterval}
                onIntervalChange={setCandleInterval}
                onRefresh={() => {
                  if (selectedTicker) {
                    fetchMarketDetail(selectedTicker, selectedSeriesTicker, candleInterval, false);
                  }
                }}
                prediction={prediction}
                predictionLoading={predictionLoading}
                predictionError={predictionError}
                onRunPrediction={(ev, includeWebAi = false) =>
                  computeMatchPrediction(ev, includeWebAi, false, true)
                }
              />
            </div>
          </div>
        )}
      </main>

      <AlertToastStack
        toasts={toasts}
        onDismiss={dismissToast}
        onSelectToast={(item) => {
          if (item.marketTicker && item.seriesTicker) {
            handleJumpToAlertMarket(item.marketTicker, item.seriesTicker);
          }
          dismissToast(item.id);
        }}
      />
    </div>
  );
}
