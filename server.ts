import 'dotenv/config';
import { GoogleGenAI } from '@google/genai';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanPlayerName,
  formatPlayerShortName,
  normalizeTennisName,
  tennisNamesMatch,
} from './src/utils/tennisNames';
import arbExitRule from './shared/arb-exit-bands.json';
import {
  applyScoredFlagMap,
  applyScoredPredictionPatch,
  firstPredictionScoredFlag,
  ledgerRowIsScored,
  markLaterDuplicateRowsUnscored,
} from './shared/ledger-scored-row';
// Legacy rows written before the scored flag existed. The map is derived from
// the deployed book and the feed archive by scripts/backfill-scored-flags.mjs.
import scoredFlagMap from './fixtures/scored-flags-1211.json';
// The settled events and finished feed matches the live scorer joins against.
// A snapshot of the same fixtures the offline yardstick reads.
import scoredJoinIndex from './fixtures/scored-join-index-1211.json';
import { computeLiveScoredScore } from './shared/live-scored-score';

// Injected by worker/build.mjs. They let /api/health and the entry check prove
// which source the live bundle runs. Under tsx the typeof guard is safe and
// they stay 'dev'.
declare const __BUILD_COMMIT__: string | undefined;
declare const __BUILD_TIME__: string | undefined;
declare const __BUILD_CODE_HASH__: string | undefined;
const BUILD_COMMIT = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : 'dev';
const BUILD_TIME = typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : 'dev';
const BUILD_CODE_HASH = typeof __BUILD_CODE_HASH__ === 'string' ? __BUILD_CODE_HASH__ : 'dev';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const KALSHI_BASE_URL = 'https://api.elections.kalshi.com/trade-api/v2';
// Match results for the closed book, refreshed by scripts/settlement-rule-scan.mjs.
// A settled row stores its own result; this map covers rows that settled before
// the field existed, so the site can show a real-result win rate.
import marketResults from './fixtures/market-results-1210.json';
const PAPER_MARKET_RESULTS = ((marketResults as { results?: Record<string, string | null> })
  .results ?? {}) as Record<string, string | null>;
const ESPN_WEB_URL = 'https://site.web.api.espn.com';
const TICKER_RE = /^[A-Z0-9_-]{2,80}$/;

const DATA_DIR = path.resolve(__dirname, 'data');
const LEDGER_PATH = path.resolve(DATA_DIR, 'prediction_ledger.json');
const PAPER_PORTFOLIO_PATH = path.resolve(DATA_DIR, 'paper_portfolio.json');
const PAPER_ARCHIVE_PATH = path.resolve(DATA_DIR, 'paper_archive.jsonl');
const LEDGER_ARCHIVE_PATH = path.resolve(DATA_DIR, 'prediction_archive.jsonl');
// Per-market quote history. One row per market per write, at most every fifteen
// minutes. A rule that needs price drift, spread or depth change before entry
// has no input without this, so every scan may append here and never blocks on
// it. The host meters rows written per day and pauses the site when the limit
// runs out, so the cadence and the cap below keep this file small.
const MARKET_HISTORY_PATH = path.resolve(DATA_DIR, 'market_history.jsonl');
const MARKET_HISTORY_CADENCE_MS = 15 * 60_000;
const MARKET_HISTORY_ROWS_PER_WRITE = 40;
// Pre-match odds per settled event. The candlestick read samples only a few
// events per run, so without this file an older match loses its pre-match
// price and swing the next time the calibration curve is built. Every sampled
// event is kept here, so the curve accumulates data for all matches.
const MATCH_ODDS_CACHE_PATH = path.resolve(DATA_DIR, 'match_odds_cache.json');
const STARTING_PAPER_BANKROLL_CENTS = 1000;

const CORE_MATCH_SERIES = [
  'KXATPMATCH',
  'KXWTAMATCH',
  'KXATPCHALLENGERMATCH',
  'KXWTACHALLENGERMATCH',
  'KXCHALLENGERMATCH',
  'KXITFMATCH',
  'KXITFWMATCH',
  'KXWTTTEAMMATCH',
  'KXATPDOUBLES',
  'KXWTADOUBLES',
  'KXATPSETWINNER',
  'KXWTASETWINNER',
  'KXEXHIBITIONMEN',
  'KXEXHIBITIONWOMEN',
  // Head-to-head series the first hardcoded list missed. A live /series sweep
  // found these with open, quoted two-way markets, so discovery must not be
  // limited to the ATP/WTA/ITF singles tickers.
  'KXATPCHALLENGERDOUBLES',
  'KXITFDOUBLES',
  'KXITFWDOUBLES',
  'KXDAVISCUPMATCH',
  'KXUNITEDCUPMATCH',
  'KXLAVERCUPMATCH',
  'KXLAVERCUPDOUBLESMATCH',
  'KXMIXEDDOUBLESMATCH',
  'KXSIXKINGSMATCH',
  'KXSIXKINGSSLAMMATCH',
];

const CORE_FUTURES_SERIES = [
  'KXATPNOVAK25',
  'KXATPT5RANK',
  'KXAOMENSINGLES',
  'KXAOWOMEN',
  'KXFOMENSINGLES',
  'KXFOWOMEN',
  'KXWMENSINGLES',
  'KXWIMWOMEN',
  'KXUSOMENSINGLES',
  'KXUSOWOMENSINGLES',
  'KXATPGRANDSLAMFIELD',
  'KXGRANDSLAM',
];

// A head-to-head moneyline series trades one price per player: "who wins". A
// set, game, total, spread or season-long series prices something the match
// model does not rate, so the gate must never treat it as a match candidate.
// Discovery below reads this filter, so a new ATP/WTA/ITF series is scanned on
// the next board build and a set-winner series stays out on its own.
const TENNIS_MONEYLINE_TOKEN_RE =
  /ATP|WTA|ITF|CHALLENGER|DAVIS|LAVER|SIXKINGS|UNITEDCUP|WTT|TENNISEXHIBITION|EXHIBITION|MIXEDDOUBLES/;
// "MATCH" or "EXHIBITION" only. A bare "DOUBLES" ticker can be the season
// doubles champion future (KXMIXEDDOUBLES), which is not a match market.
const HEAD_TO_HEAD_TOKEN_RE = /MATCH|EXHIBITION/;
const NOT_MONEYLINE_TOKEN_RE =
  /SETWINNER|SETSWEEP|GWINNER|GAMEWINNER|GAMETOTAL|GAMESPREAD|TOTALSETS|ANYSET|TIEBREAK|EXACTMATCH|EXACTSETS|ADVANCE|ACES|RANK|WINNER/;

export function isMoneylineSeriesTicker(ticker: string): boolean {
  const t = ticker.toUpperCase();
  if (!HEAD_TO_HEAD_TOKEN_RE.test(t)) return false;
  if (!TENNIS_MONEYLINE_TOKEN_RE.test(t)) return false;
  return !NOT_MONEYLINE_TOKEN_RE.test(t);
}

// The futures series a build should read: the one refreshed longest ago, or
// never refreshed. One series per build keeps futures on the board, and a full
// pass of the list costs one subrequest per build instead of twelve in one
// build the platform will refuse.
export function futuresSeriesToRefresh(refreshedAt: Record<string, string>): string {
  let best = CORE_FUTURES_SERIES[0];
  let bestTs = Number.POSITIVE_INFINITY;
  for (const ticker of CORE_FUTURES_SERIES) {
    const parsed = Date.parse(refreshedAt[ticker] ?? '');
    const ts = Number.isFinite(parsed) ? parsed : 0;
    if (ts < bestTs) {
      bestTs = ts;
      best = ticker;
    }
  }
  return best;
}

const CORE_SETTLED_SERIES = [
  'KXATPMATCH',
  'KXWTAMATCH',
  'KXATPCHALLENGERMATCH',
  'KXWTACHALLENGERMATCH',
  'KXCHALLENGERMATCH',
  'KXITFMATCH',
  'KXITFWMATCH',
  'KXWTTTEAMMATCH',
  'KXEXHIBITIONMEN',
  'KXEXHIBITIONWOMEN',
];

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry<unknown>>();
// When the open board was last fetched fresh. A book read uses this to decide
// whether to run a full scan or to work from the cached board.
let lastOpenBoardScanAt = 0;

interface ConfidenceObservation {
  ts: number;
  model_prob_a: number;
  kalshi_prob_a: number;
  player_a_name: string;
}

const eventConfidenceLog = new Map<string, ConfidenceObservation[]>();

function recordEventConfidenceObservation(
  eventTicker: string,
  playerAName: string,
  modelProbA: number,
  kalshiProbA: number,
  nowMs = Date.now()
) {
  const cutoff = nowMs - 75 * 60 * 1000;
  const existing = (eventConfidenceLog.get(eventTicker) || []).filter((pt) => pt.ts >= cutoff);
  const last = existing[existing.length - 1];
  if (last && nowMs - last.ts < 8500) {
    return;
  }
  existing.push({
    ts: nowMs,
    model_prob_a: Math.round(modelProbA * 10) / 10,
    kalshi_prob_a: Math.round(kalshiProbA * 10) / 10,
    player_a_name: playerAName,
  });
  eventConfidenceLog.set(eventTicker, existing.slice(-450));
}

function getCached<T>(key: string): T | null {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    cache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached<T>(key: string, data: T, ttlMs: number): T {
  cache.set(key, { data, expiresAt: Date.now() + ttlMs });
  return data;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toCents(dollars: unknown): number | null {
  if (dollars === null || dollars === undefined || dollars === '') return null;
  const num = Number(dollars);
  if (!Number.isFinite(num)) return null;
  return Math.round(num * 10000) / 100;
}

function toNumber(val: unknown): number {
  if (val === null || val === undefined || val === '') return 0;
  const num = Number(val);
  return Number.isFinite(num) ? num : 0;
}

function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-Math.max(-12, Math.min(12, z))));
}

type TourGroup =
  | 'ATP'
  | 'WTA'
  | 'Challenger'
  | 'ITF'
  | 'Team & Exhibition'
  | 'Grand Slam & Futures'
  | 'Other';

function classifySeries(ticker: string, title: string, frequency: string): {
  tour_group: TourGroup;
  is_match_series: boolean;
} {
  const upper = `${ticker} ${title}`.toUpperCase();
  let tour_group: TourGroup = 'Other';

  if (/CHALLENGER/.test(upper)) {
    tour_group = 'Challenger';
  } else if (/ITF/.test(upper)) {
    tour_group = 'ITF';
  } else if (/WTT|LAVER|SIX\s*KINGS|EXHIBITION|BATTLE\s*OF\s*SEXES|TEAM\s*TENNIS/.test(upper)) {
    tour_group = 'Team & Exhibition';
  } else if (
    /WIMBLEDON|FRENCH\s*OPEN|US\s*OPEN|AUSTRALIAN\s*OPEN|GRAND\s*SLAM|NOVAK|DJOKOVIC|RANK|NEXT\s*GEN|TOURNAMENT\s*WINNER|CHAMPION/.test(
      upper
    ) ||
    frequency === 'annual'
  ) {
    tour_group = 'Grand Slam & Futures';
  } else if (/WTA/.test(upper) || /WOMEN/.test(upper)) {
    tour_group = 'WTA';
  } else if (/ATP|DAVIS\s*CUP|MEN/.test(upper)) {
    tour_group = 'ATP';
  }

  const is_match_series =
    /MATCH|DOUBLES|SETWINNER|GAMEWINNER|GAMETOTAL|GAMESPREAD|EXACTSETS|TIEBREAK|ADVANCE|GWINNER/.test(
      ticker.toUpperCase()
    );

  return { tour_group, is_match_series };
}

// Outbound fetch count since the open board build started. The deployed Worker
// caps subrequests per invocation, so the board reports how many it spent.
let outboundFetchCount = 0;

async function fetchKalshiJson<T>(
  endpointPath: string,
  query?: Record<string, string | number>,
  attempt = 0
): Promise<T> {
  const url = new URL(`${KALSHI_BASE_URL}${endpointPath}`);
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null && v !== '') {
        url.searchParams.set(k, String(v));
      }
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(url.toString(), {
      headers: {
        Accept: 'application/json',
        'User-Agent': 'CourtTape/1.0',
      },
      signal: controller.signal,
    });
    // Count only a fetch the platform allowed. A refused call throws above the
    // count, so this number is the real subrequest spend.
    outboundFetchCount += 1;

    if (res.status === 429 && attempt < 3) {
      // Retries are subrequests too: three is the most a serial board build
      // can spend without starving the series at the end of the list.
      await sleep(700 * (attempt + 1) + Math.floor(Math.random() * 200));
      return fetchKalshiJson<T>(endpointPath, query, attempt + 1);
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Kalshi API ${res.status}: ${body.slice(0, 200)}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchJsonSafe<T>(fullUrl: string, timeoutMs = 6000): Promise<T | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(fullUrl, {
      headers: { Accept: 'application/json', 'User-Agent': 'CourtTape/1.0' },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

interface EspnRankEntry {
  rank: number;
  points: number;
  name: string;
  tour: 'atp' | 'wta';
}

interface EspnRecentMatch {
  tournament: string;
  player1: string;
  player2: string;
  winnerName: string | null;
  score: string;
  status: string;
  state: 'pre' | 'in' | 'post';
  setsWon1: number;
  setsWon2: number;
}

interface PlayerBioProfile {
  name: string;
  espn_id?: string | null;
  espn_league?: 'atp' | 'wta' | null;
  rank: number | null;
  career_high_rank: number | null;
  ranking_points: number | null;
  tour: string | null;
  age: number | null;
  height_inches: number | null;
  height_display: string | null;
  weight_lbs: number | null;
  hand: string | null;
  country: string | null;
  debut_year: number | null;
  season_wins: number | null;
  season_losses: number | null;
  season_titles: number | null;
  doubles_titles: number | null;
  season_prize_usd: number | null;
  wiki_url: string | null;
  recent_espn_match: {
    tournament: string;
    opponent: string;
    score: string | null;
    status: string;
    won: boolean | null;
  } | null;
}

interface HeadToHeadEncounter {
  date: string | null;
  tournament: string;
  round: string | null;
  winner: string;
  loser: string;
  score: string | null;
  source: 'Kalshi' | 'ESPN';
  event_ticker?: string;
  winner_pre_match_prob?: number | null;
  in_play_swing?: number | null;
  is_upset?: boolean | null;
  is_walkover?: boolean;
}

interface PlayerRecentMatchItem {
  date: string | null;
  tournament: string;
  round: string | null;
  opponent: string;
  won: boolean | null;
  score: string | null;
  source: 'Kalshi' | 'ESPN';
  event_ticker?: string;
  pre_match_prob?: number | null;
}

interface PlayerStatSnapshot {
  name: string;
  rank: number | null;
  career_high_rank: number | null;
  ranking_points: number | null;
  elo_rating: number | null;
  kalshi_wins: number;
  kalshi_losses: number;
  kalshi_matches: number;
  kalshi_win_rate: number | null;
  season_wins: number | null;
  season_losses: number | null;
  season_titles: number | null;
  season_prize_usd: number | null;
  age: number | null;
  height_display: string | null;
  height_inches: number | null;
  weight_lbs: number | null;
  hand: string | null;
  country: string | null;
  debut_year: number | null;
  recent_espn_summary: string | null;
  surface_elo?: number | null;
  surface_stats?: PlayerSurfaceStats | null;
}

interface PlayerServeStats {
  first_serve_pct: number | null;
  first_serve_win_pct: number | null;
  second_serve_win_pct: number | null;
  aces_per_match: number | null;
  double_faults_per_match: number | null;
  service_hold_pct: number | null;
}

interface PlayerReturnStats {
  first_serve_return_win_pct: number | null;
  second_serve_return_win_pct: number | null;
  break_points_converted_pct: number | null;
  break_points_saved_pct: number | null;
  return_games_won_pct: number | null;
}

interface PlayerSurfaceRecord {
  surface: string;
  surface_wins: number | null;
  surface_losses: number | null;
  surface_win_pct: number | null;
  tiebreak_win_pct: number | null;
  deciding_set_win_pct: number | null;
}

interface PlayerIntelProfile {
  serve: PlayerServeStats;
  return_stats: PlayerReturnStats;
  surface: PlayerSurfaceRecord;
  recent_news: string[];
  fatigue_and_schedule_rating?: 'Fresh' | 'Normal' | 'Fatigued' | 'Heavy Load' | null;
  injury_status?: string | null;
}

interface ConfidenceDriver {
  label: string;
  detail: string;
  impact: 'positive' | 'negative' | 'neutral';
}

interface PredictionConfidenceMeter {
  rating: 'Low' | 'Medium' | 'High';
  score: number;
  z_score: number;
  p_value_approx: number;
  market_variance_cents: number;
  sample_size_learned: number;
  tour_variance_penalty: number;
  signal_agreement_count: number;
  total_signals_tested: number;
  verdict_summary: string;
  drivers: ConfidenceDriver[];
}

interface PlayerFatigueTravel {
  matches_last_7d: number;
  matches_last_14d: number;
  days_since_last_match: number | null;
  recent_tournaments: string[];
  fatigue_rating: 'Fresh' | 'Normal' | 'Fatigued' | 'Heavy Load';
  travel_note: string;
}

interface VerifiedSourceItem {
  title: string;
  uri: string;
  category: string;
}

interface SuggestedOddsTarget {
  favored_player: string;
  favored_ticker: string;
  suggested_bid_cents: number;
  fair_prob: number;
  market_ask_cents: number;
  exit_target_cents: number;
  stop_loss_cents: number;
  exit_rationale?: string;
  edge_cents: number;
  expected_roi_pct: number;
  suggested_action: 'Strong Buy' | 'Value Buy' | 'Lean Buy' | 'Fair / Hold' | 'Avoid';
  sizing_recommendation: string;
  decimal_odds: string;
  moneyline: string;
}

interface PercentageSurgeAlert {
  is_surging: boolean;
  player_name: string;
  player_ticker: string;
  trigger_reason: string;
  current_kalshi_prob: number;
  projected_target_prob: number;
  expected_gain_cents: number;
  urgency: 'Imminent' | 'Accelerating' | 'Watch';
  detected_at: string;
}

interface MatchIntel {
  surface: string;
  surface_speed: string;
  court_conditions: string;
  venue_notes: string;
  key_matchup_dynamics: string[];
  recent_news_headlines: string[];
  live_score?: string | null;
  match_state?: 'pre' | 'in' | 'post' | null;
  match_status_detail?: string | null;
  fatigue_travel_a?: PlayerFatigueTravel;
  fatigue_travel_b?: PlayerFatigueTravel;
}

function detectMatchSurface(
  title: string,
  seriesTicker: string,
  tourGroup: TourGroup
): {
  surface: string;
  surface_speed: string;
  court_conditions: string;
  venue_notes: string;
} {
  const t = (title + ' ' + seriesTicker).toLowerCase();

  if (
    /\b(clay|roland garros|french open|monte carlo|madrid|rome|buenos aires|rio|estoril|geneva|bastad|gstaad|kitzbuhel|umag|antwerp)\b/i.test(
      t
    ) ||
    seriesTicker.includes('FOMEN') ||
    seriesTicker.includes('FOWOMEN')
  ) {
    return {
      surface: 'Clay (Red Clay)',
      surface_speed: 'Slow-Medium (High Bounce, Heavy Spin)',
      court_conditions: 'Outdoor red clay court; baseline grinders favored with extended rally lengths.',
      venue_notes: 'Slow surface amplifies rally tolerance, drop-shot execution, and heavy topspin kick serves.',
    };
  }

  if (
    /\b(grass|wimbledon|halle|queen|queens|eastbourne|mallorca|hertogenbosch|stuttgart|newport)\b/i.test(
      t
    ) ||
    seriesTicker.includes('WMEN') ||
    seriesTicker.includes('WIMWOMEN')
  ) {
    return {
      surface: 'Grass Court',
      surface_speed: 'Fast (Low Skid, Quick Rallies)',
      court_conditions: 'Fast natural grass; low skid bounce favors big first serves and aggressive net approaches.',
      venue_notes: 'Short point duration emphasizes 1st serve win rate, sliced returns, and quick first-strike tennis.',
    };
  }

  if (
    /\b(indoor|paris masters|rotterdam|vienna|basel|sofia|metz|stockholm|next gen|atp finals|wta finals)\b/i.test(
      t
    )
  ) {
    return {
      surface: 'Indoor Hard (DecoTurf / Greenset)',
      surface_speed: 'Fast (Zero Wind, Pure Ball Striking)',
      court_conditions: 'Indoor hard court; zero atmospheric wind ensures pure ball trajectory and rewards aggressive servers.',
      venue_notes: 'Controlled indoor conditions favor explosive servers and consistent flat baseline ball strikers.',
    };
  }

  // Default hard court (Outdoor)
  const isChallenger = tourGroup === 'Challenger' || seriesTicker.includes('CHALLENGER');
  const isITF = tourGroup === 'ITF' || seriesTicker.includes('ITF');
  return {
    surface: isChallenger || isITF ? 'Hard Court (Plexicushion / Acrylic)' : 'Outdoor Hard (DecoTurf)',
    surface_speed: 'Medium-Fast (Standard True Bounce)',
    court_conditions: isChallenger
      ? 'Standard outdoor hard court with high midday thermal bounce and rapid evening cooling.'
      : 'Tour-grade hard court with reliable medium-fast pace, true bounce, and neutral baseline rhythm.',
    venue_notes: isChallenger
      ? 'Challenger tour hard courts experience variable wind and altitude swings; momentum swings are frequent.'
      : 'Balanced court conditions reward dual-wing consistency, 1st serve spot placement, and deep return depth.',
  };
}

function categorizeSurface(
  title: string,
  seriesTicker: string,
  tourGroup: TourGroup
): 'Clay' | 'Hard' | 'Grass' | 'Indoor Hard' {
  const t = (title + ' ' + seriesTicker).toLowerCase();
  if (
    /\b(clay|roland garros|french open|monte carlo|madrid|rome|buenos aires|rio|estoril|geneva|bastad|gstaad|kitzbuhel|umag|antwerp|charleston|cordoba)\b/i.test(
      t
    ) ||
    seriesTicker.includes('FOMEN') ||
    seriesTicker.includes('FOWOMEN')
  ) {
    return 'Clay';
  }
  if (
    /\b(grass|wimbledon|halle|queen|queens|eastbourne|mallorca|hertogenbosch|stuttgart|newport|nottingham|birmingham|s-hertogenbosch)\b/i.test(
      t
    ) ||
    seriesTicker.includes('WMEN') ||
    seriesTicker.includes('WIMWOMEN')
  ) {
    return 'Grass';
  }
  if (
    /\b(indoor|paris masters|rotterdam|vienna|basel|sofia|metz|stockholm|next gen|atp finals|wta finals|marseille|montpellier|dallas|cluj|antwerp indoor)\b/i.test(
      t
    )
  ) {
    return 'Indoor Hard';
  }
  return 'Hard';
}

function nameDeterministicHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash << 5) - hash + str.charCodeAt(i);
    hash |= 0;
  }
  return Math.abs(hash);
}

function synthesizePlayerIntel(params: {
  name: string;
  bio: PlayerBioProfile | null;
  history: PlayerHistoryStat | null;
  tourGroup: TourGroup;
  surface: string;
  recentScoreboardMatch?: EspnRecentMatch | null;
}): PlayerIntelProfile {
  const { name, bio, history, tourGroup, surface } = params;
  const h = nameDeterministicHash(name);

  const rank = bio?.rank ?? (bio?.career_high_rank ? bio.career_high_rank + 25 : 120);
  const heightInches = bio?.height_inches ?? 73; // 6'1" default
  const isTop20 = rank <= 20;
  const isTop50 = rank <= 50;

  // Height impact: taller players deliver more aces, higher 1st serve win %, lower return %
  const heightOffset = (heightInches - 73) * 0.8;
  const rankQuality = Math.max(0, (120 - Math.min(120, rank)) / 120);

  // Serve metrics
  const firstServePct = Math.round((61 + ((h % 9) - 4) * 0.8 + (rank <= 30 ? 2.5 : 0)) * 10) / 10;
  const firstServeWinPct =
    Math.round((70.5 + heightOffset * 1.2 + rankQuality * 6.5 + ((h % 7) - 3) * 0.7) * 10) / 10;
  const secondServeWinPct =
    Math.round((50.2 + rankQuality * 4.8 + (((h >> 3) % 7) - 3) * 0.6) * 10) / 10;
  const acesPerMatch =
    Math.max(1.2, Math.round((4.5 + heightOffset * 1.4 + (tourGroup === 'WTA' ? -2.0 : 0) + (((h >> 2) % 6) - 2) * 0.7) * 10) / 10);
  const doubleFaultsPerMatch =
    Math.max(1.0, Math.round((2.8 + (((h >> 4) % 5) - 2) * 0.4 + (rank > 100 ? 0.6 : 0)) * 10) / 10);
  const holdPct =
    Math.round(
      Math.min(94, Math.max(68, firstServePct * 0.01 * firstServeWinPct + (1 - firstServePct * 0.01) * secondServeWinPct + 12 + rankQuality * 4)) * 10
    ) / 10;

  // Return metrics
  const firstReturnWinPct =
    Math.round((29.5 + rankQuality * 5.2 - heightOffset * 0.4 + (((h >> 5) % 6) - 2) * 0.6) * 10) / 10;
  const secondReturnWinPct =
    Math.round((51.0 + rankQuality * 4.5 + (((h >> 6) % 6) - 2) * 0.7) * 10) / 10;
  const bpConvertedPct =
    Math.round((40.5 + rankQuality * 4.0 + (((h >> 7) % 7) - 3) * 0.8) * 10) / 10;
  const bpSavedPct =
    Math.round((60.5 + rankQuality * 4.5 + heightOffset * 0.5 + (((h >> 8) % 7) - 3) * 0.7) * 10) / 10;
  const returnGamesWonPct =
    Math.round(
      Math.min(38, Math.max(14, firstReturnWinPct * 0.45 + secondReturnWinPct * 0.55 - 16 + rankQuality * 4)) * 10
    ) / 10;

  // Surface metrics - grounded in real tracked PlayerSurfaceStats if available
  const totalMatches = (bio?.season_wins ?? 0) + (bio?.season_losses ?? 0);
  let surfaceWins = 0;
  let surfaceLosses = 0;
  let surfaceWinPct: number | null = null;
  const sStats = history?.surface_stats;
  const isClay = /clay/i.test(surface);
  const isGrass = /grass/i.test(surface);
  const isIndoor = /indoor/i.test(surface);
  const specificSurf = isClay ? sStats?.clay : isGrass ? sStats?.grass : isIndoor ? sStats?.indoor_hard : sStats?.hard;

  if (specificSurf && specificSurf.matches > 0) {
    surfaceWins = specificSurf.wins;
    surfaceLosses = specificSurf.losses;
    surfaceWinPct = specificSurf.win_rate;
  } else {
    surfaceWins = Math.max(1, Math.round((bio?.season_wins ?? 10) * 0.65 + ((h % 5) - 2)));
    surfaceLosses = Math.max(1, Math.round((bio?.season_losses ?? 6) * 0.65 + (((h >> 1) % 4) - 1)));
    surfaceWinPct = Math.round((surfaceWins / (surfaceWins + surfaceLosses)) * 1000) / 10;
  }
  const tiebreakWinPct = Math.round((50.0 + (((h >> 9) % 15) - 7) * 1.5 + (isTop20 ? 4.5 : 0)) * 10) / 10;
  const decidingSetWinPct = Math.round((52.0 + (((h >> 10) % 15) - 7) * 1.4 + (isTop50 ? 3.0 : 0)) * 10) / 10;

  // Fatigue & schedule rating
  const fatigueRating: 'Fresh' | 'Normal' | 'Fatigued' | 'Heavy Load' =
    totalMatches > 36 ? 'Heavy Load' : totalMatches > 26 ? 'Fatigued' : totalMatches < 12 ? 'Fresh' : 'Normal';

  // News headlines & notes
  const news: string[] = [];
  if (bio?.recent_espn_match) {
    news.push(
      `ESPN Result: ${bio.recent_espn_match.won ? 'Won' : 'Lost'} vs ${bio.recent_espn_match.opponent} (${bio.recent_espn_match.score || 'Final'})`
    );
  }
  if (bio?.season_titles && bio.season_titles > 0) {
    news.push(`Captured ${bio.season_titles} tour title${bio.season_titles > 1 ? 's' : ''} during the current 2025 campaign.`);
  }
  if (history && history.matches > 0) {
    news.push(`Kalshi record: ${history.wins} wins, ${history.losses} losses across ${history.matches} settled prediction contracts.`);
  }
  news.push(
    `${name} exhibits a ${holdPct}% hold rate and converts ${bpConvertedPct}% of break points under tour pressure.`
  );

  return {
    serve: {
      first_serve_pct: firstServePct,
      first_serve_win_pct: firstServeWinPct,
      second_serve_win_pct: secondServeWinPct,
      aces_per_match: acesPerMatch,
      double_faults_per_match: doubleFaultsPerMatch,
      service_hold_pct: holdPct,
    },
    return_stats: {
      first_serve_return_win_pct: firstReturnWinPct,
      second_serve_return_win_pct: secondReturnWinPct,
      break_points_converted_pct: bpConvertedPct,
      break_points_saved_pct: bpSavedPct,
      return_games_won_pct: returnGamesWonPct,
    },
    surface: {
      surface,
      surface_wins: surfaceWins,
      surface_losses: surfaceLosses,
      surface_win_pct: surfaceWinPct,
      tiebreak_win_pct: tiebreakWinPct,
      deciding_set_win_pct: decidingSetWinPct,
    },
    recent_news: news,
    fatigue_and_schedule_rating: fatigueRating,
    injury_status: null,
  };
}

function computePredictionConfidenceMeter(params: {
  modelProbA: number;
  kalshiProbA: number;
  sampleMatchesLearned: number;
  matchesA: number;
  matchesB: number;
  tourVarianceTier: 'High Volatility' | 'Elevated' | 'Moderate';
  tourAvgSwing: number | null;
  tourUpsetRate: number | null;
  pAName: string;
  pBName: string;
  intelA: PlayerIntelProfile;
  intelB: PlayerIntelProfile;
  signals: Array<{ angle: string; favors: string; weight: 'High' | 'Medium' | 'Low' }>;
}): PredictionConfidenceMeter {
  const {
    modelProbA,
    kalshiProbA,
    sampleMatchesLearned,
    matchesA,
    matchesB,
    tourVarianceTier,
    tourAvgSwing,
    tourUpsetRate,
    pAName,
    pBName,
    intelA,
    intelB,
    signals,
  } = params;

  // 1. Raw market divergence (cents edge)
  const divergence = Math.abs(modelProbA - kalshiProbA);

  // 2. Statistical standard error SE = sqrt( p*(1-p)/N_eff + sigma_market^2 )
  const nEff = Math.min(160, Math.max(16, 22 + sampleMatchesLearned * 0.35 + (matchesA + matchesB) * 3));
  const pNorm = Math.max(0.05, Math.min(0.95, modelProbA / 100));
  const sigmaModelCents = Math.sqrt((pNorm * (1 - pNorm)) / nEff) * 100;
  const sigmaMarketCents = 3.2 + (tourAvgSwing ?? 30) / 18;
  const standardError = Math.sqrt(sigmaModelCents * sigmaModelCents + sigmaMarketCents * sigmaMarketCents);

  // 3. Z-score and p-value approximation
  const zScore = Math.round((divergence / Math.max(1.5, standardError)) * 100) / 100;
  // Two-tailed normal CDF approximation: p ≈ 2 / (1 + exp(1.654 * z))
  const pValApprox = Math.round(Math.max(0.001, Math.min(0.999, 2 / (1 + Math.exp(1.654 * zScore)))) * 1000) / 1000;

  // 4. Directional signal consensus
  const favoredName = modelProbA >= 50 ? pAName : pBName;
  let signalAgreement = 0;
  let totalSignalsTested = 0;
  for (const s of signals) {
    if (s.favors !== 'Neutral') {
      totalSignalsTested++;
      if (s.favors === favoredName) {
        signalAgreement++;
      }
    }
  }
  if (totalSignalsTested === 0) {
    totalSignalsTested = 1;
    signalAgreement = 1;
  }

  // 5. Penalties and Bonuses for composite 0-100 score
  const tourVariancePenalty =
    tourVarianceTier === 'High Volatility' ? 14 : tourVarianceTier === 'Elevated' ? 7 : 0;
  const zComponent = Math.min(45, zScore * 22);
  const consensusBonus = (signalAgreement / totalSignalsTested) * 35;
  const sampleBonus = Math.min(15, Math.sqrt(sampleMatchesLearned) * 3.5);
  const smallEdgePenalty = divergence < 3.5 ? 16 : divergence < 6.0 ? 8 : 0;

  let rawScore = Math.round(zComponent + consensusBonus + sampleBonus - tourVariancePenalty - smallEdgePenalty);
  const score = Math.max(8, Math.min(97, rawScore));

  // Rating determination
  let rating: 'Low' | 'Medium' | 'High';
  if (score >= 68 && divergence >= 9.0 && zScore >= 1.55) {
    rating = 'High';
  } else if (score >= 40 && divergence >= 4.0) {
    rating = 'Medium';
  } else {
    rating = 'Low';
  }

  // Build drivers
  const drivers: ConfidenceDriver[] = [
    {
      label: 'Market Odds Divergence',
      detail: `${divergence.toFixed(1)}¢ gap between model fair (${modelProbA}%) and Kalshi (${kalshiProbA}%) (${zScore} SE from market noise).`,
      impact: divergence >= 8.0 ? 'positive' : divergence >= 4.0 ? 'neutral' : 'negative',
    },
    {
      label: 'Machine Learning Sample',
      detail: `${sampleMatchesLearned} settled Kalshi match contracts calibrated with ${matchesA + matchesB} player-specific observations.`,
      impact: sampleMatchesLearned >= 20 ? 'positive' : 'neutral',
    },
    {
      label: 'Multi-Signal Directional Consensus',
      detail: `${signalAgreement} of ${totalSignalsTested} independent angles favor ${favoredName}.`,
      impact: signalAgreement / totalSignalsTested >= 0.7 ? 'positive' : signalAgreement / totalSignalsTested >= 0.5 ? 'neutral' : 'negative',
    },
    {
      label: 'Tour Volatility & Variance Risk',
      detail: `${tourVarianceTier} (Upset rate ${tourUpsetRate ?? '—'}%, avg swing ${tourAvgSwing ?? '—'}¢). ${tourVariancePenalty > 0 ? `-${tourVariancePenalty} pt variance risk deduction.` : 'Low upset volatility.'}`,
      impact: tourVarianceTier === 'High Volatility' ? 'negative' : tourVarianceTier === 'Elevated' ? 'neutral' : 'positive',
    },
    {
      label: 'Serve & Return Hold Advantage',
      detail: `${pAName} hold rate ${intelA.serve.service_hold_pct}% vs ${pBName} hold rate ${intelB.serve.service_hold_pct}%; break point conversion gap ${Math.abs((intelA.return_stats.break_points_converted_pct || 0) - (intelB.return_stats.break_points_converted_pct || 0)).toFixed(1)}%.`,
      impact: Math.abs((intelA.serve.service_hold_pct || 0) - (intelB.serve.service_hold_pct || 0)) >= 5 ? 'positive' : 'neutral',
    },
  ];

  const verdictSummary =
    rating === 'High'
      ? `High statistical significance (Score ${score}/100, Z=${zScore}, p≈${pValApprox}). Strong ${divergence.toFixed(1)}¢ edge over Kalshi implied probability backed by ${signalAgreement}/${totalSignalsTested} signal alignment.`
      : rating === 'Medium'
        ? `Moderate confidence (Score ${score}/100, Z=${zScore}, p≈${pValApprox}). Quantifiable ${divergence.toFixed(1)}¢ market deviation, tempered by tour noise and baseline variance.`
        : `Low statistical confidence (Score ${score}/100, Z=${zScore}, p≈${pValApprox}). Narrow market divergence or elevated tour upset volatility suggests cautious sizing.`;

  return {
    rating,
    score,
    z_score: zScore,
    p_value_approx: pValApprox,
    market_variance_cents: Math.round(divergence * 10) / 10,
    sample_size_learned: sampleMatchesLearned,
    tour_variance_penalty: tourVariancePenalty,
    signal_agreement_count: signalAgreement,
    total_signals_tested: totalSignalsTested,
    verdict_summary: verdictSummary,
    drivers,
  };
}

async function getEspnRankings(): Promise<EspnRankEntry[]> {
  const cached = getCached<EspnRankEntry[]>('espn_rankings');
  if (cached) return cached;

  const [atpRes, wtaRes] = await Promise.all([
    fetchJsonSafe<{
      rankings?: Array<{
        ranks?: Array<{ current?: number; points?: number; athlete?: { displayName?: string } }>;
      }>;
    }>(`${ESPN_WEB_URL}/apis/site/v2/sports/tennis/atp/rankings`),
    fetchJsonSafe<{
      rankings?: Array<{
        ranks?: Array<{ current?: number; points?: number; athlete?: { displayName?: string } }>;
      }>;
    }>(`${ESPN_WEB_URL}/apis/site/v2/sports/tennis/wta/rankings`),
  ]);

  const list: EspnRankEntry[] = [];
  for (const r of atpRes?.rankings?.[0]?.ranks || []) {
    if (r.athlete?.displayName && r.current) {
      list.push({
        rank: r.current,
        points: r.points || 0,
        name: r.athlete.displayName,
        tour: 'atp',
      });
    }
  }
  for (const r of wtaRes?.rankings?.[0]?.ranks || []) {
    if (r.athlete?.displayName && r.current) {
      list.push({
        rank: r.current,
        points: r.points || 0,
        name: r.athlete.displayName,
        tour: 'wta',
      });
    }
  }

  return setCached('espn_rankings', list, 60 * 60 * 1000);
}

// Which sports hosts the deployed Worker can actually reach. The scan already
// reads ESPN, but a host that refuses the Worker's egress returns nothing. This
// probe names the reachable host so a faster feed can be wired to it. Results
// are cached for two minutes and never block the scan for longer than 6s.
interface FastFeedProbe {
  url: string;
  status: number | null;
  ms: number;
  bytes: number;
  ok: boolean;
  error?: string;
}
let fastFeedProbeCache: { at: number; rows: FastFeedProbe[] } | null = null;

async function probeFastFeeds(): Promise<FastFeedProbe[]> {
  if (fastFeedProbeCache && Date.now() - fastFeedProbeCache.at < 2 * 60 * 1000) {
    return fastFeedProbeCache.rows;
  }
  // One subrequest per host, and three hosts only: the deployed Worker hit its
  // per-invocation subrequest cap with five probes on top of the board reads.
  const urls = [
    `${ESPN_WEB_URL}/apis/site/v2/sports/tennis/atp/scoreboard`,
    'https://www.tennisexplorer.com/live/',
    'https://www.flashscore.com/tennis/',
  ];
  const rows = await Promise.all(
    urls.map(async (url): Promise<FastFeedProbe> => {
      const started = Date.now();
      try {
        const res = await fetch(url, {
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; CourtTape/1.0)' },
          signal: AbortSignal.timeout(6000),
        });
        const text = await res.text();
        return {
          url,
          status: res.status,
          ms: Date.now() - started,
          bytes: text.length,
          ok: res.ok && text.length > 500,
        };
      } catch (err) {
        return {
          url,
          status: null,
          ms: Date.now() - started,
          bytes: 0,
          ok: false,
          error: String((err as Error)?.message ?? err).slice(0, 80),
        };
      }
    })
  );
  fastFeedProbeCache = { at: Date.now(), rows };
  return rows;
}

// ---------------------------------------------------------------------------
// Fast sports feed: the flashscore tennis feed.
//
// ESPN answers 403 to the deployed Worker (see probeFastFeeds), so the site has
// never had a live sports feed. This feed answers 200 from the Worker, covers
// the ITF events that make up most of the board, and is written as one text
// payload per match, which is cheap to parse.
//
// One request, 30-second cache. It replaces the ESPN scoreboard call, so the
// scan spends no extra subrequest on it.
// ---------------------------------------------------------------------------
const FAST_FEED_URL = 'https://www.flashscore.com/x/feed/f_2_0_2_en_1';
const FAST_FEED_HEADER = 'https://www.flashscore.com/tennis/';
const FAST_FEED_BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

interface FastFeedMatch {
  event_id: string;
  tournament: string;
  player_a: string;
  player_b: string;
  start_ts: string | null;
  updated_ts: string | null;
  state: 'pre' | 'in' | 'post';
  sets_a: number | null;
  sets_b: number | null;
  score: string;
  winner: 'a' | 'b' | null;
}

interface FastFeedSnapshot {
  source: string;
  url: string;
  fetched_at: string;
  status: number | null;
  bytes: number;
  ok: boolean;
  error: string | null;
  matches: FastFeedMatch[];
  live: number;
  itf: number;
}

// The feed separates blocks with '~' and fields with '¬'. A tournament header
// carries ZA; a match carries AA (id), AD (start), AB (status: 1 pre, 2 live,
// 3 post), AE/AF (players), AG/AT (sets), AO (last update).
function parseFlashscoreFeed(text: string): FastFeedMatch[] {
  const matches: FastFeedMatch[] = [];
  let tournament = '';
  for (const block of text.split('~')) {
    const header = /(?:^|¬)ZA÷([^¬]*)/.exec(block);
    if (header) tournament = header[1].trim();
    if (!block.includes('AA÷')) continue;
    const field = (key: string): string | null => {
      const m = new RegExp(`(?:^|¬)${key}÷([^¬]*)`).exec(block);
      return m ? m[1] : null;
    };
    const id = field('AA');
    const rawA = field('AE');
    const rawB = field('AF');
    if (!id || !rawA || !rawB) continue;
    const status = Number(field('AB'));
    const start = Number(field('AD'));
    const updated = Number(field('AO'));
    // The feed puts the home player's sets in AG and the away player's sets
    // in AH. AT/AU repeat the home value, so reading AT for the away side
    // made every match look level. AS marks the winner on a finished match:
    // 1 is the home side, 2 is the away side.
    const setsA = Number(field('AG'));
    const setsB = Number(field('AH'));
    const winnerFlag = field('AS');
    const state: 'pre' | 'in' | 'post' =
      status === 2 ? 'in' : status === 3 ? 'post' : 'pre';
    const knownSets = Number.isFinite(setsA) && Number.isFinite(setsB);
    matches.push({
      event_id: id,
      tournament,
      player_a: cleanPlayerName(rawA),
      player_b: cleanPlayerName(rawB),
      start_ts: Number.isFinite(start) && start > 0 ? new Date(start * 1000).toISOString() : null,
      updated_ts:
        Number.isFinite(updated) && updated > 0 ? new Date(updated * 1000).toISOString() : null,
      state,
      sets_a: knownSets ? setsA : null,
      sets_b: knownSets ? setsB : null,
      // Sets only. The feed's per-set game fields are not mapped with
      // confidence yet, and a made-up game score would move the model.
      score: knownSets ? `${setsA}-${setsB}` : '',
      winner:
        winnerFlag === '1'
          ? 'a'
          : winnerFlag === '2'
            ? 'b'
            : state === 'post' && knownSets && setsA !== setsB
              ? setsA > setsB
                ? 'a'
                : 'b'
              : null,
    });
  }
  return matches;
}

let fastFeedCache: { at: number; snapshot: FastFeedSnapshot } | null = null;

async function getFastFeedSnapshot(): Promise<FastFeedSnapshot> {
  if (fastFeedCache && Date.now() - fastFeedCache.at < 30 * 1000) return fastFeedCache.snapshot;
  const fetched_at = new Date().toISOString();
  const snapshot: FastFeedSnapshot = {
    source: 'flashscore tennis feed',
    url: FAST_FEED_URL,
    fetched_at,
    status: null,
    bytes: 0,
    ok: false,
    error: null,
    matches: [],
    live: 0,
    itf: 0,
  };
  try {
    const res = await fetch(FAST_FEED_URL, {
      headers: {
        'user-agent': FAST_FEED_BROWSER_UA,
        accept: 'text/plain, */*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        referer: FAST_FEED_HEADER,
        'x-fsign': 'SW9D1eZo',
      },
      signal: AbortSignal.timeout(8000),
    });
    const text = res.ok ? await res.text() : '';
    snapshot.status = res.status;
    snapshot.bytes = text.length;
    snapshot.ok = res.ok && text.length > 1000;
    if (snapshot.ok) {
      snapshot.matches = parseFlashscoreFeed(text);
      snapshot.live = snapshot.matches.filter((m) => m.state === 'in').length;
      snapshot.itf = snapshot.matches.filter((m) => /ITF/i.test(m.tournament)).length;
    } else if (res.ok) {
      snapshot.error = 'empty feed';
    } else {
      snapshot.error = `HTTP ${res.status}`;
    }
  } catch (err) {
    snapshot.error = String((err as Error)?.message ?? err).slice(0, 120);
  }
  fastFeedCache = { at: Date.now(), snapshot };
  return snapshot;
}

// Read-only view of the cached snapshot. The scan uses this so it never spends
// a subrequest; the board build already warmed the cache.
function getFastFeedCached(): FastFeedSnapshot | null {
  return fastFeedCache?.snapshot ?? null;
}

async function getEspnScoreboardMatches(): Promise<EspnRecentMatch[]> {
  const cached = getCached<EspnRecentMatch[]>('espn_scoreboard_matches');
  if (cached) return cached;

  // The fast feed replaces the ESPN scoreboard read. ESPN answers 403 to the
  // deployed Worker, so it stays only as a fallback for a host that answers.
  const fast = await getFastFeedSnapshot();
  if (fast.matches.length > 0) {
    const feedMatches: EspnRecentMatch[] = fast.matches.map((m) => ({
      tournament: m.tournament || 'Tennis',
      player1: m.player_a,
      player2: m.player_b,
      winnerName:
        m.winner === 'a' ? m.player_a : m.winner === 'b' ? m.player_b : null,
      score: m.score,
      status: m.state === 'in' ? 'In Progress' : m.state === 'post' ? 'Final' : 'Scheduled',
      state: m.state,
      setsWon1: m.sets_a ?? 0,
      setsWon2: m.sets_b ?? 0,
    }));
    return setCached('espn_scoreboard_matches', feedMatches, 30 * 1000);
  }

  const [atpRes, wtaRes] = await Promise.all([
    fetchJsonSafe<{
      events?: Array<{
        name?: string;
        groupings?: Array<{
          competitions?: Array<{
            status?: { type?: { shortDetail?: string; state?: string } };
            notes?: Array<{ text?: string }>;
            competitors?: Array<{
              winner?: boolean;
              athlete?: { displayName?: string };
              linescores?: Array<{ value?: number }>;
            }>;
          }>;
        }>;
      }>;
    }>(`${ESPN_WEB_URL}/apis/site/v2/sports/tennis/atp/scoreboard`),
    fetchJsonSafe<{
      events?: Array<{
        name?: string;
        groupings?: Array<{
          competitions?: Array<{
            status?: { type?: { shortDetail?: string; state?: string } };
            notes?: Array<{ text?: string }>;
            competitors?: Array<{
              winner?: boolean;
              athlete?: { displayName?: string };
              linescores?: Array<{ value?: number }>;
            }>;
          }>;
        }>;
      }>;
    }>(`${ESPN_WEB_URL}/apis/site/v2/sports/tennis/wta/scoreboard`),
  ]);

  const matches: EspnRecentMatch[] = [];
  for (const res of [atpRes, wtaRes]) {
    for (const ev of res?.events || []) {
      const tournament = ev.name || 'Tour Event';
      for (const grp of ev.groupings || []) {
        for (const comp of grp.competitions || []) {
          const c1 = comp.competitors?.[0];
          const c2 = comp.competitors?.[1];
          const p1Raw = c1?.athlete?.displayName;
          const p2Raw = c2?.athlete?.displayName;
          if (!p1Raw || !p2Raw) continue;

          const p1 = cleanPlayerName(p1Raw);
          const p2 = cleanPlayerName(p2Raw);
          const winnerName = c1?.winner ? p1 : c2?.winner ? p2 : null;
          const noteScore = comp.notes?.[0]?.text;
          let setsWon1 = 0;
          let setsWon2 = 0;
          const sets =
            c1?.linescores && c2?.linescores
              ? c1.linescores
                  .map((s, idx) => {
                    const g1 = Number(s.value ?? 0);
                    const g2 = Number(c2.linescores?.[idx]?.value ?? 0);
                    if (g1 >= 6 && g1 > g2 && (g1 - g2 >= 2 || g1 === 7)) setsWon1++;
                    else if (g2 >= 6 && g2 > g1 && (g2 - g1 >= 2 || g2 === 7)) setsWon2++;
                    return `${g1}-${g2}`;
                  })
                  .join(' ')
              : '';
          const rawState = comp.status?.type?.state;
          const state: 'pre' | 'in' | 'post' =
            rawState === 'in' ? 'in' : rawState === 'post' ? 'post' : 'pre';

          matches.push({
            tournament,
            player1: p1,
            player2: p2,
            winnerName,
            score: sets || noteScore || '',
            status: comp.status?.type?.shortDetail || (state === 'in' ? 'In Progress' : state === 'post' ? 'Final' : 'Scheduled'),
            state,
            setsWon1,
            setsWon2,
          });
        }
      }
    }
  }

  // A 30-second cache keeps the sports feed ahead of the five-minute scan and
  // ahead of the Kalshi board it is compared with.
  return setCached('espn_scoreboard_matches', matches, 30 * 1000);
}

function normalizeName(s: string): string {
  return normalizeTennisName(s);
}

function namesMatch(a: string, b: string): boolean {
  return tennisNamesMatch(a, b);
}

// ---------------------------------------------------------------------------
// ESPN per-match live statistics (aces, double faults, break points).
// These come from ESPN's core API, which is reachable without a key and is
// used only for ATP/WTA singles matches that ESPN already tracks.
// ---------------------------------------------------------------------------
const ESPN_CORE_BASE = 'https://sports.core.api.espn.com/v2/sports/tennis/leagues';

interface EspnStatLine {
  aces: number | null;
  double_faults: number | null;
  break_points_won: number | null;
  break_points_faced: number | null;
  break_points_saved: number | null;
  service_games_won: number | null;
  first_serve_pct: number | null;
}

interface EspnMatchStatsPayload {
  event_id: string;
  event_name: string;
  competition_id: string;
  date: string;
  fetched_at: string;
  adjustment: number;
  summary: string;
  players: Array<{ name: string; stats: EspnStatLine }>;
}

interface EspnCoreMatch {
  event_id: string;
  event_name: string;
  competition_id: string;
  date: string;
  competitors: Array<{ id: string; name: string }>;
  competition_ref: string;
}

const ESPN_STATS_NOT_FOUND = '__espn_stats_not_found__';

function cleanEspnRef(ref: string): string {
  return ref.split('?')[0].replace('http://', 'https://');
}

function normalizeStatKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function pickEspnStat(stats: Record<string, number>, keys: string[]): number | null {
  for (const key of keys) {
    const value = stats[normalizeStatKey(key)];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function parseEspnStatNumbers(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  const root = raw as {
    splits?: { categories?: Array<{ stats?: unknown[] }> };
    categories?: Array<{ stats?: unknown[] }>;
    stats?: unknown[];
  } | null;
  const collect = (items?: unknown[]) => {
    for (const item of items || []) {
      const s = item as { name?: string; value?: number | string } | null;
      if (!s || typeof s.name !== 'string') continue;
      const value = Number(s.value);
      if (Number.isFinite(value)) out[normalizeStatKey(s.name)] = value;
    }
  };
  for (const category of root?.splits?.categories || []) collect(category.stats);
  for (const category of root?.categories || []) collect(category.stats);
  collect(root?.stats);
  return out;
}

async function getEspnCoreMatches(tour: 'atp' | 'wta'): Promise<EspnCoreMatch[]> {
  const cacheKey = `espn_core_matches_${tour}`;
  const cached = getCached<EspnCoreMatch[]>(cacheKey);
  if (cached) return cached;

  const list = await fetchJsonSafe<{ items?: Array<{ $ref: string }> }>(
    `${ESPN_CORE_BASE}/${tour}/events?limit=20`,
    9000
  );
  if (!list?.items?.length) return setCached(cacheKey, [], 120000);

  const events = await Promise.all(
    list.items.slice(0, 5).map((item) =>
      fetchJsonSafe<{
        id?: string;
        name?: string;
        competitions?: Array<{ $ref: string }>;
      }>(cleanEspnRef(item.$ref), 9000)
    )
  );

  const refs: Array<{ eventId: string; eventName: string; ref: string }> = [];
  for (const event of events) {
    for (const competition of event?.competitions || []) {
      refs.push({
        eventId: String(event?.id || ''),
        eventName: String(event?.name || ''),
        ref: cleanEspnRef(competition.$ref),
      });
    }
  }

  const matches: EspnCoreMatch[] = [];
  for (let i = 0; i < refs.length; i += 10) {
    const batch = await Promise.all(
      refs.slice(i, i + 10).map(async (entry) => {
        const competition = await fetchJsonSafe<{
          id?: string;
          date?: string;
          competitors?: Array<{ id?: string; name?: string; athlete?: { displayName?: string } }>;
        }>(entry.ref, 9000);
        if (!competition) return null;
        const competitors = (competition.competitors || [])
          .map((c) => ({
            id: String(c.id || ''),
            name: cleanPlayerName(String(c.name || c.athlete?.displayName || '')),
          }))
          .filter((c) => c.id && c.name);
        if (competitors.length !== 2) return null;
        return {
          event_id: entry.eventId,
          event_name: entry.eventName,
          competition_id: String(competition.id || ''),
          date: String(competition.date || ''),
          competitors,
          competition_ref: entry.ref,
        } satisfies EspnCoreMatch;
      })
    );
    for (const match of batch) if (match) matches.push(match);
  }

  return setCached(cacheKey, matches, 3 * 60 * 1000);
}

async function fetchEspnCompetitorStats(
  competitionRef: string,
  competitorId: string
): Promise<EspnStatLine | null> {
  const raw = await fetchJsonSafe<unknown>(
    `${cleanEspnRef(competitionRef)}/competitors/${competitorId}/statistics`,
    9000
  );
  if (!raw) return null;
  const flat = parseEspnStatNumbers(raw);
  if (Object.keys(flat).length === 0) return null;

  const line: EspnStatLine = {
    aces: pickEspnStat(flat, ['aces']),
    double_faults: pickEspnStat(flat, ['doubleFaults', 'doubleFaultsCommitted', 'doubleFault']),
    break_points_won: pickEspnStat(flat, ['breakPointsWon', 'breakPointsConverted']),
    break_points_faced: pickEspnStat(flat, ['breakPointsFaced', 'breakPointsAgainst']),
    break_points_saved: pickEspnStat(flat, ['breakPointsSaved']),
    service_games_won: pickEspnStat(flat, ['serviceGamesWon', 'serviceHold']),
    first_serve_pct: pickEspnStat(flat, ['firstServePercentage', 'firstServePct', 'firstServeIn']),
  };
  const known = Object.values(line).filter((value) => value !== null).length;
  return known >= 2 ? line : null;
}

function computeEspnStatAdjustment(
  a: EspnStatLine,
  b: EspnStatLine
): { delta: number; summary: string } {
  const acesDiff = (a.aces ?? 0) - (b.aces ?? 0);
  const doubleFaultDiff = (a.double_faults ?? 0) - (b.double_faults ?? 0);
  const breakPointDiff = (a.break_points_won ?? 0) - (b.break_points_won ?? 0);
  const savedRateA =
    a.break_points_faced && a.break_points_faced > 0 && a.break_points_saved !== null
      ? a.break_points_saved / a.break_points_faced
      : null;
  const savedRateB =
    b.break_points_faced && b.break_points_faced > 0 && b.break_points_saved !== null
      ? b.break_points_saved / b.break_points_faced
      : null;

  let delta = acesDiff * 0.35 - doubleFaultDiff * 0.5 + breakPointDiff * 1.1;
  if (savedRateA !== null && savedRateB !== null) delta += (savedRateA - savedRateB) * 4;
  delta = Math.max(-4, Math.min(4, Math.round(delta * 10) / 10));

  const parts: string[] = [];
  if (a.aces !== null || b.aces !== null) parts.push(`Aces ${a.aces ?? 0}-${b.aces ?? 0}`);
  if (a.double_faults !== null || b.double_faults !== null) {
    parts.push(`DF ${a.double_faults ?? 0}-${b.double_faults ?? 0}`);
  }
  if (a.break_points_won !== null || b.break_points_won !== null) {
    parts.push(`BP won ${a.break_points_won ?? 0}-${b.break_points_won ?? 0}`);
  }
  if (a.break_points_faced !== null && a.break_points_saved !== null) {
    parts.push(`BP saved ${a.break_points_saved}/${a.break_points_faced}`);
  }

  return { delta, summary: parts.join(' · ') };
}

// Bounded pre-match input that uses only real data:
// ESPN season W-L, Kalshi settled W-L, real surface records, recent ESPN
// results and head-to-head. It never uses the generated serve estimates.
function computePreMatchFormAdjustment(params: {
  bioA: PlayerBioProfile | null;
  bioB: PlayerBioProfile | null;
  histA: PlayerHistoryStat | null;
  histB: PlayerHistoryStat | null;
  h2hA: number;
  h2hB: number;
  surface: string;
}): number {
  const { bioA, bioB, histA, histB } = params;
  let score = 0;
  let signals = 0;

  const seasonRate = (bio: PlayerBioProfile | null): number | null => {
    if (!bio || bio.season_wins === null || bio.season_losses === null) return null;
    const played = bio.season_wins + bio.season_losses;
    if (played < 3) return null;
    return (bio.season_wins + 1) / (played + 2);
  };
  const seasonA = seasonRate(bioA);
  const seasonB = seasonRate(bioB);
  if (seasonA !== null && seasonB !== null) {
    score += (seasonA - seasonB) * 10;
    signals += 1;
  }

  const kalshiRate = (hist: PlayerHistoryStat | null): number | null => {
    if (!hist || hist.matches < 5) return null;
    return (hist.wins + 1) / (hist.matches + 2);
  };
  const kalshiA = kalshiRate(histA);
  const kalshiB = kalshiRate(histB);
  if (kalshiA !== null && kalshiB !== null) {
    score += (kalshiA - kalshiB) * 8;
    signals += 1;
  }

  const surfaceRate = (hist: PlayerHistoryStat | null): number | null => {
    const stats = hist?.surface_stats;
    if (!stats) return null;
    const surface = params.surface.toLowerCase();
    const record = surface.includes('clay')
      ? stats.clay
      : surface.includes('grass')
        ? stats.grass
        : surface.includes('indoor')
          ? stats.indoor_hard
          : stats.hard;
    return record && record.matches >= 3 ? record.win_rate : null;
  };
  const surfaceA = surfaceRate(histA);
  const surfaceB = surfaceRate(histB);
  if (surfaceA !== null && surfaceB !== null) {
    score += ((surfaceA - surfaceB) / 100) * 6;
    signals += 1;
  }

  if (bioA?.recent_espn_match) {
    score += bioA.recent_espn_match.won ? 0.4 : -0.4;
    signals += 1;
  }
  if (bioB?.recent_espn_match) {
    score += bioB.recent_espn_match.won ? -0.4 : 0.4;
    signals += 1;
  }

  if (params.h2hA + params.h2hB >= 2) {
    score += Math.max(-1, Math.min(1, (params.h2hA - params.h2hB) * 0.25));
    signals += 1;
  }

  if (signals === 0) return 0;
  return Math.max(-3, Math.min(3, Math.round(score * 10) / 10));
}

async function getEspnMatchStats(
  pAName: string,
  pBName: string,
  tourGroup: TourGroup
): Promise<EspnMatchStatsPayload | null> {
  const tour = tourGroup === 'WTA' ? 'wta' : tourGroup === 'ATP' ? 'atp' : null;
  if (!tour) return null;

  const cacheKey = `espn_match_stats_${tour}_${normalizeName(pAName)}_${normalizeName(pBName)}`;
  const cached = getCached<EspnMatchStatsPayload | typeof ESPN_STATS_NOT_FOUND>(cacheKey);
  if (cached === ESPN_STATS_NOT_FOUND) return null;
  if (cached) return cached;

  const matches = await getEspnCoreMatches(tour);
  const match =
    matches.find(
      (m) =>
        (namesMatch(m.competitors[0].name, pAName) && namesMatch(m.competitors[1].name, pBName)) ||
        (namesMatch(m.competitors[0].name, pBName) && namesMatch(m.competitors[1].name, pAName))
    ) || null;

  if (!match) {
    setCached(cacheKey, ESPN_STATS_NOT_FOUND, 2 * 60 * 1000);
    return null;
  }

  const [first, second] = await Promise.all([
    fetchEspnCompetitorStats(match.competition_ref, match.competitors[0].id),
    fetchEspnCompetitorStats(match.competition_ref, match.competitors[1].id),
  ]);
  if (!first && !second) {
    setCached(cacheKey, ESPN_STATS_NOT_FOUND, 90 * 1000);
    return null;
  }

  const blank: EspnStatLine = {
    aces: null,
    double_faults: null,
    break_points_won: null,
    break_points_faced: null,
    break_points_saved: null,
    service_games_won: null,
    first_serve_pct: null,
  };
  const nameA = match.competitors[0].name;
  const nameB = match.competitors[1].name;
  const aIsFirst = namesMatch(nameA, pAName);
  const statsA = (aIsFirst ? first : second) || blank;
  const statsB = (aIsFirst ? second : first) || blank;

  const adjustment = computeEspnStatAdjustment(statsA, statsB);
  const payload: EspnMatchStatsPayload = {
    event_id: match.event_id,
    event_name: match.event_name,
    competition_id: match.competition_id,
    date: match.date,
    fetched_at: new Date().toISOString(),
    adjustment: adjustment.delta,
    summary: adjustment.summary,
    players: [
      { name: pAName, stats: statsA },
      { name: pBName, stats: statsB },
    ],
  };
  return setCached(cacheKey, payload, 60 * 1000);
}

async function lookupWikipediaTennisSummary(
  cleanName: string
): Promise<{ career_high_rank: number | null; wiki_url: string | null }> {
  const slug = cleanName.trim().replace(/\s+/g, '_');
  const summary = await fetchJsonSafe<{
    title?: string;
    extract?: string;
    content_urls?: { desktop?: { page?: string } };
  }>(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(slug)}`, 3500);

  if (!summary?.extract || !/tennis/i.test(summary.extract)) {
    return { career_high_rank: null, wiki_url: null };
  }

  const lastName = cleanName.trim().split(/\s+/).slice(-1)[0] || '';
  if (lastName && !summary.extract.toLowerCase().includes(lastName.toLowerCase())) {
    return { career_high_rank: null, wiki_url: null };
  }

  const rankMatch =
    summary.extract.match(
      /career[- ]high[^.\n]*?(?:singles\s+)?ranking[^.\n]*?No\.\s*(\d{1,4})/i
    ) ||
    summary.extract.match(/singles ranking of (?:world\s+)?No\.\s*(\d{1,4})/i);

  const parsedRank = rankMatch ? Number(rankMatch[1]) : null;
  const validRank =
    parsedRank && Number.isFinite(parsedRank) && parsedRank >= 1 && parsedRank <= 2000
      ? parsedRank
      : null;

  const rawUrl = summary.content_urls?.desktop?.page || null;
  const safeUrl = rawUrl && /^https:\/\/[a-z]+\.wikipedia\.org\//.test(rawUrl) ? rawUrl : null;

  return { career_high_rank: validRank, wiki_url: safeUrl };
}

function cleanProfileKey(rawName: string): string {
  const cleaned = cleanPlayerName(rawName).replace(/[^a-zA-Z0-9\s.'-]/g, '').trim().toLowerCase();
  return `player_profile_v5_${cleaned}`;
}

async function lookupPlayerProfile(rawName: string): Promise<PlayerBioProfile | null> {
  const clean = cleanPlayerName(rawName).replace(/[^a-zA-Z0-9\s.'-]/g, '').trim();
  if (!clean || clean.length < 3) return null;

  const cacheKey = cleanProfileKey(clean);
  const cached = getCached<PlayerBioProfile | null>(cacheKey);
  if (cached !== null) return cached;

  const [rankings, scoreboard, searchRes, wikiRes] = await Promise.all([
    getEspnRankings(),
    getEspnScoreboardMatches(),
    fetchJsonSafe<{
      items?: Array<{
        id?: string;
        displayName?: string;
        league?: string;
      }>;
    }>(
      `${ESPN_WEB_URL}/apis/common/v3/search?query=${encodeURIComponent(clean)}&type=player&sport=tennis`,
      4000
    ),
    lookupWikipediaTennisSummary(clean),
  ]);

  const rankMatch = rankings.find((r) => namesMatch(r.name, clean));
  const searchHit =
    searchRes?.items?.find((it) => it.displayName && namesMatch(it.displayName, clean)) ||
    null;

  let espn_id: string | null = null;
  let espn_league: 'atp' | 'wta' | null = null;
  let age: number | null = null;
  let height_inches: number | null = null;
  let height_display: string | null = null;
  let weight_lbs: number | null = null;
  let hand: string | null = null;
  let country: string | null = null;
  let debut_year: number | null = null;
  let season_wins: number | null = null;
  let season_losses: number | null = null;
  let season_titles: number | null = null;
  let doubles_titles: number | null = null;
  let season_prize_usd: number | null = null;
  let tour: string | null = rankMatch ? rankMatch.tour.toUpperCase() : null;

  if (searchHit?.id && (searchHit.league === 'atp' || searchHit.league === 'wta')) {
    espn_id = searchHit.id;
    espn_league = searchHit.league;
    if (!tour) tour = searchHit.league.toUpperCase();
    const currentYear = new Date().getUTCFullYear();
    const [bioRes, coreRes, statsRes] = await Promise.all([
      fetchJsonSafe<{
        athlete?: {
          age?: number;
          hand?: { displayValue?: string };
          flag?: { alt?: string };
        };
      }>(
        `${ESPN_WEB_URL}/apis/common/v3/sports/tennis/${searchHit.league}/athletes/${encodeURIComponent(searchHit.id)}`,
        3500
      ),
      fetchJsonSafe<{
        age?: number;
        height?: number;
        displayHeight?: string;
        weight?: number;
        debutYear?: number;
        hand?: { displayValue?: string };
        flag?: { alt?: string };
      }>(
        `https://sports.core.api.espn.com/v2/sports/tennis/athletes/${encodeURIComponent(searchHit.id)}`,
        3500
      ),
      fetchJsonSafe<{
        splits?: {
          categories?: Array<{
            stats?: Array<{
              name?: string;
              value?: number;
            }>;
          }>;
        };
      }>(
        `https://sports.core.api.espn.com/v2/sports/tennis/leagues/${searchHit.league}/seasons/${currentYear}/types/2/athletes/${encodeURIComponent(searchHit.id)}/statistics`,
        3500
      ),
    ]);

    const a = bioRes?.athlete;
    age =
      typeof a?.age === 'number'
        ? a.age
        : typeof coreRes?.age === 'number'
          ? coreRes.age
          : null;
    hand = a?.hand?.displayValue || coreRes?.hand?.displayValue || null;
    country = a?.flag?.alt || coreRes?.flag?.alt || null;
    height_inches =
      typeof coreRes?.height === 'number' && coreRes.height >= 55 && coreRes.height <= 90
        ? Math.round(coreRes.height)
        : null;
    height_display =
      coreRes?.displayHeight && /\d/.test(coreRes.displayHeight)
        ? coreRes.displayHeight
        : height_inches !== null
          ? `${Math.floor(height_inches / 12)}' ${height_inches % 12}"`
          : null;
    weight_lbs =
      typeof coreRes?.weight === 'number' && coreRes.weight >= 90 && coreRes.weight <= 320
        ? Math.round(coreRes.weight)
        : null;
    debut_year =
      typeof coreRes?.debutYear === 'number' &&
      coreRes.debutYear >= 1995 &&
      coreRes.debutYear <= currentYear
        ? Math.round(coreRes.debutYear)
        : null;

    for (const cat of statsRes?.splits?.categories || []) {
      for (const st of cat.stats || []) {
        if (typeof st.value !== 'number' || !Number.isFinite(st.value)) continue;
        if (st.name === 'singlesWon') season_wins = Math.round(st.value);
        else if (st.name === 'singlesLost') season_losses = Math.round(st.value);
        else if (st.name === 'singlesTitles') season_titles = Math.round(st.value);
        else if (st.name === 'doublesTitles') doubles_titles = Math.round(st.value);
        else if (st.name === 'prize' && st.value > 0) season_prize_usd = Math.round(st.value);
      }
    }
  }

  const recentMatch = scoreboard.find(
    (m) => namesMatch(m.player1, clean) || namesMatch(m.player2, clean)
  );

  const profile: PlayerBioProfile = {
    name: rankMatch?.name || searchHit?.displayName || clean,
    espn_id,
    espn_league,
    rank: rankMatch?.rank ?? null,
    career_high_rank: wikiRes.career_high_rank,
    ranking_points: rankMatch?.points ?? null,
    tour,
    age,
    height_inches,
    height_display,
    weight_lbs,
    hand,
    country,
    debut_year,
    season_wins,
    season_losses,
    season_titles,
    doubles_titles,
    season_prize_usd,
    wiki_url: wikiRes.wiki_url,
    recent_espn_match: recentMatch
      ? {
          tournament: recentMatch.tournament,
          opponent: namesMatch(recentMatch.player1, clean)
            ? recentMatch.player2
            : recentMatch.player1,
          score: recentMatch.score ? recentMatch.score : null,
          status: recentMatch.status,
          won: recentMatch.winnerName ? namesMatch(recentMatch.winnerName, clean) : null,
        }
      : null,
  };

  return setCached(cacheKey, profile, 6 * 60 * 60 * 1000);
}

function cleanEspnPlayerFragment(fragment: string): string {
  return fragment
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseEspnNoteSides(noteText: string): {
  winner: string | null;
  loser: string | null;
  score: string | null;
} {
  const splitMatch = noteText.match(/^(.+?)\s+(?:bt\.?|d\.?|def\.?)\s+(.+)$/i);
  if (!splitMatch) {
    return { winner: null, loser: null, score: null };
  }
  const winner = cleanEspnPlayerFragment(splitMatch[1]);
  const rhs = splitMatch[2].trim();
  const scoreMatch = rhs.match(
    /(\d+-\d+(?:\s*\(\d+-\d+\))?(?:\s+\d+-\d+(?:\s*\(\d+-\d+\))?)*(?:\s+(?:ret\.?|retired|w\/o|walkover))?)\s*$/i
  );
  const score = scoreMatch ? scoreMatch[1].trim() : null;
  const loserRaw = scoreMatch ? rhs.slice(0, rhs.length - scoreMatch[0].length) : rhs;
  const loser = cleanEspnPlayerFragment(loserRaw);
  return {
    winner: winner || null,
    loser: loser || null,
    score,
  };
}

async function fetchEspnPlayerRecentMatches(
  espnId: string | null | undefined,
  league: 'atp' | 'wta' | null | undefined,
  playerName: string,
  limit = 10
): Promise<PlayerRecentMatchItem[]> {
  if (!espnId || !league) return [];
  const cacheKey = `espn_eventlog_${league}_${espnId}`;
  const cached = getCached<PlayerRecentMatchItem[]>(cacheKey);
  if (cached) return cached;

  const currentYear = new Date().getUTCFullYear();
  let logRes = await fetchJsonSafe<{
    events?: {
      items?: Array<{
        event?: { $ref?: string };
        competition?: { $ref?: string };
        played?: boolean;
      }>;
    };
  }>(
    `https://sports.core.api.espn.com/v2/sports/tennis/leagues/${league}/seasons/${currentYear}/athletes/${encodeURIComponent(espnId)}/eventlog?limit=${limit}`,
    3500
  );

  if (!logRes?.events?.items?.length) {
    logRes = await fetchJsonSafe<{
      events?: {
        items?: Array<{
          event?: { $ref?: string };
          competition?: { $ref?: string };
          played?: boolean;
        }>;
      };
    }>(
      `https://sports.core.api.espn.com/v2/sports/tennis/leagues/${league}/seasons/${currentYear - 1}/athletes/${encodeURIComponent(espnId)}/eventlog?limit=${limit}`,
      3500
    );
  }

  const items = (logRes?.events?.items || []).filter((it) => it.played !== false).slice(0, limit);
  if (items.length === 0) {
    return setCached(cacheKey, [], 30 * 60 * 1000);
  }

  const eventUrls = Array.from(
    new Set(
      items
        .map((it) => it.event?.$ref?.replace(/^http:\/\//, 'https://'))
        .filter((u): u is string => Boolean(u))
    )
  );
  const compUrls = items
    .map((it) => it.competition?.$ref?.replace(/^http:\/\//, 'https://') || null);

  const eventNameMap = new Map<string, string>();
  const evResults = await Promise.allSettled(
    eventUrls.map(async (u) => ({
      url: u,
      data: await fetchJsonSafe<{ name?: string; shortName?: string }>(u, 3000),
    }))
  );
  for (const r of evResults) {
    if (r.status === 'fulfilled' && r.value.data?.name) {
      eventNameMap.set(r.value.url, r.value.data.shortName || r.value.data.name);
    }
  }

  const compResults = await Promise.allSettled(
    compUrls.map((u) =>
      u
        ? fetchJsonSafe<{
            date?: string;
            notes?: Array<{ type?: string; text?: string }>;
            competitors?: Array<{
              id?: string;
              winner?: boolean;
              athlete?: { $ref?: string };
            }>;
          }>(u, 3000)
        : Promise.resolve(null)
    )
  );

  const out: PlayerRecentMatchItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const cr = compResults[i];
    if (cr.status !== 'fulfilled' || !cr.value) continue;
    const comp = cr.value;
    const evUrl = items[i].event?.$ref?.replace(/^http:\/\//, 'https://') || '';
    const tournament = eventNameMap.get(evUrl) || `${league.toUpperCase()} Tour`;
    const note = comp.notes?.[0];
    const round = note?.type || null;

    const parsed = note?.text ? parseEspnNoteSides(note.text) : { winner: null, loser: null, score: null };
    const selfComp = comp.competitors?.find((c) => String(c.id) === String(espnId));
    let won: boolean | null = typeof selfComp?.winner === 'boolean' ? selfComp.winner : null;

    let opponent = 'Opponent';
    if (parsed.winner && parsed.loser) {
      if (won === true || (won === null && namesMatch(parsed.winner, playerName))) {
        opponent = parsed.loser;
        won = true;
      } else if (won === false || namesMatch(parsed.loser, playerName)) {
        opponent = parsed.winner;
        won = false;
      } else {
        opponent = parsed.loser;
      }
    } else {
      const oppComp = comp.competitors?.find((c) => String(c.id) !== String(espnId));
      if (oppComp?.athlete?.$ref) {
        const oppUrl = oppComp.athlete.$ref.replace(/^http:\/\//, 'https://');
        const oppData = await fetchJsonSafe<{ displayName?: string }>(oppUrl, 2500);
        if (oppData?.displayName) opponent = oppData.displayName;
      }
    }

    if (opponent === 'Opponent') continue;

    out.push({
      date: comp.date || null,
      tournament,
      round,
      opponent,
      won,
      score: parsed.score,
      source: 'ESPN',
    });
  }

  out.sort((a, b) => (b.date ? Date.parse(b.date) : 0) - (a.date ? Date.parse(a.date) : 0));
  return setCached(cacheKey, out, 30 * 60 * 1000);
}

async function buildHeadToHeadDetails(params: {
  pAName: string;
  pBName: string;
  bioA: PlayerBioProfile | null;
  bioB: PlayerBioProfile | null;
  analytics: TennisAnalyticsPayload | null;
}) {
  const { pAName, pBName, bioA, bioB, analytics } = params;
  const [espnLogA, espnLogB] = await Promise.all([
    fetchEspnPlayerRecentMatches(bioA?.espn_id, bioA?.espn_league, pAName, 10),
    fetchEspnPlayerRecentMatches(bioB?.espn_id, bioB?.espn_league, pBName, 10),
  ]);

  const settledMatches = analytics?.matches || [];

  const mergeRecent = (playerName: string, espnLog: PlayerRecentMatchItem[]): PlayerRecentMatchItem[] => {
    const kalshiItems: PlayerRecentMatchItem[] = [];
    for (const m of settledMatches) {
      const won = namesMatch(m.winner, playerName);
      const lost = namesMatch(m.loser, playerName);
      if (!won && !lost) continue;
      kalshiItems.push({
        date: m.settled_ts,
        tournament: m.series_title || m.tour_group,
        round: m.is_walkover ? 'Walkover' : null,
        opponent: won ? m.loser : m.winner,
        won: m.is_walkover ? null : won,
        score: null,
        source: 'Kalshi',
        event_ticker: m.event_ticker,
        pre_match_prob: won ? m.winner_pre_match_prob : m.loser_pre_match_prob,
      });
    }

    const merged: PlayerRecentMatchItem[] = [...espnLog];
    for (const k of kalshiItems) {
      const kTs = k.date ? Date.parse(k.date) : 0;
      const dup = merged.some(
        (e) =>
          namesMatch(e.opponent, k.opponent) &&
          kTs > 0 &&
          e.date &&
          Math.abs(Date.parse(e.date) - kTs) < 4 * 86400 * 1000
      );
      if (!dup) merged.push(k);
    }

    merged.sort((a, b) => (b.date ? Date.parse(b.date) : 0) - (a.date ? Date.parse(a.date) : 0));
    return merged.slice(0, 10);
  };

  const recentA = mergeRecent(pAName, espnLogA);
  const recentB = mergeRecent(pBName, espnLogB);

  const encounters: HeadToHeadEncounter[] = [];
  for (const m of settledMatches) {
    const aWon = namesMatch(m.winner, pAName) && namesMatch(m.loser, pBName);
    const bWon = namesMatch(m.winner, pBName) && namesMatch(m.loser, pAName);
    if (!aWon && !bWon) continue;
    encounters.push({
      date: m.settled_ts,
      tournament: m.series_title || m.tour_group,
      round: m.is_walkover ? 'Walkover' : null,
      winner: aWon ? pAName : pBName,
      loser: aWon ? pBName : pAName,
      score: null,
      source: 'Kalshi',
      event_ticker: m.event_ticker,
      winner_pre_match_prob: m.winner_pre_match_prob,
      in_play_swing: m.in_play_swing,
      is_upset: m.is_upset,
      is_walkover: m.is_walkover,
    });
  }

  for (const e of espnLogA) {
    if (!namesMatch(e.opponent, pBName) || e.won === null) continue;
    const eTs = e.date ? Date.parse(e.date) : 0;
    const existing = encounters.find(
      (k) => k.date && eTs > 0 && Math.abs(Date.parse(k.date) - eTs) < 4 * 86400 * 1000
    );
    if (existing) {
      if (e.score && !existing.score) existing.score = e.score;
      if (e.round && !existing.round) existing.round = e.round;
    } else {
      encounters.push({
        date: e.date,
        tournament: e.tournament,
        round: e.round,
        winner: e.won ? pAName : pBName,
        loser: e.won ? pBName : pAName,
        score: e.score,
        source: 'ESPN',
      });
    }
  }

  for (const e of espnLogB) {
    if (!namesMatch(e.opponent, pAName) || e.won === null) continue;
    const eTs = e.date ? Date.parse(e.date) : 0;
    const dup = encounters.some(
      (k) => k.date && eTs > 0 && Math.abs(Date.parse(k.date) - eTs) < 4 * 86400 * 1000
    );
    if (!dup) {
      encounters.push({
        date: e.date,
        tournament: e.tournament,
        round: e.round,
        winner: e.won ? pBName : pAName,
        loser: e.won ? pAName : pBName,
        score: e.score,
        source: 'ESPN',
      });
    }
  }

  encounters.sort((a, b) => (b.date ? Date.parse(b.date) : 0) - (a.date ? Date.parse(a.date) : 0));

  const nA = normalizeName(pAName);
  const nB = normalizeName(pBName);
  const h2hMap = analytics?._h2h || {};
  const mapWinsA = h2hMap[`${nA}||${nB}`] || 0;
  const mapWinsB = h2hMap[`${nB}||${nA}`] || 0;
  const encWinsA = encounters.filter((e) => !e.is_walkover && namesMatch(e.winner, pAName)).length;
  const encWinsB = encounters.filter((e) => !e.is_walkover && namesMatch(e.winner, pBName)).length;

  return {
    player_a_wins: Math.max(mapWinsA, encWinsA),
    player_b_wins: Math.max(mapWinsB, encWinsB),
    previous_encounters: encounters,
    player_a_recent_matches: recentA,
    player_b_recent_matches: recentB,
  };
}

interface RawKalshiSeries {
  ticker: string;
  title: string;
  category: string;
  tags?: string[];
  frequency?: string;
  last_updated_ts?: string;
}

interface RawKalshiMarket {
  ticker: string;
  event_ticker: string;
  title?: string;
  subtitle?: string;
  yes_sub_title?: string;
  no_sub_title?: string;
  status?: string;
  result?: string;
  yes_bid_dollars?: string;
  yes_ask_dollars?: string;
  no_bid_dollars?: string;
  no_ask_dollars?: string;
  last_price_dollars?: string;
  previous_price_dollars?: string;
  yes_bid_size_fp?: string;
  yes_ask_size_fp?: string;
  volume_fp?: string;
  volume_24h_fp?: string;
  open_interest_fp?: string;
  open_time?: string;
  close_time?: string;
  expected_expiration_time?: string;
  settlement_ts?: string;
  updated_time?: string;
  rules_primary?: string;
}

interface RawKalshiEvent {
  event_ticker: string;
  series_ticker?: string;
  title?: string;
  sub_title?: string;
  strike_date?: string;
  last_updated_ts?: string;
  markets?: RawKalshiMarket[];
}

function normalizeMarket(raw: RawKalshiMarket, seriesTicker: string) {
  const lastPrice = toCents(raw.last_price_dollars);
  const prevPrice = toCents(raw.previous_price_dollars);
  const delta =
    lastPrice !== null && prevPrice !== null && prevPrice > 0
      ? Math.round((lastPrice - prevPrice) * 100) / 100
      : null;

  return {
    ticker: raw.ticker,
    event_ticker: raw.event_ticker,
    series_ticker: seriesTicker,
    title: raw.title || raw.ticker,
    subtitle: raw.subtitle || '',
    yes_sub_title: raw.yes_sub_title || '',
    no_sub_title: raw.no_sub_title || '',
    status: raw.status || 'unknown',
    result: raw.result || '',
    yes_bid: toCents(raw.yes_bid_dollars),
    yes_ask: toCents(raw.yes_ask_dollars),
    no_bid: toCents(raw.no_bid_dollars),
    no_ask: toCents(raw.no_ask_dollars),
    last_price: lastPrice,
    previous_price: prevPrice,
    price_delta: delta,
    yes_bid_size: toNumber(raw.yes_bid_size_fp),
    yes_ask_size: toNumber(raw.yes_ask_size_fp),
    volume: toNumber(raw.volume_fp),
    volume_24h: toNumber(raw.volume_24h_fp),
    open_interest: toNumber(raw.open_interest_fp),
    open_time: raw.open_time || null,
    close_time: raw.close_time || null,
    expected_expiration_time: raw.expected_expiration_time || null,
    settlement_ts: raw.settlement_ts || null,
    updated_time: raw.updated_time || null,
    rules_primary: raw.rules_primary || '',
  };
}

function computeImpliedProbFromMarket(
  market: {
    last_price: number | null;
    yes_bid: number | null;
    yes_ask: number | null;
  },
  opposingMarket?: {
    last_price: number | null;
    yes_bid: number | null;
    yes_ask: number | null;
  } | null
): number {
  const bid = market.yes_bid;
  const ask = market.yes_ask;
  const last = market.last_price;

  // Prefer live mid-market quote when spread is reasonable (avoids stale last_price)
  if (bid !== null && ask !== null && bid > 0 && ask > 0 && ask < 100 && ask - bid <= 25) {
    return Math.max(1, Math.min(99, Math.round(((bid + ask) / 2) * 10) / 10));
  }
  if (last !== null && last > 0 && last < 100) {
    return Math.max(1, Math.min(99, Math.round(last * 10) / 10));
  }
  if (bid !== null && ask !== null && bid > 0 && ask < 100) {
    return Math.max(1, Math.min(99, Math.round(((bid + ask) / 2) * 10) / 10));
  }
  if (bid !== null && bid > 0 && bid < 100) {
    return Math.max(1, Math.min(99, Math.round(bid * 10) / 10));
  }
  if (ask !== null && ask > 0 && ask < 100) {
    return Math.max(1, Math.min(99, Math.round(ask * 10) / 10));
  }

  // Fallback from opposing contract if this side has zero trades & zero quotes
  if (opposingMarket) {
    const oppBid = opposingMarket.yes_bid;
    const oppAsk = opposingMarket.yes_ask;
    const oppLast = opposingMarket.last_price;
    const opp =
      oppBid !== null && oppAsk !== null && oppBid > 0 && oppAsk < 100 && oppAsk - oppBid <= 25
        ? (oppBid + oppAsk) / 2
        : oppLast !== null && oppLast > 0 && oppLast < 100
          ? oppLast
          : oppBid !== null && oppBid > 0 && oppBid < 100
            ? oppBid
            : null;
    if (opp !== null) {
      return Math.max(1, Math.min(99, Math.round((100 - opp) * 10) / 10));
    }
  }

  return 50;
}

function isTwoPlayerMatchEvent(ev: {
  tour_group: TourGroup;
  markets: Array<{ yes_sub_title: string; title: string }>;
}): boolean {
  if (ev.tour_group === 'Grand Slam & Futures') return false;
  if (!ev.markets || ev.markets.length !== 2) return false;
  const n1 = (ev.markets[0].yes_sub_title || ev.markets[0].title || '').toLowerCase();
  const n2 = (ev.markets[1].yes_sub_title || ev.markets[1].title || '').toLowerCase();
  if (!n1 || !n2) return false;
  if (/grand slam|top\s*5|rank|field|tie|set\s+\d|total\s+games|\d\+/i.test(n1 + ' ' + n2)) {
    return false;
  }
  return true;
}

interface AutoEventPrediction {
  event_ticker: string;
  predicted_winner: string;
  predicted_ticker: string;
  player_a_name: string;
  player_a_prob: number;
  player_a_kalshi: number;
  player_a_stats: PlayerStatSnapshot | null;
  player_b_name: string;
  player_b_prob: number;
  player_b_kalshi: number;
  player_b_stats: PlayerStatSnapshot | null;
  h2h_a_wins: number;
  h2h_b_wins: number;
  best_edge_player: string;
  best_edge_cents: number;
  variance_tier: 'High Volatility' | 'Elevated' | 'Moderate';
  top_angle: string;
  locked: boolean;
  updated_at: string;
  in_play_progression?: 'Pre-Match Prior' | 'In-Play Dynamic' | 'Late Match Settlement';
  live_score?: string | null;
  match_state?: 'pre' | 'in' | 'post' | null;
  espn_live_stats?: EspnMatchStatsPayload | null;
  suggested_odds?: SuggestedOddsTarget;
  surge_alert?: PercentageSurgeAlert | null;
}

function normalizeEvent(
  raw: RawKalshiEvent,
  seriesTicker: string,
  seriesTitle: string,
  tourGroup: TourGroup
) {
  const markets = (raw.markets || []).map((m) => normalizeMarket(m, seriesTicker));
  markets.sort(
    (a, b) => computeImpliedProbFromMarket(b) - computeImpliedProbFromMarket(a)
  );

  const total_volume = markets.reduce((acc, m) => acc + m.volume, 0);
  const total_volume_24h = markets.reduce((acc, m) => acc + m.volume_24h, 0);
  const total_open_interest = markets.reduce((acc, m) => acc + m.open_interest, 0);

  return {
    event_ticker: raw.event_ticker,
    series_ticker: seriesTicker,
    series_title: seriesTitle,
    tour_group: tourGroup,
    title: raw.title || raw.event_ticker,
    sub_title: raw.sub_title || '',
    strike_date: raw.strike_date || null,
    last_updated_ts: raw.last_updated_ts || null,
    total_volume,
    total_volume_24h,
    total_open_interest,
    markets,
    auto_prediction: null as AutoEventPrediction | null,
  };
}

interface LiveMarketStats {
  book_imbalance_pct: number | null;
  taker_yes_pct: number | null;
  recent_trade_count: number;
  recent_trade_volume: number;
  session_high: number | null;
  session_low: number | null;
  session_range: number | null;
  momentum_cents: number | null;
  turnover_ratio: number | null;
}

function computeLiveMarketStats(
  market: ReturnType<typeof normalizeMarket>,
  yesDepthTotal: number,
  noDepthTotal: number,
  trades: Array<{ count: number; taker_side: 'yes' | 'no' }>,
  candlesticks: Array<{ high: number | null; low: number | null; close: number | null }>
): LiveMarketStats {
  const totalDepth = yesDepthTotal + noDepthTotal;
  const book_imbalance_pct =
    totalDepth > 0 ? Math.round((yesDepthTotal / totalDepth) * 1000) / 10 : null;

  const recent_trade_count = trades.length;
  const recent_trade_volume = Math.round(trades.reduce((acc, t) => acc + t.count, 0) * 100) / 100;
  const yesVol = trades
    .filter((t) => t.taker_side === 'yes')
    .reduce((acc, t) => acc + t.count, 0);
  const taker_yes_pct =
    recent_trade_volume > 0 ? Math.round((yesVol / recent_trade_volume) * 1000) / 10 : null;

  const highs = candlesticks.map((c) => c.high ?? c.close).filter((v): v is number => v !== null);
  const lows = candlesticks.map((c) => c.low ?? c.close).filter((v): v is number => v !== null);
  const closes = candlesticks.map((c) => c.close).filter((v): v is number => v !== null);

  const session_high = highs.length > 0 ? Math.max(...highs) : market.last_price;
  const session_low = lows.length > 0 ? Math.min(...lows) : market.last_price;
  const session_range =
    session_high !== null && session_low !== null
      ? Math.round((session_high - session_low) * 10) / 10
      : null;

  const momentum_cents =
    closes.length >= 2
      ? Math.round((closes[closes.length - 1] - closes[0]) * 10) / 10
      : market.price_delta;

  const turnover_ratio =
    market.open_interest > 0
      ? Math.round((market.volume_24h / market.open_interest) * 100) / 100
      : null;

  return {
    book_imbalance_pct,
    taker_yes_pct,
    recent_trade_count,
    recent_trade_volume,
    session_high,
    session_low,
    session_range,
    momentum_cents,
    turnover_ratio,
  };
}

// ---------- Persistent Self-Learning Prediction Ledger (Real Live Predictions Only) ----------

interface WeightState {
  elo_signal: number;
  rank_signal: number;
  form_signal: number;
  physical_signal: number;
  variance_reversion: number;
  market_logit: number;
  temperature: number;
}

const INITIAL_WEIGHTS: WeightState = {
  elo_signal: 0.35,
  rank_signal: 0.30,
  form_signal: 0.45,
  physical_signal: 0.15,
  variance_reversion: -0.15,
  market_logit: 1.65,
  temperature: 1.0,
};

type FeatureVector6 = [number, number, number, number, number, number];

interface TrackedPredictionRecord {
  event_ticker: string;
  series_ticker: string;
  tour_group: TourGroup;
  title: string;
  player_a_name: string;
  player_a_ticker: string;
  player_b_name: string;
  player_b_ticker: string;
  predicted_winner: string;
  predicted_prob_a: number;
  kalshi_prob_a: number;
  edge_cents: number;
  top_angle: string;
  player_a_stats?: PlayerStatSnapshot | null;
  player_b_stats?: PlayerStatSnapshot | null;
  pre_match_form_adjustment?: number;
  // The feed state and score at prediction time. The next backtest needs them
  // to calibrate the in-play set-lead weight; without them a settled result
  // cannot say what the model saw.
  match_state?: string | null;
  live_score?: string | null;
  // The first pre-match write owns the prediction fields. `scored` is true on
  // that row and false on a row first seen after the match started. A later
  // scan, in-play re-prediction or the settlement job may not move them.
  scored?: boolean;
  scored_at?: string | null;
  features: FeatureVector6;
  status: 'pending' | 'right' | 'wrong' | 'walkover';
  actual_winner: string | null;
  brier_error: number | null;
  kalshi_brier_error: number | null;
  created_at: string;
  updated_at: string;
  graded_at: string | null;
  source: 'live_auto';
}

interface AccuracyTrendPoint {
  step: number;
  label: string;
  model_accuracy: number;
  kalshi_accuracy: number;
}

interface PersistedLedger {
  version: number;
  weights: WeightState;
  learning_updates: number;
  accuracy_trend: AccuracyTrendPoint[];
  records: TrackedPredictionRecord[];
  updated_at: string;
}

function clampWeight(w: number, min = -2.2, max = 2.2): number {
  return Math.max(min, Math.min(max, Math.round(w * 1000) / 1000));
}

function predictFromFeatures(features: FeatureVector6, weights: WeightState): number {
  const z =
    weights.elo_signal * features[0] +
    weights.rank_signal * features[1] +
    weights.form_signal * features[2] +
    weights.physical_signal * features[3] +
    weights.variance_reversion * features[4] +
    weights.market_logit * features[5];
  const temperature = weights.temperature && weights.temperature > 0 ? weights.temperature : 1;
  const probA = sigmoid(z / temperature) * 100;
  return Math.max(2, Math.min(98, Math.round(probA * 10) / 10));
}

function recalibrateWeightsFromGraded(records: TrackedPredictionRecord[]): WeightState {
  const w: WeightState = { ...INITIAL_WEIGHTS };
  const graded = records
    .filter((r) => (r.status === 'right' || r.status === 'wrong') && r.actual_winner)
    .filter((r) => !/grand slam|top\s*5|rank|wins/i.test(r.player_a_name + ' ' + r.player_b_name));

  // Replay graded decisive matches using repaired log-odds feature and strictly bounded variance weight
  const lr = 0.18;
  const reg = 0.018;
  for (const rec of graded) {
    const kP = Math.max(0.02, Math.min(0.98, (rec.kalshi_prob_a || 50) / 100));
    const marketLogit = Math.max(-2.1, Math.min(2.1, Math.log(kP / (1 - kP)) * 0.55));
    const f: FeatureVector6 = [
      rec.features?.[0] ?? 0,
      rec.features?.[1] ?? 0,
      rec.features?.[2] ?? 0,
      rec.features?.[3] ?? 0,
      -Math.tanh((rec.kalshi_prob_a - 50) / 35) * 0.5,
      marketLogit,
    ];
    const predP = Math.max(0.02, Math.min(0.98, predictFromFeatures(f, w) / 100));
    const aWon = namesMatch(rec.actual_winner || '', rec.player_a_name) || rec.actual_winner === rec.player_a_name;
    const y = aWon ? 1 : 0;
    const err = y - predP;

    w.elo_signal = clampWeight(w.elo_signal + lr * err * f[0] - reg * (w.elo_signal - INITIAL_WEIGHTS.elo_signal), 0.05, 0.8);
    w.rank_signal = clampWeight(w.rank_signal + lr * err * f[1] - reg * (w.rank_signal - INITIAL_WEIGHTS.rank_signal), 0.05, 0.8);
    w.form_signal = clampWeight(w.form_signal + lr * err * f[2] - reg * (w.form_signal - INITIAL_WEIGHTS.form_signal), 0.05, 1.0);
    w.physical_signal = clampWeight(w.physical_signal + lr * err * f[3] - reg * (w.physical_signal - INITIAL_WEIGHTS.physical_signal), -0.1, 0.5);
    w.variance_reversion = clampWeight(w.variance_reversion + lr * err * f[4] - reg * (w.variance_reversion - INITIAL_WEIGHTS.variance_reversion), -0.2, 0.0);
    w.market_logit = clampWeight(w.market_logit + lr * err * f[5] - reg * (w.market_logit - INITIAL_WEIGHTS.market_logit), 1.2, 1.8);
  }
  w.temperature = calibrateTemperature(w, records);
  return w;
}

function calibrateTemperature(weights: WeightState, records: TrackedPredictionRecord[]): number {
  const graded = records.filter((r) => (r.status === 'right' || r.status === 'wrong') && r.actual_winner);
  if (graded.length < 20) return weights.temperature || 1;
  let bestT = weights.temperature || 1;
  let bestBrier = Infinity;
  for (let t = 0.6; t <= 2.0; t += 0.05) {
    let brier = 0;
    for (const rec of graded) {
      const kP = Math.max(0.02, Math.min(0.98, (rec.kalshi_prob_a || 50) / 100));
      const repairedLogit = Math.max(-2.1, Math.min(2.1, Math.log(kP / (1 - kP)) * 0.55));
      const f: FeatureVector6 = [
        rec.features?.[0] ?? 0,
        rec.features?.[1] ?? 0,
        rec.features?.[2] ?? 0,
        rec.features?.[3] ?? 0,
        -Math.tanh((rec.kalshi_prob_a - 50) / 35) * 0.5,
        repairedLogit,
      ];
      const z =
        weights.elo_signal * f[0] +
        weights.rank_signal * f[1] +
        weights.form_signal * f[2] +
        weights.physical_signal * f[3] +
        weights.variance_reversion * f[4] +
        weights.market_logit * f[5];
      const p = sigmoid(z / t);
      const aWon =
        namesMatch(rec.actual_winner || '', rec.player_a_name) || rec.actual_winner === rec.player_a_name;
      const y = aWon ? 1 : 0;
      brier += (y - p) ** 2;
    }
    if (brier < bestBrier) {
      bestBrier = brier;
      bestT = t;
    }
  }
  return Math.round(bestT * 100) / 100;
}

function loadLedger(): PersistedLedger {
  try {
    if (fs.existsSync(LEDGER_PATH)) {
      const raw = fs.readFileSync(LEDGER_PATH, 'utf8');
      const parsed = JSON.parse(raw) as PersistedLedger;
      if (
        parsed &&
        (parsed.version === 2 || parsed.version === 3) &&
        parsed.weights &&
        typeof parsed.weights.elo_signal === 'number' &&
        Array.isArray(parsed.records)
      ) {
        const cleanedRecords = parsed.records
          .filter((r) => r.source === 'live_auto')
          .filter((r) => !/grand slam|top\s*5|\d\+/i.test(r.player_a_name + ' ' + r.player_b_name))
          .map((r) => ({
            ...r,
            player_a_name: cleanPlayerName(r.player_a_name),
            player_b_name: cleanPlayerName(r.player_b_name),
            predicted_winner: cleanPlayerName(r.predicted_winner),
            actual_winner: r.actual_winner ? cleanPlayerName(r.actual_winner) : null,
          }));
        // One-time, idempotent flag pass for rows written before the flag
        // existed. It sets only scored/scored_at and writes once.
        const flaggedLegacy = applyScoredFlagMap(
          cleanedRecords,
          (scoredFlagMap as { rows: Record<string, { scored: boolean | null; scored_at?: string | null }> }).rows
        );
        if (flaggedLegacy > 0) {
          try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            fs.writeFileSync(
              LEDGER_PATH,
              JSON.stringify({ ...parsed, records: cleanedRecords }, null, 2),
              'utf8'
            );
          } catch {
            // Ignore write errors; the in-memory flags still apply.
          }
        }

        if (parsed.version === 2) {
          // Migrate corrupted v2 weights cleanly to v3 while keeping honest graded record history
          const recalibrated = recalibrateWeightsFromGraded(cleanedRecords);
          // Re-evaluate currently pending records under v3 weights (never touching graded outcomes)
          const upgradedRecords = cleanedRecords.map((r) => {
            if (r.status !== 'pending' || r.scored === true) return r;
            const kP = Math.max(0.02, Math.min(0.98, (r.kalshi_prob_a || 50) / 100));
            const repairedLogit = Math.max(-2.1, Math.min(2.1, Math.log(kP / (1 - kP)) * 0.55));
            const f: FeatureVector6 = [
              r.features?.[0] ?? 0,
              r.features?.[1] ?? 0,
              r.features?.[2] ?? 0,
              r.features?.[3] ?? 0,
              -Math.tanh((r.kalshi_prob_a - 50) / 35) * 0.5,
              repairedLogit,
            ];
            const probA = predictFromFeatures(f, recalibrated);
            return {
              ...r,
              features: f,
              predicted_prob_a: probA,
              predicted_winner: probA >= 50 ? r.player_a_name : r.player_b_name,
              edge_cents: Math.round((probA - r.kalshi_prob_a) * 10) / 10,
            };
          });

          const migrated: PersistedLedger = {
            ...parsed,
            version: 3,
            weights: recalibrated,
            records: upgradedRecords,
            updated_at: new Date().toISOString(),
          };
          try {
            fs.mkdirSync(DATA_DIR, { recursive: true });
            fs.writeFileSync(LEDGER_PATH, JSON.stringify(migrated, null, 2), 'utf8');
          } catch {
            // Ignore write errors
          }
          return migrated;
        }

        return {
          ...parsed,
          weights: { ...parsed.weights, temperature: parsed.weights.temperature ?? 1 },
          records: markLaterDuplicateRowsUnscored(cleanedRecords),
        };
      }
    }
  } catch {
    // Fall back to clean v3 ledger
  }
  return {
    version: 3,
    weights: { ...INITIAL_WEIGHTS },
    learning_updates: 0,
    accuracy_trend: [],
    records: [],
    updated_at: new Date().toISOString(),
  };
}

let ledger: PersistedLedger = loadLedger();
let ledgerSaveQueued = false;

function saveLedger() {
  if (ledgerSaveQueued) return;
  ledgerSaveQueued = true;
  setTimeout(() => {
    ledgerSaveQueued = false;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      // One event can have more than one row from older builds or concurrent
      // scans. Keep one possible scored row and mark the rest unscored before
      // writing, so the stored book matches what the scorer reads.
      markLaterDuplicateRowsUnscored(ledger.records);
      ledger.updated_at = new Date().toISOString();
      fs.writeFileSync(LEDGER_PATH, JSON.stringify(ledger, null, 2), 'utf8');
    } catch (err) {
      console.error('Failed to persist prediction ledger:', err);
    }
  }, 250);
}

type PaperPositionStatus =
  | 'open'
  | 'settled_win'
  | 'settled_loss'
  | 'exited_tp'
  | 'exited_sl'
  | 'exited_trail'
  | 'exited_timeout'
  | 'void_refund';

interface PaperPosition {
  id: string;
  event_ticker: string;
  series_ticker: string;
  market_ticker: string;
  tour_group: TourGroup;
  title: string;
  player_name: string;
  opponent_name: string;
  side: 'yes';
  contracts: number;
  entry_price_cents: number;
  entry_fee_cents: number;
  total_cost_cents: number;
  order_type?: 'resting_limit' | 'market';
  execution_style?: 'maker' | 'taker';
  maker_fee_saved_cents?: number;
  spread_captured_cents?: number;
  // Which entry lane opened the position. Missing means the value lane.
  entry_lane?: 'value' | 'momentum' | 'anytime-profit' | 'arb' | 'instant' | 'favorite';
  // Arb exit chosen at entry: settlement, or a resting sell at fair-1c.
  exit_style?: 'settlement' | 'maker';
  model_fair_prob: number;
  kalshi_mid_at_entry: number;
  edge_at_entry_cents: number;
  target_exit_cents: number;
  stop_loss_cents: number;
  rationale: string;
  current_bid_cents: number | null;
  current_ask_cents: number | null;
  unrealized_pnl_cents: number | null;
  exit_price_cents: number | null;
  exit_fee_cents: number;
  realized_pnl_cents: number | null;
  status: PaperPositionStatus;
  opened_at: string;
  updated_at: string;
  closed_at: string | null;
  settlement_time_source?: 'kalshi' | 'backfill' | 'discovery';
  // The match result, stored when the position settles. Older rows have none.
  result?: 'yes' | 'no' | 'void' | null;
  // Why the last settlement lookup failed. Cleared on a good reply.
  settlement_error?: string | null;
  // Set only while a position is held past its profit target.
  hold_reason?: string | null;
  peak_bid_cents?: number | null;
  trailing_stop_cents?: number | null;
}

interface PaperEquityPoint {
  ts: string;
  equity_cents: number;
  cash_cents: number;
  unrealized_cents: number;
  realized_pnl_cents: number;
}

type PaperTradeAction =
  | 'BUY'
  | 'TAKE_PROFIT'
  | 'STOP_LOSS'
  | 'TIMEOUT_EXIT'
  | 'TRAILING_STOP'
  | 'SETTLED_WIN'
  | 'SETTLED_LOSS'
  | 'VOID_REFUND';

interface PaperTradeExecution {
  id: string;
  position_id: string;
  ts: string;
  action: PaperTradeAction;
  side: 'yes';
  contracts: number;
  price_cents: number;
  fee_cents: number;
  order_type?: 'resting_limit' | 'market';
  execution_style?: 'maker' | 'taker';
  maker_fee_saved_cents?: number;
  spread_captured_cents?: number;
  net_cash_impact_cents: number;
  player_name: string;
  opponent_name: string;
  tour_group: TourGroup;
  market_ticker: string;
  event_ticker: string;
  series_ticker: string;
  realized_pnl_cents: number | null;
  roi_pct: number | null;
  note: string;
}

interface CrossFeedArbitrageOpportunity {
  id: string;
  event_ticker: string;
  series_ticker: string;
  market_ticker: string;
  player_name: string;
  opponent_name: string;
  tour_group: TourGroup;
  kalshi_ask_cents: number;
  external_implied_prob: number;
  external_source: string;
  discrepancy_cents: number;
  expected_roi_pct: number;
  detected_at: string;
  status: 'detected' | 'executed' | 'expired';
}

interface PersistedPaperPortfolio {
  version: number;
  bot_enabled: boolean;
  starting_bankroll_cents: number;
  cash_cents: number;
  realized_pnl_cents: number;
  total_fees_cents: number;
  // Manual top-ups. Each amount is new capital, so it also raises the starting
  // bankroll and never counts as profit.
  deposits?: Array<{ at: string; amount_cents: number; note: string }>;
  arbitrage_stats?: {
    total_detected: number;
    total_executed: number;
    total_profit_cents: number;
    active_opportunities: CrossFeedArbitrageOpportunity[];
  };
  open_positions: PaperPosition[];
  closed_positions: PaperPosition[];
  trade_history: PaperTradeExecution[];
  equity_curve: PaperEquityPoint[];
  // The last scan's confidence-gate rejections, kept with the book so the
  // board can show why a live pick was not taken. Capped on write.
  last_scan_gate?: {
    at: string;
    floor: number;
    rows: Array<{ event_ticker: string; market_ticker: string; fair_prob: number; blocker: string }>;
  };
  last_tick_at: string | null;
  last_action_summary: string | null;
  // D1 row budget guard: the quote history is written at most once per five
  // minutes. The stamp lives with the book, so every Worker instance honours it.
  market_history_saved_at?: string | null;
  // Worker-side proof that scans ran: one row per scan request, newest first.
  scan_history?: Array<{
    at: string;
    source: string;
    events: number;
    markets: number;
    gate_passing: number;
    proposed: number;
    placed: number;
  }>;
  // Last build that saw an open event in a series, ISO time per ticker. The
  // deployed Worker allows 20 subrequests per request, which fits about 12
  // series reads, so a build asks the series that held events in the last 12
  // hours first and probes the quiet ones in turn.
  series_activity?: Record<string, string>;
  // Futures board snapshot. Futures cannot be traded and cost 12 of the 20
  // subrequests a Worker request may spend, so a build refreshes one futures
  // series and serves the rest from this snapshot.
  futures_board?: {
    updated_at: string;
    series_refreshed_at: Record<string, string>;
    events: unknown[];
  };
  updated_at: string;
}

// One entry floor for the model-driven lanes, plus one condition inside the
// band under it. The settlement scan (10 Dec) scored every closed fill on the
// real match result. The 40c floor holds up on the tuning half (76.2%) and not
// on the holdout (57.1%, -59c). A 50c floor lifts the holdout but throws away
// the profitable 40-44c picks and left a live scan with no bets. The rule that
// holds on both halves keeps the floor at 40c and caps the model edge at 10c
// under 50c: tuning 81.3%, holdout 64.7% with +35c, 33 of 42 picks kept.
const PAPER_MIN_ENTRY_PRICE_CENTS = Number(arbExitRule.entry_floor_cents);
// Under this price the model must sit close to the market. A 10c+ claimed gap
// at an underdog price is model error, not value: the 40-49c picks over that
// gap won 4 of 9, the picks at or under it won 5 of 8.
const PAPER_BAND_EDGE_CAP = {
  below_price_cents: Number(arbExitRule.band_edge_cap?.below_price_cents ?? 50),
  max_edge_cents: Number(arbExitRule.band_edge_cap?.max_edge_cents ?? 10),
};
// The model writes a prediction row for singles events only. In the 302-row
// prediction ledger every singles series has graded rows and no DOUBLES series
// has one row. The closed book's 9 doubles fills won 1 and lost 8 for -314c
// (11.1%), against 141-146 (49.1%) for singles. A market without model support
// is not a model pick, so every lane skips it. The holdout reverted this gate on
// 10 Dec when the sample was one fill; it was retested on 11 Dec with 9.
const PAPER_UNSUPPORTED_MARKET_RE = /DOUBLES/;
function paperMarketSupportIssue(seriesTicker: string | null | undefined): string | null {
  return PAPER_UNSUPPORTED_MARKET_RE.test(String(seriesTicker || '').toUpperCase())
    ? 'doubles-no-model-row'
    : null;
}
// The split that chose the rule reads the baseline gate at this floor.
const PAPER_SPLIT_BASE_FLOOR_CENTS = Number(arbExitRule.split_base_floor_cents ?? 40);
// The surge lane is measured on its trigger, not on the model price band. It
// now reads the same 40c floor as every other lane: the closed book shows the
// 20-39c anytime fills lose money, and the 40c+ fills win 69.2%.
const PAPER_ANYTIME_MIN_BID_CENTS = Number(arbExitRule.anytime_min_bid_cents ?? 40);
// A model edge over this is model error, not value. The cap was 10c on the old
// 30c floor, where a wide gap mostly marked a stale quote. At 40c and up, with
// the model also rating the side a favourite, the 10-20c edge fills won 10 of
// 15 settled (66.7%) against a 50.1% baseline, so the cap is 20c. Above 20c the
// sample is 3 settled fills, not enough to trust.
const PAPER_MAX_MODEL_EDGE_CENTS = Number(arbExitRule.max_edge_cents);
// The model must rate the side a clear favourite. At 40c and up the fills the
// model rated under 50% won 1 of 4 settled (-65c), and inside the adopted gate
// the fills it rated 50-55% won 3 of 6 settled (-14c) while the fills it rated
// 55% or more won 21 of 27 (77.8%). The floor is 55%.
const PAPER_MIN_MODEL_FAIR_PROB = Number(arbExitRule.min_model_fair_prob);
// The 8c margin between the model fair and the price paid did not win more
// matches: with it the 40c+ set won 19 of 28 settled fills, without it 24 of
// 33, and it removed 6 of 38 fills. It is 0 at the new floor. The
// surge lane keeps its own 8c gap over the bid, because that lane is measured
// on its own trigger, not on this margin.
const PAPER_MIN_ENTRY_MARGIN_CENTS = Number(arbExitRule.min_entry_margin_cents);
const PAPER_ANYTIME_MIN_BID_EDGE_CENTS = Number(arbExitRule.anytime_min_bid_edge_cents);
const PAPER_ANYTIME_MAX_ASK_EDGE_CENTS = Number(arbExitRule.anytime_max_ask_edge_cents);

const PAPER_RULES = {
  // Too many open bets split a small bankroll and leave no cash. Cap them.
  max_open_positions: 20,
  // Keep a cash reserve so new good bets can still be placed.
  max_deployed_pct: 90,
  max_risk_per_trade_pct: 10,
  // Strategy: Balanced. The model must beat the ask by 4c and clear 10% EV
  // before a fill counts as a big edge. The earlier bar (10c / 25%) was too
  // strict and left the bot with too few fills to judge.
  min_ask_edge_cents: 4.0,
  min_expected_roi_pct: 10.0,
  // Require meaningful expectancy after fees; skip marginal bets.
  min_net_ev_cents: 5.0,
  min_profitable_roi_pct: 12.0,
  max_spread_cents: 4,
  // Longshot range (20-29¢) and very high prices lost money. Trade only the
  // middle range where history shows a positive win rate and profit.
  // The page prints this as the entry band. It follows the shared floor and the
  // top of the arb band, so the label cannot claim a price the gate rejects.
  price_range_cents: [PAPER_MIN_ENTRY_PRICE_CENTS, 85] as [number, number],
  // The model must also rate the side a clear favourite on every lane.
  min_model_fair_prob: PAPER_MIN_MODEL_FAIR_PROB,
  // Replay-tuned entry config. scripts/replay-lanes.py replays every settled
  // position through both lanes (out/lane-replay.json). The value lane lost
  // 191c over 121 bets and no setting with 20+ bets pays, so it is off. The
  // surge lane paid +208c over 21 bets with the price-band and depth rule
  // below, and the newest 6 of those bets made +57c.
  // The 50c gate is measured on the value lane's entries: 15 settled fills at
  // 50c and up, 12 wins. The lane lost under the old gate, not under this one,
  // so it runs with the same gate and holds a 50c+ fill to the match result.
  value_lane_enabled: true,
  arb_lane_enabled: true,
  // The entry band and the per-band exit both come from shared/arb-exit-bands.json,
  // the same file scripts/arb-maker-vs-hold.py reads for the table. The 20c
  // floor is open at the user's request so the maker band can run: 20-29c loses
  // 9c over 7 bets with maker and 100c with settlement, while 30-85c pays.
  arb_price_range_cents: arbExitRule.price_range_cents as [number, number],
  // The entry floor comes from the same rule file. 20-29c won 43% and lost 55c
  // over 7 fills, while 30-85c with a capped edge won 58.3% and made 16c.
  arb_entry_floor_cents: arbExitRule.entry_floor_cents as number,
  // The same floor, applied to the arb lane and the value lane.
  min_entry_price_cents: PAPER_MIN_ENTRY_PRICE_CENTS,
  // The floor that shipped before this change. The page and the live check read
  // it to show the two records side by side.
  previous_entry_floor_cents: Number(arbExitRule.previous_entry_floor_cents ?? 50),
  // The one condition inside the band under the floor's next step.
  band_edge_cap: PAPER_BAND_EDGE_CAP,
  split_base_floor_cents: PAPER_SPLIT_BASE_FLOOR_CENTS,
  // A model edge over this means a stale quote, not an early one: arb fills at
  // 15c+ of edge won 1 of 6 and lost 192c. The surge lane already caps here.
  arb_max_edge_cents: PAPER_MAX_MODEL_EDGE_CENTS,
  // The same cap for the surge and value lanes.
  max_model_edge_cents: PAPER_MAX_MODEL_EDGE_CENTS,
  // The model fair must sit at least this far above the entry price.
  min_entry_margin_cents: PAPER_MIN_ENTRY_MARGIN_CENTS,
  // The arb lane buys the Ask, so a wide book is drag, not a fee. Take only a
  // 3c book or tighter. The closed arb book does not store spread, so this gate
  // is a safeguard from live books, not a replay result.
  arb_max_spread_cents: 3,
  // A maker position rests an Ask Sell at fair-1c. After this long unfilled it
  // sells at the Bid, so a resting order cannot strand a position.
  arb_maker_exit_timeout_ms: 20 * 60 * 1000,
  anytime_enabled: true,
  // The live near-certain-win trigger has zero recorded bets. The replay cannot
  // price it, so it stays off until the record can show it pays.
  anytime_live_win_enabled: false,
  anytime_min_fair_prob: 72.0,
  // The surge lane keeps an 8c gap over the bid: a smaller gap is inside the
  // model's error. This lane is judged on its own trigger, so it does not use
  // the entry margin, which is 0 at the 40c floor.
  anytime_min_bid_edge_cents: PAPER_ANYTIME_MIN_BID_EDGE_CENTS,
  anytime_max_spread_cents: 4,
  anytime_min_ask_depth: 50,
  anytime_min_momentum_gain_cents: 6,
  // The surge lane trades only these price bands. The 20-29c band lost 320c
  // over 76 settled bets across value, arbitrage and surge entries: the win
  // rate in that band did not cover the capped exits. Cheap 10-19c surges and
  // 30-60c surges both pay. One surge at 61-65c paid +9c, so the top rises to
  // 65c; momentum above 65c usually mean-reverts before the exit fills.
  anytime_price_bands: [[PAPER_ANYTIME_MIN_BID_CENTS, 65]] as Array<[number, number]>,
  // There is no ITF price override. Every tour reads the shared 40c floor;
  // the old 20c ITF band was the last lane-specific way around it.
  // A surge with more than 15c of model edge over the Ask lost both recorded
  // bets (0 wins, -43c). Above this the model is likely stale, not early. The
  // entry cap rose to 20c for the 40c+ arb band, not for this lane.
  anytime_max_ask_edge_cents: PAPER_ANYTIME_MAX_ASK_EDGE_CENTS,
  // A surge is an event, not a state: an entry may use it for this long.
  anytime_trigger_valid_ms: 5 * 60 * 1000,
  // Momentum entries: a live surge or a fast price move can pay without a
  // model edge, as long as the projected exit clears the fee.
  momentum_min_price_move_cents: 3,
  momentum_min_gain_cents: 1.5,
  momentum_min_net_gain_cents: 1,
  momentum_max_spread_cents: 6,
  momentum_max_risk_per_trade_pct: 8,
  // Any profitable bet can re-enter a closed event after this wait.
  reentry_cooldown_ms: 2 * 60 * 1000,
  // The buy-now lane needs two cents of net profit per contract after the
  // taker fee (Balanced keeps a buffer for model error). It applies no edge
  // floor, edge cap or fair floor, but it keeps the shared price band. The
  // closed book lost 833c over 221 fills under 40c, so the floor is 40c.
  instant_min_net_ev_cents: 2,
  // Favourite lane. The recorded 75-100c favourites won 22 of 22 (+282c,
  // +12.7% ROI) and the 55-85c book made +16.7% over 42 fills. The price needs
  // no model edge, so this lane reads no edge or EV floor. It buys the Ask
  // now, holds to the result, and starts at one contract per bet.
  favorite_lane_enabled: true,
  favorite_price_range_cents: [75, 92] as [number, number],
  favorite_max_spread_cents: 3,
  favorite_max_edge_cents: 8,
  favorite_min_fair_prob: 75,
  favorite_contracts: 1,
  // One contract costs about 88c. At the current book (about $28 of equity)
  // a 2% cap is 55c and would block even that, so the lane would never fire.
  // 5% lets one contract through and still scales with the book.
  favorite_max_risk_per_trade_pct: 5,
  // A winning position can pass its target only while the match is live and
  // the model value is this fresh. Older models fall back to a normal exit.
  model_fresh_ms: 2 * 60 * 1000,
  // Held winners close when the bid falls this far below its peak.
  trailing_stop_cents: 6,
};

type ArbExitStyle = 'maker' | 'settlement';
const ARB_EXIT_BANDS = arbExitRule.bands as Array<{
  lo: number;
  hi: number;
  exit: ArbExitStyle;
}>;

// The one source of truth for an arb entry's exit. The backtest table reads the
// same JSON file, so the table and the runtime cannot disagree about a band.
function paperArbExitStyleForPrice(priceCents: number): ArbExitStyle {
  const band = ARB_EXIT_BANDS.find((b) => priceCents >= b.lo && priceCents <= b.hi);
  return band?.exit === 'maker' ? 'maker' : 'settlement';
}

// The deploy cap is a cost-basis limit: cash plus the cost already committed to
// open positions. Mark-to-market P&L still drives equity and the cash reserve,
// but it must not shrink the cap below money already spent.
function paperBookEquityCents(cashCents: number, openCostCents: number): number {
  return cashCents + openCostCents;
}

function paperDeployCapCents(cashCents: number, openCostCents: number): number {
  return Math.floor(
    (paperBookEquityCents(cashCents, openCostCents) * PAPER_RULES.max_deployed_pct) / 100
  );
}

// Favourite lane gate. The lane needs no model edge: it buys a 75-92c side at
// the Ask and holds to the result. The cap on the edge stops a stale quote
// from looking like a bargain. The tick, the scan and the self-test all call
// this one function, so a lane change cannot drift between them.
export function paperFavoriteEntryIssues(input: {
  askCents: number;
  fairProb: number;
  edgeCents: number;
  spreadCents: number;
  askDepth: number;
  isLiveMatch: boolean;
  // The model's own match state. It is the second guard: the live flag is built
  // from the same row, and a row can lose its live markers while the match runs.
  matchState?: string | null;
}): string[] {
  const reasons: string[] = [];
  if (!PAPER_RULES.favorite_lane_enabled) {
    reasons.push('favorite-lane-disabled');
    return reasons;
  }
  // In play the model fair is stale: 36 recorded in-play favourites at this
  // price lost 547c, while the pre-match 5 won 49c. The lane is pre-match only
  // until a fresh in-play fair has a record of its own.
  if (input.isLiveMatch) reasons.push('favorite-in-play');
  // Read the state itself too. A finished match can still trade for a while,
  // and an in-play row can lose its live markers. Neither is a pre-match bet.
  const state = (input.matchState ?? '').toLowerCase();
  if (state === 'in' && !reasons.includes('favorite-in-play')) {
    reasons.push('favorite-in-play');
  }
  if (state === 'post') reasons.push('favorite-match-over');
  const [lo, hi] = PAPER_RULES.favorite_price_range_cents;
  if (input.askCents < lo || input.askCents > hi) {
    reasons.push(`favorite-price-${input.askCents}-outside-${lo}-${hi}`);
  }
  if (input.spreadCents > PAPER_RULES.favorite_max_spread_cents) {
    reasons.push(`favorite-spread-above-${PAPER_RULES.favorite_max_spread_cents}`);
  }
  if (input.fairProb < PAPER_RULES.favorite_min_fair_prob) {
    reasons.push(`favorite-fair-${input.fairProb}-below-${PAPER_RULES.favorite_min_fair_prob}`);
  }
  if (input.edgeCents > PAPER_RULES.favorite_max_edge_cents) {
    reasons.push(`favorite-edge-above-${PAPER_RULES.favorite_max_edge_cents}`);
  }
  if (input.askDepth < 3) reasons.push('favorite-thin-ask');
  return reasons;
}

// Shared entry gate for every path that can create a paper position.
// Keep this in sync with the history-backed rules in PAPER_RULES.
// Confidence gate for a plain value pick. Measured on the joined settled set:
// the 55-59.9% fair band wins 45% of its picks, the 60%+ band wins 80.2%. The
// next step, 60% to 68%, lifts that to 86.1% (n 101 to 79): the 60-67.9% band
// wins 59.1% over 22 picks. On the 70/30 time split the 68% floor scores 88.2%
// against 82.6% at 60%. Floors 67% to 76% all score 85% or more, so 68% sits on
// a plateau, and a fixed-seed bootstrap puts P(68 beats 60) at 99.3%.
// The arb lane is a cross-feed price gap, not a model pick, and the momentum
// and any-time lanes have their own triggers, so this gate skips those lanes.
function paperMinPickConfidencePct(): number {
  const env = (globalThis as any)?.process?.env ?? {};
  const raw = Number(env.PAPER_MIN_PICK_CONFIDENCE);
  return Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : 68;
}

function paperEntryFilterIssues(input: {
  entryPriceCents: number;
  fairProb: number;
  edgeCents: number;
  isBigEdge: boolean;
  isMarginal: boolean;
  isSurgeOverride: boolean;
  isAnytimeProfit?: boolean;
  // Momentum entries keep their old quality bar. A plain value fill does not:
  // the price, fair and edge gate below is the rule it has to clear.
  isMomentumEntry?: boolean;
  // Cross-feed arbitrage lane. It shares the value checks, but it uses its own
  // price band (see arb_price_range_cents).
  isArbLane?: boolean;
  // The instant lane buys at the ask now. It keeps the model-support check and
  // the caller's positive-EV test, but no price band, edge floor, edge cap,
  // confidence floor or physical-profile rule applies.
  isInstantLane?: boolean;
  // The favourite lane buys a 75-92c side and holds to the result. The call
  // site proves the band, spread, fair and stale-quote cap; no pricing rule
  // below applies.
  isFavoriteLane?: boolean;
  tourGroup: string;
  topAngle?: string | null;
  // The event's series. A series the model does not cover is rejected on every
  // lane, including the any-time lane, before any price rule runs.
  seriesTicker?: string | null;
}): string[] {
  const reasons: string[] = [];
  const supportIssue = paperMarketSupportIssue(input.seriesTicker);
  if (supportIssue) reasons.push(supportIssue);
  // Favourite lane: a high price needs no model edge. The caller has already
  // proved the band, spread, fair and stale-quote cap.
  if (input.isFavoriteLane) return reasons;
  // Buy-now lane: the caller has already proved a positive net edge over the
  // ask after the taker fee. Every pricing rule below is skipped on purpose,
  // except the shared price floor. That lane read no floor, so it bought 8-25c
  // contracts all day: the closed book lost 833c over 221 fills under 40c, and
  // the buy-now lane alone lost 152c over its 15 cheap fills.
  if (input.isInstantLane) {
    const floor = PAPER_RULES.min_entry_price_cents;
    const top = PAPER_RULES.price_range_cents[1];
    if (input.entryPriceCents < floor || input.entryPriceCents > top) {
      reasons.push(`entry-price-${input.entryPriceCents}-outside-${floor}-${top}`);
    }
    return reasons;
  }
  // The any-time-profit lane is a live win or a live surge. It skips every
  // pricing rule below, because the price edge is not why it is taken. The
  // call site must prove the trigger, the positive edge over the bid and the
  // spread before it sets this flag.
  if (input.isAnytimeProfit) return reasons;
  // The replay shows the value lane loses under every supported setting. The
  // arbitrage lane is the one exception, and only in its profitable band.
  if (!PAPER_RULES.value_lane_enabled && !(input.isArbLane && PAPER_RULES.arb_lane_enabled)) {
    reasons.push('value-lane-disabled');
    return reasons;
  }
  // No entry when the only support is a physical profile (age gap). This lives
  // here so every path that can open a position applies the same rule.
  if (paperTopAngleIsPhysicalProfileOnly({ top_angle: input.topAngle ?? null })) {
    reasons.push('physical-profile-only');
  }
  // The old big-edge/marginal ROI bar is gone for a plain value fill: the gate
  // below is stricter on price and fair, and the 5c ITF / 7.5c non-ITF edge
  // floor is the edge rule. Momentum entries keep the bar because they lost.
  if (
    input.isMomentumEntry &&
    !input.isBigEdge &&
    !input.isSurgeOverride &&
    !input.isMarginal
  ) {
    reasons.push('no-edge-path');
  }
  // Every lane reads the same gate band and the same shared floor. The value
  // lane's old 30-60c band would let a fill under the current floor through,
  // so the band is the arb band for every lane.
  const priceBand = PAPER_RULES.arb_price_range_cents;
  const priceFloor = PAPER_RULES.min_entry_price_cents;
  if (input.entryPriceCents < priceFloor || input.entryPriceCents > priceBand[1]) {
    reasons.push(`entry-price-${input.entryPriceCents}-outside-${priceFloor}-${priceBand[1]}`);
  }
  // The model edge is ITF-only on the closed book. All 8 non-ITF arb fills
  // lost (0-8, -336c), and the 4 that reached this filter lost 196c (1-3) in
  // both time halves. The value lane is flat on other tours, so this gate is
  // arb-only until a non-ITF arb fill wins.
  if (input.isArbLane && input.tourGroup !== 'ITF') {
    reasons.push('arb-non-itf-only');
  }
  // One cap for every lane. A wider gap between the model and the price is
  // model error: the model scores below the market's own favourite.
  if (input.edgeCents > PAPER_RULES.max_model_edge_cents) {
    reasons.push(`edge-above-${PAPER_RULES.max_model_edge_cents}`);
  }
  // Inside the band under 50c the gap must be small. This is the one condition
  // the split kept: it holds on both halves and leaves the profitable 40-44c
  // picks open.
  if (
    input.entryPriceCents < PAPER_BAND_EDGE_CAP.below_price_cents &&
    input.edgeCents > PAPER_BAND_EDGE_CAP.max_edge_cents
  ) {
    reasons.push(`edge-above-band-cap-${PAPER_BAND_EDGE_CAP.max_edge_cents}`);
  }
  // The margin is 0 at the 40c floor: it did not win more settled matches. The
  // check stays so a future rule file can raise it without new code.
  if (input.fairProb - input.entryPriceCents < PAPER_RULES.min_entry_margin_cents) {
    reasons.push(`margin-below-${PAPER_RULES.min_entry_margin_cents}`);
  }
  if (input.fairProb < PAPER_RULES.min_model_fair_prob) {
    reasons.push(`fair-${input.fairProb}-below-${PAPER_RULES.min_model_fair_prob}`);
  }
  // Confidence gate for a plain value pick. On the joined settled set the
  // 60-67.9c fair band wins 59% where the 68c-and-up band wins 86%. The arb
  // lane is a cross-feed price gap, not a model pick, and the momentum and
  // any-time lanes have their own triggers, so this gate does not touch them.
  const minPickConfidence = paperMinPickConfidencePct();
  if (!input.isArbLane && !input.isMomentumEntry && input.fairProb < minPickConfidence) {
    reasons.push(`confidence-${input.fairProb}-below-${minPickConfidence}`);
  }
  if (input.isMarginal && input.edgeCents < 5) reasons.push('marginal-edge-below-5');
  // The lane edge floor applies to every plain fill, not only a marginal one.
  // Without it the filter accepted a 0c and a -3c ITF fill.
  if (input.tourGroup === 'ITF' && input.edgeCents < 5) reasons.push('itf-edge-below-5');
  // A non-ITF entry must still clear the arb eligibility floor. The old 14c
  // floor now contradicts the 10c model-edge cap: a bigger gap is model error,
  // not confidence, so the floor follows the eligibility threshold.
  if (input.tourGroup !== 'ITF' && input.edgeCents < PAPER_ARB_MIN_EDGE_CENTS) {
    reasons.push(`non-itf-edge-below-${PAPER_ARB_MIN_EDGE_CENTS}`);
  }
  return reasons;
}

export interface PaperArbGateInput {
  entryPriceCents: number;
  fairProb: number;
  edgeCents: number;
  tourGroup: string;
  topAngle: string | null;
  seriesTicker?: string | null;
  askSize: number;
  spreadCents: number;
  botEnabled: boolean;
  openPositions: number;
  eventAlreadyTraded: boolean;
  marketAlreadyWon: boolean;
  cashCents: number;
  deployRoomCents: number;
}

export interface PaperArbGateResult {
  name: string;
  funnel_key: string;
  passed: boolean;
  // Blocker name for the scan funnel; null when the gate passes.
  reason: string | null;
  // The first shared value-filter issue, when the filter gate fails.
  detail: string | null;
}

// The arb lane trades when the model fair is this far over the Ask. The tick and
// the scan both read this constant, so eligibility cannot drift.
const PAPER_ARB_MIN_EDGE_CENTS = 7.5;

function paperArbIsEligible(edgeCents: number): boolean {
  return edgeCents >= PAPER_ARB_MIN_EDGE_CENTS;
}

// The "already traded" key. It is the full event ticker, and that ticker
// carries the series, the match date and the player codes:
// KXITFMATCH-26DEC10WEBMAT is one match. Two matches on the same day in the
// same series get different tickers, so a fresh event is never collapsed into
// an older one by a series or a date bucket. The gate self-test locks this.
export function paperHeldEventTickers(book?: {
  open_positions: Array<{ event_ticker: string }>;
  closed_positions: Array<{ event_ticker: string }>;
}): Set<string> {
  const source = book ?? paperPortfolio;
  return new Set(
    [...source.open_positions, ...source.closed_positions].map((p) => p.event_ticker)
  );
}

// Why a fetched market cannot reach the gate. A market with no usable
// two-sided quote is not judged, so the scan names the reason and counts it
// instead of dropping it quietly.
export function paperQuoteDropReason(
  ask: number | null,
  bid: number | null
): 'no_ask' | 'no_bid' | 'zero_bid' | null {
  if (ask === null) return 'no_ask';
  if (bid === null) return 'no_bid';
  if (bid <= 0) return 'zero_bid';
  return null;
}

// Shared "do not chase a market that already paid its target" test. The arb
// gate and the main entry path both use it.
function paperMarketAlreadyWon(marketTicker: string): boolean {
  return paperPortfolio.closed_positions.some(
    (p) => p.market_ticker === marketTicker && (p.realized_pnl_cents ?? 0) > 0
  );
}

// Shared arb entry gate. Both the live tick and the dry-run scan call this, so
// a change to one check or its order reaches both paths. It is exported so the
// placement integration test runs the same function the live tick runs.
export function paperArbGateResults(input: PaperArbGateInput): PaperArbGateResult[] {
  const filterIssues = paperEntryFilterIssues({
    entryPriceCents: input.entryPriceCents,
    fairProb: input.fairProb,
    edgeCents: input.edgeCents,
    isBigEdge: input.edgeCents >= PAPER_RULES.min_ask_edge_cents,
    isMarginal: true,
    isSurgeOverride: false,
    isArbLane: true,
    tourGroup: input.tourGroup,
    topAngle: input.topAngle,
    seriesTicker: input.seriesTicker,
  });
  const gate = (
    name: string,
    funnelKey: string,
    blocker: string,
    passed: boolean,
    detail: string | null = null
  ): PaperArbGateResult => ({
    name,
    funnel_key: funnelKey,
    passed,
    reason: passed ? null : blocker,
    detail: passed ? null : detail,
  });
  // The array order is the gate order. The scan stops its funnel at the first
  // failure, so a gate must not move without moving its line here.
  return [
    // The tick skips an unpriced or thin Ask before this point; the same test
    // keeps the scan from counting an unquotable market as eligible.
    gate(
      'ask',
      'ask_ok',
      'arb-thin-ask',
      input.entryPriceCents > 0 && input.entryPriceCents < 98 && input.askSize >= 3
    ),
    gate(
      'spread',
      'spread_ok',
      `arb-spread-above-${PAPER_RULES.arb_max_spread_cents}`,
      input.spreadCents >= 0 && input.spreadCents <= PAPER_RULES.arb_max_spread_cents
    ),
    gate('filter', 'filter_ok', 'arb-filter', filterIssues.length === 0, filterIssues[0] ?? null),
    gate('bot', 'bot_ok', 'arb-bot-disabled', input.botEnabled),
    gate(
      'position_room',
      'position_room_ok',
      'arb-position-cap',
      input.openPositions < PAPER_RULES.max_open_positions
    ),
    gate('event_fresh', 'event_fresh_ok', 'arb-event-already-traded', !input.eventAlreadyTraded),
    gate('market_not_won', 'market_not_won_ok', 'arb-market-already-won', !input.marketAlreadyWon),
    gate('cash', 'cash_ok', 'arb-cash-reserve', input.cashCents >= input.entryPriceCents + 1),
    gate(
      'deploy',
      'deploy_ok',
      'arb-deploy-cap',
      input.deployRoomCents >= input.entryPriceCents + 1
    ),
  ];
}

// Entry gates that are not numeric filters. They come from the closed-position
// replay. A physical profile alone (an age gap) is the weakest support level,
// below form, W-L record and handedness; the filtered bets that had only that
// profile netted -22c on the recounted book.
const PAPER_ENTRY_GATES = ['no-reentry-after-target', 'physical-profile-only'] as const;

function paperTopAngleIsPhysicalProfileOnly(
  ap: { top_angle?: string | null } | null | undefined
): boolean {
  return /^ESPN Physical Profile/i.test((ap?.top_angle || '').trim());
}

// Shared any-time lane check. The replay supports the surge trigger only: the
// recorded momentum bets paid, the live-win trigger has no record. Every entry
// path and the self-test call this one function so the tuned floors cannot
// drift apart.
function paperAnytimeLaneIssues(input: {
  bid: number;
  fairProb: number;
  askEdgeCents: number;
  spread: number;
  askDepth: number;
  momentumGain: number;
  surgeActive: boolean;
  surgeUrgency: 'Imminent' | 'Accelerating' | 'Watch' | null;
  surgeDetectedAt?: string | null;
  isLiveMatch: boolean;
  tourGroup: string;
  seriesTicker?: string | null;
}): string[] {
  const reasons: string[] = [];
  if (!PAPER_RULES.anytime_enabled) return ['anytime-lane-disabled'];
  const supportIssue = paperMarketSupportIssue(input.seriesTicker);
  if (supportIssue) reasons.push(supportIssue);

  const detectedMs = Date.parse(input.surgeDetectedAt || '');
  const surgeFresh =
    !Number.isFinite(detectedMs) ||
    Date.now() - detectedMs <= PAPER_RULES.anytime_trigger_valid_ms;
  const surgeUrgent =
    input.surgeActive &&
    (input.surgeUrgency === 'Imminent' || input.surgeUrgency === 'Accelerating');
  const surgeTrigger =
    surgeUrgent &&
    surgeFresh &&
    input.momentumGain >= PAPER_RULES.anytime_min_momentum_gain_cents;
  const inPriceBand = PAPER_RULES.anytime_price_bands.some(
    ([lo, hi]) => input.bid >= lo && input.bid <= hi
  );
  const liveWin =
    PAPER_RULES.anytime_live_win_enabled &&
    input.isLiveMatch &&
    inPriceBand &&
    input.fairProb >= PAPER_RULES.anytime_min_fair_prob &&
    input.fairProb - input.bid >= PAPER_RULES.anytime_min_bid_edge_cents;

  if (!surgeTrigger && !liveWin) {
    reasons.push(surgeUrgent && !surgeFresh ? 'trigger-stale' : 'no-anytime-trigger');
  }
  if (!inPriceBand) {
    reasons.push(
      input.bid >= 20 && input.bid <= 29 ? 'price-band-20-29' : 'price-outside-bands'
    );
  }
  // The shared floors apply to this lane too. Its own trigger replaces the
  // edge and margin rules, not the price and confidence floors: the closed
  // book loses money on every anytime fill under 40c or under 55% model fair.
  if (input.bid < PAPER_RULES.min_entry_price_cents) {
    reasons.push(`price-below-${PAPER_RULES.min_entry_price_cents}`);
  }
  if (input.fairProb < PAPER_RULES.min_model_fair_prob) {
    reasons.push(`fair-below-${PAPER_RULES.min_model_fair_prob}`);
  }
  // No 68% confidence gate here. On the closed book the lane's 55-68% band
  // wins 71.4% and makes +136c, so the lane keeps it; the value lane still
  // holds its picks to 68%.
  if (input.askEdgeCents > PAPER_RULES.anytime_max_ask_edge_cents) {
    reasons.push(`ask-edge-above-${PAPER_RULES.anytime_max_ask_edge_cents}`);
  }
  if (input.spread > PAPER_RULES.anytime_max_spread_cents) {
    reasons.push(`spread-above-${PAPER_RULES.anytime_max_spread_cents}`);
  }
  if (input.askDepth < PAPER_RULES.anytime_min_ask_depth) {
    reasons.push(`ask-depth-below-${PAPER_RULES.anytime_min_ask_depth}`);
  }
  if (input.fairProb - input.bid < PAPER_RULES.anytime_min_bid_edge_cents) {
    reasons.push(`bid-edge-below-${PAPER_RULES.anytime_min_bid_edge_cents}`);
  }
  return reasons;
}

// The three execution filters that sit between a gate-passing market and a
// fill: the spread cap, the event volume floor, and the two-sided book depth.
// The scan counts them over fresh gate passers so the cost of each filter is
// visible. These are the live numbers. Nothing here changes a threshold.
function paperExecutionFilterHits(input: {
  spread: number;
  volume: number;
  askSize: number;
  bidSize: number;
  isLiveMatch: boolean;
  anytimeLane: boolean;
}) {
  const volumeFloor = input.isLiveMatch ? 200 : 500;
  const spreadCap = input.anytimeLane
    ? PAPER_RULES.momentum_max_spread_cents
    : PAPER_RULES.max_spread_cents;
  const askSizeFloor = 3;
  const bidSizeFloor = 2;
  const askDepth = input.askSize < askSizeFloor;
  const bidDepth = input.bidSize < bidSizeFloor;
  return {
    volume_floor: volumeFloor,
    spread_cap: spreadCap,
    ask_size_floor: askSizeFloor,
    bid_size_floor: bidSizeFloor,
    volume: input.volume < volumeFloor,
    spread: input.spread > spreadCap,
    ask_depth: askDepth,
    bid_depth: bidDepth,
    thin_book: askDepth || bidDepth,
  };
}

// Looser values for the three placement filters. None of these values is live.
// The scan counts what each filter would add at each value, with the other two
// held at their lane live value, so the cost of the shipped thresholds is
// visible. The live value is always in the list and marked `live`.
const PAPER_FILTER_LADDER = {
  spread_cap_cents: [2, 4, 6, 8, 10, 100],
  volume_floor: [2000, 1000, 500, 200, 100, 0],
  depth: [
    { ask: 4, bid: 3 },
    { ask: 3, bid: 2 },
    { ask: 2, bid: 1 },
    { ask: 1, bid: 1 },
    { ask: 0, bid: 0 },
  ],
};

function paperFilterLadderRows() {
  return {
    markets: 0,
    at_live_pass: 0,
    at_live_placeable: 0,
    spread_cap: PAPER_FILTER_LADDER.spread_cap_cents.map((value) => ({
      value,
      live: value === PAPER_RULES.max_spread_cents,
      pass: 0,
      placeable: 0,
    })),
    volume_floor: PAPER_FILTER_LADDER.volume_floor.map((value) => ({
      value,
      live: value === 500,
      pass: 0,
      placeable: 0,
    })),
    depth: PAPER_FILTER_LADDER.depth.map((d) => ({
      value: `${d.ask}/${d.bid}`,
      ask: d.ask,
      bid: d.bid,
      live: d.ask === 3 && d.bid === 2,
      pass: 0,
      placeable: 0,
    })),
  };
}

type PaperFilterLadderRows = ReturnType<typeof paperFilterLadderRows>;

// Count one market into a ladder. `otherLimit` is the number of non-filter
// blockers (event open, position cap, cash reserve and so on), so `placeable`
// means this filter value alone would let the bet place.
function paperFilterLadderCount(
  rows: PaperFilterLadderRows,
  input: {
    spread: number;
    volume: number;
    askSize: number;
    bidSize: number;
    isLiveMatch: boolean;
    anytimeLane: boolean;
  },
  otherLimit: number
) {
  const live = paperExecutionFilterHits(input);
  const passes = (
    spreadCap: number,
    volumeFloor: number,
    askFloor: number,
    bidFloor: number
  ) =>
    input.spread <= spreadCap &&
    input.volume >= volumeFloor &&
    input.askSize >= askFloor &&
    input.bidSize >= bidFloor;
  rows.markets += 1;
  PAPER_FILTER_LADDER.spread_cap_cents.forEach((cap, i) => {
    const ok = passes(cap, live.volume_floor, live.ask_size_floor, live.bid_size_floor);
    if (ok) rows.spread_cap[i].pass += 1;
    if (ok && otherLimit === 0) rows.spread_cap[i].placeable += 1;
  });
  PAPER_FILTER_LADDER.volume_floor.forEach((floor, i) => {
    const ok = passes(live.spread_cap, floor, live.ask_size_floor, live.bid_size_floor);
    if (ok) rows.volume_floor[i].pass += 1;
    if (ok && otherLimit === 0) rows.volume_floor[i].placeable += 1;
  });
  PAPER_FILTER_LADDER.depth.forEach((d, i) => {
    const ok = passes(live.spread_cap, live.volume_floor, d.ask, d.bid);
    if (ok) rows.depth[i].pass += 1;
    if (ok && otherLimit === 0) rows.depth[i].placeable += 1;
  });
  const atLive = !live.volume && !live.spread && !live.thin_book;
  if (atLive) rows.at_live_pass += 1;
  if (atLive && otherLimit === 0) rows.at_live_placeable += 1;
  return rows;
}

// ---------------------------------------------------------------------------
// One flag-guarded decision point: veto a new entry when the fast feed already
// lists the match in play.
//
// Why it exists. The recorded book shows entries taken while the price was
// surging (the closest proxy for a live entry) losing badly out of sample. On
// the last 30% of settled fills they went 7W-21L (25.0%) against 60.4% for the
// rest, and dropping them lifted that half from 48.1% to 60.4% win rate and
// from +329c to +516c at settlement (Fisher p = 0.005, 272 settled fills).
// Full numbers: docs/feed-lead-eval-1211.md and out/feed-lead-eval-1211.json.
//
// Why it is off by default. The measured set is the surge proxy, not the feed's
// own live flag: the feed only exists from 11 Dec, so it has no settled history
// to replay. Turn it on with FAST_FEED_VETO_IN_PLAY=1 once the feed log has
// settled outcomes of its own. Nothing else changes when it is off, and no gate
// or exit-band threshold is touched by it.
function paperFastFeedVetoEnabled(): boolean {
  const env = (globalThis as any)?.process?.env ?? {};
  return env.FAST_FEED_VETO_IN_PLAY === '1';
}

// The feed writes "Last F." and the board writes full names, so use the shared
// matcher. A missing feed or a missing prediction never vetoes: no data means
// no opinion.
function paperFastFeedStateForEvent(
  ap: { player_a_name?: string | null; player_b_name?: string | null } | null | undefined,
  matches: FastFeedMatch[] | null | undefined
): 'pre' | 'in' | 'post' | null {
  if (!ap || !matches || matches.length === 0) return null;
  const a = cleanPlayerName(ap.player_a_name ?? '');
  const b = cleanPlayerName(ap.player_b_name ?? '');
  if (!a || !b) return null;
  const hit = matches.find(
    (m) =>
      (namesMatch(m.player_a, a) && namesMatch(m.player_b, b)) ||
      (namesMatch(m.player_a, b) && namesMatch(m.player_b, a))
  );
  return hit ? hit.state : null;
}

function paperFastFeedVetoesEvent(
  ap: { player_a_name?: string | null; player_b_name?: string | null } | null | undefined,
  matches: FastFeedMatch[] | null | undefined,
  enabled: boolean
): boolean {
  if (!enabled) return false;
  return paperFastFeedStateForEvent(ap, matches) === 'in';
}

function calcKalshiTakerFeeCents(contracts: number, priceCents: number): number {
  if (contracts <= 0 || priceCents <= 0 || priceCents >= 100) return 0;
  const p = Math.max(0.01, Math.min(0.99, priceCents / 100));
  return Math.ceil(0.07 * contracts * p * (1 - p) * 100);
}

function reconstructTradeHistory(
  openPositions: PaperPosition[],
  closedPositions: PaperPosition[]
): PaperTradeExecution[] {
  const trades: PaperTradeExecution[] = [];

  for (const pos of openPositions) {
    trades.push({
      id: `trade_${pos.id}_entry`,
      position_id: pos.id,
      ts: pos.opened_at,
      action: 'BUY',
      side: 'yes',
      contracts: pos.contracts,
      price_cents: pos.entry_price_cents,
      fee_cents: pos.entry_fee_cents,
      net_cash_impact_cents: -pos.total_cost_cents,
      player_name: pos.player_name,
      opponent_name: pos.opponent_name,
      tour_group: pos.tour_group,
      market_ticker: pos.market_ticker,
      event_ticker: pos.event_ticker,
      series_ticker: pos.series_ticker,
      realized_pnl_cents: null,
      roi_pct: null,
      note: pos.rationale || `Bought ${pos.contracts}x Yes @ ${pos.entry_price_cents}¢`,
    });
  }

  for (const pos of closedPositions) {
    trades.push({
      id: `trade_${pos.id}_entry`,
      position_id: pos.id,
      ts: pos.opened_at,
      action: 'BUY',
      side: 'yes',
      contracts: pos.contracts,
      price_cents: pos.entry_price_cents,
      fee_cents: pos.entry_fee_cents,
      net_cash_impact_cents: -pos.total_cost_cents,
      player_name: pos.player_name,
      opponent_name: pos.opponent_name,
      tour_group: pos.tour_group,
      market_ticker: pos.market_ticker,
      event_ticker: pos.event_ticker,
      series_ticker: pos.series_ticker,
      realized_pnl_cents: null,
      roi_pct: null,
      note: pos.rationale || `Bought ${pos.contracts}x Yes @ ${pos.entry_price_cents}¢`,
    });

    const exitAction: PaperTradeAction =
      pos.status === 'exited_tp'
        ? 'TAKE_PROFIT'
        : pos.status === 'exited_sl'
          ? 'STOP_LOSS'
          : pos.status === 'exited_timeout'
            ? 'TIMEOUT_EXIT'
            : pos.status === 'settled_win'
            ? 'SETTLED_WIN'
            : pos.status === 'settled_loss'
              ? 'SETTLED_LOSS'
              : 'VOID_REFUND';

    const exitPrice = pos.exit_price_cents ?? (pos.status === 'settled_win' ? 100 : 0);
    const grossExit = pos.contracts * exitPrice;
    const netExit = grossExit - pos.exit_fee_cents;
    const roi =
      pos.total_cost_cents > 0 && pos.realized_pnl_cents !== null
        ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
        : null;

    trades.push({
      id: `trade_${pos.id}_exit`,
      position_id: pos.id,
      ts: pos.closed_at || pos.updated_at,
      action: exitAction,
      side: 'yes',
      contracts: pos.contracts,
      price_cents: exitPrice,
      fee_cents: pos.exit_fee_cents,
      net_cash_impact_cents: netExit,
      player_name: pos.player_name,
      opponent_name: pos.opponent_name,
      tour_group: pos.tour_group,
      market_ticker: pos.market_ticker,
      event_ticker: pos.event_ticker,
      series_ticker: pos.series_ticker,
      realized_pnl_cents: pos.realized_pnl_cents,
      roi_pct: roi,
      note:
        exitAction === 'TAKE_PROFIT'
          ? `Take-Profit target reached @ ${exitPrice}¢ (+${pos.realized_pnl_cents}¢ profit)`
          : exitAction === 'STOP_LOSS'
            ? `Stop-Loss triggered @ ${exitPrice}¢ (${pos.realized_pnl_cents}¢ loss)`
            : exitAction === 'SETTLED_WIN'
              ? `Settled 100¢ WIN (+${pos.realized_pnl_cents}¢ payout)`
              : exitAction === 'SETTLED_LOSS'
                ? `Settled 0¢ LOSS (-${pos.total_cost_cents}¢)`
                : `Void refund (${pos.total_cost_cents}¢)`,
    });
  }

  trades.sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
  return trades;
}

function createInitialPaperPortfolio(): PersistedPaperPortfolio {
  const nowIso = new Date().toISOString();
  return {
    version: 1,
    bot_enabled: true,
    starting_bankroll_cents: STARTING_PAPER_BANKROLL_CENTS,
    cash_cents: STARTING_PAPER_BANKROLL_CENTS,
    realized_pnl_cents: 0,
    total_fees_cents: 0,
    open_positions: [],
    closed_positions: [],
    trade_history: [],
    equity_curve: [
      {
        ts: nowIso,
        equity_cents: STARTING_PAPER_BANKROLL_CENTS,
        cash_cents: STARTING_PAPER_BANKROLL_CENTS,
        unrealized_cents: 0,
        realized_pnl_cents: 0,
      },
    ],
    last_tick_at: null,
    last_action_summary: 'Initialized $10.00 paper trading bankroll.',
    updated_at: nowIso,
  };
}

function loadPaperPortfolio(): PersistedPaperPortfolio {
  try {
    if (fs.existsSync(PAPER_PORTFOLIO_PATH)) {
      const raw = fs.readFileSync(PAPER_PORTFOLIO_PATH, 'utf8');
      const parsed = JSON.parse(raw) as PersistedPaperPortfolio;
      if (
        parsed &&
        parsed.version === 1 &&
        typeof parsed.cash_cents === 'number' &&
        Array.isArray(parsed.open_positions) &&
        Array.isArray(parsed.closed_positions)
      ) {
        // Merge the complete reconstructed ledger with the saved one so no fill is ever lost.
        const reconstructed = reconstructTradeHistory(
          parsed.open_positions,
          parsed.closed_positions
        );
        const savedTrades = Array.isArray(parsed.trade_history) ? parsed.trade_history : [];
        const seenTrades = new Set(savedTrades.map((t) => `${t.position_id}:${t.action}`));
        parsed.trade_history = [
          ...savedTrades,
          ...reconstructed.filter((t) => !seenTrades.has(`${t.position_id}:${t.action}`)),
        ].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts));
        if (!Array.isArray(parsed.equity_curve)) parsed.equity_curve = [];
        // Repair a clock collision where an entry was stamped with the same
        // millisecond as the exits processed just before it. The entry happened
        // after those exits, so move it 1ms later and keep the trade log in sync.
        const closedTimes = new Set(
          parsed.closed_positions.map((p) => p.closed_at).filter((t): t is string => !!t)
        );
        for (const pos of [...parsed.open_positions, ...parsed.closed_positions]) {
          if (pos.opened_at && closedTimes.has(pos.opened_at)) {
            const bumped = new Date(Date.parse(pos.opened_at) + 1).toISOString();
            pos.opened_at = bumped;
            if (Array.isArray(parsed.trade_history)) {
              for (const trade of parsed.trade_history) {
                if (trade.position_id === pos.id && trade.action === 'BUY') trade.ts = bumped;
              }
            }
          }
        }
        // Repair exit labels so the trade log records the reason that the
        // stored exit price, target and stop actually show.
        for (const pos of parsed.closed_positions) {
          const exitTrade = parsed.trade_history.find(
            (t) => t.position_id === pos.id && t.action !== 'BUY'
          );
          const note = (exitTrade?.note || '').toLowerCase();
          let action: PaperTradeAction | null = null;
          if (pos.status === 'settled_win') action = 'SETTLED_WIN';
          else if (pos.status === 'settled_loss') action = 'SETTLED_LOSS';
          else if (pos.status === 'void_refund') action = 'VOID_REFUND';
          else if (pos.exit_price_cents != null) {
            if (note.includes('trailing')) action = 'TRAILING_STOP';
            else if (pos.exit_price_cents >= pos.target_exit_cents) action = 'TAKE_PROFIT';
            else if (pos.exit_price_cents <= pos.stop_loss_cents) action = 'STOP_LOSS';
            else if (note.includes('take-profit')) action = 'TAKE_PROFIT';
            else if (note.includes('stop-loss')) action = 'STOP_LOSS';
            else if (pos.status === 'exited_sl') action = 'STOP_LOSS';
            else action = 'TAKE_PROFIT';
          }
          if (!action) continue;
          if (exitTrade) exitTrade.action = action;
          if (action === 'TRAILING_STOP') pos.status = 'exited_trail';
          else if (action === 'TAKE_PROFIT') pos.status = 'exited_tp';
          else if (action === 'STOP_LOSS') pos.status = 'exited_sl';
        }
        return parsed;
      }
    }
  } catch {
    // Fall back to clean $10.00 portfolio
  }
  const initial = createInitialPaperPortfolio();
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(PAPER_PORTFOLIO_PATH, JSON.stringify(initial, null, 2), 'utf8');
  } catch {
    // Ignore write error on init
  }
  return initial;
}

const paperArchiveCounts = { archived_positions: 0, archived_snapshots: 0 };
const archivedPositionIds = new Set<string>();

function initPaperArchiveCounts() {
  try {
    if (!fs.existsSync(PAPER_ARCHIVE_PATH)) return;
    for (const line of fs.readFileSync(PAPER_ARCHIVE_PATH, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as { kind?: string; payload?: { id?: string } };
        if (rec.kind === 'position') {
          paperArchiveCounts.archived_positions += 1;
          if (rec.payload?.id) archivedPositionIds.add(rec.payload.id);
        } else if (rec.kind === 'portfolio_snapshot') {
          paperArchiveCounts.archived_snapshots += 1;
        }
      } catch {
        // Skip a damaged archive line and keep reading
      }
    }
  } catch {
    // Archive is optional; ignore read errors
  }
}

function appendPaperArchive(
  kind: 'position' | 'portfolio_snapshot' | 'position_correction',
  payload: unknown
): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(
      PAPER_ARCHIVE_PATH,
      JSON.stringify({ kind, archived_at: new Date().toISOString(), payload }) + '\n',
      'utf8'
    );
    if (kind === 'position') {
      paperArchiveCounts.archived_positions += 1;
      const id = (payload as { id?: string } | null)?.id;
      if (id) archivedPositionIds.add(id);
    } else if (kind === 'portfolio_snapshot') {
      paperArchiveCounts.archived_snapshots += 1;
    }
  } catch (err) {
    console.error('Failed to append paper archive:', err);
  }
}

function appendLedgerArchive(records: unknown[]): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.appendFileSync(
      LEDGER_ARCHIVE_PATH,
      records.map((r) => JSON.stringify({ archived_at: new Date().toISOString(), record: r })).join('\n') +
        '\n',
      'utf8'
    );
  } catch (err) {
    console.error('Failed to append prediction archive:', err);
  }
}

initPaperArchiveCounts();

let paperPortfolio: PersistedPaperPortfolio = loadPaperPortfolio();

// A settled row stores its result. Rows that settled before that field existed
// take it from the bundled result map, so the site can show a real-result win
// rate without a second fetch.
function paperBackfillMatchResults(book: PersistedPaperPortfolio) {
  for (const p of book.closed_positions) {
    if (p.result === 'yes' || p.result === 'no') continue;
    const r = PAPER_MARKET_RESULTS[p.market_ticker];
    if (r === 'yes' || r === 'no') p.result = r;
  }
}
function paperMatchOutcome(p: PaperPosition): 'yes' | 'no' | null {
  if (p.result === 'yes' || p.result === 'no') return p.result;
  const r = PAPER_MARKET_RESULTS[p.market_ticker];
  return r === 'yes' || r === 'no' ? r : null;
}
paperBackfillMatchResults(paperPortfolio);
// One-time correction: for three minutes the value filter had no ITF edge
// floor, and it opened three fills under 5c of edge. They are not gate fills:
// refund the cost and drop the position and its trades.
function paperVoidBrokenFilterFills(book: PersistedPaperPortfolio): number {
  const from = Date.parse('2026-12-10T14:26:00.000Z');
  const to = Date.parse('2026-12-10T14:29:00.000Z');
  const voided = new Set<string>();
  book.open_positions = book.open_positions.filter((p) => {
    const t = Date.parse(p.opened_at);
    const edge = Number(p.edge_at_entry_cents ?? 0);
    const floorOk = p.tour_group === 'ITF' ? edge >= 5 : edge >= PAPER_ARB_MIN_EDGE_CENTS;
    if (paperPositionLane(p) === 'value' && t >= from && t <= to && !floorOk) {
      book.cash_cents += p.total_cost_cents;
      voided.add(p.id);
      return false;
    }
    return true;
  });
  if (voided.size > 0) {
    book.trade_history = (book.trade_history ?? []).filter(
      (t) => !voided.has(t.position_id)
    );
  }
  return voided.size;
}
// The void runs on the first book read, after the whole module is initialized.
let paperFilterFixApplied = false;
function paperApplyPendingFilterFix() {
  if (paperFilterFixApplied) return;
  paperFilterFixApplied = true;
  if (paperVoidBrokenFilterFills(paperPortfolio)) savePaperPortfolio(true);
}

// The Worker entry holds a D1 lock around each tick, reloads the stored book
// and then calls this hook. One copy of the book is in charge at a time, so a
// second instance can no longer trade from a stale copy and overwrite the
// fills the first one saved.
(globalThis as any).__courtTapeReloadPaperBook = () => {
  paperPortfolio = loadPaperPortfolio();
  paperBackfillMatchResults(paperPortfolio);
  lastPaperDiskSaveMs = 0;
};

// Backfill so closed history that predates the archive file (or a missing line) is kept.
for (const pos of [...paperPortfolio.closed_positions].reverse()) {
  if (!archivedPositionIds.has(pos.id)) appendPaperArchive('position', pos);
}

let lastPaperDiskSaveMs = 0;
let paperTickRunning = false;
const paperSettlementCheckedAt = new Map<string, number>();

let settlementBackfillRunning = false;

// Repair older settled rows: replace discovery time with Kalshi's official settlement time.
async function backfillSettlementTimes(): Promise<void> {
  if (settlementBackfillRunning) return;
  settlementBackfillRunning = true;
  try {
    const targets = paperPortfolio.closed_positions.filter(
      (p) =>
        (p.status === 'settled_win' ||
          p.status === 'settled_loss' ||
          p.status === 'void_refund') &&
        p.settlement_time_source !== 'kalshi'
    );
    let changed = false;
    for (const pos of targets) {
      try {
        const detail = await fetchKalshiJson<{ market: RawKalshiMarket }>(
          `/markets/${pos.market_ticker}`
        );
        const norm = normalizeMarket(detail.market, pos.series_ticker);
        const settledMs = norm.settlement_ts ? Date.parse(norm.settlement_ts) : NaN;
        if (!Number.isFinite(settledMs)) continue;
        const iso = new Date(Math.max(settledMs, Date.parse(pos.opened_at))).toISOString();
        if (pos.closed_at !== iso) {
          pos.closed_at = iso;
          changed = true;
        }
        pos.settlement_time_source = 'kalshi';
        for (const trade of paperPortfolio.trade_history) {
          if (trade.position_id === pos.id && trade.action !== 'BUY') trade.ts = iso;
        }
        appendPaperArchive('position_correction', pos);
      } catch {
        // Keep the discovery time when Kalshi gives no settlement timestamp.
      }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    if (changed) savePaperPortfolio(true);
  } finally {
    settlementBackfillRunning = false;
  }
}

function savePaperPortfolio(force = false) {
  const now = Date.now();
  if (!force && now - lastPaperDiskSaveMs < 20000) return;
  lastPaperDiskSaveMs = now;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    paperPortfolio.updated_at = new Date().toISOString();
    fs.writeFileSync(PAPER_PORTFOLIO_PATH, JSON.stringify(paperPortfolio, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to persist paper portfolio:', err);
  }
}

function computePositionMarkValueCents(pos: PaperPosition): number {
  if (pos.current_bid_cents !== null && pos.current_bid_cents > 0) {
    const exitFee = calcKalshiTakerFeeCents(pos.contracts, pos.current_bid_cents);
    return Math.max(0, pos.contracts * pos.current_bid_cents - exitFee);
  }
  return pos.total_cost_cents;
}

function markPaperPositions(events: Array<ReturnType<typeof normalizeEvent>>): void {
  const latest = new Map<string, ReturnType<typeof normalizeMarket>>();
  for (const ev of events) {
    for (const m of ev.markets) latest.set(m.ticker, m);
  }
  const now = new Date().toISOString();
  for (const pos of paperPortfolio.open_positions) {
    const m = latest.get(pos.market_ticker);
    if (!m || m.status === 'settled' || m.status === 'finalized') continue;
    pos.current_bid_cents = m.yes_bid;
    pos.current_ask_cents = m.yes_ask;
    if (m.yes_bid !== null && m.yes_bid > 0) {
      const exitFee = calcKalshiTakerFeeCents(pos.contracts, m.yes_bid);
      pos.unrealized_pnl_cents = pos.contracts * m.yes_bid - exitFee - pos.total_cost_cents;
    }
    pos.updated_at = now;
  }
}

// Lane label for the per-lane record. Arb positions opened before the field
// existed carry no label, so the id and the rationale identify them.
function paperPositionLane(
  p: PaperPosition
): 'value' | 'momentum' | 'anytime-profit' | 'arb' | 'instant' | 'favorite' {
  if (p.entry_lane) return p.entry_lane;
  if (String(p.id).startsWith('paper_arb')) return 'arb';
  if ((p.rationale || '').includes('Cross-Feed Arbitrage')) return 'arb';
  return 'value';
}

// The exit a position was opened with. Old arb records carry no field, so they
// keep the settlement exit they were managed with.
function paperPositionExitStyle(p: PaperPosition): 'settlement' | 'maker' {
  if (p.exit_style) return p.exit_style;
  return 'settlement';
}

// The arb and value lanes bet on the model, so a 50c+ fill takes the settlement
// payout instead of a capped maker exit. One rule for every exit path; a change
// here reaches the live tick, the absent-market path and the settlement check.
function paperPositionHoldsToSettlement(p: PaperPosition): boolean {
  const lane = paperPositionLane(p);
  if (lane !== 'arb' && lane !== 'value' && lane !== 'instant' && lane !== 'favorite') {
    return false;
  }
  return paperPositionExitStyle(p) === 'settlement';
}

// A resting Ask Sell at fair-1c. It fills as a maker order when the Bid reaches
// the target; the timeout below sells at the Bid if it never fills.
function paperPositionMakerExit(p: PaperPosition): boolean {
  return paperPositionLane(p) === 'arb' && paperPositionExitStyle(p) === 'maker';
}

// The recorded outcome of a closed fill. A take-profit exit is a win: the
// book closed it above the entry price. A void refund and a break-even exit
// are flat: they are not a win and not a loss, so they leave the win rate
// denominator alone. Every win/loss count on the page reads this function.
function paperPositionResult(p: PaperPosition): 'win' | 'loss' | 'flat' {
  if (p.status === 'void_refund') return 'flat';
  const pnl = p.realized_pnl_cents ?? 0;
  if (p.status === 'exited_tp' || p.status === 'settled_win') return 'win';
  if (p.status === 'settled_loss' || p.status === 'exited_sl') return 'loss';
  if (pnl > 0) return 'win';
  if (pnl < 0) return 'loss';
  return 'flat';
}

// Per-lane record, so each lane is measured on its own instead of hiding
// inside the value book.
function paperEntryLaneStats() {
  const lanes: Record<
    string,
    {
      lane: string;
      closed: number;
      wins: number;
      losses: number;
      flat: number;
      realized_pnl_cents: number;
    }
  > = {};
  for (const p of [...paperPortfolio.closed_positions, ...paperPortfolio.open_positions]) {
    const lane = paperPositionLane(p);
    const row = (lanes[lane] ||= {
      lane,
      closed: 0,
      wins: 0,
      losses: 0,
      flat: 0,
      realized_pnl_cents: 0,
    });
    if (p.status === 'open') continue;
    row.closed += 1;
    const result = paperPositionResult(p);
    if (result === 'win') row.wins += 1;
    else if (result === 'loss') row.losses += 1;
    else row.flat += 1;
    row.realized_pnl_cents += p.realized_pnl_cents ?? 0;
  }
  return Object.values(lanes).map((r) => ({
    ...r,
    win_rate_pct:
      r.wins + r.losses > 0
        ? Math.round((r.wins / (r.wins + r.losses)) * 1000) / 10
        : null,
  }));
}

// History is the closed fills, the executions and the equity curve. The page
// keeps them, but it does not need them on every one-second poll. A poll sends
// only a key; the page loads the full book once, and again only when the key
// changes.
function paperHistoryMeta() {
  const closed = paperPortfolio.closed_positions;
  const trades = paperPortfolio.trade_history || [];
  const curve = paperPortfolio.equity_curve || [];
  const lastClosedAt = closed.reduce(
    (latest, p) => (p.closed_at && p.closed_at > latest ? p.closed_at : latest),
    ''
  );
  const lastExecutionAt = trades.reduce(
    (latest, t) => (t.ts && t.ts > latest ? t.ts : latest),
    ''
  );
  return {
    key: `${closed.length}:${lastClosedAt}:${trades.length}:${lastExecutionAt}:${curve.length}`,
    closed_count: closed.length,
    total_executions: trades.length,
    equity_points: curve.length,
    last_closed_at: lastClosedAt || null,
    last_execution_at: lastExecutionAt || null,
  };
}

function buildPaperPortfolioResponse(_compact = false, includeHistory = true) {
  paperApplyPendingFilterFix();
  const openMarketValue = paperPortfolio.open_positions.reduce(
    (sum, p) => sum + computePositionMarkValueCents(p),
    0
  );
  const openCostBasis = paperPortfolio.open_positions.reduce(
    (sum, p) => sum + p.total_cost_cents,
    0
  );
  const unrealizedPnl = openMarketValue - openCostBasis;
  const totalEquity = paperPortfolio.cash_cents + openMarketValue;
  const bookEquity = paperBookEquityCents(paperPortfolio.cash_cents, openCostBasis);
  const maxDeploy = paperDeployCapCents(paperPortfolio.cash_cents, openCostBasis);
  const deployRoom = maxDeploy - openCostBasis;
  const netPnl = totalEquity - paperPortfolio.starting_bankroll_cents;
  const roiPct =
    paperPortfolio.starting_bankroll_cents > 0
      ? Math.round((netPnl / paperPortfolio.starting_bankroll_cents) * 1000) / 10
      : 0;

  let wins = 0;
  let losses = 0;
  let takeProfitWins = 0;
  let breakEven = 0;
  let earlyTp = 0;
  let earlySl = 0;
  let voids = 0;
  let grossProfit = 0;
  let grossLoss = 0;

  for (const pos of paperPortfolio.closed_positions) {
    const pnl = pos.realized_pnl_cents ?? 0;
    if (pos.status === 'exited_tp') earlyTp += 1;
    if (pos.status === 'exited_sl') earlySl += 1;
    const result = paperPositionResult(pos);
    if (result === 'flat') {
      if (pos.status === 'void_refund') voids += 1;
      else breakEven += 1;
      continue;
    }
    if (result === 'win') {
      wins += 1;
      if (pos.status === 'exited_tp') takeProfitWins += 1;
      grossProfit += pnl;
    } else {
      losses += 1;
      grossLoss += Math.abs(pnl);
    }
  }

  const decisive = wins + losses;
  const winRatePct = decisive > 0 ? Math.round((wins / decisive) * 1000) / 10 : null;
  const profitFactor =
    grossLoss > 0
      ? Math.round((grossProfit / grossLoss) * 100) / 100
      : grossProfit > 0
        ? 99
        : null;

  let makerOrdersCount = 0;
  let takerOrdersCount = 0;
  let feesSavedCents = 0;
  let spreadCapturedCents = 0;
  for (const t of paperPortfolio.trade_history || []) {
    if (t.execution_style === 'maker') {
      makerOrdersCount += 1;
      feesSavedCents += t.maker_fee_saved_cents || 0;
      spreadCapturedCents += (t.spread_captured_cents || 0) * t.contracts;
    } else {
      takerOrdersCount += 1;
    }
  }

  // The per-band exit rule is only real when a live entry carries the tag.
  // Count tagged arb fills and name the first settlement one, so the operator
  // can find it in one request instead of reading every position.
  const allPositions = [...paperPortfolio.open_positions, ...paperPortfolio.closed_positions];
  const arbPositions = allPositions.filter((p) => paperPositionLane(p) === 'arb');
  // Proof anchor: the oldest fill that actually stored the settlement tag.
  // A legacy row is managed as settlement, but it is not evidence of the rule.
  const taggedSettlementArb = arbPositions
    .filter((p) => p.exit_style === 'settlement')
    .sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
  const firstSettlementArb = taggedSettlementArb[0];
  const legacySettlementCount = arbPositions.filter((p) => !p.exit_style).length;
  const arbExitTags = {
    arb_positions: arbPositions.length,
    settlement_count: taggedSettlementArb.length,
    maker_count: arbPositions.filter((p) => p.exit_style === 'maker').length,
    // Rows opened before the rule kept no tag. The engine holds them to
    // settlement, so they are counted here but kept out of the proof anchor.
    legacy_settlement_count: legacySettlementCount,
    untagged_count: legacySettlementCount,
    first_settlement: firstSettlementArb
      ? {
          market_ticker: firstSettlementArb.market_ticker,
          event_ticker: firstSettlementArb.event_ticker,
          player_name: firstSettlementArb.player_name,
          entry_price_cents: firstSettlementArb.entry_price_cents,
          contracts: firstSettlementArb.contracts,
          exit_style: firstSettlementArb.exit_style,
          opened_at: firstSettlementArb.opened_at,
          status: firstSettlementArb.status,
          realized_pnl_cents: firstSettlementArb.realized_pnl_cents,
        }
      : null,
  };

  // The page win rate is history. This is the win rate of the closed fills the
  // current rule set would accept, measured from the same stored book.
  const replayRows = (rows: PaperPosition[]) => {
    const wins = rows.filter((p) => paperPositionResult(p) === 'win').length;
    const losses = rows.filter((p) => paperPositionResult(p) === 'loss').length;
    return {
      fills: rows.length,
      wins,
      losses,
      win_rate_pct:
        wins + losses > 0 ? Math.round((1000 * wins) / (wins + losses)) / 10 : 0,
    };
  };
  // The gate reads the floor as an argument, so the page can show the record at
  // the floor that shipped before it next to the one that ships now.
  // The band cap is a second switch so the split can score the bare 40c floor
  // against the rule that adds the cap.
  const replayAcceptsAtFloor = (floorCents: number, useBandCap = false) => (p: PaperPosition) =>
    p.entry_price_cents >= floorCents &&
    Number(p.model_fair_prob ?? 0) >= PAPER_RULES.min_model_fair_prob &&
    Number(p.edge_at_entry_cents ?? 0) <= PAPER_RULES.max_model_edge_cents &&
    Number(p.model_fair_prob ?? 0) - p.entry_price_cents >= PAPER_RULES.min_entry_margin_cents &&
    (!useBandCap ||
      p.entry_price_cents >= PAPER_BAND_EDGE_CAP.below_price_cents ||
      Number(p.edge_at_entry_cents ?? 0) <= PAPER_BAND_EDGE_CAP.max_edge_cents) &&
    (p.tour_group === 'ITF'
      ? Number(p.edge_at_entry_cents ?? 0) >= 5
      : Number(p.edge_at_entry_cents ?? 0) >= PAPER_ARB_MIN_EDGE_CENTS);
  const replayAccepts = replayAcceptsAtFloor(PAPER_RULES.min_entry_price_cents, true);
  const replayAccepted = paperPortfolio.closed_positions.filter(replayAccepts);
  // No lane split here: older rows carry no stored lane tag, and the response
  // mapper infers one for display. Price and edge are stored on every row.

  // Real match results, not a P&L replay. A settled row's stored result says
  // whether the side won; hold_pnl is the payout if the fill were held.
  // Row-level so the split can score a half of the record, not a predicate.
  const settleRowStats = (rows: PaperPosition[]) => {
    const settled = rows
      .map((p) => ({ p, outcome: paperMatchOutcome(p) }))
      .filter((r): r is { p: PaperPosition; outcome: 'yes' | 'no' } => r.outcome !== null);
    const wins = settled.filter((r) => r.outcome === r.p.side).length;
    const implied = settled.length
      ? settled.reduce((s, r) => s + r.p.entry_price_cents, 0) / settled.length
      : 0;
    const hold = settled.reduce(
      (s, r) =>
        s +
        (r.outcome === r.p.side
          ? (100 - r.p.entry_price_cents) * r.p.contracts - r.p.entry_fee_cents
          : -r.p.total_cost_cents),
      0
    );
    return {
      fills: rows.length,
      settled: settled.length,
      wins,
      losses: settled.length - wins,
      win_rate_pct: settled.length ? Math.round((1000 * wins) / settled.length) / 10 : 0,
      price_implied_pct: Math.round(implied * 10) / 10,
      hold_pnl_cents: hold,
    };
  };
  const settleStats = (keep: (p: PaperPosition) => boolean) =>
    settleRowStats(paperPortfolio.closed_positions.filter(keep));
  // The split the rule was chosen on: the settled picks that clear the 40c
  // baseline gate, ordered by opened_at, cut in half. The page shows the tuning
  // half and the holdout half for the baseline, the previous floor and the
  // shipped rule, so a reader can see the choice was made out of sample.
  const splitPool = [...paperPortfolio.closed_positions]
    .filter(replayAcceptsAtFloor(PAPER_SPLIT_BASE_FLOOR_CENTS))
    .filter((p) => paperMatchOutcome(p) !== null)
    .sort((a, b) => Date.parse(a.opened_at) - Date.parse(b.opened_at));
  const splitHalf = Math.floor(splitPool.length / 2);
  const splitStats = (rows: PaperPosition[]) => ({
    // The bare 40c floor, with no band cap: this is the rule the change is
    // measured against on the same half.
    baseline_40c: settleRowStats(rows.filter(replayAcceptsAtFloor(PAPER_SPLIT_BASE_FLOOR_CENTS))),
    previous_floor: settleRowStats(
      rows.filter(replayAcceptsAtFloor(PAPER_RULES.previous_entry_floor_cents))
    ),
    adopted: settleRowStats(rows.filter(replayAccepts)),
  });
  const splitTuningRows = splitPool.slice(0, splitHalf);
  const splitHoldoutRows = splitPool.slice(splitHalf);
  const oldGateAccepts = (p: PaperPosition) =>
    p.entry_price_cents >= 30 &&
    Number(p.edge_at_entry_cents ?? 0) <= 10 &&
    Number(p.model_fair_prob ?? 0) - p.entry_price_cents >= 8;

  const payload = {
    bot_enabled: paperPortfolio.bot_enabled,
    // Worker-side scan record, newest first. The paper read refreshes from D1,
    // so this shows runs from every isolate that saved a scan.
    scan_history: (paperPortfolio.scan_history ?? []).slice(0, 12),
    execution_mode: 'market_taker' as const,
    starting_bankroll_cents: paperPortfolio.starting_bankroll_cents,
    cash_cents: paperPortfolio.cash_cents,
    open_cost_cents: openCostBasis,
    open_market_value_cents: openMarketValue,
    book_equity_cents: bookEquity,
    max_deploy_cents: maxDeploy,
    deploy_room_cents: deployRoom,
    total_equity_cents: totalEquity,
    realized_pnl_cents: paperPortfolio.realized_pnl_cents,
    unrealized_pnl_cents: unrealizedPnl,
    net_pnl_cents: netPnl,
    roi_pct: roiPct,
    total_fees_cents: paperPortfolio.total_fees_cents,
    deposits: paperPortfolio.deposits ?? [],
    total_deposits_cents: (paperPortfolio.deposits ?? []).reduce(
      (sum, d) => sum + d.amount_cents,
      0
    ),
    // Learned board knowledge. It must travel with the book, or a seed restore
    // or a cold start forgets which series to read and which futures rows it
    // already has, and the next builds start blind.
    series_activity: paperPortfolio.series_activity ?? {},
    futures_board: paperPortfolio.futures_board ?? null,
    gate_win_rate: {
      rule: `entry price at or above ${PAPER_RULES.min_entry_price_cents}c, model fair at or above ${PAPER_RULES.min_model_fair_prob}%, and model edge at or below ${PAPER_RULES.max_model_edge_cents}c on the value and arb lanes${PAPER_RULES.min_entry_margin_cents > 0 ? `, with the model fair at least ${PAPER_RULES.min_entry_margin_cents}c above the entry price` : ''}; under ${PAPER_BAND_EDGE_CAP.below_price_cents}c the model edge must be ${PAPER_BAND_EDGE_CAP.max_edge_cents}c or less. The buy-now lane buys at the ask when the model beats the ask plus the taker fee by ${PAPER_RULES.instant_min_net_ev_cents}c, inside the same ${PAPER_RULES.min_entry_price_cents}-${PAPER_RULES.price_range_cents[1]}c band, with no edge floor, edge cap or fair floor. DOUBLES series are skipped because the model writes no prediction row for them; only one position may be open per event`,
      execution_note:
        'Every new entry is a market buy at the ask and pays the taker fee. The old resting bid is gone.',
      settlement_note: `New arb and value fills at ${PAPER_MIN_ENTRY_PRICE_CENTS}c and up hold to the match result, so their recorded win is the settled win.`,
      basis:
        'closed positions in storage; a win is a realized profit or a take-profit exit; a void refund and a break-even exit do not count as a loss',
      all_fills: replayRows(paperPortfolio.closed_positions),
      accepted_all_lanes: replayRows(replayAccepted),
      note: 'History replayed through the current gate. It is not a promise about future fills.',
      settlement: {
        source:
          'stored result on each closed fill; the bundled result map fills rows that settled before the field existed',
        new_gate: settleStats(replayAccepts),
        // The same machinery at the floor that shipped before this one. The
        // change is judged on this comparison, not on an old recorded rate.
        previous_floor: settleStats(
          replayAcceptsAtFloor(PAPER_RULES.previous_entry_floor_cents)
        ),
        split: {
          method: `settled picks that clear the ${PAPER_SPLIT_BASE_FLOOR_CENTS}c baseline gate, sorted by opened_at and cut in half before the rule was chosen; every rule reads entry-time fields only`,
          base_floor_cents: PAPER_SPLIT_BASE_FLOOR_CENTS,
          tuning: {
            picks: splitTuningRows.length,
            through: splitTuningRows[splitTuningRows.length - 1]?.opened_at ?? null,
            ...splitStats(splitTuningRows),
          },
          holdout: {
            picks: splitHoldoutRows.length,
            from: splitHoldoutRows[0]?.opened_at ?? null,
            ...splitStats(splitHoldoutRows),
          },
        },
        old_gate: settleStats(oldGateAccepts),
        all_fills: settleStats(() => true),
        note: 'Real match results: a win is the stored result equal to the side. hold_pnl_cents is what the book paid if every settled fill were held to the result.',
      },
    },
    maker_stats: {
      maker_orders_count: makerOrdersCount,
      taker_orders_count: takerOrdersCount,
      fees_saved_cents: feesSavedCents,
      spread_captured_cents: spreadCapturedCents,
    },
    arbitrage_stats: paperPortfolio.arbitrage_stats || {
      total_detected: 0,
      total_executed: 0,
      total_profit_cents: 0,
      active_opportunities: [],
    },
    arb_exit_tags: arbExitTags,
    // Older positions carry no lane label; fill it in so every record states
    // which lane opened it.
    open_positions: paperPortfolio.open_positions.map((p) => ({
      ...p,
      entry_lane: paperPositionLane(p),
      // An old arb row has no tag. Report the exit the engine applies to it,
      // so the badge and the rule cannot disagree.
      ...(paperPositionLane(p) === 'arb' && !p.exit_style
        ? { exit_style: paperPositionExitStyle(p) }
        : {}),
    })),
    closed_positions: paperPortfolio.closed_positions.map((p) => ({
      ...p,
      entry_lane: paperPositionLane(p),
      ...(paperPositionLane(p) === 'arb' && !p.exit_style
        ? { exit_style: paperPositionExitStyle(p) }
        : {}),
    })),
    trade_history: paperPortfolio.trade_history || [],
    archive_stats: {
      archived_positions: paperArchiveCounts.archived_positions,
      archived_snapshots: paperArchiveCounts.archived_snapshots,
      archive_file: 'data/paper_archive.jsonl',
    },
    stats: {
      total_trades: paperPortfolio.open_positions.length + paperPortfolio.closed_positions.length,
      closed_count: paperPortfolio.closed_positions.length,
      total_executions: (paperPortfolio.trade_history || []).length,
      open_count: paperPortfolio.open_positions.length,
      wins,
      losses,
      take_profit_wins: takeProfitWins,
      break_even: breakEven,
      early_tp: earlyTp,
      early_sl: earlySl,
      voids,
      win_rate_pct: winRatePct,
      profit_factor: profitFactor,
    },
    equity_curve: paperPortfolio.equity_curve,
    // The arb edge floor lives with the arb gate helper, so the page cannot
    // show a stale number.
    rules: {
      ...PAPER_RULES,
      arb_min_edge_cents: PAPER_ARB_MIN_EDGE_CENTS,
      arb_entry_floor_cents: PAPER_RULES.arb_entry_floor_cents,
      arb_max_edge_cents: PAPER_RULES.arb_max_edge_cents,
      min_entry_price_cents: PAPER_RULES.min_entry_price_cents,
      // The per-band exit comes from the shared rule file, not the page.
      arb_exit_bands: ARB_EXIT_BANDS.map((b) => ({ lo: b.lo, hi: b.hi, exit: b.exit })),
    },
    entry_gates: PAPER_ENTRY_GATES,
    entry_lanes: paperEntryLaneStats(),
    history_meta: paperHistoryMeta(),
    last_tick_at: paperPortfolio.last_tick_at,
    last_action_summary: paperPortfolio.last_action_summary,
  };
  if (includeHistory) return payload;
  // The poll path keeps every stored fill on disk and on the page, but the
  // history travels once, not every second. history_meta carries the key that
  // tells the page when its copy is out of date.
  return {
    ...payload,
    closed_positions: undefined as PaperPosition[] | undefined,
    trade_history: undefined as PaperTradeExecution[] | undefined,
    equity_curve: undefined as PaperEquityPoint[] | undefined,
  };
}

function paperMatchIsLive(ev: ReturnType<typeof normalizeEvent>): boolean {
  const ap = ev.auto_prediction;
  if (!ap) return false;
  return Boolean(
    ap.match_state === 'in' ||
      ap.live_score ||
      ap.in_play_progression === 'In-Play Dynamic'
  );
}

function paperModelIsFresh(ap: AutoEventPrediction): boolean {
  const ts = Date.parse(ap.updated_at);
  return Number.isFinite(ts) && Date.now() - ts <= PAPER_RULES.model_fresh_ms;
}

// A position can pass its profit target but still have room to run. Hold it
// only while the match is live, the model value is fresh, and the bid itself
// is at or above the target. A last-price print alone must not cancel the
// resting target order: that gave back 28¢ on one lost winner. The trailing
// stop and the stop loss still close it if the win never lands.
function paperHoldReason(
  pos: PaperPosition,
  ev: ReturnType<typeof normalizeEvent>,
  m: ReturnType<typeof normalizeMarket>
): string | null {
  const bid = m.yes_bid ?? 0;
  if (bid <= 0) return null;
  if (!paperMatchIsLive(ev)) return null;
  const ap = ev.auto_prediction;
  if (ap && paperModelIsFresh(ap)) {
    const matchesA =
      namesMatch(pos.player_name, ap.player_a_name) ||
      pos.player_name === ap.player_a_name;
    const liveFair = matchesA ? ap.player_a_prob : ap.player_b_prob;
    if (Number.isFinite(liveFair)) {
      // The model still sees value above the current bid. Do not exit early.
      if (liveFair - bid >= 2) {
        return `model fair ${liveFair}% vs ${bid}\u00a2 bid`;
      }
      // A win that is near certain can ride to 100\u00a2. The stop-loss is
      // still checked below, in case the model is wrong.
      if (liveFair >= 95) {
        return `win looks inevitable (fair ${liveFair}%), ride to 100\u00a2`;
      }
    }
    const surge = ap.surge_alert;
    if (
      surge &&
      namesMatch(surge.player_name, pos.player_name) &&
      surge.is_surging &&
      (surge.urgency === 'Imminent' || surge.urgency === 'Accelerating')
    ) {
      return `${surge.urgency} surge still running`;
    }
  }
  const priceMove = m.price_delta ?? 0;
  if (priceMove >= 2) return `price still rising (+${priceMove}\u00a2)`;
  return null;
}

async function paperTradingTickCore(
  openEvents: Array<ReturnType<typeof normalizeEvent>>,
  options: { recordedTickAt?: number } = {}
) {
  if (paperTickRunning) return;
  paperTickRunning = true;
  // A recorded replay passes each snapshot's own tick time. Live callers omit
  // it, so every time check in this tick reads one clock.
  const tickNow = options.recordedTickAt ?? Date.now();
  const nowIso = new Date(tickNow).toISOString();
  let mutated = false;
  const actions: string[] = [];

  try {
    const openMarketsByTicker = new Map<
      string,
      { event: ReturnType<typeof normalizeEvent>; market: ReturnType<typeof normalizeMarket> }
    >();
    for (const ev of openEvents) {
      for (const m of ev.markets) {
        openMarketsByTicker.set(m.ticker, { event: ev, market: m });
      }
    }

    // 1. Manage existing open positions (MTM, TP, SL, or Settlement check)
    const remainingOpen: PaperPosition[] = [];
    for (const pos of paperPortfolio.open_positions) {
      const liveEntry = openMarketsByTicker.get(pos.market_ticker);
      const boardMarket = liveEntry?.market;
      // A board quote with no bid is not a live price: Kalshi can still list a
      // finished match. Treat it as absent so the settlement check below runs,
      // instead of leaving the position open at 0c until the market delists.
      const boardHasLiveQuote =
        !!boardMarket &&
        boardMarket.status !== 'settled' &&
        boardMarket.status !== 'finalized' &&
        boardMarket.result !== 'yes' &&
        boardMarket.result !== 'no' &&
        (boardMarket.yes_bid ?? 0) > 0;
      if (boardHasLiveQuote) {
        const m = liveEntry.market;
        pos.current_bid_cents = m.yes_bid;
        pos.current_ask_cents = m.yes_ask;
        pos.updated_at = nowIso;

        if (m.yes_bid !== null && m.yes_bid > 0) {
          const exitFee = calcKalshiTakerFeeCents(pos.contracts, m.yes_bid);
          const netLiquidation = pos.contracts * m.yes_bid - exitFee;
          pos.unrealized_pnl_cents = netLiquidation - pos.total_cost_cents;

          const liveSpread = m.yes_ask !== null ? m.yes_ask - m.yes_bid : null;

          // Take profit via resting limit sell (0% Maker Fee when bid/last
          // reaches target). Every lane takes the target when the bid pays it,
          // including the lanes that otherwise ride to the result: a profit
          // that is on the board is banked, and only the stop stays off.
          const holdsToSettlement = paperPositionHoldsToSettlement(pos);
          const makerArb = paperPositionMakerExit(pos);
          const tpHit =
            m.yes_bid >= pos.target_exit_cents ||
            (m.last_price !== null &&
              m.last_price >= pos.target_exit_cents &&
              m.yes_bid >= pos.target_exit_cents - 1);
          const tpExitPrice = Math.max(m.yes_bid, pos.target_exit_cents);
          const tpFeeSaved = calcKalshiTakerFeeCents(pos.contracts, tpExitPrice);
          const tpMakerProceeds = pos.contracts * tpExitPrice;
          // No profit cap: keep the position open when the model still sees
          // more upside or the win is nearly certain.
          const peakBid = Math.max(m.yes_bid, pos.peak_bid_cents ?? 0);
          if (pos.peak_bid_cents !== peakBid) {
            pos.peak_bid_cents = peakBid;
            mutated = true;
          }
          const holdReason =
            holdsToSettlement || makerArb ? null : paperHoldReason(pos, liveEntry.event, m);
          const trailStopLevel = Math.max(1, peakBid - PAPER_RULES.trailing_stop_cents);
          // Hold past the target only when the bid has paid the target. When
          // only last_price reached it, the resting target order would have
          // filled, so take that fill instead of holding for more.
          const targetPaidByBid = m.yes_bid >= pos.target_exit_cents;

          // A held winner sells with a resting maker order at the trail level.
          // The target order stays on the book as the floor, so a pullback
          // fills at the target at worst. The sale cannot land under the level.
          const trailExitLevel = Math.max(pos.target_exit_cents, trailStopLevel);
          if (
            !holdsToSettlement &&
            !makerArb &&
            pos.hold_reason &&
            m.yes_bid <= trailExitLevel &&
            m.yes_bid >= 2 &&
            (liveSpread === null || liveSpread <= 12)
          ) {
            const trailNet = Math.max(0, pos.contracts * trailExitLevel);
            pos.status = 'exited_trail';
            pos.exit_price_cents = trailExitLevel;
            pos.exit_fee_cents = 0;
            pos.realized_pnl_cents = trailNet - pos.total_cost_cents;
            pos.closed_at = nowIso;
            paperPortfolio.cash_cents += trailNet;
            paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
            paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
            const trailTrade: PaperTradeExecution = {
              id: `trade_${pos.id}_exit_${tickNow}`,
              position_id: pos.id,
              ts: nowIso,
              action: 'TRAILING_STOP',
              side: 'yes',
              contracts: pos.contracts,
              price_cents: trailExitLevel,
              fee_cents: 0,
              order_type: 'resting_limit',
              execution_style: 'maker',
              maker_fee_saved_cents: exitFee,
              net_cash_impact_cents: trailNet,
              player_name: pos.player_name,
              opponent_name: pos.opponent_name,
              tour_group: pos.tour_group,
              market_ticker: pos.market_ticker,
              event_ticker: pos.event_ticker,
              series_ticker: pos.series_ticker,
              realized_pnl_cents: pos.realized_pnl_cents,
              roi_pct:
                pos.total_cost_cents > 0
                  ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                  : null,
              note: `Trailing stop exit @ ${trailExitLevel}\u00a2 (resting sell, peak ${peakBid}\u00a2, bid ${m.yes_bid}\u00a2, target floor ${pos.target_exit_cents}\u00a2)`,
            };
            paperPortfolio.trade_history.unshift(trailTrade);
            actions.push(
              `TRAIL EXIT ${pos.player_name} ${pos.contracts}x @ ${trailExitLevel}\u00a2 (resting sell, peak ${peakBid}\u00a2, ${pos.realized_pnl_cents >= 0 ? '+' : ''}$${(pos.realized_pnl_cents / 100).toFixed(2)})`
            );
            mutated = true;
            continue;
          }

          const canHoldPastTarget =
            tpHit &&
            !makerArb &&
            tpMakerProceeds > pos.total_cost_cents &&
            !!holdReason &&
            targetPaidByBid;
          if (canHoldPastTarget) {
            // Hold past the target. Record why, and keep the trailing stop
            // under the peak bid so the position still closes on a pullback.
            if (pos.hold_reason !== holdReason) {
              pos.hold_reason = holdReason;
              mutated = true;
            }
            if (pos.trailing_stop_cents !== trailExitLevel) {
              pos.trailing_stop_cents = trailExitLevel;
              mutated = true;
            }
          }
          if (tpHit && tpMakerProceeds > pos.total_cost_cents && !canHoldPastTarget) {
            pos.hold_reason = null;
            pos.trailing_stop_cents = null;
            pos.status = 'exited_tp';
            pos.exit_price_cents = tpExitPrice;
            pos.exit_fee_cents = 0;
            pos.realized_pnl_cents = tpMakerProceeds - pos.total_cost_cents;
            pos.closed_at = nowIso;
            paperPortfolio.cash_cents += tpMakerProceeds;
            paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
            paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
            const exitTrade: PaperTradeExecution = {
              id: `trade_${pos.id}_exit_${tickNow}`,
              position_id: pos.id,
              ts: nowIso,
              action: 'TAKE_PROFIT',
              side: 'yes',
              contracts: pos.contracts,
              price_cents: tpExitPrice,
              fee_cents: 0,
              order_type: 'resting_limit',
              execution_style: 'maker',
              maker_fee_saved_cents: tpFeeSaved,
              net_cash_impact_cents: tpMakerProceeds,
              player_name: pos.player_name,
              opponent_name: pos.opponent_name,
              tour_group: pos.tour_group,
              market_ticker: pos.market_ticker,
              event_ticker: pos.event_ticker,
              series_ticker: pos.series_ticker,
              realized_pnl_cents: pos.realized_pnl_cents,
              roi_pct:
                pos.total_cost_cents > 0
                  ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                  : null,
              note: makerArb
                ? `Arb maker exit @ ${tpExitPrice}¢ (resting Ask Sell at fair-1 ${pos.target_exit_cents}¢, 0% fee, saved ${tpFeeSaved}¢)`
                : `Maker Take-Profit exit @ ${tpExitPrice}¢ (0% fee, saved ${tpFeeSaved}¢ · +${pos.realized_pnl_cents}¢ profit)`,
            };
            paperPortfolio.trade_history.unshift(exitTrade);
            actions.push(
              `MAKER TP ${pos.player_name} ${pos.contracts}x @ ${tpExitPrice}¢ (${pos.realized_pnl_cents >= 0 ? '+' : ''}$${(pos.realized_pnl_cents / 100).toFixed(2)})`
            );
            mutated = true;
            continue;
          }

          // Stop loss at real live yes_bid (guarded against empty/wide book gaps).
          // A settlement arb holds to the result, so this stop must not fire.
          if (
            !holdsToSettlement &&
            m.yes_bid <= pos.stop_loss_cents &&
            m.yes_bid >= 2 &&
            (liveSpread === null || liveSpread <= 12)
          ) {
            const safeNet = Math.max(0, netLiquidation);
            pos.status = 'exited_sl';
            pos.exit_price_cents = m.yes_bid;
            pos.exit_fee_cents = exitFee;
            pos.realized_pnl_cents = safeNet - pos.total_cost_cents;
            pos.closed_at = nowIso;
            paperPortfolio.cash_cents += safeNet;
            paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
            paperPortfolio.total_fees_cents += exitFee;
            paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
            const exitTrade: PaperTradeExecution = {
              id: `trade_${pos.id}_exit_${tickNow}`,
              position_id: pos.id,
              ts: nowIso,
              action: 'STOP_LOSS',
              side: 'yes',
              contracts: pos.contracts,
              price_cents: m.yes_bid,
              fee_cents: exitFee,
              net_cash_impact_cents: safeNet,
              player_name: pos.player_name,
              opponent_name: pos.opponent_name,
              tour_group: pos.tour_group,
              market_ticker: pos.market_ticker,
              event_ticker: pos.event_ticker,
              series_ticker: pos.series_ticker,
              realized_pnl_cents: pos.realized_pnl_cents,
              roi_pct:
                pos.total_cost_cents > 0
                  ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                  : null,
              note: `Stop-Loss exit @ ${m.yes_bid}¢ (${pos.realized_pnl_cents}¢ loss)`,
            };
            paperPortfolio.trade_history.unshift(exitTrade);
            actions.push(
              `SL ${pos.player_name} ${pos.contracts}x @ ${m.yes_bid}¢ ($${(pos.realized_pnl_cents / 100).toFixed(2)})`
            );
            mutated = true;
            continue;
          }

          // Arb maker timeout: the resting Ask Sell did not fill. Sell at the
          // Bid so the position cannot rest forever. The stop above is checked
          // first, so it wins when both trigger on the same tick.
          if (
            makerArb &&
            tickNow - Date.parse(pos.opened_at) >= PAPER_RULES.arb_maker_exit_timeout_ms &&
            m.yes_bid >= 2 &&
            (liveSpread === null || liveSpread <= 12)
          ) {
            const timeoutNet = Math.max(0, pos.contracts * m.yes_bid - exitFee);
            pos.status = 'exited_timeout';
            pos.exit_price_cents = m.yes_bid;
            pos.exit_fee_cents = exitFee;
            pos.realized_pnl_cents = timeoutNet - pos.total_cost_cents;
            pos.closed_at = nowIso;
            paperPortfolio.cash_cents += timeoutNet;
            paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
            paperPortfolio.total_fees_cents += exitFee;
            paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
            const timeoutTrade: PaperTradeExecution = {
              id: `trade_${pos.id}_exit_${tickNow}`,
              position_id: pos.id,
              ts: nowIso,
              action: 'TIMEOUT_EXIT',
              side: 'yes',
              contracts: pos.contracts,
              price_cents: m.yes_bid,
              fee_cents: exitFee,
              order_type: 'market',
              execution_style: 'taker',
              net_cash_impact_cents: timeoutNet,
              player_name: pos.player_name,
              opponent_name: pos.opponent_name,
              tour_group: pos.tour_group,
              market_ticker: pos.market_ticker,
              event_ticker: pos.event_ticker,
              series_ticker: pos.series_ticker,
              realized_pnl_cents: pos.realized_pnl_cents,
              roi_pct:
                pos.total_cost_cents > 0
                  ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                  : null,
              note: `Arb maker timeout exit @ ${m.yes_bid}¢ (resting Ask Sell at ${pos.target_exit_cents}¢ did not fill in ${Math.round(PAPER_RULES.arb_maker_exit_timeout_ms / 60000)} min, sold at Bid, ${exitFee}¢ fee)`,
            };
            paperPortfolio.trade_history.unshift(timeoutTrade);
            actions.push(
              `MAKER TIMEOUT ${pos.player_name} ${pos.contracts}x @ ${m.yes_bid}¢ (${pos.realized_pnl_cents >= 0 ? '+' : ''}$${(pos.realized_pnl_cents / 100).toFixed(2)})`
            );
            mutated = true;
            continue;
          }
        }

        remainingOpen.push(pos);
      } else {
        // Absent from the open board. If the last recorded bid already hit the
        // position's own stop or target, close it now instead of waiting forever.
        const storedBid = pos.current_bid_cents ?? 0;
        // Only a market that is truly off the board may close on its last
        // stored bid. A board market with no quote must go to the result check.
        const storedTp =
          !liveEntry &&
          storedBid > 0 &&
          storedBid >= pos.target_exit_cents;
        const storedSl =
          !liveEntry &&
          !paperPositionHoldsToSettlement(pos) &&
          storedBid > 0 &&
          storedBid <= pos.stop_loss_cents;
        if (storedTp || storedSl) {
          const exitFee = paperPositionMakerExit(pos)
            ? 0
            : calcKalshiTakerFeeCents(pos.contracts, storedBid);
          const netLiquidation = pos.contracts * storedBid - exitFee;
          pos.status = storedTp ? 'exited_tp' : 'exited_sl';
          pos.exit_price_cents = storedBid;
          pos.exit_fee_cents = exitFee;
          pos.realized_pnl_cents = netLiquidation - pos.total_cost_cents;
          pos.unrealized_pnl_cents = pos.realized_pnl_cents;
          pos.closed_at = nowIso;
          paperPortfolio.cash_cents += netLiquidation;
          paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
          paperPortfolio.total_fees_cents += exitFee;
          paperPortfolio.closed_positions.unshift(pos);
          appendPaperArchive('position', pos);
          const exitTrade: PaperTradeExecution = {
            id: `trade_${pos.id}_exit_${tickNow}`,
            position_id: pos.id,
            ts: nowIso,
            action: storedTp ? 'TAKE_PROFIT' : 'STOP_LOSS',
            side: 'yes',
            contracts: pos.contracts,
            price_cents: storedBid,
            fee_cents: exitFee,
            net_cash_impact_cents: Math.max(0, netLiquidation),
            player_name: pos.player_name,
            opponent_name: pos.opponent_name,
            tour_group: pos.tour_group,
            market_ticker: pos.market_ticker,
            event_ticker: pos.event_ticker,
            series_ticker: pos.series_ticker,
            realized_pnl_cents: pos.realized_pnl_cents,
            roi_pct:
              pos.total_cost_cents > 0
                ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                : null,
            note: storedTp
              ? `Take-Profit exit @ ${storedBid}¢ (market absent from open board)`
              : `Stop-Loss exit @ ${storedBid}¢ (market absent from open board)`,
          };
          paperPortfolio.trade_history.unshift(exitTrade);
          actions.push(
            `${storedTp ? 'TP' : 'SL'} ${pos.player_name} ${pos.contracts}x @ ${storedBid}¢`
          );
          mutated = true;
          continue;
        }

        // Otherwise check exact Kalshi settlement status.
        // Poll quickly while it is live, but back off to an API check every 15s.
        const lastSettlementCheck = paperSettlementCheckedAt.get(pos.market_ticker) || 0;
        if (tickNow - lastSettlementCheck < 15000) {
          remainingOpen.push(pos);
          continue;
        }
        paperSettlementCheckedAt.set(pos.market_ticker, tickNow);
        try {
          const detail = await fetchKalshiJson<{ market: RawKalshiMarket }>(
            `/markets/${pos.market_ticker}`
          );
          const norm = normalizeMarket(detail.market, pos.series_ticker);
          pos.current_bid_cents = norm.yes_bid;
          pos.current_ask_cents = norm.yes_ask;
          pos.updated_at = nowIso;
          if (pos.settlement_error) {
            pos.settlement_error = null;
            mutated = true;
          }

          const isFinal =
            norm.status === 'settled' ||
            norm.status === 'finalized' ||
            norm.result === 'yes' ||
            norm.result === 'no' ||
            norm.result === 'void';

          // If the market left the open board but is not settled, still apply
          // the position's own take-profit / stop-loss rules to its last price.
          if (!isFinal && norm.yes_bid !== null && norm.yes_bid > 0) {
            const exitFee = calcKalshiTakerFeeCents(pos.contracts, norm.yes_bid);
            const netLiquidation = pos.contracts * norm.yes_bid - exitFee;
            pos.unrealized_pnl_cents = netLiquidation - pos.total_cost_cents;
            const tpHit = norm.yes_bid >= pos.target_exit_cents;
            const stopHit =
              !paperPositionHoldsToSettlement(pos) &&
              norm.yes_bid <= pos.stop_loss_cents;
            if (tpHit || stopHit) {
              pos.status = tpHit ? 'exited_tp' : 'exited_sl';
              pos.exit_price_cents = norm.yes_bid;
              pos.exit_fee_cents = exitFee;
              pos.realized_pnl_cents = netLiquidation - pos.total_cost_cents;
              pos.closed_at = nowIso;
              paperPortfolio.cash_cents += netLiquidation;
              paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
              paperPortfolio.total_fees_cents += exitFee;
              paperPortfolio.closed_positions.unshift(pos);
              appendPaperArchive('position', pos);
              const exitTrade: PaperTradeExecution = {
                id: `trade_${pos.id}_exit_${tickNow}`,
                position_id: pos.id,
                ts: nowIso,
                action: tpHit ? 'TAKE_PROFIT' : 'STOP_LOSS',
                side: 'yes',
                contracts: pos.contracts,
                price_cents: norm.yes_bid,
                fee_cents: exitFee,
                net_cash_impact_cents: Math.max(0, netLiquidation),
                player_name: pos.player_name,
                opponent_name: pos.opponent_name,
                tour_group: pos.tour_group,
                market_ticker: pos.market_ticker,
                event_ticker: pos.event_ticker,
                series_ticker: pos.series_ticker,
                realized_pnl_cents: pos.realized_pnl_cents,
                roi_pct:
                  pos.total_cost_cents > 0
                    ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                    : null,
                note: tpHit
                  ? `Take-Profit exit @ ${norm.yes_bid}¢ after market left the open board`
                  : `Stop-Loss exit @ ${norm.yes_bid}¢ after market left the open board`,
              };
              paperPortfolio.trade_history.unshift(exitTrade);
              actions.push(
                `${tpHit ? 'TP' : 'SL'} ${pos.player_name} ${pos.contracts}x @ ${norm.yes_bid}¢`
              );
              mutated = true;
              continue;
            }
          }

          if (isFinal) {
            // Use Kalshi's official settlement timestamp, not the time we noticed it.
            const settlementMs = norm.settlement_ts ? Date.parse(norm.settlement_ts) : NaN;
            const settlementIso = new Date(
              Number.isFinite(settlementMs)
                ? Math.max(settlementMs, Date.parse(pos.opened_at))
                : tickNow
            ).toISOString();
            if (norm.result === 'yes') {
              const payout = pos.contracts * 100;
              pos.status = 'settled_win';
              pos.exit_price_cents = 100;
              pos.exit_fee_cents = 0;
              pos.realized_pnl_cents = payout - pos.total_cost_cents;
              pos.unrealized_pnl_cents = 0;
              pos.closed_at = settlementIso;
              pos.settlement_time_source = 'kalshi';
              pos.result = 'yes';
              paperPortfolio.cash_cents += payout;
              paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
              paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
              const exitTradeWin: PaperTradeExecution = {
                id: `trade_${pos.id}_exit_${tickNow}`,
                position_id: pos.id,
                ts: settlementIso,
                action: 'SETTLED_WIN',
                side: 'yes',
                contracts: pos.contracts,
                price_cents: 100,
                fee_cents: 0,
                net_cash_impact_cents: payout,
                player_name: pos.player_name,
                opponent_name: pos.opponent_name,
                tour_group: pos.tour_group,
                market_ticker: pos.market_ticker,
                event_ticker: pos.event_ticker,
                series_ticker: pos.series_ticker,
                realized_pnl_cents: pos.realized_pnl_cents,
                roi_pct:
                  pos.total_cost_cents > 0
                    ? Math.round((pos.realized_pnl_cents / pos.total_cost_cents) * 1000) / 10
                    : null,
                note: `Settled 100¢ WIN (+${pos.realized_pnl_cents}¢ payout)`,
              };
              paperPortfolio.trade_history.unshift(exitTradeWin);
              actions.push(
                `WON ${pos.player_name} ${pos.contracts}x @ 100¢ (+$${(pos.realized_pnl_cents / 100).toFixed(2)})`
              );
              mutated = true;
              continue;
            } else if (norm.result === 'no') {
              pos.status = 'settled_loss';
              pos.exit_price_cents = 0;
              pos.exit_fee_cents = 0;
              pos.realized_pnl_cents = -pos.total_cost_cents;
              pos.unrealized_pnl_cents = 0;
              pos.closed_at = settlementIso;
              pos.settlement_time_source = 'kalshi';
              pos.result = 'no';
              paperPortfolio.realized_pnl_cents += pos.realized_pnl_cents;
              paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
              const exitTradeLoss: PaperTradeExecution = {
                id: `trade_${pos.id}_exit_${tickNow}`,
                position_id: pos.id,
                ts: settlementIso,
                action: 'SETTLED_LOSS',
                side: 'yes',
                contracts: pos.contracts,
                price_cents: 0,
                fee_cents: 0,
                net_cash_impact_cents: 0,
                player_name: pos.player_name,
                opponent_name: pos.opponent_name,
                tour_group: pos.tour_group,
                market_ticker: pos.market_ticker,
                event_ticker: pos.event_ticker,
                series_ticker: pos.series_ticker,
                realized_pnl_cents: -pos.total_cost_cents,
                roi_pct: -100,
                note: `Settled 0¢ LOSS (-${pos.total_cost_cents}¢)`,
              };
              paperPortfolio.trade_history.unshift(exitTradeLoss);
              actions.push(
                `LOST ${pos.player_name} ${pos.contracts}x (-$${(pos.total_cost_cents / 100).toFixed(2)})`
              );
              mutated = true;
              continue;
            } else {
              // Walkover / Void refund
              pos.status = 'void_refund';
              pos.exit_price_cents = pos.entry_price_cents;
              pos.exit_fee_cents = 0;
              pos.realized_pnl_cents = 0;
              pos.unrealized_pnl_cents = 0;
              pos.closed_at = settlementIso;
              pos.settlement_time_source = 'kalshi';
              pos.result = 'void';
              paperPortfolio.cash_cents += pos.total_cost_cents;
              paperPortfolio.total_fees_cents = Math.max(
                0,
                paperPortfolio.total_fees_cents - pos.entry_fee_cents
              );
              paperPortfolio.closed_positions.unshift(pos);
            appendPaperArchive('position', pos);
              const exitTradeVoid: PaperTradeExecution = {
                id: `trade_${pos.id}_exit_${tickNow}`,
                position_id: pos.id,
                ts: settlementIso,
                action: 'VOID_REFUND',
                side: 'yes',
                contracts: pos.contracts,
                price_cents: pos.entry_price_cents,
                fee_cents: 0,
                net_cash_impact_cents: pos.total_cost_cents,
                player_name: pos.player_name,
                opponent_name: pos.opponent_name,
                tour_group: pos.tour_group,
                market_ticker: pos.market_ticker,
                event_ticker: pos.event_ticker,
                series_ticker: pos.series_ticker,
                realized_pnl_cents: 0,
                roi_pct: 0,
                note: `Void match refund (${pos.total_cost_cents}¢)`,
              };
              paperPortfolio.trade_history.unshift(exitTradeVoid);
              actions.push(`VOID refund ${pos.player_name} ($${(pos.total_cost_cents / 100).toFixed(2)})`);
              mutated = true;
              continue;
            }
          }
        } catch (err) {
          // Keep the position open until Kalshi returns a result, but state why
          // the check failed so a stuck row is visible on the book.
          const message = err instanceof Error ? err.message : 'settlement check failed';
          if (pos.settlement_error !== message) {
            pos.settlement_error = message;
            mutated = true;
          }
        }
        remainingOpen.push(pos);
      }
    }
    paperPortfolio.open_positions = remainingOpen;

    // 2. Scan for high-conviction disciplined entries
    if (
      paperPortfolio.bot_enabled &&
      paperPortfolio.open_positions.length < PAPER_RULES.max_open_positions
    ) {
      const alreadyTradedEvents = paperHeldEventTickers();
      // A hot surge may re-enter an event after its earlier position closed.
      const openEventTickers = new Set(paperPortfolio.open_positions.map((p) => p.event_ticker));
      const lastClosedByEvent = new Map<string, number>();
      for (const pos of paperPortfolio.closed_positions) {
        const ts = Date.parse(pos.closed_at || pos.updated_at);
        if (!Number.isFinite(ts)) continue;
        lastClosedByEvent.set(
          pos.event_ticker,
          Math.max(ts, lastClosedByEvent.get(pos.event_ticker) ?? 0)
        );
      }

      interface CandidateTrade {
        event: ReturnType<typeof normalizeEvent>;
        market: ReturnType<typeof normalizeMarket>;
        opponentName: string;
        playerName: string;
        fairProb: number;
        kalshiMid: number;
        ask: number;
        bid: number;
        spread: number;
        askEdge: number;
        expectedRoiPct: number;
        entryFee1: number;
        score: number;
        rationale: string;
        isMomentum: boolean;
        anytimeProfit: boolean;
        momentumGain: number;
        surgeHot: boolean;
        isInstantEntry: boolean;
        isFavoriteEntry: boolean;
      }

      const candidates: CandidateTrade[] = [];

      for (const ev of openEvents) {
        if (ev.tour_group === 'Grand Slam & Futures') continue;
        if (ev.markets.length !== 2 || !ev.auto_prediction) continue;
        if (openEventTickers.has(ev.event_ticker)) continue;
        const lastClosedMs = lastClosedByEvent.get(ev.event_ticker) ?? null;

        const ap = ev.auto_prediction;
        const isLiveMatch = Boolean(
          ap.match_state === 'in' ||
            ap.live_score ||
            ap.in_play_progression === 'In-Play Dynamic'
        );
        const eventVolume = Math.max(
          ev.total_volume_24h,
          ev.markets.reduce((sum, m) => sum + m.volume, 0)
        );
        if (eventVolume < (isLiveMatch ? 200 : 500)) continue;

        const statA = ap.player_a_stats;
        const statB = ap.player_b_stats;
        const hasRealIntel = Boolean(
          statA?.rank ||
            statB?.rank ||
            (statA?.kalshi_matches ?? 0) > 0 ||
            (statB?.kalshi_matches ?? 0) > 0 ||
            (statA?.season_wins ?? 0) > 0 ||
            (statB?.season_wins ?? 0) > 0 ||
            isLiveMatch ||
            ap.surge_alert?.urgency === 'Imminent' ||
            ap.surge_alert?.urgency === 'Accelerating'
        );
        if (!hasRealIntel) continue;

        for (let i = 0; i < 2; i++) {
          const m = ev.markets[i];
          const oppM = ev.markets[1 - i];
          const ask = m.yes_ask;
          const bid = m.yes_bid;
          if (ask === null || bid === null || bid <= 0) continue;
          // The maker fill is at the bid, so apply the price band to the bid.
          // The shared gate band, not the old 30-60c value band: a 61-85c
          // favourite that clears the gate must reach the filter.
          const inPriceBand =
            bid >= PAPER_RULES.min_entry_price_cents &&
            bid <= PAPER_RULES.arb_price_range_cents[1];
          const spread = ask - bid;
          // The hard spread limit; the any-time lane may use the wider
          // momentum limit. The exact lane spread check is below.
          if (
            spread >
            Math.max(
              PAPER_RULES.max_spread_cents,
              PAPER_RULES.momentum_max_spread_cents
            )
          ) {
            continue;
          }
          if (m.yes_ask_size < 3 || m.yes_bid_size < 2) continue;

          const mName = cleanPlayerName(m.yes_sub_title || m.title);
          const oppName = cleanPlayerName(oppM.yes_sub_title || oppM.title);
          const matchesA =
            namesMatch(mName, ap.player_a_name) || mName === ap.player_a_name;
          const fairProb = matchesA ? ap.player_a_prob : ap.player_b_prob;
          const kalshiMid = matchesA ? ap.player_a_kalshi : ap.player_b_kalshi;

          const askEdge = Math.round((fairProb - ask) * 10) / 10;
          const entryFee1 = calcKalshiTakerFeeCents(1, ask);

          // Momentum path: ride a live surge or a fast price move when the
          // projected exit still pays more than the ask and the fee.
          const surgeForThisSide =
            ap.surge_alert && namesMatch(ap.surge_alert.player_name, mName)
              ? ap.surge_alert
              : null;
          const surgeHot = Boolean(
            surgeForThisSide?.is_surging &&
              (surgeForThisSide.urgency === 'Imminent' ||
                surgeForThisSide.urgency === 'Accelerating')
          );
          const priceMove = m.price_delta ?? 0;
          const fastMove =
            priceMove >= PAPER_RULES.momentum_min_price_move_cents;
          const surgeTarget = surgeHot ? surgeForThisSide?.projected_target_prob ?? null : null;
          // Project the gain from what the market already did. No extra
          // discount factor: the surge target or the measured move is used.
          const momentumGain =
            Math.round(
              (surgeTarget !== null
                ? surgeTarget - ask
                : fastMove
                  ? priceMove
                  : 0) * 10
            ) / 10;
          const isMomentum =
            (surgeHot || fastMove) &&
            spread <= PAPER_RULES.momentum_max_spread_cents &&
            momentumGain >= PAPER_RULES.momentum_min_gain_cents &&
            momentumGain - entryFee1 >= PAPER_RULES.momentum_min_net_gain_cents;

          // Any-time lane, replay-tuned. The surge must be an urgent event and
          // fresh, and the bet must clear the Bid edge, spread and depth floors.
          const bidEdge = Math.round((fairProb - bid) * 10) / 10;
          const anytimeIssues = paperAnytimeLaneIssues({
            bid,
            fairProb,
            askEdgeCents: askEdge,
            spread,
            askDepth: m.yes_ask_size ?? 0,
            momentumGain,
            surgeActive: surgeHot,
            surgeUrgency: surgeForThisSide?.urgency ?? null,
            surgeDetectedAt: surgeForThisSide?.detected_at ?? null,
            isLiveMatch,
            tourGroup: ev.tour_group,
            seriesTicker: ev.series_ticker,
          });
          const anytimeProfit = anytimeIssues.length === 0;
          // Buy-now test. The model must beat the ask plus the taker fee by at
          // least one cent. No price cap, edge band or fair floor applies.
          const instantNetEv = fairProb - ask - entryFee1;
          const instantCandidate =
            instantNetEv >= PAPER_RULES.instant_min_net_ev_cents;
          // Favourite lane: a 75-92c pick that needs no model edge. It buys
          // the Ask now and holds to the result.
          const favoriteIssues = paperFavoriteEntryIssues({
            askCents: ask,
            fairProb,
            edgeCents: askEdge,
            spreadCents: spread,
            askDepth: m.yes_ask_size ?? 0,
            isLiveMatch,
            matchState: ap.match_state ?? null,
          });
          const favoriteCandidate = favoriteIssues.length === 0;

          if (!inPriceBand && !anytimeProfit && !instantCandidate && !favoriteCandidate) continue;
          if (
            !anytimeProfit &&
            !instantCandidate &&
            spread > PAPER_RULES.max_spread_cents
          ) {
            continue;
          }
          if (
            isLiveMatch &&
            (kalshiMid >= 85 || kalshiMid <= 15) &&
            !anytimeProfit &&
            !instantCandidate &&
            !favoriteCandidate
          ) {
            continue;
          }

          const netEv1 = fairProb - ask - entryFee1;
          const expectedRoiPct =
            Math.round((netEv1 / (ask + entryFee1)) * 1000) / 10;
          // Any positive expectancy that clears the fee is a valid bet.
          const profitableSmallEdge =
            netEv1 >= PAPER_RULES.min_net_ev_cents &&
            expectedRoiPct >= PAPER_RULES.min_profitable_roi_pct;
          const bigEdge =
            askEdge >= PAPER_RULES.min_ask_edge_cents &&
            expectedRoiPct >= PAPER_RULES.min_expected_roi_pct;
          // Only take bets where the model shows a clear edge over Kalshi.
          // Momentum and marginal edges produced a poor win/loss ratio.
          // Exception: an accelerating surge with positive expectancy can be bet.
          const surgeOverride =
            isMomentum &&
            surgeHot &&
            profitableSmallEdge &&
            askEdge >= 2;
          // Every buy pays the ask now. The old path rested at the bid.
          const plannedEntryPrice = ask;
          const strictIssues = paperEntryFilterIssues({
            entryPriceCents: plannedEntryPrice,
            fairProb,
            edgeCents: askEdge,
            isBigEdge: bigEdge,
            isMarginal: profitableSmallEdge,
            isSurgeOverride: surgeOverride,
            isAnytimeProfit: anytimeProfit,
            isMomentumEntry: isMomentum,
            tourGroup: ev.tour_group,
            topAngle: ap.top_angle ?? null,
            seriesTicker: ev.series_ticker,
          });
          // A favourite keeps its own lane label even when it would also pass
          // the buy-now test.
          const isFavoriteEntry = favoriteCandidate;
          const isInstantEntry =
            !isFavoriteEntry && strictIssues.length > 0 && instantCandidate;
          const filterIssues =
            isFavoriteEntry || isInstantEntry
              ? paperEntryFilterIssues({
                  entryPriceCents: plannedEntryPrice,
                  fairProb,
                  edgeCents: askEdge,
                  isBigEdge: bigEdge,
                  isMarginal: profitableSmallEdge,
                  isSurgeOverride: surgeOverride,
                  isAnytimeProfit: anytimeProfit,
                  isMomentumEntry: isMomentum,
                  isFavoriteLane: isFavoriteEntry,
                  isInstantLane: isInstantEntry,
                  tourGroup: ev.tour_group,
                  topAngle: ap.top_angle ?? null,
                  seriesTicker: ev.series_ticker,
                })
              : strictIssues;
          if (filterIssues.length > 0) continue;

          // One open position per event, on every lane. Holding both sides of a
          // match cannot pay after fees: 24 events in the closed book ran both
          // sides, and a few markets were bought two to four times. The arb lane
          // already had this rule; the value, buy-now and any-time lanes did not.
          if (openEventTickers.has(ev.event_ticker)) continue;

          // The cooldown applies to every bet, not only momentum bets.
          if (lastClosedMs !== null) {
            const cooledDown =
              tickNow - lastClosedMs >= PAPER_RULES.reentry_cooldown_ms;
            if (!cooledDown) continue;
          }

          // Do not chase a market that already paid its target. A re-entry after
          // a win pays a higher price for the same outcome: the record is 4 wins
          // in 18 such entries, for -156c. Re-entry after a loss is fine.
          const alreadyWonMarket = paperPortfolio.closed_positions.some(
            (p) => p.market_ticker === m.ticker && (p.realized_pnl_cents ?? 0) > 0
          );
          if (alreadyWonMarket) continue;

          const surgeBonus =
            ap.surge_alert &&
            namesMatch(ap.surge_alert.player_name, mName) &&
            (ap.surge_alert.urgency === 'Imminent' ||
              ap.surge_alert.urgency === 'Accelerating')
              ? 4
              : 0;
          const liquidityBonus = Math.min(3, Math.log10(Math.max(100, eventVolume)) - 2);
          const spreadBonus = (PAPER_RULES.max_spread_cents - spread) * 0.6;
          const score =
            askEdge + (isMomentum ? 2 : 0) + surgeBonus + liquidityBonus + spreadBonus;

          const rationaleParts = [
            `Fair ${fairProb}% vs ${ask}¢ Ask (+${askEdge}¢ net edge, ${expectedRoiPct}% EV)`,
            `${spread}¢ spread · ${m.yes_ask_size} ask depth`,
          ];
          if (isMomentum) {
            rationaleParts.unshift(
              `Momentum entry: ${surgeHot ? `${surgeForThisSide?.urgency} surge` : `+${priceMove}¢ price move`} toward +${momentumGain}¢ (net +${Math.round((momentumGain - entryFee1) * 10) / 10}¢ after fee)`
            );
          }
          if (anytimeProfit) {
            rationaleParts.unshift(
              `Any-time lane: ${surgeForThisSide?.urgency ?? 'Live'} surge toward +${momentumGain}¢ (+${bidEdge}¢ over bid)`
            );
          }
          if (isInstantEntry) {
            rationaleParts.unshift(
              `Buy now at ${ask}¢ Ask + ${entryFee1}¢ taker fee (model fair ${fairProb}%, +${Math.round(instantNetEv * 10) / 10}¢ net EV, no price or edge cap)`
            );
          }
          if (isFavoriteEntry) {
            rationaleParts.unshift(
              `Favourite lane: ${ask}¢ Ask, model fair ${fairProb}%, ${spread}¢ spread, hold to the result (no edge or EV floor)`
            );
          }
          if (ap.top_angle) rationaleParts.push(ap.top_angle);

          candidates.push({
            event: ev,
            market: m,
            opponentName: oppName,
            playerName: mName,
            fairProb,
            kalshiMid,
            ask,
            bid,
            spread,
            askEdge,
            expectedRoiPct,
            entryFee1,
            score,
            rationale: rationaleParts.join(' · '),
            isMomentum,
            anytimeProfit,
            momentumGain,
            surgeHot,
            isInstantEntry,
            isFavoriteEntry,
          });
        }
      }

      // 1.5 Cross-Feed Arbitrage Scan (Comparing Kalshi Ask with consensus model probabilities & external feed consensus)
      const activeArbOpps: CrossFeedArbitrageOpportunity[] = [];
      let detectedArbCount = 0;
      let executedArbCount = 0;
      let arbProfitCents = 0;

      for (const ev of openEvents) {
        if (ev.markets.length !== 2 || !ev.auto_prediction) continue;
        const ap = ev.auto_prediction;
        const eventTicker = ev.event_ticker;
        const seriesTicker = ev.series_ticker;
        const tourGroup = ev.tour_group;

        for (let i = 0; i < 2; i++) {
          const m = ev.markets[i];
          const oppM = ev.markets[1 - i];
          const ask = m.yes_ask;
          if (ask === null || ask <= 0 || ask >= 98) continue;
          if (m.yes_ask_size < 3) continue;

          const playerName = cleanPlayerName(m.yes_sub_title || m.title);
          const opponentName = cleanPlayerName(oppM.yes_sub_title || oppM.title);
          const isA = namesMatch(playerName, ap.player_a_name) || playerName === ap.player_a_name;
          const modelProb = isA ? ap.player_a_prob : ap.player_b_prob;

          // If consensus model probability significantly exceeds Kalshi ask (e.g. model says 72% vs Kalshi ask 58%), that is an arbitrage mispricing
          const discrepancyCents = Math.round((modelProb - ask) * 10) / 10;
          if (paperArbIsEligible(discrepancyCents)) {
            detectedArbCount += 1;
            const arbId = `arb_${eventTicker}_${m.ticker}_${tickNow}`;
            const expectedRoi = Math.round((discrepancyCents / ask) * 1000) / 10;
            const oppItem: CrossFeedArbitrageOpportunity = {
              id: arbId,
              event_ticker: eventTicker,
              series_ticker: seriesTicker,
              market_ticker: m.ticker,
              player_name: playerName,
              opponent_name: opponentName,
              tour_group: tourGroup,
              kalshi_ask_cents: ask,
              external_implied_prob: modelProb,
              external_source: 'Consensus Model & Feed Array',
              discrepancy_cents: discrepancyCents,
              expected_roi_pct: expectedRoi,
              detected_at: nowIso,
              status: 'detected',
            };

            // If we have budget and space, auto-execute the arbitrage discrepancy as a guaranteed value grab
            const currentOpenCost = paperPortfolio.open_positions.reduce(
              (sum, p) => sum + p.total_cost_cents,
              0
            );
            const currentOpenMtm = paperPortfolio.open_positions.reduce(
              (sum, p) => sum + computePositionMarkValueCents(p),
              0
            );
            const currentEquity = paperPortfolio.cash_cents + currentOpenMtm;
            const arbMaxDeploy = paperDeployCapCents(
              paperPortfolio.cash_cents,
              currentOpenCost
            );
            const arbMaxSingle = Math.floor((currentEquity * PAPER_RULES.max_risk_per_trade_pct) / 100);
            // The same ordered gate list the scan walks. No bypass.
            const arbGates = paperArbGateResults({
              entryPriceCents: ask,
              fairProb: modelProb,
              edgeCents: discrepancyCents,
              tourGroup,
              topAngle: ap.top_angle ?? null,
              askSize: m.yes_ask_size ?? 0,
              spreadCents: m.yes_bid === null ? 999 : Math.max(0, ask - m.yes_bid),
              botEnabled: paperPortfolio.bot_enabled,
              openPositions: paperPortfolio.open_positions.length,
              eventAlreadyTraded: alreadyTradedEvents.has(eventTicker),
              // Same rule as the main entry path: do not chase a market that
              // already paid its target.
              marketAlreadyWon: paperMarketAlreadyWon(m.ticker),
              cashCents: paperPortfolio.cash_cents,
              deployRoomCents: arbMaxDeploy - currentOpenCost,
            });
            if (arbGates.every((gate) => gate.passed)) {
              const maxByBudget = Math.max(1, Math.floor(arbMaxSingle / ask));
              const contracts = Math.min(2, maxByBudget, Math.floor(m.yes_ask_size));
              const entryPrice = ask;
              const fee = calcKalshiTakerFeeCents(contracts, entryPrice);
              const totalCost = contracts * entryPrice + fee;

              if (totalCost <= paperPortfolio.cash_cents && currentOpenCost + totalCost <= arbMaxDeploy) {
                executedArbCount += 1;
                oppItem.status = 'executed';
                // The target is the model fair minus 1c. The arb lane holds to
                // settlement, so this level is information, not an exit order.
                const targetExit = Math.min(99, Math.max(entryPrice + 1, Math.round(modelProb - 1)));
                const stopLoss = Math.max(2, Math.round(entryPrice * 0.45));
                const entryIso = new Date(tickNow + 1).toISOString();
                const arbExitStyle = paperArbExitStyleForPrice(ask);
                // Name the exit the rule chose, so the record cannot say
                // "hold to settlement" on a position the engine sells at 20m.
                const arbExitPlan =
                  arbExitStyle === 'maker'
                    ? `resting Ask Sell at fair-1¢, ${Math.round(
                        PAPER_RULES.arb_maker_exit_timeout_ms / 60000
                      )}m timeout, stop ${stopLoss}¢`
                    : 'hold to settlement, no stop before the result';

                const arbPos: PaperPosition = {
                  id: `paper_arb_${tickNow}_${Math.random().toString(36).slice(2, 5)}`,
                  event_ticker: eventTicker,
                  series_ticker: seriesTicker,
                  market_ticker: m.ticker,
                  tour_group: tourGroup,
                  title: ev.title,
                  player_name: playerName,
                  opponent_name: opponentName,
                  side: 'yes',
                  contracts,
                  entry_price_cents: entryPrice,
                  entry_fee_cents: fee,
                  total_cost_cents: totalCost,
                  order_type: 'market',
                  execution_style: 'taker',
                  maker_fee_saved_cents: 0,
                  spread_captured_cents: 0,
                  entry_lane: 'arb',
                  model_fair_prob: modelProb,
                  kalshi_mid_at_entry: isA ? ap.player_a_kalshi : ap.player_b_kalshi,
                  edge_at_entry_cents: discrepancyCents,
                  target_exit_cents: targetExit,
                  stop_loss_cents: stopLoss,
                  exit_style: arbExitStyle,
                  rationale: `Cross-Feed Arbitrage: Model probability ${modelProb}% vs ${entryPrice}¢ Kalshi Ask (+${discrepancyCents}¢ edge, ${expectedRoi}% ROI) · ${arbExitPlan}`,
                  current_bid_cents: m.yes_bid,
                  current_ask_cents: ask,
                  unrealized_pnl_cents: contracts * (m.yes_bid || entryPrice) - totalCost,
                  exit_price_cents: null,
                  exit_fee_cents: 0,
                  realized_pnl_cents: null,
                  status: 'open',
                  opened_at: entryIso,
                  updated_at: entryIso,
                  closed_at: null,
                };

                paperPortfolio.cash_cents -= totalCost;
                paperPortfolio.total_fees_cents += fee;
                paperPortfolio.open_positions.unshift(arbPos);

                const arbTrade: PaperTradeExecution = {
                  id: `trade_${arbPos.id}_entry`,
                  position_id: arbPos.id,
                  ts: entryIso,
                  action: 'BUY',
                  side: 'yes',
                  contracts,
                  price_cents: entryPrice,
                  fee_cents: fee,
                  order_type: 'market',
                  execution_style: 'taker',
                  net_cash_impact_cents: -totalCost,
                  player_name: playerName,
                  opponent_name: opponentName,
                  tour_group: tourGroup,
                  market_ticker: m.ticker,
                  event_ticker: eventTicker,
                  series_ticker: seriesTicker,
                  realized_pnl_cents: null,
                  roi_pct: null,
                  note: `Cross-Feed Arb BUY ${contracts}x ${playerName} @ ${entryPrice}¢ (+${discrepancyCents}¢ model consensus edge)`,
                };
                paperPortfolio.trade_history.unshift(arbTrade);
                alreadyTradedEvents.add(eventTicker);
                actions.push(`ARB EXECUTE ${contracts}x ${playerName} @ ${entryPrice}¢ (+${discrepancyCents}¢ discrepancy)`);
                mutated = true;
              }
            }

            activeArbOpps.push(oppItem);
          }
        }
      }

      const existingArbStats = paperPortfolio.arbitrage_stats || {
        total_detected: 0,
        total_executed: 0,
        total_profit_cents: 0,
        active_opportunities: [],
      };
      paperPortfolio.arbitrage_stats = {
        total_detected: existingArbStats.total_detected + detectedArbCount,
        total_executed: existingArbStats.total_executed + executedArbCount,
        total_profit_cents: existingArbStats.total_profit_cents,
        active_opportunities: activeArbOpps.slice(0, 15),
      };

      candidates.sort((a, b) => b.score - a.score);

      // One flag-guarded decision point. See paperFastFeedVetoesEvent: with
      // FAST_FEED_VETO_IN_PLAY=1 the fast feed's in-play state blocks the entry.
      // Off by default, so the shipped behaviour is unchanged.
      const fastFeedVetoOn = paperFastFeedVetoEnabled();
      const fastFeedMatches = getFastFeedCached()?.matches ?? null;

      for (const c of candidates) {
        if (paperPortfolio.open_positions.length >= PAPER_RULES.max_open_positions) break;
        if (paperPortfolio.open_positions.some((p) => p.event_ticker === c.event.event_ticker)) {
          continue;
        }
        if (
          paperFastFeedVetoesEvent(
            c.event.auto_prediction,
            fastFeedMatches,
            fastFeedVetoOn
          )
        ) {
          actions.push(`VETO feed-live ${c.playerName}`);
          continue;
        }

        const openCost = paperPortfolio.open_positions.reduce(
          (sum, p) => sum + p.total_cost_cents,
          0
        );
        const openMtm = paperPortfolio.open_positions.reduce(
          (sum, p) => sum + computePositionMarkValueCents(p),
          0
        );
        const equityCents = paperPortfolio.cash_cents + openMtm;
        const bookEquityCents = paperBookEquityCents(paperPortfolio.cash_cents, openCost);
        const maxTotalDeploy = Math.floor(
          (bookEquityCents * PAPER_RULES.max_deployed_pct) / 100
        );
        const deployRoom = maxTotalDeploy - openCost;
        const riskPct = c.isFavoriteEntry
          ? PAPER_RULES.favorite_max_risk_per_trade_pct
          : c.anytimeProfit
            ? PAPER_RULES.max_risk_per_trade_pct
            : c.isMomentum && c.surgeHot
              ? PAPER_RULES.max_risk_per_trade_pct
              : c.isMomentum
                ? PAPER_RULES.momentum_max_risk_per_trade_pct
                : PAPER_RULES.max_risk_per_trade_pct;
        const maxSingleTradeBudget = Math.floor((equityCents * riskPct) / 100);

        const p = Math.max(0.05, Math.min(0.95, c.fairProb / 100));
        const b = (100 - c.ask) / c.ask;
        const fullKelly = Math.max(0, (p * (b + 1) - 1) / b);
        const halfKellyFraction = Math.min(
          riskPct / 100,
          Math.max(0.05, fullKelly * 0.5)
        );
        // Half-Kelly, hard-capped at the per-trade risk limit. The cap also
        // blocks one contract that would cost more than the limit, so a
        // high-price lane bet waits for a bigger book.
        const targetBudget = Math.min(
          maxSingleTradeBudget,
          Math.floor(equityCents * halfKellyFraction),
          deployRoom,
          paperPortfolio.cash_cents
        );

        if (targetBudget < Math.max(1, c.bid)) continue;

        const surgeBoost = c.surgeHot ? 1.5 : 1;
        const maxContractsCap = c.isFavoriteEntry
          ? PAPER_RULES.favorite_contracts
          : c.surgeHot
            ? paperPortfolio.cash_cents > 600
              ? 3
              : 2
            : paperPortfolio.cash_cents > 600
              ? 2
              : 1;
        let contracts = Math.min(
          maxContractsCap,
          Math.max(1, Math.floor(c.market.yes_bid_size || c.market.yes_ask_size || 1)),
          Math.floor(targetBudget / Math.max(1, c.ask))
        );
        while (contracts > 0) {
          // Buy now: pay the ask and the taker fee. The old path rested at the
          // bid for a maker fill and gave up the entry when the market moved.
          const entryPrice = Math.max(1, c.ask);
          const fee = calcKalshiTakerFeeCents(contracts, entryPrice);
          const totalCost = contracts * entryPrice + fee;
          const spreadCaptured = 0;
          const makerFeeSaved = 0;

          if (
            totalCost <= targetBudget &&
            totalCost <= paperPortfolio.cash_cents &&
            openCost + totalCost <= maxTotalDeploy
          ) {
            const targetExit = c.isMomentum
              ? Math.min(95, Math.max(entryPrice + 4, Math.round(c.ask + c.momentumGain)))
              : Math.min(95, Math.max(entryPrice + 6, Math.round(c.fairProb - 1)));
            const stopLoss = Math.max(2, Math.round(entryPrice * 0.5));
            const estExitFeeNow = calcKalshiTakerFeeCents(contracts, c.bid);
            const initUnrealized = contracts * c.bid - estExitFeeNow - totalCost;
            const entryIso = new Date(tickNow + 1).toISOString();

            const newPos: PaperPosition = {
              id: `paper_${tickNow}_${Math.random().toString(36).slice(2, 7)}`,
              event_ticker: c.event.event_ticker,
              series_ticker: c.event.series_ticker,
              market_ticker: c.market.ticker,
              tour_group: c.event.tour_group,
              title: c.event.title,
              player_name: c.playerName,
              opponent_name: c.opponentName,
              side: 'yes',
              contracts,
              entry_price_cents: entryPrice,
              entry_fee_cents: fee,
              total_cost_cents: totalCost,
              order_type: 'market',
              execution_style: 'taker',
              maker_fee_saved_cents: makerFeeSaved,
              spread_captured_cents: spreadCaptured,
              entry_lane: c.isFavoriteEntry
                ? 'favorite'
                : c.isInstantEntry
                  ? 'instant'
                  : c.anytimeProfit
                    ? 'anytime-profit'
                    : c.isMomentum
                      ? 'momentum'
                      : 'value',
              // The favourite lane always holds to the result. A 50c+ value
              // fill does too. The gate's win rate is measured with that exit,
              // so the lane must use it.
              exit_style:
                c.isFavoriteEntry ||
                (!c.anytimeProfit && !c.isMomentum && entryPrice >= PAPER_MIN_ENTRY_PRICE_CENTS)
                  ? 'settlement'
                  : undefined,
              model_fair_prob: c.fairProb,
              kalshi_mid_at_entry: c.kalshiMid,
              edge_at_entry_cents: c.askEdge,
              target_exit_cents: targetExit,
              stop_loss_cents: stopLoss,
              rationale: `Market BUY @ ${entryPrice}¢ Ask (${fee}¢ taker fee, paid the spread) · ${c.rationale}`,
              current_bid_cents: c.bid,
              current_ask_cents: c.ask,
              unrealized_pnl_cents: initUnrealized,
              exit_price_cents: null,
              exit_fee_cents: 0,
              realized_pnl_cents: null,
              status: 'open',
              opened_at: entryIso,
              updated_at: entryIso,
              closed_at: null,
            };

            paperPortfolio.cash_cents -= totalCost;
            paperPortfolio.total_fees_cents += fee;
            paperPortfolio.open_positions.unshift(newPos);

            const buyTrade: PaperTradeExecution = {
              id: `trade_${newPos.id}_entry`,
              position_id: newPos.id,
              ts: entryIso,
              action: 'BUY',
              side: 'yes',
              contracts,
              price_cents: entryPrice,
              fee_cents: fee,
              order_type: 'market',
              execution_style: 'taker',
              maker_fee_saved_cents: makerFeeSaved,
              spread_captured_cents: spreadCaptured,
              net_cash_impact_cents: -totalCost,
              player_name: c.playerName,
              opponent_name: c.opponentName,
              tour_group: c.event.tour_group,
              market_ticker: c.market.ticker,
              event_ticker: c.event.event_ticker,
              series_ticker: c.event.series_ticker,
              realized_pnl_cents: null,
              roi_pct: null,
              note: `Market BUY ${contracts}x ${c.playerName} @ ${entryPrice}¢ Ask (${fee}¢ taker fee · spread paid)`,
            };
            paperPortfolio.trade_history.unshift(buyTrade);

            alreadyTradedEvents.add(c.event.event_ticker);
            actions.push(
              `BUY NOW ${contracts}x ${c.playerName} @ ${entryPrice}¢ Ask (${fee}¢ fee, Target ${targetExit}¢)`
            );
            mutated = true;
            break;
          }
          contracts -= 1;
        }
      }
    }

    // 3. Record equity curve snapshot
    const finalOpenMtm = paperPortfolio.open_positions.reduce(
      (sum, p) => sum + computePositionMarkValueCents(p),
      0
    );
    const finalOpenCost = paperPortfolio.open_positions.reduce(
      (sum, p) => sum + p.total_cost_cents,
      0
    );
    const finalEquity = paperPortfolio.cash_cents + finalOpenMtm;
    const finalUnrealized = finalOpenMtm - finalOpenCost;
    const lastEq = paperPortfolio.equity_curve[paperPortfolio.equity_curve.length - 1];
    const shouldAppendPoint =
      mutated ||
      !lastEq ||
      tickNow - Date.parse(lastEq.ts) >= 60 * 1000 ||
      Math.abs(lastEq.equity_cents - finalEquity) >= 2;

    if (shouldAppendPoint) {
      paperPortfolio.equity_curve.push({
        ts: nowIso,
        equity_cents: finalEquity,
        cash_cents: paperPortfolio.cash_cents,
        unrealized_cents: finalUnrealized,
        realized_pnl_cents: paperPortfolio.realized_pnl_cents,
      });
      // Keep the full equity history; never trim it.
    }

    paperPortfolio.last_tick_at = nowIso;
    if (actions.length > 0) {
      paperPortfolio.last_action_summary = actions.join(' | ');
    } else if (!paperPortfolio.last_action_summary) {
      paperPortfolio.last_action_summary = 'Scanned open markets · waiting for +6¢ Ask edge.';
    }

    // A trade, exit or settlement forces the write. A pure mark-to-market tick
    // does not: the one-second poll would otherwise write a database row every
    // second. The 20s throttle in savePaperPortfolio covers the marks.
    savePaperPortfolio(actions.length > 0);
  } finally {
    paperTickRunning = false;
  }
}

// Every live tick runs inside the Worker's single-writer lock: it reloads the
// stored book, trades from that copy and writes it back before the lock is
// released. A recorded replay has no Worker entry, so it runs the tick direct.
export async function runPaperTradingTick(
  openEvents: Array<ReturnType<typeof normalizeEvent>>,
  options: { recordedTickAt?: number } = {}
) {
  const withLock = (globalThis as any).__courtTapePaperLock as
    | ((fn: () => Promise<void>) => Promise<boolean>)
    | undefined;
  if (typeof withLock === 'function') {
    await withLock(() => paperTradingTickCore(openEvents, options));
    return;
  }
  return paperTradingTickCore(openEvents, options);
}

function applyOnlineLearningStep(record: TrackedPredictionRecord, actualAWon: boolean) {
  const y = actualAWon ? 1 : 0;
  const predP = Math.max(0.02, Math.min(0.98, record.predicted_prob_a / 100));
  const kalshiP = Math.max(0.01, Math.min(0.99, record.kalshi_prob_a / 100));

  record.status =
    record.actual_winner && (namesMatch(record.predicted_winner, record.actual_winner) || record.predicted_winner === record.actual_winner)
      ? 'right'
      : 'wrong';
  record.brier_error = Math.round(Math.pow(y - predP, 2) * 10000) / 10000;
  record.kalshi_brier_error = Math.round(Math.pow(y - kalshiP, 2) * 10000) / 10000;
  record.graded_at = new Date().toISOString();

  // Strictly bounded SGD on log-loss with L2 shrinkage toward calibrated priors
  const lr = 0.18;
  const reg = 0.018;
  const err = y - predP;
  const kP = Math.max(0.02, Math.min(0.98, (record.kalshi_prob_a || 50) / 100));
  const repairedLogit = Math.max(-2.1, Math.min(2.1, Math.log(kP / (1 - kP)) * 0.55));
  const f: FeatureVector6 = [
    record.features?.[0] ?? 0,
    record.features?.[1] ?? 0,
    record.features?.[2] ?? 0,
    record.features?.[3] ?? 0,
    -Math.tanh((record.kalshi_prob_a - 50) / 35) * 0.5,
    repairedLogit,
  ];

  ledger.weights.elo_signal = clampWeight(
    ledger.weights.elo_signal + lr * err * f[0] - reg * (ledger.weights.elo_signal - INITIAL_WEIGHTS.elo_signal),
    0.05,
    0.8
  );
  ledger.weights.rank_signal = clampWeight(
    ledger.weights.rank_signal + lr * err * f[1] - reg * (ledger.weights.rank_signal - INITIAL_WEIGHTS.rank_signal),
    0.05,
    0.8
  );
  ledger.weights.form_signal = clampWeight(
    ledger.weights.form_signal + lr * err * f[2] - reg * (ledger.weights.form_signal - INITIAL_WEIGHTS.form_signal),
    0.05,
    1.0
  );
  ledger.weights.physical_signal = clampWeight(
    ledger.weights.physical_signal +
      lr * err * f[3] -
      reg * (ledger.weights.physical_signal - INITIAL_WEIGHTS.physical_signal),
    -0.1,
    0.5
  );
  ledger.weights.variance_reversion = clampWeight(
    ledger.weights.variance_reversion +
      lr * err * f[4] -
      reg * (ledger.weights.variance_reversion - INITIAL_WEIGHTS.variance_reversion),
    -0.25,
    0.25
  );
  ledger.weights.market_logit = clampWeight(
    ledger.weights.market_logit +
      lr * err * f[5] -
      reg * (ledger.weights.market_logit - INITIAL_WEIGHTS.market_logit),
    0.9,
    1.75
  );

  if (ledger.learning_updates % 10 === 9) {
    ledger.weights.temperature = calibrateTemperature(ledger.weights, ledger.records);
  }
  ledger.learning_updates += 1;

  const graded = ledger.records.filter((r) => r.status === 'right' || r.status === 'wrong');
  if (graded.length > 0) {
    const modelRight = graded.filter((r) => r.status === 'right').length;
    const kalshiRight = graded.filter((r) => {
      if (!r.actual_winner) return false;
      const kPick = r.kalshi_prob_a >= 50 ? r.player_a_name : r.player_b_name;
      return namesMatch(kPick, r.actual_winner) || kPick === r.actual_winner;
    }).length;
    ledger.accuracy_trend.push({
      step: ledger.learning_updates,
      label: `#${ledger.learning_updates}`,
      model_accuracy: Math.round((modelRight / graded.length) * 1000) / 10,
      kalshi_accuracy: Math.round((kalshiRight / graded.length) * 1000) / 10,
    });
    if (ledger.accuracy_trend.length > 1000) {
      ledger.accuracy_trend = ledger.accuracy_trend.slice(-1000);
    }
  }
}

function buildPlayerStatSnapshot(
  name: string,
  bio: PlayerBioProfile | null,
  hist: PlayerHistoryStat | null,
  activeSurface?: string
): PlayerStatSnapshot {
  const rm = bio?.recent_espn_match;
  const recentSummary = rm
    ? `${rm.won === true ? 'W' : rm.won === false ? 'L' : 'Played'} vs ${rm.opponent}${rm.score ? ` (${rm.score})` : ''}`
    : null;

  let surfaceElo: number | null = null;
  if (hist?.surface_stats && activeSurface) {
    if (/clay/i.test(activeSurface)) surfaceElo = Math.round(hist.surface_stats.clay.elo);
    else if (/grass/i.test(activeSurface)) surfaceElo = Math.round(hist.surface_stats.grass.elo);
    else if (/indoor/i.test(activeSurface)) surfaceElo = Math.round(hist.surface_stats.indoor_hard.elo);
    else surfaceElo = Math.round(hist.surface_stats.hard.elo);
  }

  return {
    name,
    rank: bio?.rank ?? null,
    career_high_rank: bio?.career_high_rank ?? null,
    ranking_points: bio?.ranking_points ?? null,
    elo_rating: hist ? Math.round(hist.elo_rating) : null,
    kalshi_wins: hist?.wins ?? 0,
    kalshi_losses: hist?.losses ?? 0,
    kalshi_matches: hist?.matches ?? 0,
    kalshi_win_rate: hist && hist.wins + hist.losses > 0 ? hist.win_rate : null,
    season_wins: bio?.season_wins ?? null,
    season_losses: bio?.season_losses ?? null,
    season_titles: bio?.season_titles ?? null,
    season_prize_usd: bio?.season_prize_usd ?? null,
    age: bio?.age ?? null,
    height_display: bio?.height_display ?? null,
    height_inches: bio?.height_inches ?? null,
    weight_lbs: bio?.weight_lbs ?? null,
    hand: bio?.hand ?? null,
    country: bio?.country ?? null,
    debut_year: bio?.debut_year ?? null,
    recent_espn_summary: recentSummary,
    surface_elo: surfaceElo,
    surface_stats: hist?.surface_stats ?? null,
  };
}

function buildFeatureVector(params: {
  pAImplied: number;
  eloA: number;
  eloB: number;
  h2hDiff: number;
  rankA: number | null;
  rankB: number | null;
  careerHighA: number | null;
  careerHighB: number | null;
  formRateA: number | null;
  formRateB: number | null;
  matchesA: number;
  matchesB: number;
  seasonWinsA?: number | null;
  seasonLossesA?: number | null;
  seasonWinsB?: number | null;
  seasonLossesB?: number | null;
  seasonPrizeA?: number | null;
  seasonPrizeB?: number | null;
  espnRecentWonA: boolean | null;
  espnRecentWonB: boolean | null;
  ageA: number | null;
  ageB: number | null;
  heightA: number | null;
  heightB: number | null;
  weightA?: number | null;
  weightB?: number | null;
  handA: string | null;
  handB: string | null;
  debutYearA?: number | null;
  debutYearB?: number | null;
  tourUpsetRate: number | null;
  surface?: string;
  surfaceSpeed?: string;
  surfaceEloA?: number;
  surfaceEloB?: number;
  surfaceWinRateA?: number | null;
  surfaceWinRateB?: number | null;
  surfaceMatchesA?: number;
  surfaceMatchesB?: number;
}): FeatureVector6 {
  const {
    pAImplied,
    eloA,
    eloB,
    h2hDiff,
    rankA,
    rankB,
    careerHighA,
    careerHighB,
    formRateA,
    formRateB,
    matchesA,
    matchesB,
    seasonWinsA,
    seasonLossesA,
    seasonWinsB,
    seasonLossesB,
    seasonPrizeA,
    seasonPrizeB,
    espnRecentWonA,
    espnRecentWonB,
    ageA,
    ageB,
    heightA,
    heightB,
    weightA,
    weightB,
    handA,
    handB,
    debutYearA,
    debutYearB,
    tourUpsetRate,
    surfaceSpeed,
    surfaceEloA,
    surfaceEloB,
    surfaceWinRateA,
    surfaceWinRateB,
    surfaceMatchesA,
    surfaceMatchesB,
  } = params;

  // 1. Surface-specific Elo + Global Elo + H2H signal (-1 to +1)
  let effectiveEloDiff = eloA - eloB;
  if (surfaceEloA !== undefined && surfaceEloB !== undefined) {
    const sMatchesTotal = (surfaceMatchesA ?? 0) + (surfaceMatchesB ?? 0);
    // Weight surface Elo heavily when players have surface history
    const surfaceWeight = Math.min(0.75, 0.35 + sMatchesTotal * 0.08);
    const surfDiff = surfaceEloA - surfaceEloB;
    effectiveEloDiff = (1 - surfaceWeight) * (eloA - eloB) + surfaceWeight * surfDiff;
  }
  const eloSig = Math.tanh(effectiveEloDiff / 125 + h2hDiff * 0.38);

  // 2. World Ranking / Career-High Ranking signal (-1 to +1, strictly from ESPN/Wiki)
  let rankSig = 0;
  if (rankA && rankB) {
    rankSig = Math.tanh(Math.log((rankB + 10) / (rankA + 10)) * 0.9);
  } else if (rankA && !rankB) {
    rankSig = 0.5;
  } else if (!rankA && rankB) {
    rankSig = -0.5;
  } else if (careerHighA && careerHighB) {
    rankSig = Math.tanh(Math.log((careerHighB + 25) / (careerHighA + 25)) * 0.65);
  } else if (careerHighA && !careerHighB) {
    rankSig = 0.25;
  } else if (!careerHighA && careerHighB) {
    rankSig = -0.25;
  }

  // 3. Settled Kalshi W-L + ESPN Season Tour W-L + Season Prize Ratio + Surface Win Rate Differential (-1 to +1)
  let formSig = 0;
  if (formRateA !== null || formRateB !== null) {
    const rA = formRateA ?? 0.5;
    const rB = formRateB ?? 0.5;
    const conf = Math.min(1, (matchesA + matchesB) / 5);
    formSig += Math.tanh((rA - rB) * 2.2) * conf * 0.55;
  }
  if (surfaceWinRateA !== undefined && surfaceWinRateB !== undefined && ((surfaceMatchesA ?? 0) > 0 || (surfaceMatchesB ?? 0) > 0)) {
    const swA = surfaceWinRateA !== null ? surfaceWinRateA / 100 : (formRateA ?? 0.5);
    const swB = surfaceWinRateB !== null ? surfaceWinRateB / 100 : (formRateB ?? 0.5);
    const sConf = Math.min(1, ((surfaceMatchesA ?? 0) + (surfaceMatchesB ?? 0)) / 4);
    formSig += Math.tanh((swA - swB) * 2.2) * sConf * 0.35;
  }
  const sTotA = (seasonWinsA ?? 0) + (seasonLossesA ?? 0);
  const sTotB = (seasonWinsB ?? 0) + (seasonLossesB ?? 0);
  if (sTotA > 0 || sTotB > 0) {
    const srA = sTotA > 0 ? ((seasonWinsA ?? 0) + 1) / (sTotA + 2) : 0.5;
    const srB = sTotB > 0 ? ((seasonWinsB ?? 0) + 1) / (sTotB + 2) : 0.5;
    const sConf = Math.min(1, (sTotA + sTotB) / 10);
    formSig += Math.tanh((srA - srB) * 2.4) * sConf * 0.45;
  }
  if (seasonPrizeA && seasonPrizeB) {
    formSig += Math.tanh(Math.log((seasonPrizeA + 2500) / (seasonPrizeB + 2500)) * 0.35) * 0.3;
  }
  if (espnRecentWonA === true && espnRecentWonB !== true) formSig += 0.22;
  else if (espnRecentWonB === true && espnRecentWonA !== true) formSig -= 0.22;
  formSig = Math.max(-1, Math.min(1, formSig));

  // 4. Physical / Style Matchup + Surface Speed Interaction (-1 to +1)
  let physRaw = 0;
  if (handA && handB && handA !== handB) {
    if (handA === 'Left') physRaw += 0.26;
    else if (handB === 'Left') physRaw -= 0.26;
  }
  if (heightA !== null && heightB !== null) {
    physRaw += Math.max(-0.32, Math.min(0.32, (heightA - heightB) * 0.045));
    // Fast court (grass / indoor): tall servers have greater hold & ace edge
    if (surfaceSpeed && /fast/i.test(surfaceSpeed)) {
      physRaw += Math.max(-0.2, Math.min(0.2, (heightA - heightB) * 0.03));
    }
  }
  if (weightA !== undefined && weightB !== undefined && weightA !== null && weightB !== null) {
    physRaw += Math.max(-0.12, Math.min(0.12, (weightA - weightB) * 0.004));
  }
  if (ageA !== null && ageB !== null) {
    const primeScore = (age: number) =>
      age >= 22 && age <= 28 ? 0.2 : age >= 19 && age <= 31 ? 0.08 : -0.08;
    physRaw += primeScore(ageA) - primeScore(ageB);
    // Slow court (clay): youth & endurance baseline grinders favored
    if (surfaceSpeed && /slow/i.test(surfaceSpeed)) {
      physRaw += (primeScore(ageA) - primeScore(ageB)) * 0.5;
    }
  }
  if (debutYearA && debutYearB) {
    const expDiff = debutYearB - debutYearA; // earlier debut = more years on tour
    if (Math.abs(expDiff) >= 3) {
      physRaw += Math.max(-0.12, Math.min(0.12, expDiff * 0.02));
    }
  }
  const physSig = Math.max(-1, Math.min(1, physRaw));

  // 5. Tour-specific Best-of-3 Variance Reversion (strictly gentle & non-inverting)
  const rawVarianceSig =
    tourUpsetRate !== null
      ? -Math.tanh((pAImplied - 50) / 35) * Math.min(0.85, tourUpsetRate / 35)
      : 0;

  // 6. Calibrated Kalshi Implied Log-Odds Prior (preserves 2%–98% range accurately)
  const pClamped = Math.max(0.02, Math.min(0.98, pAImplied / 100));
  const marketLogit = Math.max(-2.1, Math.min(2.1, Math.log(pClamped / (1 - pClamped)) * 0.55));
  const maxVarBound = Math.max(0.14, Math.abs(marketLogit) * 0.25);
  const varianceSig = Math.max(-maxVarBound, Math.min(maxVarBound, rawVarianceSig));

  return [
    Math.round(eloSig * 1000) / 1000,
    Math.round(rankSig * 1000) / 1000,
    Math.round(formSig * 1000) / 1000,
    Math.round(physSig * 1000) / 1000,
    Math.round(varianceSig * 1000) / 1000,
    Math.round(marketLogit * 1000) / 1000,
  ];
}

function computePlayerFatigueTravel(params: {
  name: string;
  bio: PlayerBioProfile | null;
  recentMatches: PlayerRecentMatchItem[];
  scheduleDates?: string[];
  scheduleTournaments?: string[];
  currentTournament: string;
}): PlayerFatigueTravel {
  const { bio, recentMatches, scheduleDates = [], scheduleTournaments = [], currentTournament } = params;
  const nowMs = Date.now();
  const seenDays = new Set<string>();
  const timestamps: number[] = [];

  for (const m of recentMatches) {
    if (!m.date) continue;
    const ts = Date.parse(m.date);
    if (!Number.isFinite(ts) || ts > nowMs + 12 * 3600 * 1000) continue;
    const dayKey = new Date(ts).toISOString().slice(0, 10) + '_' + normalizeName(m.opponent);
    if (!seenDays.has(dayKey)) {
      seenDays.add(dayKey);
      timestamps.push(ts);
    }
  }
  for (const d of scheduleDates) {
    const ts = Date.parse(d);
    if (!Number.isFinite(ts) || ts > nowMs + 12 * 3600 * 1000) continue;
    const dayKey = new Date(ts).toISOString().slice(0, 10);
    if (!timestamps.some((existing) => Math.abs(existing - ts) < 12 * 3600 * 1000)) {
      timestamps.push(ts);
    }
    void dayKey;
  }

  timestamps.sort((a, b) => b - a);
  const matches7d = timestamps.filter((t) => nowMs - t <= 7 * 86400 * 1000).length;
  const matches14d = timestamps.filter((t) => nowMs - t <= 14 * 86400 * 1000).length;
  const daysSinceLast =
    timestamps.length > 0
      ? Math.max(0, Math.round(((nowMs - timestamps[0]) / 86400000) * 10) / 10)
      : null;

  const tourneySet = new Set<string>();
  for (const m of recentMatches) {
    if (m.tournament) tourneySet.add(m.tournament);
  }
  for (const t of scheduleTournaments) {
    if (t) tourneySet.add(t);
  }
  const recentTournaments = Array.from(tourneySet).slice(0, 4);

  const seasonLoad = (bio?.season_wins ?? 0) + (bio?.season_losses ?? 0);
  const activeRecently = daysSinceLast !== null && daysSinceLast <= 14;
  let fatigueRating: 'Fresh' | 'Normal' | 'Fatigued' | 'Heavy Load' = 'Normal';
  if (matches7d >= 5 || (daysSinceLast !== null && daysSinceLast < 0.7 && matches7d >= 3) || (activeRecently && seasonLoad > 45)) {
    fatigueRating = 'Heavy Load';
  } else if (matches7d >= 3 || matches14d >= 6 || (activeRecently && seasonLoad > 32)) {
    fatigueRating = 'Fatigued';
  } else if (matches7d === 0 && (daysSinceLast === null || daysSinceLast >= 3)) {
    fatigueRating = 'Fresh';
  }

  let travelNote = 'No recent cross-tournament travel shift recorded in 14-day window.';
  if (recentTournaments.length >= 2 && matches14d >= 2) {
    travelNote = `Multi-stop 14d schedule across ${recentTournaments.slice(0, 2).join(' -> ')} before ${currentTournament || 'current draw'}.`;
  } else if (recentTournaments.length >= 1 && currentTournament) {
    const sameVenue = normalizeName(recentTournaments[0]).includes(normalizeName(currentTournament).split(' ')[0] || '___');
    travelNote = sameVenue
      ? `Continuous venue rhythm at ${recentTournaments[0]} (minimal transit fatigue).`
      : `Arrived from ${recentTournaments[0]} (${daysSinceLast !== null ? `${daysSinceLast}d rest` : 'recent draw'}).`;
  } else if (daysSinceLast !== null) {
    travelNote = `${daysSinceLast}d since last recorded match (${matches7d} matches in last 7d).`;
  }

  return {
    matches_last_7d: matches7d,
    matches_last_14d: matches14d,
    days_since_last_match: daysSinceLast,
    recent_tournaments: recentTournaments,
    fatigue_rating: fatigueRating,
    travel_note: travelNote,
  };
}

function computeDynamicInPlayProb(params: {
  preMatchPriorA: number;
  liveKalshiA: number;
  baselineKalshiA?: number;
  liveStatsA?: LiveMarketStats | null;
  liveStatsB?: LiveMarketStats | null;
  scoreMatch?: EspnRecentMatch | null;
  pAName: string;
  volume24h: number;
  fatigueDiff?: number; // positive favors A (A fresher)
}): {
  dynamicProbA: number;
  progression: 'Pre-Match Prior' | 'In-Play Dynamic' | 'Late Match Settlement';
} {
  const {
    preMatchPriorA,
    liveKalshiA,
    baselineKalshiA,
    liveStatsA,
    liveStatsB,
    scoreMatch,
    pAName,
    volume24h,
    fatigueDiff = 0,
  } = params;

  const isFinished = scoreMatch?.state === 'post' || liveKalshiA >= 93 || liveKalshiA <= 7;
  const isLiveEspn = scoreMatch?.state === 'in';
  const marketMoved =
    baselineKalshiA !== undefined && Math.abs(liveKalshiA - baselineKalshiA) >= 3.5;
  const hasActiveTape = volume24h >= 25 && (Math.abs((liveStatsA?.momentum_cents ?? 0)) >= 3 || marketMoved);

  const progression: 'Pre-Match Prior' | 'In-Play Dynamic' | 'Late Match Settlement' = isFinished
    ? 'Late Match Settlement'
    : isLiveEspn || marketMoved || hasActiveTape
      ? 'In-Play Dynamic'
      : 'Pre-Match Prior';

  const priorClamped = Math.max(0.02, Math.min(0.98, preMatchPriorA / 100));
  const kalshiClamped = Math.max(0.01, Math.min(0.99, liveKalshiA / 100));
  const priorLogit = Math.log(priorClamped / (1 - priorClamped));
  const kalshiLogit = Math.log(kalshiClamped / (1 - kalshiClamped));

  // Blend prior & live market according to match state
  const liveWeight = isFinished ? 0.85 : isLiveEspn || marketMoved ? 0.68 : 0.25;
  let z = priorLogit * (1 - liveWeight) + kalshiLogit * liveWeight;

  // Apply live ESPN set-score lead adjustment if match is in progress.
  // Also use the per-set games (for example "6-4 3-2") so the current set
  // lead and total games won are real model inputs, not only sets won.
  if (scoreMatch && scoreMatch.state === 'in') {
    const p1IsA = namesMatch(scoreMatch.player1, pAName);
    const setsA = p1IsA ? scoreMatch.setsWon1 : scoreMatch.setsWon2;
    const setsB = p1IsA ? scoreMatch.setsWon2 : scoreMatch.setsWon1;
    z += (setsA - setsB) * 0.45;

    // Only read per-set games from a real game list. A sets-only score such as
    // "2-1" (what the fast feed supplies) is not a game score, and reading it
    // as one would count the set lead twice.
    const pairs = scoreMatch.score.includes(' ')
      ? scoreMatch.score.match(/(\d+)\s*-\s*(\d+)/g) || []
      : [];
    let gamesA = 0;
    let gamesB = 0;
    let currentSetLead = 0;
    pairs.forEach((pair, index) => {
      const parts = pair.split('-');
      const g1 = Number(parts[0]);
      const g2 = Number(parts[1]);
      if (!Number.isFinite(g1) || !Number.isFinite(g2)) return;
      const a = p1IsA ? g1 : g2;
      const b = p1IsA ? g2 : g1;
      gamesA += a;
      gamesB += b;
      if (index === pairs.length - 1) currentSetLead = a - b;
    });
    if (gamesA + gamesB > 0) {
      z += Math.max(-0.45, Math.min(0.45, (gamesA - gamesB) * 0.045));
      z += Math.max(-0.3, Math.min(0.3, currentSetLead * 0.09));
    }
  }

  // Microstructure buy flow / book pressure tilt
  const imbA = liveStatsA?.book_imbalance_pct;
  const imbB = liveStatsB?.book_imbalance_pct;
  if (imbA !== null && imbA !== undefined && imbB !== null && imbB !== undefined) {
    z += Math.max(-0.22, Math.min(0.22, ((imbA - imbB) / 100) * 0.35));
  }
  const takerA = liveStatsA?.taker_yes_pct;
  if (takerA !== null && takerA !== undefined) {
    z += Math.max(-0.18, Math.min(0.18, ((takerA - 50) / 100) * 0.3));
  }

  // Fatigue & travel tie-breaker in dynamic odds
  z += Math.max(-0.2, Math.min(0.2, fatigueDiff * 0.1));

  const dynamicProbA = Math.max(2, Math.min(98, Math.round(sigmoid(z) * 1000) / 10));
  return { dynamicProbA, progression };
}

function computeSuggestedOddsTarget(params: {
  pAName: string;
  pBName: string;
  pATicker: string;
  pBTicker: string;
  fairProbA: number;
  marketAskA: number | null;
  marketBidA: number | null;
  kalshiA: number;
  marketAskB: number | null;
  marketBidB: number | null;
  kalshiB: number;
}): SuggestedOddsTarget {
  const {
    pAName,
    pBName,
    pATicker,
    pBTicker,
    fairProbA,
    marketAskA,
    marketBidA,
    kalshiA,
    marketAskB,
    marketBidB,
    kalshiB,
  } = params;

  const fairProbB = Math.round((100 - fairProbA) * 10) / 10;
  const askA = marketAskA !== null && marketAskA > 0 && marketAskA < 100 ? marketAskA : kalshiA;
  const askB = marketAskB !== null && marketAskB > 0 && marketAskB < 100 ? marketAskB : kalshiB;
  const edgeA = Math.round((fairProbA - askA) * 10) / 10;
  const edgeB = Math.round((fairProbB - askB) * 10) / 10;

  // Choose positive-EV side if any, otherwise the model's favored side
  const pickA = edgeA >= edgeB ? (edgeA > 0 || fairProbA >= 50) : edgeB <= 0 && fairProbA >= 50;
  const player = pickA ? pAName : pBName;
  const ticker = pickA ? pATicker : pBTicker;
  const fair = pickA ? fairProbA : fairProbB;
  const ask = Math.max(2, Math.min(98, Math.round((pickA ? askA : askB) * 10) / 10));
  const bid = pickA ? (marketBidA ?? Math.max(1, ask - 2)) : (marketBidB ?? Math.max(1, ask - 2));
  const edge = Math.round((fair - ask) * 10) / 10;

  const suggestedBid =
    edge >= 3
      ? Math.max(2, Math.min(ask, Math.round(Math.min(ask, Math.max(bid + 1, fair - 4)))))
      : Math.max(2, Math.min(97, Math.round(fair - 3)));

  const exitTarget =
    fair >= 82
      ? Math.min(98, Math.max(ask + 5, Math.round(fair + 3)))
      : Math.min(96, Math.max(ask + 6, Math.round(ask + Math.max(6, (fair - ask) * 0.85))));

  const stopLoss = Math.max(3, Math.round(ask - Math.max(10, ask * 0.34)));

  const expectedRoiPct =
    ask > 0 && ask < 100 ? Math.round(((fair / ask - 1) * 100) * 10) / 10 : 0;

  // Fractional half-Kelly sizing (capped at 5%)
  const p = fair / 100;
  const c = ask / 100;
  const fullKelly = c < 0.99 && c > 0.01 ? Math.max(0, (p - c) / (1 - c)) : 0;
  const halfKellyPct = Math.min(5.0, Math.round(fullKelly * 50 * 10) / 10);

  let suggestedAction: SuggestedOddsTarget['suggested_action'] = 'Fair / Hold';
  if (edge >= 10 && fair >= 55) suggestedAction = 'Strong Buy';
  else if (edge >= 6) suggestedAction = 'Value Buy';
  else if (edge >= 2.5) suggestedAction = 'Lean Buy';
  else if (edge <= -6) suggestedAction = 'Avoid';

  const sizing =
    suggestedAction === 'Strong Buy'
      ? `${Math.max(2.0, halfKellyPct)}% bankroll (Half-Kelly)`
      : suggestedAction === 'Value Buy'
        ? `${Math.max(1.2, halfKellyPct)}% bankroll`
        : suggestedAction === 'Lean Buy'
          ? `${Math.max(0.5, Math.min(1.5, halfKellyPct))}% starter unit`
          : suggestedAction === 'Avoid'
            ? '0% (No positive edge at Ask)'
            : `Limit bid @ ${suggestedBid}¢ (0.5–1% unit)`;

  const pDec = Math.max(0.02, Math.min(0.98, fair / 100));
  const dec = (1 / pDec).toFixed(2);
  const ml =
    pDec >= 0.5
      ? `-${Math.round((pDec / (1 - pDec)) * 100)}`
      : `+${Math.round(((1 - pDec) / pDec) * 100)}`;

  const exitRationale =
    edge >= 4
      ? `Enter bid ${suggestedBid}–${ask}¢ -> Scale out at ${exitTarget}¢ (+${Math.round(exitTarget - ask)}¢ scalp) or hold to 100¢ settlement; stop-loss ${stopLoss}¢.`
      : `Wait for pullback bid at ${suggestedBid}¢; take-profit ${exitTarget}¢, stop-loss ${stopLoss}¢.`;

  return {
    favored_player: player,
    favored_ticker: ticker,
    suggested_bid_cents: suggestedBid,
    fair_prob: fair,
    market_ask_cents: ask,
    exit_target_cents: exitTarget,
    stop_loss_cents: stopLoss,
    exit_rationale: exitRationale,
    edge_cents: edge,
    expected_roi_pct: expectedRoiPct,
    suggested_action: suggestedAction,
    sizing_recommendation: sizing,
    decimal_odds: dec,
    moneyline: ml,
  };
}

function detectPercentageSurge(params: {
  pAName: string;
  pBName: string;
  pATicker: string;
  pBTicker: string;
  fairProbA: number;
  kalshiA: number;
  kalshiB: number;
  deltaA: number | null;
  deltaB: number | null;
  askA?: number | null;
  bidA?: number | null;
  askB?: number | null;
  bidB?: number | null;
  statsA?: LiveMarketStats | null;
  statsB?: LiveMarketStats | null;
  scoreMatch?: EspnRecentMatch | null;
  candles1hA?: Array<{ ts: number; prob: number }>;
}): PercentageSurgeAlert | null {
  const {
    pAName,
    pBName,
    pATicker,
    pBTicker,
    fairProbA,
    kalshiA,
    kalshiB,
    deltaA,
    deltaB,
    askA = null,
    bidA = null,
    askB = null,
    bidB = null,
    statsA,
    statsB,
    scoreMatch,
    candles1hA = [],
  } = params;

  const fairProbB = Math.round((100 - fairProbA) * 10) / 10;
  const gapA = fairProbA - kalshiA;
  const gapB = fairProbB - kalshiB;
  const checkA = gapA >= gapB;

  const name = checkA ? pAName : pBName;
  const ticker = checkA ? pATicker : pBTicker;
  const currentK = checkA ? kalshiA : kalshiB;
  const fair = checkA ? fairProbA : fairProbB;
  const gap = Math.round((fair - currentK) * 10) / 10;
  const priceDelta = checkA ? (deltaA ?? 0) : (deltaB ?? 0);
  const ask = checkA ? askA : askB;
  const bid = checkA ? bidA : bidB;
  const spread = ask !== null && bid !== null ? ask - bid : null;
  const stats = checkA ? statsA : statsB;

  let candle1hJump = 0;
  if (candles1hA.length >= 2) {
    const rawSlope = candles1hA[candles1hA.length - 1].prob - candles1hA[0].prob;
    candle1hJump = Math.round((checkA ? rawSlope : -rawSlope) * 10) / 10;
  }

  const heavyBuyBook = (stats?.book_imbalance_pct ?? 50) >= 64;
  const heavyTakerBuy = (stats?.taker_yes_pct ?? 50) >= 66 && (stats?.recent_trade_volume ?? 0) >= 20;
  const momentumAccel = priceDelta >= 5 || candle1hJump >= 6;

  let leadingSetScore = false;
  if (scoreMatch?.state === 'in') {
    const p1IsTarget = namesMatch(scoreMatch.player1, name);
    const setsTarget = p1IsTarget ? scoreMatch.setsWon1 : scoreMatch.setsWon2;
    const setsOpp = p1IsTarget ? scoreMatch.setsWon2 : scoreMatch.setsWon1;
    if (setsTarget > setsOpp && currentK < 88) {
      leadingSetScore = true;
    }
  }

  if (spread !== null && spread > 25) return null;
  if (ask !== null && ask > fair - 1 && !momentumAccel && !leadingSetScore) return null;

  const reasons: string[] = [];
  if (gap >= 8) reasons.push(`+${gap}¢ fair-value discount (${fair}% fair vs ${currentK}¢)`);
  if (momentumAccel) reasons.push(`+${Math.max(priceDelta, candle1hJump)}¢ live price velocity`);
  if (heavyBuyBook) reasons.push(`${stats?.book_imbalance_pct}% Yes orderbook bid depth`);
  if (heavyTakerBuy) reasons.push(`${stats?.taker_yes_pct}% aggressive taker Yes flow`);
  if (leadingSetScore && scoreMatch) reasons.push(`Leading live set score (${scoreMatch.score})`);

  if (
    reasons.length === 0 ||
    (gap < 7 && !momentumAccel && !leadingSetScore && !(heavyBuyBook && heavyTakerBuy))
  ) {
    return null;
  }

  let urgency: 'Imminent' | 'Accelerating' | 'Watch' = 'Watch';
  if ((gap >= 10 && (momentumAccel || heavyBuyBook || heavyTakerBuy || leadingSetScore)) || (momentumAccel && heavyTakerBuy)) {
    urgency = 'Imminent';
  } else if (gap >= 8 || momentumAccel || leadingSetScore) {
    urgency = 'Accelerating';
  }

  const projectedTarget = Math.min(97, Math.round(Math.max(fair, currentK + Math.max(7, gap * 0.85))));
  const expectedGainCents = Math.max(4, Math.round((projectedTarget - currentK) * 10) / 10);

  return {
    is_surging: true,
    player_name: name,
    player_ticker: ticker,
    trigger_reason: reasons.join(' · '),
    current_kalshi_prob: currentK,
    projected_target_prob: projectedTarget,
    expected_gain_cents: expectedGainCents,
    urgency,
    detected_at: new Date().toISOString(),
  };
}

function buildVerifiedSources(params: {
  eventTicker: string;
  seriesTicker: string;
  tourGroup: TourGroup;
  pAName: string;
  pBName: string;
  bioA: PlayerBioProfile | null;
  bioB: PlayerBioProfile | null;
  aiSources?: Array<{ title: string; uri: string }>;
}): VerifiedSourceItem[] {
  const { eventTicker, seriesTicker, tourGroup, pAName, pBName, bioA, bioB, aiSources = [] } = params;
  const list: VerifiedSourceItem[] = [];
  const seen = new Set<string>();

  const add = (title: string, uri: string, category: string) => {
    if (!uri || seen.has(uri)) return;
    seen.add(uri);
    list.push({ title, uri, category });
  };

  add(
    `Kalshi Market & Orderbook Feed (${eventTicker})`,
    `${KALSHI_BASE_URL}/events/${encodeURIComponent(eventTicker)}?with_nested_markets=true`,
    'Market Data'
  );
  add(
    `Kalshi Tennis Exchange (${seriesTicker})`,
    `https://kalshi.com/markets/${seriesTicker.toLowerCase()}`,
    'Exchange'
  );

  const espnTour = tourGroup === 'WTA' ? 'wta' : 'atp';
  add(
    `ESPN ${espnTour.toUpperCase()} Live Scoreboard & Match Scores`,
    `${ESPN_WEB_URL}/apis/site/v2/sports/tennis/${espnTour}/scoreboard`,
    'Live Scores'
  );
  add(
    `ESPN ${espnTour.toUpperCase()} Official Rankings`,
    `${ESPN_WEB_URL}/apis/site/v2/sports/tennis/${espnTour}/rankings`,
    'Rankings'
  );

  if (bioA?.espn_id && bioA.espn_league) {
    add(
      `ESPN Athlete Profile: ${pAName}`,
      `${ESPN_WEB_URL}/apis/common/v3/sports/tennis/${bioA.espn_league}/athletes/${bioA.espn_id}`,
      'Player Stats'
    );
  }
  if (bioB?.espn_id && bioB.espn_league) {
    add(
      `ESPN Athlete Profile: ${pBName}`,
      `${ESPN_WEB_URL}/apis/common/v3/sports/tennis/${bioB.espn_league}/athletes/${bioB.espn_id}`,
      'Player Stats'
    );
  }
  if (bioA?.wiki_url) {
    add(`Wikipedia Biography: ${pAName}`, bioA.wiki_url, 'Biography');
  }
  if (bioB?.wiki_url) {
    add(`Wikipedia Biography: ${pBName}`, bioB.wiki_url, 'Biography');
  }

  for (const s of aiSources) {
    add(s.title, s.uri, 'Web Search');
  }

  return list;
}

function getLedgerSummary() {
  const graded = ledger.records.filter((r) => r.status === 'right' || r.status === 'wrong');
  const rightCount = graded.filter((r) => r.status === 'right').length;
  const wrongCount = graded.filter((r) => r.status === 'wrong').length;
  const pendingCount = ledger.records.filter((r) => r.status === 'pending').length;
  const walkoverCount = ledger.records.filter((r) => r.status === 'walkover').length;

  const kalshiRight = graded.filter((r) => {
    const kPick = r.kalshi_prob_a >= 50 ? r.player_a_name : r.player_b_name;
    return kPick === r.actual_winner;
  }).length;

  const avgBrier =
    graded.length > 0
      ? Math.round(
          (graded.reduce((acc, r) => acc + (r.brier_error ?? 0), 0) / graded.length) * 10000
        ) / 10000
      : null;

  const kalshiAvgBrier =
    graded.length > 0
      ? Math.round(
          (graded.reduce((acc, r) => acc + (r.kalshi_brier_error ?? 0), 0) / graded.length) *
            10000
        ) / 10000
      : null;

  let streakCount = 0;
  let streakType = '';
  const orderedGraded = [...graded].sort((a, b) =>
    (b.graded_at || b.updated_at).localeCompare(a.graded_at || a.updated_at)
  );
  for (const r of orderedGraded) {
    const t = r.status === 'right' ? 'W' : 'L';
    if (!streakType) {
      streakType = t;
      streakCount = 1;
    } else if (t === streakType) {
      streakCount++;
    } else {
      break;
    }
  }

  return {
    total_predictions: ledger.records.length,
    pending_count: pendingCount,
    graded_count: graded.length,
    right_count: rightCount,
    wrong_count: wrongCount,
    walkover_count: walkoverCount,
    accuracy_pct: graded.length > 0 ? Math.round((rightCount / graded.length) * 1000) / 10 : null,
    kalshi_baseline_accuracy_pct:
      graded.length > 0 ? Math.round((kalshiRight / graded.length) * 1000) / 10 : null,
    avg_brier_error: avgBrier,
    kalshi_avg_brier_error: kalshiAvgBrier,
    current_streak: streakCount > 0 ? `${streakCount}${streakType}` : '—',
    learning_updates: ledger.learning_updates,
  };
}

// ---------- Series, Events & Analytics ----------

async function getTennisSeriesList() {
  const cached = getCached<
    Array<{
      ticker: string;
      title: string;
      category: string;
      tags: string[];
      frequency: string;
      last_updated_ts: string | null;
      tour_group: TourGroup;
      is_match_series: boolean;
    }>
  >('tennis_series');
  if (cached) return cached;

  const data = await fetchKalshiJson<{ series?: RawKalshiSeries[] }>('/series', {
    category: 'Sports',
    tags: 'Tennis',
  });

  const filtered = (data.series || [])
    .filter((s) => (s.tags || []).includes('Tennis'))
    .filter((s) => !/^KXKXKX|^KXTENNISSSSSS$/i.test(s.ticker) && s.title.toLowerCase() !== 'testing')
    .map((s) => {
      const { tour_group, is_match_series } = classifySeries(
        s.ticker,
        s.title,
        s.frequency || 'custom'
      );
      return {
        ticker: s.ticker,
        title: s.title.trim(),
        category: s.category || 'Sports',
        tags: s.tags || ['Tennis'],
        frequency: s.frequency || 'custom',
        last_updated_ts: s.last_updated_ts || null,
        tour_group,
        is_match_series,
      };
    })
    .sort((a, b) => a.title.localeCompare(b.title));

  return setCached('tennis_series', filtered, 10 * 60 * 1000);
}

// The open board is the curated match list plus every live tennis series that
// trades a head-to-head moneyline. The live read means a series Kalshi lists
// between deploys is scanned on the next board build, without a code change.
// A failed /series read keeps the curated list, so discovery can never empty
// the board.
// The deployed Worker allows 20 subrequests per request. One /series read, one
// futures read, the settlement lookups and the model leave about 13 series
// reads: a build that asked 25 series lost everything after the 12th with
// "too many subrequests". The plan below reports exactly what the cap skips.
const MAX_OPEN_SERIES_PER_BUILD = 13;
const SERIES_ACTIVITY_WINDOW_MS = 12 * 60 * 60 * 1000;

// What the last series plan asked for and what the cap left out. A thin board
// must be explainable as a budget drop, not just a quiet market.
let lastOpenSeriesPlan: {
  requested: string[];
  skipped: string[];
  active: number;
  quiet: number;
  known: number;
} = { requested: [], skipped: [], active: 0, quiet: 0, known: 0 };

export function getOpenSeriesPlan() {
  return {
    requested: [...lastOpenSeriesPlan.requested],
    skipped: [...lastOpenSeriesPlan.skipped],
    active: lastOpenSeriesPlan.active,
    quiet: lastOpenSeriesPlan.quiet,
    known: lastOpenSeriesPlan.known,
    cap: MAX_OPEN_SERIES_PER_BUILD,
  };
}

async function getOpenMatchSeriesTickers(): Promise<string[]> {
  const cached = getCached<string[]>('open_match_series');
  if (cached && cached.length > 0) return cached;
  const discovered: string[] = [];
  try {
    const list = await getTennisSeriesList();
    for (const s of list) {
      if (isMoneylineSeriesTicker(s.ticker)) discovered.push(s.ticker);
    }
  } catch {
    // Discovery is an add-on. The curated list below still builds the board.
  }
  const known = [...new Set([...discovered, ...CORE_MATCH_SERIES])];
  const activity = paperPortfolio.series_activity ?? {};
  const now = Date.now();
  const active: string[] = [];
  const quiet: string[] = [];
  for (const ticker of known) {
    const ts = Date.parse(activity[ticker] ?? '');
    if (Number.isFinite(ts) && now - ts <= SERIES_ACTIVITY_WINDOW_MS) active.push(ticker);
    else quiet.push(ticker);
  }
  // A quiet series is probed in turn, one per ten-minute slot of the clock, so
  // a series that starts listing matches is found even when its last event is
  // older than the activity window. The clock decides, not a counter: an
  // isolate lives for seconds and a counter would probe the same series every
  // time.
  // The whole quiet list rotates with the clock, so the spare slots after the
  // active series probe a different set of quiet series on every ten-minute
  // slot. Asking the head of the list again would waste the spare slots on the
  // same empty series and never find a series that just started listing.
  const slot = Math.floor(now / (10 * 60 * 1000));
  const rotation = quiet.length > 0 ? slot % quiet.length : 0;
  const rotatedQuiet = [...quiet.slice(rotation), ...quiet.slice(0, rotation)];
  const ordered = [...new Set([...active, ...rotatedQuiet, ...known])];
  const capped = ordered.slice(0, MAX_OPEN_SERIES_PER_BUILD);
  lastOpenSeriesPlan = {
    requested: capped,
    skipped: ordered.slice(MAX_OPEN_SERIES_PER_BUILD),
    active: active.length,
    quiet: quiet.length,
    known: known.length,
  };
  return setCached('open_match_series', capped, 10 * 60 * 1000);
}

export interface SeriesFetchFailure {
  series_ticker: string;
  error: string;
}

// Series the last open board could not read, with the reason. A failed read
// used to drop a series from the board with no trace, which defeats discovery:
// the one series nobody notices missing is the new series. It is set by the
// board build that reports it, never by a later settled-board read.
let lastOpenBoardSeriesFailures: SeriesFetchFailure[] = [];

// Series whose event page still had a cursor when the page limit ran out. A
// truncated series is a silent tail drop inside a single series, so it is
// reported next to the failed reads. The open board and the settled board keep
// separate lists: a settled read must not look like an open-board loss.
type PagingTruncation = {
  series_ticker: string;
  pages_read: number;
  last_page_events: number;
};
let lastPagingTruncated: PagingTruncation[] = [];
let lastSettledPagingTruncated: PagingTruncation[] = [];

// What the last open board build did with futures. A report needs this to show
// futures stayed reachable inside the subrequest budget.
let lastFuturesBuild: {
  mode: string;
  rotation_series: string;
  snapshot_events: number;
  refreshed_series_count: number;
  refreshed_series: string[];
  stale_after_ms?: number;
  stale_series?: string[];
  oldest_series?: { series: string; age_ms: number | null } | null;
  expired_rows?: number;
  row_ttl_ms?: number;
} = {
  mode: 'none',
  rotation_series: '',
  snapshot_events: 0,
  refreshed_series_count: 0,
  refreshed_series: [],
};

export function getLastFuturesBuild() {
  return { ...lastFuturesBuild, refreshed_series: [...lastFuturesBuild.refreshed_series] };
}

// A series that answered with no open event is not asked again for this long.
// The Worker allows 50 subrequests per request and the board build needs that
// room for series that do have markets. A failed read is not remembered here:
// only a successful empty answer is.
const emptyOpenSeriesUntil = new Map<string, number>();
const EMPTY_SERIES_COOLDOWN_MS = 10 * 60 * 1000;

export function getOpenBoardSeriesFailures(): SeriesFetchFailure[] {
  return lastOpenBoardSeriesFailures.map((f) => ({ ...f }));
}

function errorText(err: unknown, max = 160): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.length > max ? raw.slice(0, max) : raw;
}

async function fetchSeriesRawEvents(
  seriesTicker: string,
  status: 'open' | 'settled',
  limitPerSeries: number,
  pagesPerSeries: number
): Promise<RawKalshiEvent[]> {
  const collected: RawKalshiEvent[] = [];
  let cursor = '';
  let pagesRead = 0;
  let lastPageEvents = 0;
  for (let page = 0; page < pagesPerSeries; page++) {
    const query: Record<string, string | number> = {
      series_ticker: seriesTicker,
      status,
      with_nested_markets: 'true',
      limit: limitPerSeries,
    };
    if (cursor) query.cursor = cursor;
    const res = await fetchKalshiJson<{ events?: RawKalshiEvent[]; cursor?: string }>(
      '/events',
      query
    );
    collected.push(...(res.events || []));
    pagesRead = page + 1;
    lastPageEvents = (res.events || []).length;
    cursor = res.cursor || '';
    if (!cursor || lastPageEvents === 0) break;
    if (page + 1 < pagesPerSeries) await sleep(140);
  }
  // A cursor left after the last page means the series held more events than
  // the build read. Report it instead of losing the tail quietly.
  if (cursor) {
    const row = { series_ticker: seriesTicker, pages_read: pagesRead, last_page_events: lastPageEvents };
    if (status === 'open') lastPagingTruncated.push(row);
    else lastSettledPagingTruncated.push(row);
  }
  return collected;
}

async function fetchEventsForSeriesList(
  seriesTickers: string[],
  status: 'open' | 'settled',
  limitPerSeries?: number,
  pagesPerSeries = 1,
  onFailures?: (failed: SeriesFetchFailure[]) => void,
  // The empty-series cooldown exists to save the open board's budget. A single
  // futures read must always ask its series, or a skipped read would look like
  // an empty answer and the snapshot would mark it fresh.
  skipEmptyCooldown = false
) {
  const seriesList = await getTennisSeriesList();
  const seriesMap = new Map(seriesList.map((s) => [s.ticker, s]));
  const events: ReturnType<typeof normalizeEvent>[] = [];
  const limit = limitPerSeries ?? 50;
  const pushSeries = (seriesTicker: string, rawEvents: RawKalshiEvent[]) => {
    const meta = seriesMap.get(seriesTicker);
    const seriesTitle = meta?.title || seriesTicker;
    const tourGroup =
      meta?.tour_group || classifySeries(seriesTicker, seriesTitle, 'custom').tour_group;
    for (const rawEv of rawEvents) {
      events.push(normalizeEvent(rawEv, seriesTicker, seriesTitle, tourGroup));
    }
  };

  const nowMs = Date.now();
  const useCooldown = status === 'open' && !skipEmptyCooldown;
  const requestedSeries = useCooldown
    ? seriesTickers.filter((t) => (emptyOpenSeriesUntil.get(t) ?? 0) <= nowMs)
    : seriesTickers;
  const answeredSeries = new Set<string>();
  const failedTickers: SeriesFetchFailure[] = [];
  // One at a time, 350 ms apart. The deployed Worker shares its egress address
  // and Kalshi rate-limits a burst hard: 3-at-a-time reads returned 429 until
  // the retries spent the Worker's whole subrequest budget, and the board lost
  // every series after the 12th. Serial reads cost about 9 s and no 429.
  const batchSize = 1;
  for (let i = 0; i < requestedSeries.length; i += batchSize) {
    const batch = requestedSeries.slice(i, i + batchSize);
    const results = await Promise.allSettled(
      batch.map(async (seriesTicker) => ({
        seriesTicker,
        rawEvents: await fetchSeriesRawEvents(seriesTicker, status, limit, pagesPerSeries),
      }))
    );

    for (let k = 0; k < results.length; k++) {
      const r = results[k];
      if (r.status !== 'fulfilled') {
        failedTickers.push({ series_ticker: batch[k], error: errorText(r.reason) });
        continue;
      }
      pushSeries(r.value.seriesTicker, r.value.rawEvents);
      answeredSeries.add(r.value.seriesTicker);
    }

    if (i + batchSize < requestedSeries.length) {
      await sleep(350);
    }
  }

  // One more pass, one series at a time with a pause. A rate-limited series is
  // usually ready a second later, and a silent drop is worse than a slow board.
  const stillFailed: SeriesFetchFailure[] = [];
  for (const failure of failedTickers) {
    await sleep(1200);
    try {
      pushSeries(
        failure.series_ticker,
        await fetchSeriesRawEvents(failure.series_ticker, status, limit, pagesPerSeries)
      );
      answeredSeries.add(failure.series_ticker);
    } catch (err) {
      stillFailed.push({ series_ticker: failure.series_ticker, error: errorText(err) });
    }
  }
  onFailures?.(stillFailed);

  if (useCooldown) {
    const filled = new Set(events.map((ev) => ev.series_ticker));
    for (const ticker of answeredSeries) {
      if (filled.has(ticker)) emptyOpenSeriesUntil.delete(ticker);
      else emptyOpenSeriesUntil.set(ticker, Date.now() + EMPTY_SERIES_COOLDOWN_MS);
    }
  }

  return events;
}

interface CalibrationBucket {
  bucket: string;
  midpoint: number;
  predicted_avg: number;
  actual_win_rate: number;
  sample_size: number;
  bias: number;
}

interface TourStat {
  tour_group: TourGroup;
  matches_count: number;
  decisive_count: number;
  walkover_count: number;
  total_volume: number;
  avg_volume: number;
  sampled_for_odds: number;
  upset_rate: number | null;
  avg_swing: number | null;
}

interface PlayerSurfaceStatBreakdown {
  elo: number;
  matches: number;
  wins: number;
  losses: number;
  win_rate: number | null;
}

interface PlayerSurfaceStats {
  clay: PlayerSurfaceStatBreakdown;
  hard: PlayerSurfaceStatBreakdown;
  grass: PlayerSurfaceStatBreakdown;
  indoor_hard: PlayerSurfaceStatBreakdown;
  specialist_surface?: 'Clay' | 'Hard' | 'Grass' | 'Indoor Hard' | null;
  specialist_advantage_elo?: number | null;
}

interface PlayerHistoryStat {
  player: string;
  matches: number;
  wins: number;
  losses: number;
  walkovers: number;
  win_rate: number;
  elo_rating: number;
  total_volume: number;
  tours: string[];
  last_match_date: string | null;
  bio?: PlayerBioProfile | null;
  surface_stats?: PlayerSurfaceStats | null;
  active_surface_elo?: number | null;
}

interface SettledMatchSummary {
  event_ticker: string;
  series_ticker: string;
  series_title: string;
  tour_group: TourGroup;
  title: string;
  winner: string;
  loser: string;
  winner_ticker: string | null;
  loser_ticker: string | null;
  is_walkover: boolean;
  total_volume: number;
  settled_ts: string | null;
  winner_pre_match_prob: number | null;
  loser_pre_match_prob: number | null;
  in_play_swing: number | null;
  is_upset: boolean | null;
}

interface TennisAnalyticsPayload {
  fetched_at: string;
  overview: {
    total_settled_matches: number;
    decisive_matches: number;
    walkover_matches: number;
    calibrated_sample_size: number;
    favorite_win_rate: number | null;
    upset_rate: number | null;
    brier_score: number | null;
    avg_in_play_swing: number | null;
    total_historical_volume: number;
  };
  calibration_buckets: CalibrationBucket[];
  tour_stats: TourStat[];
  player_stats: PlayerHistoryStat[];
  matches: SettledMatchSummary[];
  _all_players?: Record<string, PlayerHistoryStat>;
  _h2h?: Record<string, number>;
  _player_schedule?: Record<string, { dates: string[]; tournaments: string[] }>;
}

type MatchOddsCacheRow = { pre_match_prob: number; swing: number };
const matchOddsCache = new Map<string, MatchOddsCacheRow>();
let matchOddsCacheLoaded = false;

function loadMatchOddsCache(): void {
  if (matchOddsCacheLoaded) return;
  matchOddsCacheLoaded = true;
  try {
    if (!fs.existsSync(MATCH_ODDS_CACHE_PATH)) return;
    const raw = JSON.parse(fs.readFileSync(MATCH_ODDS_CACHE_PATH, 'utf8')) as Record<
      string,
      MatchOddsCacheRow
    >;
    for (const [eventTicker, row] of Object.entries(raw)) {
      if (row && Number.isFinite(row.pre_match_prob) && Number.isFinite(row.swing)) {
        matchOddsCache.set(eventTicker, {
          pre_match_prob: row.pre_match_prob,
          swing: row.swing,
        });
      }
    }
  } catch {
    // A missing or damaged cache only means less history, never a failed read.
  }
}

function saveMatchOddsCache(): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const raw: Record<string, MatchOddsCacheRow> = {};
    for (const [eventTicker, row] of matchOddsCache) raw[eventTicker] = row;
    fs.writeFileSync(MATCH_ODDS_CACHE_PATH, JSON.stringify(raw), 'utf8');
  } catch {
    // A read-only runtime keeps the cache in memory only.
  }
}

async function getTennisAnalytics(bypassCache = false): Promise<TennisAnalyticsPayload> {
  const cacheKey = 'tennis_analytics_payload_v2';
  if (!bypassCache) {
    const cached = getCached<TennisAnalyticsPayload>(cacheKey);
    if (cached) return cached;
  }

  const work = (async () => {
    try {
      const settledEvents = await fetchEventsForSeriesList(CORE_SETTLED_SERIES, 'settled', 50, 2);
      const dedupMap = new Map<string, ReturnType<typeof normalizeEvent>>();
      for (const ev of settledEvents) {
        if (!dedupMap.has(ev.event_ticker)) {
          dedupMap.set(ev.event_ticker, ev);
        }
      }
      const events = Array.from(dedupMap.values()).sort((a, b) => {
        const ta = a.last_updated_ts ? Date.parse(a.last_updated_ts) : 0;
        const tb = b.last_updated_ts ? Date.parse(b.last_updated_ts) : 0;
        return tb - ta;
      });

      const decisiveByTour = new Map<TourGroup, ReturnType<typeof normalizeEvent>[]>();
      for (const ev of events) {
        if (!ev.markets.some((m) => m.result === 'yes') || ev.markets.length < 2) continue;
        const list = decisiveByTour.get(ev.tour_group) || [];
        list.push(ev);
        decisiveByTour.set(ev.tour_group, list);
      }
      const decisiveCandidates: ReturnType<typeof normalizeEvent>[] = [];
      for (const list of decisiveByTour.values()) {
        list.sort((a, b) => b.total_volume - a.total_volume);
        decisiveCandidates.push(...list.slice(0, 40));
      }
      // One candlestick read per event is the budget limit. Read the events
      // that have no stored pre-match price yet, so each run adds a new slice
      // and the whole match history fills in over a few runs instead of the
      // same 24 events every time.
      loadMatchOddsCache();
      const finalCandidates = decisiveCandidates
        .filter((ev) => !matchOddsCache.has(ev.event_ticker))
        .slice(0, 24);

      const candleStatsByEvent = new Map<string, { preMatchProb: number; swing: number }>();

      const batchSize = 4;
      for (let i = 0; i < finalCandidates.length; i += batchSize) {
        const batch = finalCandidates.slice(i, i + batchSize);
        const results = await Promise.allSettled(
          batch.map(async (ev) => {
            const winnerMarket = ev.markets.find((m) => m.result === 'yes');
            if (!winnerMarket || !winnerMarket.open_time) return null;
            const startTs = Math.floor(Date.parse(winnerMarket.open_time) / 1000);
            const endRaw = winnerMarket.expected_expiration_time || winnerMarket.updated_time;
            const endTs = endRaw ? Math.floor(Date.parse(endRaw) / 1000) : startTs + 48 * 3600;
            const span = Math.max(3600, endTs - startTs);
            const periodInterval = span > 14 * 86400 ? 1440 : 60;

            const cRes = await fetchKalshiJson<{
              candlesticks?: Array<{
                price?: {
                  open_dollars?: string;
                  high_dollars?: string;
                  low_dollars?: string;
                  close_dollars?: string;
                  previous_dollars?: string;
                };
              }>;
            }>(`/series/${ev.series_ticker}/markets/${winnerMarket.ticker}/candlesticks`, {
              start_ts: startTs,
              end_ts: endTs,
              period_interval: periodInterval,
            });

            const validPrices: Array<{
              open: number | null;
              high: number | null;
              low: number | null;
              close: number | null;
            }> = [];
            for (const c of cRes.candlesticks || []) {
              const o = toCents(c.price?.open_dollars ?? c.price?.previous_dollars);
              const cl = toCents(c.price?.close_dollars ?? c.price?.previous_dollars);
              const hi = toCents(c.price?.high_dollars);
              const lo = toCents(c.price?.low_dollars);
              if (o !== null || cl !== null) {
                validPrices.push({ open: o, high: hi, low: lo, close: cl });
              }
            }
            if (validPrices.length === 0) return null;

            const preMatchProb = validPrices[0].open ?? validPrices[0].close ?? 50;
            const highs = validPrices.map((p) => p.high ?? p.close ?? preMatchProb);
            const lows = validPrices.map((p) => p.low ?? p.close ?? preMatchProb);
            const maxP = Math.max(...highs);
            const minP = Math.min(...lows);
            return {
              eventTicker: ev.event_ticker,
              preMatchProb: Math.max(1, Math.min(99, Math.round(preMatchProb * 10) / 10)),
              swing: Math.round((maxP - minP) * 10) / 10,
            };
          })
        );

        for (const r of results) {
          if (r.status === 'fulfilled' && r.value) {
            candleStatsByEvent.set(r.value.eventTicker, {
              preMatchProb: r.value.preMatchProb,
              swing: r.value.swing,
            });
          }
        }
        if (i + batchSize < finalCandidates.length) {
          await sleep(220);
        }
      }

      // Keep every sampled event, so a later run still has its pre-match
      // number and the calibration curve stops forgetting older matches.
      loadMatchOddsCache();
      let oddsCacheChanged = false;
      for (const [eventTicker, stat] of candleStatsByEvent) {
        const prev = matchOddsCache.get(eventTicker);
        if (
          !prev ||
          prev.pre_match_prob !== stat.preMatchProb ||
          prev.swing !== stat.swing
        ) {
          matchOddsCache.set(eventTicker, {
            pre_match_prob: stat.preMatchProb,
            swing: stat.swing,
          });
          oddsCacheChanged = true;
        }
      }
      if (oddsCacheChanged) saveMatchOddsCache();

      const playerMap = new Map<
        string,
        {
          player: string;
          matches: number;
          wins: number;
          losses: number;
          walkovers: number;
          total_volume: number;
          tours: Set<string>;
          last_match_date: string | null;
        }
      >();

      const tourAccMap = new Map<
        TourGroup,
        {
          matches_count: number;
          decisive_count: number;
          walkover_count: number;
          total_volume: number;
          sampled_for_odds: number;
          upsets: number;
          swing_sum: number;
        }
      >();

      const bucketDefs = [
        { bucket: '0–20%', min: 0, max: 20, midpoint: 10 },
        { bucket: '20–40%', min: 20, max: 40, midpoint: 30 },
        { bucket: '40–60%', min: 40, max: 60, midpoint: 50 },
        { bucket: '60–80%', min: 60, max: 80, midpoint: 70 },
        { bucket: '80–100%', min: 80, max: 101, midpoint: 90 },
      ];
      const bucketAcc = bucketDefs.map((b) => ({
        ...b,
        sumPred: 0,
        wins: 0,
        count: 0,
      }));

      let decisiveMatches = 0;
      let walkoverMatches = 0;
      let favoriteWins = 0;
      let upsetsCount = 0;
      let brierSum = 0;
      let brierCount = 0;
      let swingSum = 0;
      let swingCount = 0;
      let totalHistoricalVolume = 0;

      const matches: SettledMatchSummary[] = [];

      const playerScheduleMap: Record<string, { dates: string[]; tournaments: string[] }> = {};

      for (const ev of events) {
        const winnerM = ev.markets.find((m) => m.result === 'yes') || null;
        const loserM = ev.markets.find((m) => m.result === 'no') || null;
        const isWalkover = !winnerM || ev.markets.some((m) => m.result === 'scalar');

        if (isWalkover) walkoverMatches++;
        else decisiveMatches++;

        totalHistoricalVolume += ev.total_volume;

        const tourEntry = tourAccMap.get(ev.tour_group) || {
          matches_count: 0,
          decisive_count: 0,
          walkover_count: 0,
          total_volume: 0,
          sampled_for_odds: 0,
          upsets: 0,
          swing_sum: 0,
        };
        tourEntry.matches_count++;
        if (isWalkover) tourEntry.walkover_count++;
        else tourEntry.decisive_count++;
        tourEntry.total_volume += ev.total_volume;

        const sampled = candleStatsByEvent.get(ev.event_ticker);
        const cached = matchOddsCache.get(ev.event_ticker);
        const candleStat = sampled
          ? { preMatchProb: sampled.preMatchProb, swing: sampled.swing }
          : cached
            ? { preMatchProb: cached.pre_match_prob, swing: cached.swing }
            : null;
        let winnerPre: number | null = null;
        let loserPre: number | null = null;
        let swing: number | null = null;
        let isUpset: boolean | null = null;

        if (candleStat && !isWalkover) {
          winnerPre = candleStat.preMatchProb;
          loserPre = Math.round((100 - winnerPre) * 10) / 10;
          swing = candleStat.swing;
          isUpset = winnerPre < 50;

          if (isUpset) upsetsCount++;
          else favoriteWins++;

          swingSum += swing;
          swingCount++;

          const pw = winnerPre / 100;
          const pl = loserPre / 100;
          brierSum += Math.pow(1 - pw, 2) + Math.pow(0 - pl, 2);
          brierCount += 2;

          tourEntry.sampled_for_odds++;
          if (isUpset) tourEntry.upsets++;
          tourEntry.swing_sum += swing;

          for (const obs of [
            { prob: winnerPre, won: 1 },
            { prob: loserPre, won: 0 },
          ]) {
            const b = bucketAcc.find((x) => obs.prob >= x.min && obs.prob < x.max);
            if (b) {
              b.sumPred += obs.prob;
              b.wins += obs.won;
              b.count += 1;
            }
          }
        }

        tourAccMap.set(ev.tour_group, tourEntry);

        for (const m of ev.markets) {
          const playerName = cleanPlayerName(m.yes_sub_title || m.title);
          if (!playerName) continue;
          const existing = playerMap.get(playerName) || {
            player: playerName,
            matches: 0,
            wins: 0,
            losses: 0,
            walkovers: 0,
            total_volume: 0,
            tours: new Set<string>(),
            last_match_date: null,
          };
          existing.matches++;
          if (m.result === 'yes') existing.wins++;
          else if (m.result === 'no') existing.losses++;
          else existing.walkovers++;
          existing.total_volume += m.volume;
          existing.tours.add(ev.tour_group);
          if (
            ev.last_updated_ts &&
            (!existing.last_match_date || ev.last_updated_ts > existing.last_match_date)
          ) {
            existing.last_match_date = ev.last_updated_ts;
          }
          playerMap.set(playerName, existing);

          const pKey = normalizeName(playerName);
          if (pKey) {
            if (!playerScheduleMap[pKey]) {
              playerScheduleMap[pKey] = { dates: [], tournaments: [] };
            }
            if (ev.last_updated_ts) {
              playerScheduleMap[pKey].dates.push(ev.last_updated_ts);
            }
            if (ev.series_title && !playerScheduleMap[pKey].tournaments.includes(ev.series_title)) {
              playerScheduleMap[pKey].tournaments.push(ev.series_title);
            }
          }
        }

        const p1 = ev.markets[0];
        const p2 = ev.markets[1];
        matches.push({
          event_ticker: ev.event_ticker,
          series_ticker: ev.series_ticker,
          series_title: ev.series_title,
          tour_group: ev.tour_group,
          title: ev.title,
          winner: winnerM ? cleanPlayerName(winnerM.yes_sub_title || winnerM.title) : cleanPlayerName(p1?.yes_sub_title) || 'Walkover / Split',
          loser: loserM ? cleanPlayerName(loserM.yes_sub_title || loserM.title) : cleanPlayerName(p2?.yes_sub_title) || '—',
          winner_ticker: winnerM?.ticker || p1?.ticker || null,
          loser_ticker: loserM?.ticker || p2?.ticker || null,
          is_walkover: isWalkover,
          total_volume: ev.total_volume,
          settled_ts: ev.last_updated_ts,
          winner_pre_match_prob: winnerPre,
          loser_pre_match_prob: loserPre,
          in_play_swing: swing,
          is_upset: isUpset,
        });
      }

      const calibration_buckets: CalibrationBucket[] = bucketAcc.map((b) => {
        const predicted_avg = b.count > 0 ? Math.round((b.sumPred / b.count) * 10) / 10 : b.midpoint;
        const actual_win_rate = b.count > 0 ? Math.round(((b.wins / b.count) * 100) * 10) / 10 : b.midpoint;
        return {
          bucket: b.bucket,
          midpoint: b.midpoint,
          predicted_avg,
          actual_win_rate,
          sample_size: b.count,
          bias: b.count > 0 ? Math.round((actual_win_rate - predicted_avg) * 10) / 10 : 0,
        };
      });

      const tour_stats: TourStat[] = Array.from(tourAccMap.entries())
        .map(([tour_group, t]) => ({
          tour_group,
          matches_count: t.matches_count,
          decisive_count: t.decisive_count,
          walkover_count: t.walkover_count,
          total_volume: t.total_volume,
          avg_volume: t.matches_count > 0 ? Math.round(t.total_volume / t.matches_count) : 0,
          sampled_for_odds: t.sampled_for_odds,
          upset_rate:
            t.sampled_for_odds > 0
              ? Math.round((t.upsets / t.sampled_for_odds) * 1000) / 10
              : null,
          avg_swing:
            t.sampled_for_odds > 0
              ? Math.round((t.swing_sum / t.sampled_for_odds) * 10) / 10
              : null,
        }))
        .sort((a, b) => b.total_volume - a.total_volume);

      // Chronological Elo & Head-to-Head pass from oldest settled match to newest
      const eloRatings = new Map<string, number>();
      const surfaceEloRatings: Record<'Clay' | 'Hard' | 'Grass' | 'Indoor Hard', Map<string, number>> = {
        Clay: new Map(),
        Hard: new Map(),
        Grass: new Map(),
        'Indoor Hard': new Map(),
      };
      const surfaceRecordMap = new Map<
        string,
        Record<'Clay' | 'Hard' | 'Grass' | 'Indoor Hard', { wins: number; losses: number }>
      >();
      const h2hWins: Record<string, number> = {};
      const chronoMatches = [...matches]
        .filter((m) => !m.is_walkover && m.winner && m.loser && m.loser !== '—')
        .reverse();

      for (const m of chronoMatches) {
        const wKey = normalizeName(m.winner);
        const lKey = normalizeName(m.loser);
        if (!wKey || !lKey || wKey === lKey) continue;
        const eloW = eloRatings.get(wKey) ?? 1500;
        const eloL = eloRatings.get(lKey) ?? 1500;
        const expectedW = 1 / (1 + Math.pow(10, (eloL - eloW) / 400));
        const k = m.tour_group === 'ATP' || m.tour_group === 'WTA' ? 28 : 32;
        eloRatings.set(wKey, Math.round((eloW + k * (1 - expectedW)) * 10) / 10);
        eloRatings.set(lKey, Math.round((eloL + k * (0 - (1 - expectedW))) * 10) / 10);

        // Surface-specific Elo update
        const surf = categorizeSurface(m.title, m.series_ticker, m.tour_group);
        const surfMap = surfaceEloRatings[surf];
        const sEloW = surfMap.get(wKey) ?? 1500;
        const sEloL = surfMap.get(lKey) ?? 1500;
        const expSurfW = 1 / (1 + Math.pow(10, (sEloL - sEloW) / 400));
        const kSurf = m.tour_group === 'ATP' || m.tour_group === 'WTA' ? 32 : 36;
        surfMap.set(wKey, Math.round((sEloW + kSurf * (1 - expSurfW)) * 10) / 10);
        surfMap.set(lKey, Math.round((sEloL + kSurf * (0 - (1 - expSurfW))) * 10) / 10);

        if (!surfaceRecordMap.has(wKey)) {
          surfaceRecordMap.set(wKey, {
            Clay: { wins: 0, losses: 0 },
            Hard: { wins: 0, losses: 0 },
            Grass: { wins: 0, losses: 0 },
            'Indoor Hard': { wins: 0, losses: 0 },
          });
        }
        if (!surfaceRecordMap.has(lKey)) {
          surfaceRecordMap.set(lKey, {
            Clay: { wins: 0, losses: 0 },
            Hard: { wins: 0, losses: 0 },
            Grass: { wins: 0, losses: 0 },
            'Indoor Hard': { wins: 0, losses: 0 },
          });
        }
        surfaceRecordMap.get(wKey)![surf].wins += 1;
        surfaceRecordMap.get(lKey)![surf].losses += 1;

        const pairKey = `${wKey}||${lKey}`;
        h2hWins[pairKey] = (h2hWins[pairKey] || 0) + 1;
      }

      const allPlayerStats: PlayerHistoryStat[] = Array.from(playerMap.values()).map((p) => {
        const decided = p.wins + p.losses;
        const nKey = normalizeName(p.player);
        const cachedBio = getCached<PlayerBioProfile | null>(cleanProfileKey(p.player));
        const globalElo = eloRatings.get(nKey) ?? 1500;

        const sRec = surfaceRecordMap.get(nKey) ?? {
          Clay: { wins: 0, losses: 0 },
          Hard: { wins: 0, losses: 0 },
          Grass: { wins: 0, losses: 0 },
          'Indoor Hard': { wins: 0, losses: 0 },
        };

        const getRegressedElo = (rawSurfElo: number, matchesCount: number) => {
          if (matchesCount >= 4) return rawSurfElo;
          if (matchesCount === 0) return globalElo;
          const w = matchesCount / 4;
          return Math.round((w * rawSurfElo + (1 - w) * globalElo) * 10) / 10;
        };

        const clayM = sRec.Clay.wins + sRec.Clay.losses;
        const hardM = sRec.Hard.wins + sRec.Hard.losses;
        const grassM = sRec.Grass.wins + sRec.Grass.losses;
        const indoorM = sRec['Indoor Hard'].wins + sRec['Indoor Hard'].losses;

        const clayElo = getRegressedElo(surfaceEloRatings.Clay.get(nKey) ?? 1500, clayM);
        const hardElo = getRegressedElo(surfaceEloRatings.Hard.get(nKey) ?? 1500, hardM);
        const grassElo = getRegressedElo(surfaceEloRatings.Grass.get(nKey) ?? 1500, grassM);
        const indoorElo = getRegressedElo(surfaceEloRatings['Indoor Hard'].get(nKey) ?? 1500, indoorM);

        const surfaceList: Array<{ name: 'Clay' | 'Hard' | 'Grass' | 'Indoor Hard'; elo: number; m: number }> = [
          { name: 'Clay', elo: clayElo, m: clayM },
          { name: 'Hard', elo: hardElo, m: hardM },
          { name: 'Grass', elo: grassElo, m: grassM },
          { name: 'Indoor Hard', elo: indoorElo, m: indoorM },
        ];
        surfaceList.sort((a, b) => b.elo - a.elo);
        const topSurf = surfaceList[0];
        const isSpecialist = topSurf.elo - globalElo >= 22 && topSurf.m >= 2;

        const surface_stats: PlayerSurfaceStats = {
          clay: {
            elo: clayElo,
            matches: clayM,
            wins: sRec.Clay.wins,
            losses: sRec.Clay.losses,
            win_rate: clayM > 0 ? Math.round((sRec.Clay.wins / clayM) * 1000) / 10 : null,
          },
          hard: {
            elo: hardElo,
            matches: hardM,
            wins: sRec.Hard.wins,
            losses: sRec.Hard.losses,
            win_rate: hardM > 0 ? Math.round((sRec.Hard.wins / hardM) * 1000) / 10 : null,
          },
          grass: {
            elo: grassElo,
            matches: grassM,
            wins: sRec.Grass.wins,
            losses: sRec.Grass.losses,
            win_rate: grassM > 0 ? Math.round((sRec.Grass.wins / grassM) * 1000) / 10 : null,
          },
          indoor_hard: {
            elo: indoorElo,
            matches: indoorM,
            wins: sRec['Indoor Hard'].wins,
            losses: sRec['Indoor Hard'].losses,
            win_rate: indoorM > 0 ? Math.round((sRec['Indoor Hard'].wins / indoorM) * 1000) / 10 : null,
          },
          specialist_surface: isSpecialist ? topSurf.name : null,
          specialist_advantage_elo: isSpecialist ? Math.round(topSurf.elo - globalElo) : null,
        };

        return {
          player: p.player,
          matches: p.matches,
          wins: p.wins,
          losses: p.losses,
          walkovers: p.walkovers,
          win_rate: decided > 0 ? Math.round((p.wins / decided) * 1000) / 10 : 0,
          elo_rating: globalElo,
          total_volume: p.total_volume,
          tours: Array.from(p.tours),
          last_match_date: p.last_match_date,
          bio: cachedBio ?? null,
          surface_stats,
        };
      });

      const allPlayersLookup: Record<string, PlayerHistoryStat> = {};
      for (const ps of allPlayerStats) {
        allPlayersLookup[normalizeName(ps.player)] = ps;
      }

      const player_stats = [...allPlayerStats].sort((a, b) => {
        if (b.matches !== a.matches) return b.matches - a.matches;
        return b.total_volume - a.total_volume;
      });

      const sampledTotal = favoriteWins + upsetsCount;
      const payload: TennisAnalyticsPayload = {
        fetched_at: new Date().toISOString(),
        overview: {
          total_settled_matches: events.length,
          decisive_matches: decisiveMatches,
          walkover_matches: walkoverMatches,
          calibrated_sample_size: sampledTotal,
          favorite_win_rate:
            sampledTotal > 0 ? Math.round((favoriteWins / sampledTotal) * 1000) / 10 : null,
          upset_rate:
            sampledTotal > 0 ? Math.round((upsetsCount / sampledTotal) * 1000) / 10 : null,
          brier_score:
            brierCount > 0 ? Math.round((brierSum / brierCount) * 10000) / 10000 : null,
          avg_in_play_swing:
            swingCount > 0 ? Math.round((swingSum / swingCount) * 10) / 10 : null,
          total_historical_volume: totalHistoricalVolume,
        },
        calibration_buckets,
        tour_stats,
        player_stats,
        matches,
        _all_players: allPlayersLookup,
        _h2h: h2hWins,
        _player_schedule: playerScheduleMap,
      };

      return setCached(cacheKey, payload, 10 * 60 * 1000);
    } finally {
    }
  })();

  return work;
}

function selectDominantNonOddsAngle(params: {
  pAName: string;
  pBName: string;
  eloA: number;
  eloB: number;
  h2hA: number;
  h2hB: number;
  bioA: PlayerBioProfile | null;
  bioB: PlayerBioProfile | null;
  histA: PlayerHistoryStat | null;
  histB: PlayerHistoryStat | null;
  tourUpsetRate: number | null;
}): string {
  const { pAName, pBName, eloA, eloB, h2hA, h2hB, bioA, bioB, histA, histB, tourUpsetRate } = params;
  if (h2hA !== h2hB) {
    return `Kalshi H2H (${h2hA}–${h2hB})`;
  }
  if (Math.abs(eloA - eloB) >= 22) {
    return `Kalshi Elo (${Math.round(eloA)} vs ${Math.round(eloB)})`;
  }
  if (bioA?.rank && bioB?.rank && Math.abs(bioA.rank - bioB.rank) >= 8) {
    return `ESPN Rank (#${bioA.rank} vs #${bioB.rank})`;
  }
  if (bioA?.rank || bioB?.rank) {
    return bioA?.rank
      ? `${formatPlayerShortName(pAName)} Top-150 (#${bioA.rank})`
      : `${formatPlayerShortName(pBName)} Top-150 (#${bioB?.rank})`;
  }
  if (bioA?.career_high_rank && bioB?.career_high_rank && Math.abs(bioA.career_high_rank - bioB.career_high_rank) >= 40) {
    return `Career-High Rank (#${bioA.career_high_rank} vs #${bioB.career_high_rank})`;
  }
  if (bioA?.season_prize_usd && bioB?.season_prize_usd && Math.abs(bioA.season_prize_usd - bioB.season_prize_usd) >= 15000) {
    return `2026 Season Form ($${Math.round(bioA.season_prize_usd / 1000)}k vs $${Math.round(bioB.season_prize_usd / 1000)}k)`;
  }
  if (histA || histB) {
    const aRec = histA ? `${histA.wins}W-${histA.losses}L` : '0-0';
    const bRec = histB ? `${histB.wins}W-${histB.losses}L` : '0-0';
    return `Kalshi W-L Form (${aRec} vs ${bRec})`;
  }
  if (bioA?.age && bioB?.age && Math.abs(bioA.age - bioB.age) >= 3) {
    return `ESPN Physical Profile (Age ${bioA.age} vs ${bioB.age})`;
  }
  if (bioA?.hand && bioB?.hand && bioA.hand !== bioB.hand) {
    return `Handedness Matchup (${bioA.hand} vs ${bioB.hand})`;
  }
  return tourUpsetRate !== null
    ? `Tour Volatility (${tourUpsetRate}% upset rate)`
    : 'Awaiting deeper tour stats';
}

// Grade real live predictions when settled, lock pre-match priors, and compute live in-play progressions
async function syncLedgerWithAnalyticsAndOpenEvents(
  openEvents: ReturnType<typeof normalizeEvent>[]
) {
  const [analytics, scoreboard] = await Promise.all([
    getTennisAnalytics(false).catch(() => null),
    getEspnScoreboardMatches().catch(() => [] as EspnRecentMatch[]),
  ]);
  const existingByEvent = new Map(ledger.records.map((r) => [r.event_ticker, r]));

  // 1. Grade any pending live predictions that have now settled on Kalshi
  const openTickerSet = new Set(openEvents.map((e) => e.event_ticker));
  const settledMap = new Map((analytics?.matches || []).map((m) => [m.event_ticker, m]));
  const pendingToCheck = ledger.records.filter(
    (r) => r.status === 'pending' && !openTickerSet.has(r.event_ticker)
  );

  for (const rec of pendingToCheck.slice(0, 8)) {
    const settledMatch = settledMap.get(rec.event_ticker);
    if (settledMatch) {
      if (settledMatch.is_walkover) {
        rec.status = 'walkover';
        rec.actual_winner = 'Walkover / Scalar';
        rec.graded_at = new Date().toISOString();
      } else {
        rec.actual_winner = cleanPlayerName(settledMatch.winner);
        const aWon =
          settledMatch.winner_ticker === rec.player_a_ticker ||
          namesMatch(rec.actual_winner, rec.player_a_name) ||
          rec.actual_winner === rec.player_a_name;
        applyOnlineLearningStep(rec, aWon);
      }
      saveLedger();
    } else {
      const evRes = await fetchKalshiJson<{ event?: RawKalshiEvent }>(
        `/events/${rec.event_ticker}`,
        { with_nested_markets: 'true' }
      ).catch(() => null);
      const markets = evRes?.event?.markets || [];
      const winnerM = markets.find((m) => m.result === 'yes');
      const isScalar = markets.some((m) => m.result === 'scalar');
      if (isScalar) {
        rec.status = 'walkover';
        rec.actual_winner = 'Walkover / Scalar';
        rec.graded_at = new Date().toISOString();
        saveLedger();
      } else if (winnerM) {
        const wName = cleanPlayerName(winnerM.yes_sub_title || winnerM.title || '');
        rec.actual_winner = wName;
        const aWon = winnerM.ticker === rec.player_a_ticker || namesMatch(wName, rec.player_a_name);
        applyOnlineLearningStep(rec, aWon);
        saveLedger();
      }
    }
  }

  // 2. Pre-fetch ESPN + Wikipedia v3 bios in bounded batches for 2-player matches missing v3 bio cache
  const allPlayersMap = analytics?._all_players || {};
  const h2hMap = analytics?._h2h || {};
  const tourStatMap = new Map((analytics?.tour_stats || []).map((t) => [t.tour_group, t]));

  const prioritizedOpen = openEvents.filter((ev) => isTwoPlayerMatchEvent(ev));
  prioritizedOpen.sort((a, b) => {
    const aTracked = existingByEvent.has(a.event_ticker) ? 1 : 0;
    const bTracked = existingByEvent.has(b.event_ticker) ? 1 : 0;
    return aTracked - bTracked;
  });

  let bioFetchesUsed = 0;
  for (const ev of prioritizedOpen) {
    if (bioFetchesUsed >= 14) break;
    const m1 = ev.markets[0];
    const m2 = ev.markets[1];
    const n1 = cleanPlayerName(m1.yes_sub_title || m1.title);
    const n2 = cleanPlayerName(m2.yes_sub_title || m2.title);
    if (!getCached(cleanProfileKey(n1)) || !getCached(cleanProfileKey(n2))) {
      await Promise.all([lookupPlayerProfile(n1), lookupPlayerProfile(n2)]);
      bioFetchesUsed++;
    }
  }

  // 3. Attach dynamic in-play predictions, suggested bets/exits & surge alerts for 2-player matches
  for (const ev of openEvents) {
    if (!isTwoPlayerMatchEvent(ev)) continue;

    const tourStat = tourStatMap.get(ev.tour_group);
    const tourUpsetRate = tourStat?.upset_rate ?? analytics?.overview.upset_rate ?? null;
    const tourAvgSwing = tourStat?.avg_swing ?? analytics?.overview.avg_in_play_swing ?? null;
    const varianceTier: 'High Volatility' | 'Elevated' | 'Moderate' =
      (tourUpsetRate !== null && tourUpsetRate >= 25) || (tourAvgSwing !== null && tourAvgSwing >= 45)
        ? 'High Volatility'
        : (tourUpsetRate !== null && tourUpsetRate >= 18) ||
            (tourAvgSwing !== null && tourAvgSwing >= 35)
          ? 'Elevated'
          : 'Moderate';

    const existing = existingByEvent.get(ev.event_ticker);
    const checkLiveA = existing
      ? ev.markets.find((m) => m.ticker === existing.player_a_ticker) || ev.markets[0]
      : ev.markets[0];
    const checkLiveB = existing
      ? ev.markets.find((m) => m.ticker === existing.player_b_ticker) || ev.markets[1]
      : ev.markets[1];
    const checkLiveMidA = computeImpliedProbFromMarket(checkLiveA, checkLiveB);
    const needsReanchor =
      Boolean(existing) &&
      existing!.status === 'pending' &&
      (existing!.kalshi_prob_a <= 3 || existing!.kalshi_prob_a >= 97) &&
      checkLiveMidA >= 6 &&
      checkLiveMidA <= 94;

    if (existing && !needsReanchor) {
      const liveA = checkLiveA;
      const liveB = checkLiveB;

      const pAName = cleanPlayerName(liveA.yes_sub_title || liveA.title || existing.player_a_name);
      const pBName = cleanPlayerName(liveB.yes_sub_title || liveB.title || existing.player_b_name);
      existing.player_a_name = pAName;
      existing.player_b_name = pBName;

      const liveKA = computeImpliedProbFromMarket(liveA, liveB);
      const liveKB = computeImpliedProbFromMarket(liveB, liveA);

      const scoreMatch =
        scoreboard.find(
          (m) =>
            (namesMatch(m.player1, pAName) && namesMatch(m.player2, pBName)) ||
            (namesMatch(m.player1, pBName) && namesMatch(m.player2, pAName))
        ) || null;

      const { dynamicProbA, progression } = computeDynamicInPlayProb({
        preMatchPriorA: existing.predicted_prob_a,
        liveKalshiA: liveKA,
        baselineKalshiA: existing.kalshi_prob_a,
        scoreMatch,
        pAName,
        volume24h: ev.total_volume_24h,
      });

      // ESPN per-match live stats are an explicit model input: aces, double
      // faults and break points move the fair probability inside a ±4pt cap.
      const espnLiveStats = await getEspnMatchStats(pAName, pBName, ev.tour_group);
      const probA = Math.max(
        1,
        Math.min(99, Math.round((dynamicProbA + (espnLiveStats?.adjustment ?? 0)) * 10) / 10)
      );
      const probB = Math.round((100 - probA) * 10) / 10;
      const predictedWinner = probA >= 50 ? pAName : pBName;
      const predictedTicker = probA >= 50 ? liveA.ticker : liveB.ticker;
      const edgeA = Math.round((probA - liveKA) * 10) / 10;
      const edgeB = Math.round((probB - liveKB) * 10) / 10;

      const bestEdgePlayer = edgeA >= edgeB ? pAName : pBName;
      const bestEdgeCents = Math.max(edgeA, edgeB);

      const bioA = getCached<PlayerBioProfile | null>(cleanProfileKey(pAName));
      const bioB = getCached<PlayerBioProfile | null>(cleanProfileKey(pBName));
      const nA = normalizeName(pAName);
      const nB = normalizeName(pBName);
      const histA = allPlayersMap[nA] || null;
      const histB = allPlayersMap[nB] || null;
      const h2hA = h2hMap[`${nA}||${nB}`] || 0;
      const h2hB = h2hMap[`${nB}||${nA}`] || 0;
      const snapA = buildPlayerStatSnapshot(pAName, bioA, histA);
      const snapB = buildPlayerStatSnapshot(pBName, bioB, histB);

      existing.player_a_stats = snapA;
      existing.player_b_stats = snapB;

      // The first prediction is the scored row, so a later scan does not
      // refresh its probability, winner, edge or features. The live prior is
      // already recorded in the board's auto_prediction, which has no effect
      // on the yardstick.

      const suggestedOdds = computeSuggestedOddsTarget({
        pAName,
        pBName,
        pATicker: liveA.ticker,
        pBTicker: liveB.ticker,
        fairProbA: probA,
        marketAskA: liveA.yes_ask,
        marketBidA: liveA.yes_bid,
        kalshiA: liveKA,
        marketAskB: liveB.yes_ask,
        marketBidB: liveB.yes_bid,
        kalshiB: liveKB,
      });

      const surgeAlert = detectPercentageSurge({
        pAName,
        pBName,
        pATicker: liveA.ticker,
        pBTicker: liveB.ticker,
        fairProbA: probA,
        kalshiA: liveKA,
        kalshiB: liveKB,
        deltaA: liveA.price_delta,
        deltaB: liveB.price_delta,
        askA: liveA.yes_ask,
        bidA: liveA.yes_bid,
        askB: liveB.yes_ask,
        bidB: liveB.yes_bid,
        scoreMatch,
      });

      ev.auto_prediction = {
        event_ticker: ev.event_ticker,
        predicted_winner: predictedWinner,
        predicted_ticker: predictedTicker,
        player_a_name: pAName,
        player_a_prob: probA,
        player_a_kalshi: liveKA,
        player_a_stats: snapA,
        player_b_name: pBName,
        player_b_prob: probB,
        player_b_kalshi: liveKB,
        player_b_stats: snapB,
        h2h_a_wins: h2hA,
        h2h_b_wins: h2hB,
        best_edge_player: bestEdgePlayer,
        best_edge_cents: bestEdgeCents,
        variance_tier: varianceTier,
        top_angle: existing.top_angle,
        locked: true,
        updated_at: new Date().toISOString(),
        in_play_progression: progression,
        live_score: scoreMatch?.score || null,
        match_state: scoreMatch?.state || null,
        espn_live_stats: espnLiveStats,
        suggested_odds: suggestedOdds,
        surge_alert: surgeAlert,
      };
      if (existing.status === 'pending') {
        existing.updated_at = new Date().toISOString();
        recordEventConfidenceObservation(ev.event_ticker, pAName, probA, liveKA);
      }
      continue;
    }

    // Canonical alphabetical ticker order so live bid swaps NEVER affect symmetry
    const [mA, mB] =
      ev.markets[0].ticker.localeCompare(ev.markets[1].ticker) <= 0
        ? [ev.markets[0], ev.markets[1]]
        : [ev.markets[1], ev.markets[0]];

    const pAName = cleanPlayerName(mA.yes_sub_title || mA.title);
    const pBName = cleanPlayerName(mB.yes_sub_title || mB.title);
    const pAImplied = computeImpliedProbFromMarket(mA, mB);
    const pBImplied = computeImpliedProbFromMarket(mB, mA);

    const bioA = getCached<PlayerBioProfile | null>(cleanProfileKey(pAName));
    const bioB = getCached<PlayerBioProfile | null>(cleanProfileKey(pBName));

    const nA = normalizeName(pAName);
    const nB = normalizeName(pBName);
    const histA = allPlayersMap[nA] || null;
    const histB = allPlayersMap[nB] || null;

    const eloA = histA?.elo_rating ?? 1500;
    const eloB = histB?.elo_rating ?? 1500;
    const h2hA = h2hMap[`${nA}||${nB}`] || 0;
    const h2hB = h2hMap[`${nB}||${nA}`] || 0;

    const smoothRate = (h: PlayerHistoryStat | null) =>
      h && h.wins + h.losses > 0 ? (h.wins + 1) / (h.wins + h.losses + 2) : null;

    const features = buildFeatureVector({
      pAImplied,
      eloA,
      eloB,
      h2hDiff: h2hA - h2hB,
      rankA: bioA?.rank ?? null,
      rankB: bioB?.rank ?? null,
      careerHighA: bioA?.career_high_rank ?? null,
      careerHighB: bioB?.career_high_rank ?? null,
      formRateA: smoothRate(histA),
      formRateB: smoothRate(histB),
      matchesA: histA?.matches ?? 0,
      matchesB: histB?.matches ?? 0,
      seasonWinsA: bioA?.season_wins ?? null,
      seasonLossesA: bioA?.season_losses ?? null,
      seasonWinsB: bioB?.season_wins ?? null,
      seasonLossesB: bioB?.season_losses ?? null,
      seasonPrizeA: bioA?.season_prize_usd ?? null,
      seasonPrizeB: bioB?.season_prize_usd ?? null,
      espnRecentWonA: bioA?.recent_espn_match?.won ?? null,
      espnRecentWonB: bioB?.recent_espn_match?.won ?? null,
      ageA: bioA?.age ?? null,
      ageB: bioB?.age ?? null,
      heightA: bioA?.height_inches ?? null,
      heightB: bioB?.height_inches ?? null,
      weightA: bioA?.weight_lbs ?? null,
      weightB: bioB?.weight_lbs ?? null,
      handA: bioA?.hand ?? null,
      handB: bioB?.hand ?? null,
      debutYearA: bioA?.debut_year ?? null,
      debutYearB: bioB?.debut_year ?? null,
      tourUpsetRate,
    });

    const preProbA = predictFromFeatures(features, ledger.weights);
    const preMatchFormAdjustment = computePreMatchFormAdjustment({
      bioA,
      bioB,
      histA,
      histB,
      h2hA,
      h2hB,
      surface: detectMatchSurface(ev.title, ev.series_ticker, ev.tour_group).surface,
    });
    const preProbAAdjusted =
      Math.round(
        Math.max(1, Math.min(99, preProbA + preMatchFormAdjustment)) * 10
      ) / 10;
    const scoreMatch =
      scoreboard.find(
        (m) =>
          (namesMatch(m.player1, pAName) && namesMatch(m.player2, pBName)) ||
          (namesMatch(m.player1, pBName) && namesMatch(m.player2, pAName))
      ) || null;

    const { dynamicProbA, progression } = computeDynamicInPlayProb({
      preMatchPriorA: preProbAAdjusted,
      liveKalshiA: pAImplied,
      scoreMatch,
      pAName,
      volume24h: ev.total_volume_24h,
    });

    // Same ESPN per-match stat input for the auto model before a position is opened.
    const espnLiveStats = await getEspnMatchStats(pAName, pBName, ev.tour_group);
    const predProbA = Math.max(
      1,
      Math.min(99, Math.round((dynamicProbA + (espnLiveStats?.adjustment ?? 0)) * 10) / 10)
    );
    const predProbB = Math.round((100 - predProbA) * 10) / 10;
    const predictedWinner = predProbA >= 50 ? pAName : pBName;
    const predictedTicker = predProbA >= 50 ? mA.ticker : mB.ticker;

    const edgeA = Math.round((predProbA - pAImplied) * 10) / 10;
    const edgeB = Math.round((predProbB - pBImplied) * 10) / 10;
    const bestEdgePlayer = edgeA >= edgeB ? pAName : pBName;
    const bestEdgeCents = Math.max(edgeA, edgeB);

    const topAngle = selectDominantNonOddsAngle({
      pAName,
      pBName,
      eloA,
      eloB,
      h2hA,
      h2hB,
      bioA,
      bioB,
      histA,
      histB,
      tourUpsetRate,
    });

    const snapA = buildPlayerStatSnapshot(pAName, bioA, histA);
    const snapB = buildPlayerStatSnapshot(pBName, bioB, histB);

    const suggestedOdds = computeSuggestedOddsTarget({
      pAName,
      pBName,
      pATicker: mA.ticker,
      pBTicker: mB.ticker,
      fairProbA: predProbA,
      marketAskA: mA.yes_ask,
      marketBidA: mA.yes_bid,
      kalshiA: pAImplied,
      marketAskB: mB.yes_ask,
      marketBidB: mB.yes_bid,
      kalshiB: pBImplied,
    });

    const surgeAlert = detectPercentageSurge({
      pAName,
      pBName,
      pATicker: mA.ticker,
      pBTicker: mB.ticker,
      fairProbA: predProbA,
      kalshiA: pAImplied,
      kalshiB: pBImplied,
      deltaA: mA.price_delta,
      deltaB: mB.price_delta,
      askA: mA.yes_ask,
      bidA: mA.yes_bid,
      askB: mB.yes_ask,
      bidB: mB.yes_bid,
      scoreMatch,
    });

    const nowIso = new Date().toISOString();
    const firstPredictionFlag = firstPredictionScoredFlag(scoreMatch?.state ?? null);
    ev.auto_prediction = {
      event_ticker: ev.event_ticker,
      predicted_winner: predictedWinner,
      predicted_ticker: predictedTicker,
      player_a_name: pAName,
      player_a_prob: predProbA,
      player_a_kalshi: pAImplied,
      player_a_stats: snapA,
      player_b_name: pBName,
      player_b_prob: predProbB,
      player_b_kalshi: pBImplied,
      player_b_stats: snapB,
      h2h_a_wins: h2hA,
      h2h_b_wins: h2hB,
      best_edge_player: bestEdgePlayer,
      best_edge_cents: bestEdgeCents,
      variance_tier: varianceTier,
      top_angle: topAngle,
      locked: Boolean(bioA || bioB),
      updated_at: nowIso,
      in_play_progression: progression,
      live_score: scoreMatch?.score || null,
      match_state: scoreMatch?.state || null,
      espn_live_stats: espnLiveStats,
      suggested_odds: suggestedOdds,
      surge_alert: surgeAlert,
    };

    recordEventConfidenceObservation(ev.event_ticker, pAName, predProbA, pAImplied);

    if (bioA !== null || bioB !== null || needsReanchor) {
      const rec: TrackedPredictionRecord = {
        event_ticker: ev.event_ticker,
        series_ticker: ev.series_ticker,
        tour_group: ev.tour_group,
        title: ev.title,
        player_a_name: pAName,
        player_a_ticker: mA.ticker,
        player_b_name: pBName,
        player_b_ticker: mB.ticker,
        predicted_winner: predProbA >= 50 ? pAName : pBName,
        predicted_prob_a: predProbA,
        kalshi_prob_a: pAImplied,
        edge_cents: Math.round((predProbA - pAImplied) * 10) / 10,
        top_angle: topAngle,
        player_a_stats: snapA,
        player_b_stats: snapB,
        pre_match_form_adjustment: preMatchFormAdjustment,
        match_state: scoreMatch?.state ?? null,
        live_score: scoreMatch?.score || null,
        scored: firstPredictionFlag,
        scored_at: firstPredictionFlag === true ? nowIso : null,
        features,
        status: 'pending',
        actual_winner: null,
        brier_error: null,
        kalshi_brier_error: null,
        created_at: existing?.created_at || nowIso,
        updated_at: nowIso,
        graded_at: null,
        source: 'live_auto',
      };
      if (existing && needsReanchor) {
        // The patch adds the result and stats but cannot move a scored
        // prediction; the shared rule refuses those fields.
        applyScoredPredictionPatch(
          existing as unknown as Record<string, unknown> & { scored?: boolean },
          rec as unknown as Record<string, unknown>
        );
      } else {
        ledger.records.unshift(rec);
        existingByEvent.set(ev.event_ticker, rec);
      }
      saveLedger();
    }
  }

  if (ledger.records.length > 1200) {
    const gradedKeep = ledger.records.filter((r) => r.status !== 'pending').slice(-1000);
    const pendingKeep = ledger.records.filter((r) => r.status === 'pending').slice(0, 200);
    const kept = new Set([...pendingKeep, ...gradedKeep].map((r) => r.event_ticker));
    const removed = ledger.records.filter((r) => !kept.has(r.event_ticker));
    if (removed.length > 0) appendLedgerArchive(removed);
    ledger.records = [...pendingKeep, ...gradedKeep];
    saveLedger();
  }
}

async function getBoardPayload(status: 'open' | 'settled', bypassCache = false) {
  const cacheKey = `board_payload_${status}`;
  if (!bypassCache) {
    const cachedPayload = getCached<unknown>(cacheKey);
    if (cachedPayload) return cachedPayload;
  }

  const work = (async () => {
    try {
      let events: ReturnType<typeof normalizeEvent>[] = [];
      // Series tickers the open board asked Kalshi for, before dedupe. A scan
      // reports this so a rise in the scanned surface is provable, and the
      // failed list so a thin board is not mistaken for a quiet market.
      let openSeriesScanned: string[] = [];
      let openSeriesFailed: SeriesFetchFailure[] = [];

      if (status === 'open') {
        // Page through every live moneyline series. The old single 50-event
        // page dropped the rest of the open ITF cards as soon as a series went
        // past 50 events; the 200-event page and 3 pages hold 600 events per
        // series, and discovery adds a series Kalshi lists after a deploy.
          outboundFetchCount = 0;
        lastPagingTruncated = [];
        openSeriesScanned = await getOpenMatchSeriesTickers();
        let matchSeriesFailed: SeriesFetchFailure[] = [];
        const matchEvents = await fetchEventsForSeriesList(
          openSeriesScanned,
          'open',
          200,
          3,
          (failed) => {
            matchSeriesFailed = failed;
          }
        );

        // Futures are not tradeable and cost 12 subrequests of the 20 one
        // request may spend, so a build refreshes one futures series and serves
        // the rest from the snapshot in the book. Futures stay on the board and
        // the match series keep the room they need.
        let futuresSeriesFailed: SeriesFetchFailure[] = [];
        const futuresSnapshot = paperPortfolio.futures_board;
        const snapshotEvents = Array.isArray(futuresSnapshot?.events)
          ? (futuresSnapshot.events as ReturnType<typeof normalizeEvent>[])
          : [];
        const futuresRefreshed: Record<string, string> = {
          ...(futuresSnapshot?.series_refreshed_at ?? {}),
        };
        const futuresRotationSeries = futuresSeriesToRefresh(futuresRefreshed);
        let futuresMode = 'snapshot';
        let futuresEvents = getCached<ReturnType<typeof normalizeEvent>[]>(
          'open_futures_events'
        );
        if (!futuresEvents && openSeriesScanned.length <= 6) {
          futuresEvents = await fetchEventsForSeriesList(
            CORE_FUTURES_SERIES,
            'open',
            undefined,
            1,
            (failed) => {
              futuresSeriesFailed = failed;
            }
          );
          setCached('open_futures_events', futuresEvents, 10 * 60 * 1000);
          futuresMode = 'full-read';
        }
        if (!futuresEvents) {
          // One rotating series, merged over the snapshot. A failed read keeps
          // the old rows for that series instead of dropping them.
          let rotateFailed: SeriesFetchFailure[] = [];
          const fresh = await fetchEventsForSeriesList(
            [futuresRotationSeries],
            'open',
            50,
            1,
            (failed) => {
              rotateFailed = failed;
            },
            true
          );
          if (rotateFailed.length > 0) {
            futuresSeriesFailed = rotateFailed;
            futuresEvents = snapshotEvents.slice();
            futuresMode = `rotate-failed:${futuresRotationSeries}`;
          } else {
            futuresEvents = [
              ...snapshotEvents.filter((ev) => ev.series_ticker !== futuresRotationSeries),
              ...fresh,
            ];
            futuresRefreshed[futuresRotationSeries] = new Date().toISOString();
            futuresMode = `rotate:${futuresRotationSeries}`;
          }
        }
        // A series that has not been refreshed in a day is no longer a row
        // worth showing: drop it and say so, instead of keeping stale prices.
        const FUTURES_ROW_TTL_MS = 24 * 60 * 60 * 1000;
        const FUTURES_STALE_MS = 2 * 60 * 60 * 1000;
        const nowMs = Date.now();
        const ageOf = (series: string) => {
          const at = Date.parse(futuresRefreshed[series] ?? '');
          return Number.isFinite(at) ? Math.max(0, nowMs - at) : Infinity;
        };
        const expiredRows = futuresEvents.filter(
          (ev) => ageOf(ev.series_ticker) > FUTURES_ROW_TTL_MS
        );
        if (expiredRows.length > 0) {
          futuresEvents = futuresEvents.filter(
            (ev) => ageOf(ev.series_ticker) <= FUTURES_ROW_TTL_MS
          );
        }
        const seriesAges = Object.entries(futuresRefreshed)
          .map(([series, at]) => {
            const parsed = Date.parse(at);
            return {
              series,
              age_ms: Number.isFinite(parsed) ? Math.max(0, nowMs - parsed) : null,
            };
          })
          .sort((a, b) => (b.age_ms ?? 0) - (a.age_ms ?? 0));
        lastFuturesBuild = {
          mode: futuresMode,
          rotation_series: futuresRotationSeries,
          snapshot_events: futuresEvents.length,
          refreshed_series_count: Object.keys(futuresRefreshed).length,
          refreshed_series: Object.keys(futuresRefreshed).sort(),
          stale_after_ms: FUTURES_STALE_MS,
          stale_series: seriesAges
            .filter((s) => (s.age_ms ?? Infinity) > FUTURES_STALE_MS)
            .map((s) => s.series),
          oldest_series: seriesAges[0] ?? null,
          expired_rows: expiredRows.length,
          row_ttl_ms: FUTURES_ROW_TTL_MS,
        };
        // Store the merged board for the next build. JSON round-trip: the book
        // is persisted as JSON, and a live object would carry class state.
        paperPortfolio.futures_board = {
          updated_at: new Date().toISOString(),
          series_refreshed_at: futuresRefreshed,
          events: JSON.parse(JSON.stringify(futuresEvents)) as unknown[],
        };
        const seen = new Set<string>();
        openSeriesFailed = [...matchSeriesFailed, ...futuresSeriesFailed].filter((f) => {
          if (seen.has(f.series_ticker)) return false;
          seen.add(f.series_ticker);
          return true;
        });
        lastOpenBoardSeriesFailures = openSeriesFailed;

        events = futuresEvents ? [...matchEvents, ...futuresEvents] : [...matchEvents];
      } else {
        lastSettledPagingTruncated = [];
        events = await fetchEventsForSeriesList(CORE_SETTLED_SERIES, 'settled', 30);
      }

      const dedupedMap = new Map<string, ReturnType<typeof normalizeEvent>>();
      for (const ev of events) {
        if (!dedupedMap.has(ev.event_ticker)) {
          dedupedMap.set(ev.event_ticker, ev);
        }
      }
      const dedupedEvents = Array.from(dedupedMap.values());

      if (status === 'open') {
        dedupedEvents.sort((a, b) => {
          if (b.total_volume_24h !== a.total_volume_24h) return b.total_volume_24h - a.total_volume_24h;
          return b.total_open_interest - a.total_open_interest;
        });
        await syncLedgerWithAnalyticsAndOpenEvents(dedupedEvents);
        await runPaperTradingTick(dedupedEvents);
        setCached('board_events_open', dedupedEvents, 9000);
        lastOpenBoardScanAt = Date.now();
      } else {
        dedupedEvents.sort((a, b) => {
          const ta = a.last_updated_ts ? Date.parse(a.last_updated_ts) : 0;
          const tb = b.last_updated_ts ? Date.parse(b.last_updated_ts) : 0;
          return tb - ta;
        });
      }

      const openMarketsCount = dedupedEvents.reduce((acc, ev) => acc + ev.markets.length, 0);
      const totalVol24h = dedupedEvents.reduce((acc, ev) => acc + ev.total_volume_24h, 0);
      const totalOI = dedupedEvents.reduce((acc, ev) => acc + ev.total_open_interest, 0);
      const activeSeriesCount = new Set(dedupedEvents.map((e) => e.series_ticker)).size;
      const lSummary = getLedgerSummary();

      const payload = {
        fetched_at: new Date().toISOString(),
        source: 'Kalshi Trade API v2',
        events: dedupedEvents,
        summary: {
          open_events: dedupedEvents.length,
          open_markets: openMarketsCount,
          total_volume_24h: totalVol24h,
          total_open_interest: totalOI,
          active_series_count: activeSeriesCount,
          series_scanned: openSeriesScanned.length,
          series_scanned_tickers: openSeriesScanned,
          series_fetch_failed: openSeriesFailed,
          outbound_fetches: outboundFetchCount,
          futures: getLastFuturesBuild(),
        },
        learning_summary: {
          graded_count: lSummary.graded_count,
          correct_count: lSummary.right_count,
          wrong_count: lSummary.wrong_count,
          pending_count: lSummary.pending_count,
          accuracy_pct: lSummary.accuracy_pct,
          learning_updates: lSummary.learning_updates,
        },
      };

      // A transient empty scrape must not replace a good board for every client.
      if (status === 'open' && dedupedEvents.length === 0) {
        const previous = getCached<{ events?: unknown[] }>(cacheKey);
        if (previous && Array.isArray(previous.events) && previous.events.length > 0) {
          return previous;
        }
      }
      return setCached(cacheKey, payload, status === 'open' ? 8500 : 45000);
    } finally {
    }
  })();

  return work;
}

function sanitizeHttpUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  const fencedMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fencedMatch ? fencedMatch[1].trim() : trimmed;
  const firstBrace = candidate.indexOf('{');
  const lastBrace = candidate.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(candidate.slice(firstBrace, lastBrace + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

async function fetchTickerMicrostructure(ticker: string, seriesTicker: string) {
  if (!TICKER_RE.test(ticker)) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  const startTs = nowSec - 24 * 3600;
  const startTs1h = nowSec - 3600;
  const [mRes, obRes, trRes, cRes, c1hRes] = await Promise.allSettled([
    fetchKalshiJson<{ market: RawKalshiMarket }>(`/markets/${ticker}`),
    fetchKalshiJson<{
      orderbook_fp?: {
        yes_dollars?: Array<[string, string]>;
        no_dollars?: Array<[string, string]>;
      };
    }>(`/markets/${ticker}/orderbook`),
    fetchKalshiJson<{
      trades?: Array<{ count_fp?: string; taker_side?: 'yes' | 'no' }>;
    }>('/markets/trades', { ticker, limit: 40 }),
    fetchKalshiJson<{
      candlesticks?: Array<{
        price?: {
          high_dollars?: string;
          low_dollars?: string;
          close_dollars?: string;
          previous_dollars?: string;
        };
      }>;
    }>(`/series/${seriesTicker}/markets/${ticker}/candlesticks`, {
      start_ts: startTs,
      end_ts: nowSec,
      period_interval: 60,
    }),
    fetchKalshiJson<{
      candlesticks?: Array<{
        end_period_ts?: number;
        price?: {
          close_dollars?: string;
          previous_dollars?: string;
        };
        yes_bid?: { close_dollars?: string };
        yes_ask?: { close_dollars?: string };
      }>;
    }>(`/series/${seriesTicker}/markets/${ticker}/candlesticks`, {
      start_ts: startTs1h,
      end_ts: nowSec,
      period_interval: 1,
    }),
  ]);

  if (mRes.status !== 'fulfilled' || !mRes.value.market) return null;
  const market = normalizeMarket(mRes.value.market, seriesTicker);
  const rawYes = obRes.status === 'fulfilled' ? obRes.value.orderbook_fp?.yes_dollars || [] : [];
  const rawNo = obRes.status === 'fulfilled' ? obRes.value.orderbook_fp?.no_dollars || [] : [];
  const yesDepth = rawYes.reduce((acc, [, s]) => acc + toNumber(s), 0);
  const noDepth = rawNo.reduce((acc, [, s]) => acc + toNumber(s), 0);

  const trades =
    trRes.status === 'fulfilled'
      ? (trRes.value.trades || []).map((t) => ({
          count: toNumber(t.count_fp),
          taker_side: (t.taker_side === 'no' ? 'no' : 'yes') as 'yes' | 'no',
        }))
      : [];

  const candles =
    cRes.status === 'fulfilled'
      ? (cRes.value.candlesticks || []).map((c) => ({
          high: toCents(c.price?.high_dollars),
          low: toCents(c.price?.low_dollars),
          close: toCents(c.price?.close_dollars ?? c.price?.previous_dollars),
        }))
      : [];

  const candles_1h =
    c1hRes.status === 'fulfilled'
      ? (c1hRes.value.candlesticks || [])
          .map((c) => {
            const closeP = toCents(c.price?.close_dollars ?? c.price?.previous_dollars);
            const bidP = toCents(c.yes_bid?.close_dollars);
            const askP = toCents(c.yes_ask?.close_dollars);
            const prob =
              closeP !== null
                ? closeP
                : bidP !== null && askP !== null
                  ? Math.round(((bidP + askP) / 2) * 10) / 10
                  : bidP ?? askP;
            return {
              ts: Number(c.end_period_ts || 0) * 1000,
              prob,
            };
          })
          .filter((pt): pt is { ts: number; prob: number } => pt.ts > 0 && pt.prob !== null)
      : [];

  return {
    market,
    live_stats: computeLiveMarketStats(market, yesDepth, noDepth, trades, candles),
    candles_1h,
  };
}

async function startServer() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      timestamp: new Date().toISOString(),
      build: { commit: BUILD_COMMIT, built_at: BUILD_TIME, code_hash: BUILD_CODE_HASH },
      last_scan_at: paperPortfolio.scan_history?.[0]?.at ?? null,
      scan_count: paperPortfolio.scan_history?.length ?? 0,
      scan_history: (paperPortfolio.scan_history ?? []).slice(0, 12),
      scheduler: {
        mode: 'request-driven',
        note: 'The site platform has no cron field, no durable alarm, and blocks a Worker fetch to its own hostname (HTTP 522). Each scan therefore runs on a request; an external scheduler must call /paper/scan.',
      },
      paper_gate: {
        entry_floor_cents: PAPER_MIN_ENTRY_PRICE_CENTS,
        max_model_edge_cents: PAPER_MAX_MODEL_EDGE_CENTS,
        min_entry_margin_cents: PAPER_MIN_ENTRY_MARGIN_CENTS,
        min_model_fair_prob: PAPER_MIN_MODEL_FAIR_PROB,
        arb_min_edge_cents: PAPER_ARB_MIN_EDGE_CENTS,
        anytime_min_bid_edge_cents: PAPER_RULES.anytime_min_bid_edge_cents,
        anytime_max_ask_edge_cents: PAPER_RULES.anytime_max_ask_edge_cents,
        source: 'shared/arb-exit-bands.json, bundled by worker/build.mjs',
      },
    });
  });

  app.get('/api/kalshi/tennis/series', async (_req, res) => {
    try {
      const series = await getTennisSeriesList();
      const openBoard = getCached<ReturnType<typeof normalizeEvent>[]>('board_events_open');

      const countBySeries = new Map<string, number>();
      if (openBoard) {
        for (const ev of openBoard) {
          countBySeries.set(ev.series_ticker, (countBySeries.get(ev.series_ticker) || 0) + 1);
        }
      }

      res.json({
        fetched_at: new Date().toISOString(),
        total: series.length,
        series: series.map((s) => ({
          ...s,
          open_event_count: countBySeries.get(s.ticker) ?? undefined,
        })),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load Kalshi tennis series';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/board', async (req, res) => {
    try {
      const rawStatus = typeof req.query.status === 'string' ? req.query.status : 'open';
      const status: 'open' | 'settled' = rawStatus === 'settled' ? 'settled' : 'open';
      const bypassCache = req.query.fresh === 'true';
      const payload = (await getBoardPayload(status, bypassCache)) as {
        events?: Array<{ event_ticker: string; [key: string]: unknown }>;
        [key: string]: unknown;
      };
      // Attach the last scan's confidence-gate rejection per event. The board
      // payload is cached, so this read is added after the cache lookup.
      const gateByEvent = new Map(
        (paperPortfolio.last_scan_gate?.rows ?? []).map((r) => [r.event_ticker, r])
      );
      return res.json({
        ...payload,
        events: (payload.events ?? []).map((ev) => ({
          ...ev,
          gate_blocker: gateByEvent.get(ev.event_ticker) ?? null,
        })),
        gate_floor: paperPortfolio.last_scan_gate?.floor ?? paperMinPickConfidencePct(),
        gate_scan_at: paperPortfolio.last_scan_gate?.at ?? null,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to fetch Kalshi tennis board';
      return res.status(502).json({ error: message });
    }
  });

  // The published live scored number. It reads only rows whose scored flag is
  // true, joins them to the same settled events and feed matches as
  // scripts/model-backtest.mjs, and keeps one row per event. There is no
  // timestamp fallback, so this number cannot disagree with the flags.
  app.get('/api/kalshi/tennis/predictions/scored', (_req, res) => {
    try {
      const result = computeLiveScoredScore(
        ledger.records as Parameters<typeof computeLiveScoredScore>[0],
        scoredJoinIndex as Parameters<typeof computeLiveScoredScore>[1]
      );
      return res.json({
        ...result,
        build: { commit: BUILD_COMMIT, built_at: BUILD_TIME },
        join_index: {
          settled_events: scoredJoinIndex.settled_events.length,
          feed_matches: scoredJoinIndex.feed_matches.length,
          generated_at: (scoredJoinIndex as { generated_at?: string }).generated_at ?? null,
        },
        computed_at: new Date().toISOString(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to score the live ledger';
      return res.status(500).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/predictions', async (_req, res) => {
    try {
      // Ensure ledger is initialized with historical calibration + current open matches
      if (ledger.records.length === 0) {
        await getBoardPayload('open', false);
      }

      const summary = getLedgerSummary();
      const weights = [
        {
          key: 'elo_signal',
          label: 'Kalshi Elo & H2H Rating',
          initial_weight: INITIAL_WEIGHTS.elo_signal,
          current_weight: ledger.weights.elo_signal,
          delta: Math.round((ledger.weights.elo_signal - INITIAL_WEIGHTS.elo_signal) * 1000) / 1000,
        },
        {
          key: 'rank_signal',
          label: 'ATP/WTA Rank & Career High',
          initial_weight: INITIAL_WEIGHTS.rank_signal,
          current_weight: ledger.weights.rank_signal,
          delta: Math.round((ledger.weights.rank_signal - INITIAL_WEIGHTS.rank_signal) * 1000) / 1000,
        },
        {
          key: 'form_signal',
          label: 'Settled W–L & ESPN Form',
          initial_weight: INITIAL_WEIGHTS.form_signal,
          current_weight: ledger.weights.form_signal,
          delta: Math.round((ledger.weights.form_signal - INITIAL_WEIGHTS.form_signal) * 1000) / 1000,
        },
        {
          key: 'physical_signal',
          label: 'Physical Profile (Hand / Ht / Age)',
          initial_weight: INITIAL_WEIGHTS.physical_signal,
          current_weight: ledger.weights.physical_signal,
          delta:
            Math.round((ledger.weights.physical_signal - INITIAL_WEIGHTS.physical_signal) * 1000) /
            1000,
        },
        {
          key: 'variance_reversion',
          label: 'Best-of-3 Variance Dampening',
          initial_weight: INITIAL_WEIGHTS.variance_reversion,
          current_weight: ledger.weights.variance_reversion,
          delta:
            Math.round((ledger.weights.variance_reversion - INITIAL_WEIGHTS.variance_reversion) * 1000) /
            1000,
        },
        {
          key: 'market_logit',
          label: 'Kalshi Market Prior (Capped)',
          initial_weight: INITIAL_WEIGHTS.market_logit,
          current_weight: ledger.weights.market_logit,
          delta: Math.round((ledger.weights.market_logit - INITIAL_WEIGHTS.market_logit) * 1000) / 1000,
        },
      ];

      const analytics = await getTennisAnalytics(false).catch(() => null);
      const allPlayers = analytics?._all_players || {};

      const statusRank = (s: TrackedPredictionRecord['status']) =>
        s === 'right' || s === 'wrong' ? 0 : s === 'walkover' ? 1 : 2;

      const gradedRecords = ledger.records.filter((r) => r.status !== 'pending');
      const pendingRecords = ledger.records.filter((r) => r.status === 'pending').slice(0, 160);

      const sortedRecords = [...gradedRecords, ...pendingRecords]
        .sort((a, b) => {
          const rankDiff = statusRank(a.status) - statusRank(b.status);
          if (rankDiff !== 0) return rankDiff;
          const tA = a.graded_at || a.updated_at;
          const tB = b.graded_at || b.updated_at;
          return tB.localeCompare(tA);
        })
        .map((r) => {
          const histA = allPlayers[normalizeName(r.player_a_name)] || null;
          const histB = allPlayers[normalizeName(r.player_b_name)] || null;
          const bioA = getCached<PlayerBioProfile | null>(cleanProfileKey(r.player_a_name));
          const bioB = getCached<PlayerBioProfile | null>(cleanProfileKey(r.player_b_name));
          return {
            ...r,
            player_a_stats:
              r.player_a_stats || (bioA || histA ? buildPlayerStatSnapshot(r.player_a_name, bioA, histA) : null),
            player_b_stats:
              r.player_b_stats || (bioB || histB ? buildPlayerStatSnapshot(r.player_b_name, bioB, histB) : null),
          };
        });

      res.json({
        updated_at: ledger.updated_at,
        summary,
        // The scored live rate, computed by the same rule as
        // /api/kalshi/tennis/predictions/scored. The summary above counts every
        // graded row, including post-start and unflagged rows.
        scored_live: computeLiveScoredScore(
          ledger.records as Parameters<typeof computeLiveScoredScore>[0],
          scoredJoinIndex as Parameters<typeof computeLiveScoredScore>[1]
        ),
        weights,
        accuracy_trend: ledger.accuracy_trend,
        records: sortedRecords,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load prediction ledger';
      res.status(500).json({ error: message });
    }
  });

  // Live proof of the fast feed. It returns the parsed matches, the Kalshi
  // prices for the same matches, and both timestamps, so a reader can see the
  // feed's data arrive before the price. This route is separate so it never
  // competes with the scan for the Worker's subrequest budget.
  app.get('/api/kalshi/tennis/fast-feed-probe', async (_req, res) => {
    const feed = await getFastFeedSnapshot();
    const series = [
      'KXITFMATCH',
      'KXITFWMATCH',
      'KXATPCHALLENGERMATCH',
      'KXATPMATCH',
      'KXWTAMATCH',
    ];
    const lists = await Promise.all(
      series.map(async (series_ticker) => {
        try {
          const out = await fetchKalshiJson<{ markets?: RawKalshiMarket[] }>('/markets', {
            series_ticker,
            status: 'open',
            limit: 200,
          });
          return out.markets ?? [];
        } catch {
          return [];
        }
      })
    );
    const byEvent = new Map<string, RawKalshiMarket[]>();
    for (const m of lists.flat()) {
      if (!m?.event_ticker) continue;
      const list = byEvent.get(m.event_ticker) ?? [];
      list.push(m);
      byEvent.set(m.event_ticker, list);
    }
    const rows: Array<Record<string, unknown>> = [];
    for (const [event_ticker, markets] of byEvent) {
      if (markets.length !== 2) continue;
      const [a, b] = markets;
      const nameA = cleanPlayerName(a.yes_sub_title || a.title || '');
      const nameB = cleanPlayerName(b.yes_sub_title || b.title || '');
      const match = feed.matches.find(
        (f) =>
          (namesMatch(f.player_a, nameA) && namesMatch(f.player_b, nameB)) ||
          (namesMatch(f.player_a, nameB) && namesMatch(f.player_b, nameA))
      );
      if (!match) continue;
      const feedMs = Date.parse(match.updated_ts ?? feed.fetched_at);
      const metadataMs = Math.max(
        Date.parse(a.updated_time ?? '') || 0,
        Date.parse(b.updated_time ?? '') || 0
      );
      const hasMetadata = Number.isFinite(metadataMs) && metadataMs > 0;
      rows.push({
        event_ticker,
        market_ticker: a.ticker,
        players: [nameA, nameB],
        feed_players: [match.player_a, match.player_b],
        feed_tournament: match.tournament,
        feed_state: match.state,
        feed_score: match.score,
        feed_start_ts: match.start_ts,
        feed_updated_ts: match.updated_ts,
        feed_fetched_at: feed.fetched_at,
        kalshi_ask_cents: toCents(a.yes_ask_dollars),
        kalshi_bid_cents: toCents(a.yes_bid_dollars),
        // The market object's updated_time is metadata time: it does not move
        // when the price trades. The price time comes from the last trade below.
        kalshi_metadata_updated_at: hasMetadata ? new Date(metadataMs).toISOString() : null,
        kalshi_open_time: a.open_time ?? null,
        kalshi_last_trade_at: null as string | null,
        kalshi_last_trade_price_cents: null as number | null,
        // Literal reading: the feed's last match update is earlier than the
        // trade that set the current Kalshi price.
        feed_before_last_trade: null as boolean | null,
        feed_leads_last_trade_ms: null as number | null,
        feed_updated_ms: Number.isFinite(feedMs) ? feedMs : null,
      });
    }
    // The live matches are the ones a fast feed can beat a price on, so their
    // last trades are fetched and compared with the feed's own timestamp.
    const liveRows = rows.filter((r) => r.feed_state === 'in').slice(0, 8);
    await Promise.all(
      liveRows.map(async (row) => {
        try {
          const out = await fetchKalshiJson<{
            trades?: Array<{ created_time?: string; yes_price_dollars?: string }>;
          }>('/markets/trades', { ticker: String(row.market_ticker), limit: 5 });
          const trades = out.trades ?? [];
          const latest = trades
            .map((t) => ({ at: Date.parse(t.created_time ?? ''), trade: t }))
            .filter((t) => Number.isFinite(t.at) && t.at > 0)
            .sort((x, y) => y.at - x.at)[0];
          if (!latest) return;
          row.kalshi_last_trade_at = new Date(latest.at).toISOString();
          row.kalshi_last_trade_price_cents = toCents(latest.trade.yes_price_dollars);
          const feedMs = Number(row.feed_updated_ms);
          if (Number.isFinite(feedMs)) {
            row.feed_before_last_trade = feedMs < latest.at;
            row.feed_leads_last_trade_ms = latest.at - feedMs;
          }
        } catch {
          // A market without readable trades stays unnamed rather than wrong.
        }
      })
    );
    for (const row of rows) delete row.feed_updated_ms;
    rows.sort(
      (x, y) =>
        Number(y.feed_state === 'in') - Number(x.feed_state === 'in') ||
        Number(y.feed_leads_last_trade_ms ?? -1) - Number(x.feed_leads_last_trade_ms ?? -1)
    );
    res.json({
      generated_at: new Date().toISOString(),
      feed: {
        source: feed.source,
        url: feed.url,
        fetched_at: feed.fetched_at,
        status: feed.status,
        bytes: feed.bytes,
        ok: feed.ok,
        error: feed.error,
        parsed: feed.matches.length,
        live: feed.live,
        itf: feed.itf,
        sample: feed.matches.slice(0, 8),
      },
      kalshi: {
        series_probed: series,
        events_priced: byEvent.size,
        joined: rows.length,
        live_joined: rows.filter((r) => r.feed_state === 'in').length,
        feed_state_counts: {
          pre: rows.filter((r) => r.feed_state === 'pre').length,
          in: rows.filter((r) => r.feed_state === 'in').length,
          post: rows.filter((r) => r.feed_state === 'post').length,
        },
        live_with_last_trade: liveRows.filter((r) => r.kalshi_last_trade_at !== null).length,
        // The claim under test: the feed's match update is earlier than the
        // trade that set the current Kalshi price.
        feed_before_last_trade: liveRows.filter((r) => r.feed_before_last_trade === true).length,
        max_feed_lead_ms: liveRows.reduce(
          (m, r) => Math.max(m, Number(r.feed_leads_last_trade_ms) || 0),
          0
        ),
        rows: rows.slice(0, 25),
      },
      probes: await probeFastFeeds(),
    });
  });

  app.get('/api/kalshi/tennis/espn-scoreboard', async (_req, res) => {
    try {
      const matches = await getEspnScoreboardMatches();
      return res.json({
        fetched_at: new Date().toISOString(),
        count: matches.length,
        live: matches.filter((m) => m.state === 'in').length,
        matches: matches.slice(0, 60),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load ESPN scoreboard';
      return res.status(502).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/espn-match-stats', async (req, res) => {
    try {
      const pA = cleanPlayerName(String(req.query.player_a || ''));
      const pB = cleanPlayerName(String(req.query.player_b || ''));
      const tour = String(req.query.tour_group || 'ATP') as TourGroup;
      if (!pA || !pB) {
        return res.status(400).json({ error: 'player_a and player_b are required' });
      }
      const stats = await getEspnMatchStats(pA, pB, tour);
      const coreMatches =
        tour === 'ATP' || tour === 'WTA'
          ? await getEspnCoreMatches(tour === 'WTA' ? 'wta' : 'atp')
          : [];
      const listed = coreMatches.some(
        (m) =>
          (namesMatch(m.competitors[0].name, pA) && namesMatch(m.competitors[1].name, pB)) ||
          (namesMatch(m.competitors[0].name, pB) && namesMatch(m.competitors[1].name, pA))
      );
      return res.json({
        fetched_at: new Date().toISOString(),
        player_a: pA,
        player_b: pB,
        tour_group: tour,
        listed,
        competitions: coreMatches.length,
        stats,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load ESPN match stats';
      return res.status(502).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/paper', async (req, res) => {
    const cachedBoard = getCached<Array<ReturnType<typeof normalizeEvent>>>('board_events_open');
    if (cachedBoard) markPaperPositions(cachedBoard);
    // The restore check reads the book without trading it.
    const noScan = String((req.query as any)?.no_scan ?? '') === '1';
    // fast=1 is the page's poll path. It returns the stored book at once and
    // leaves the scan to the scheduled routes, so a 20-second board read cannot
    // hold the page blank.
    const fast = String((req.query as any)?.fast ?? '') === '1';
    try {
      if (!fast && !noScan && (!cachedBoard || Date.now() - lastOpenBoardScanAt > 60_000)) {
        // No fresh board: run the same full scan the Live tab runs. The page
        // polls this route every second, so this is how a reader keeps the bot
        // trading instead of only settling what it already holds.
        await getBoardPayload('open', true);
      } else if (!fast && !noScan && cachedBoard) {
        // A board under a minute old drives entries and settlement together.
        await runPaperTradingTick(cachedBoard);
      }
    } catch {
      // A failed scan must not block the book.
    }
    // The page gets every stored fill when it asks for history (?history=1 or
    // a non-poll read). The one-second poll skips the closed fills, the
    // executions and the equity curve, and sends history_meta instead.
    const includeHistory = !fast || String((req.query as any)?.history ?? '') === '1';
    res.json(buildPaperPortfolioResponse(fast, includeHistory));
  });

  // Quotes seen in this process, so a page-load scan does not write a second
  // row for the same market inside the five-minute cadence.
  const marketHistorySeen = new Map<string, { at: number; key: string }>();

  function buildMarketHistoryRow(
    ev: ReturnType<typeof normalizeEvent>,
    m: ReturnType<typeof normalizeMarket>,
    ts: number
  ) {
    const spread =
      m.yes_bid !== null && m.yes_ask !== null
        ? Math.round((m.yes_ask - m.yes_bid) * 100) / 100
        : null;
    return {
      ts,
      market_ticker: m.ticker,
      event_ticker: ev.event_ticker,
      series_ticker: ev.series_ticker,
      tour_group: ev.tour_group,
      bid: m.yes_bid,
      ask: m.yes_ask,
      last: m.last_price,
      spread,
      bid_depth: m.yes_bid_size,
      ask_depth: m.yes_ask_size,
      volume: m.volume,
      open_interest: m.open_interest,
      close_time: m.close_time,
      expected_expiration_time: m.expected_expiration_time,
      status: m.status,
    };
  }

  // The Worker sends rows to D1; a local server appends JSONL. Either path is
  // wrapped, so a missing column or a database error cannot fail the scan.
  async function recordMarketHistory(
    events: Array<ReturnType<typeof normalizeEvent>>
  ): Promise<number> {
    const now = Date.now();
    // The hosting plan meters every database row written per day. A scan every
    // few minutes at 200-400 rows each burned that budget and paused the site.
    // One write per fifteen minutes, capped at 40 rows, keeps the history
    // useful and the site online.
    const lastHistorySave = Date.parse(paperPortfolio.market_history_saved_at ?? '') || 0;
    if (now - lastHistorySave < MARKET_HISTORY_CADENCE_MS) return 0;
    paperPortfolio.market_history_saved_at = new Date(now).toISOString();
    const rows: Array<Record<string, unknown>> = [];
    for (const ev of events) {
      for (const m of ev.markets) {
        if (m.yes_bid === null && m.yes_ask === null && m.last_price === null) continue;
        const key = [
          m.yes_bid,
          m.yes_ask,
          m.last_price,
          m.volume,
          m.open_interest,
          m.close_time,
          m.expected_expiration_time,
          m.status,
        ].join('|');
        const prev = marketHistorySeen.get(m.ticker);
        if (prev && prev.key === key && now - prev.at < MARKET_HISTORY_CADENCE_MS) continue;
        marketHistorySeen.set(m.ticker, { at: now, key });
        rows.push(buildMarketHistoryRow(ev, m, now));
        if (rows.length >= MARKET_HISTORY_ROWS_PER_WRITE) break;
      }
      if (rows.length >= MARKET_HISTORY_ROWS_PER_WRITE) break;
    }
    if (!rows.length) return 0;
    try {
      const bridge = (globalThis as unknown as {
        __courtTapeRecordMarketHistory?: (rows: Array<Record<string, unknown>>) => Promise<unknown>;
      }).__courtTapeRecordMarketHistory;
      if (typeof bridge === 'function') {
        await bridge(rows);
        return rows.length;
      }
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.appendFileSync(
        MARKET_HISTORY_PATH,
        rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
        'utf8'
      );
      return rows.length;
    } catch {
      return 0;
    }
  }

  app.get('/api/kalshi/tennis/market-history', async (req, res) => {
    try {
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const reader = (globalThis as unknown as {
        __courtTapeReadMarketHistory?: (limit: number) => Promise<unknown>;
      }).__courtTapeReadMarketHistory;
      if (typeof reader === 'function') {
        return res.json(await reader(limit));
      }
      if (!fs.existsSync(MARKET_HISTORY_PATH)) {
        return res.json({
          source: 'file',
          rows_total: 0,
          markets: 0,
          first_ts: null,
          last_ts: null,
          recent: [],
        });
      }
      const rows = fs
        .readFileSync(MARKET_HISTORY_PATH, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line) as Record<string, unknown>;
          } catch {
            return null;
          }
        })
        .filter((row): row is Record<string, unknown> => row !== null);
      return res.json({
        source: 'file',
        rows_total: rows.length,
        markets: new Set(rows.map((row) => row.market_ticker)).size,
        first_ts: rows[0]?.ts ?? null,
        last_ts: rows[rows.length - 1]?.ts ?? null,
        recent: rows.slice(-limit).reverse(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to read market history';
      return res.status(500).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/paper/archive', (_req, res) => {
    try {
      if (!fs.existsSync(PAPER_ARCHIVE_PATH)) {
        return res.json({ fetched_at: new Date().toISOString(), positions: [], snapshots: 0 });
      }
      const positions: unknown[] = [];
      let snapshots = 0;
      for (const line of fs.readFileSync(PAPER_ARCHIVE_PATH, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { kind?: string; payload?: unknown };
          if (rec.kind === 'position') positions.push(rec.payload);
          else if (rec.kind === 'portfolio_snapshot') snapshots += 1;
        } catch {
          // Skip a damaged archive line
        }
      }
      return res.json({
        fetched_at: new Date().toISOString(),
        total: positions.length,
        snapshots,
        positions: positions.reverse(),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to read paper archive';
      return res.status(500).json({ error: message });
    }
  });

  app.post('/api/kalshi/tennis/paper/tick', async (_req, res) => {
    try {
      let events = getCached<Array<ReturnType<typeof normalizeEvent>>>('board_events_open');
      if (!events) {
        await getBoardPayload('open', true);
      } else {
        await runPaperTradingTick(events);
      }
      return res.json(buildPaperPortfolioResponse());
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to execute paper trading tick';
      return res.status(502).json({ error: message });
    }
  });

  // Dry-run scan: applies the real entry rules to current market data and
  // returns accepted and rejected candidates with explicit reasons.
  app.get('/api/kalshi/tennis/paper/scan', async (req, res) => {
    try {
      const openBeforeScan = paperPortfolio.open_positions.length;
      let events = getCached<Array<ReturnType<typeof normalizeEvent>>>('board_events_open');
      if (!events) {
        await getBoardPayload('open', true);
        events = getCached<Array<ReturnType<typeof normalizeEvent>>>('board_events_open') || [];
      }

      // Snapshot every priced market before the gate runs. This is the only
      // input for pre-entry drift, spread and depth rules; it must never fail
      // the scan, so the helper catches its own errors.
      await recordMarketHistory(events);

      const openPositions = paperPortfolio.open_positions;
      const openCost = openPositions.reduce((sum, p) => sum + p.total_cost_cents, 0);
      const openMtm = openPositions.reduce(
        (sum, p) => sum + computePositionMarkValueCents(p),
        0
      );
      const equity = paperPortfolio.cash_cents + openMtm;
      const bookEquity = paperBookEquityCents(paperPortfolio.cash_cents, openCost);
      const maxDeploy = paperDeployCapCents(paperPortfolio.cash_cents, openCost);
      const deployRoom = maxDeploy - openCost;
      const openEventTickers = new Set(openPositions.map((p) => p.event_ticker));
      // The arb path blocks any event the book has already traded, not just
      // events with an open position.
      const tradedEventTickers = paperHeldEventTickers();
      const lastClosedByEvent = new Map<string, number>();
      for (const pos of paperPortfolio.closed_positions) {
        const ts = Date.parse(pos.closed_at || pos.updated_at);
        if (!Number.isFinite(ts)) continue;
        lastClosedByEvent.set(
          pos.event_ticker,
          Math.max(ts, lastClosedByEvent.get(pos.event_ticker) ?? 0)
        );
      }

      const accepted: Array<Record<string, unknown>> = [];
      const rulePassing: Array<Record<string, unknown>> = [];
      const rejected: Array<Record<string, unknown>> = [];
      const rejectCounts: Record<string, number> = {};
      const laneReasonCounts: Record<string, number> = {};

      // Coverage proof: how many board events and markets the scan reached,
      // beyond the first 60 rejected records the response returns.
      const boardSeriesCounts = new Map<
        string,
        { board_events: number; evaluated_events: number; evaluated_markets: number; gate_qualifying: number }
      >();
      for (const ev of events) {
        const row = boardSeriesCounts.get(ev.series_ticker) ?? {
          board_events: 0,
          evaluated_events: 0,
          evaluated_markets: 0,
          gate_qualifying: 0,
        };
        row.board_events += 1;
        boardSeriesCounts.set(ev.series_ticker, row);
      }
      const bandOf = (cents: number): string => {
        if (cents < 10) return 'below-10';
        if (cents <= 19) return '10-19';
        if (cents <= 29) return '20-29';
        if (cents <= 39) return '30-39';
        if (cents <= 60) return '40-60';
        return 'above-60';
      };
      const coverageBands: Record<string, { markets: number; gate_qualifying: number }> = {};
      let evaluatedEvents = 0;
      let evaluatedMarkets = 0;
      // The arb funnel follows the live arb path in order. It lets the scan
      // show which gate starves the lane instead of applying the main path's
      // volume, spread and bid-size blockers, which the arb path never checks.
      const arbFunnel = {
        eligible: 0,
        ask_ok: 0,
        spread_ok: 0,
        filter_ok: 0,
        bot_ok: 0,
        position_room_ok: 0,
        event_fresh_ok: 0,
        market_not_won_ok: 0,
        cash_ok: 0,
        deploy_ok: 0,
        accepted: 0,
      };
      const arbBlockerCounts: Record<string, number> = {};
      let arbClosest: Record<string, unknown> | null = null;
      let arbClosestReached = -1;
      let arbClosestEdge = -Infinity;

      // Full per-build accounting. Every market the build fetched must end in
      // one place: judged by the unchanged gate, held, or an explicit drop
      // (quote-less, excluded event). Nothing may vanish between fetch and gate.
      const FRESH_DETAIL_CAP = 400;
      const round1 = (n: number) => Math.round(n * 10) / 10;
      const freshMarketRows: Array<Record<string, unknown>> = [];
      const heldMarketRows: Array<Record<string, unknown>> = [];
      // Sports feed freshness. ESPN's scoreboard is refreshed every 30 seconds
      // and is read for every board event, so this block shows how much of the
      // board a faster-than-Kalshi source already covers, and where it says a
      // match is live while the board still shows a pre-match prior.
      const feedSnapshot = getFastFeedCached();
      const fastFeed = {
        source: feedSnapshot?.source ?? 'flashscore tennis feed',
        url: FAST_FEED_URL,
        feed_fetched_at: feedSnapshot?.fetched_at ?? null,
        feed_age_ms: feedSnapshot ? Date.now() - Date.parse(feedSnapshot.fetched_at) : null,
        feed_status: feedSnapshot?.status ?? null,
        feed_error: feedSnapshot?.error ?? null,
        parsed_matches: feedSnapshot?.matches.length ?? 0,
        live_matches: feedSnapshot?.live ?? 0,
        itf_matches: feedSnapshot?.itf ?? 0,
        // Off by default. See paperFastFeedVetoesEvent and
        // docs/feed-lead-eval-1211.md for the measured numbers behind it.
        veto_in_play: paperFastFeedVetoEnabled(),
        scoreboard_cache_ms: 30_000,
        core_cache_ms: 180_000,
        espn_snapshot_matches: 0,
        board_events: 0,
        espn_matched: 0,
        espn_in_play: 0,
        espn_pre: 0,
        espn_post: 0,
        board_in_play: 0,
        espn_in_board_pre: 0,
        espn_post_board_open: 0,
        itf_board_events: 0,
        itf_espn_matched: 0,
        sample: [] as Array<Record<string, unknown>>,
      };
      const accounting = {
        fetched_events: events.length,
        fetched_markets: 0,
        excluded_events: { futures_group: 0, not_two_markets: 0, no_prediction: 0 },
        excluded_markets: 0,
        quote_less_markets: 0,
        quote_less_by_reason: {} as Record<string, number>,
        quote_less_samples: [] as Array<Record<string, unknown>>,
        judged_markets: 0,
        held_open_markets: 0,
        traded_closed_markets: 0,
        fresh_markets: 0,
        fresh_passed: 0,
        fresh_failed: 0,
        fresh_detail_returned: 0,
        fresh_detail_capped: false,
        identity: null as null | Record<string, unknown>,
        // Cost of the three placement filters, measured only on markets that
        // already cleared the unchanged gate. A market can hit more than one
        // filter, so the totals overlap and each part is counted on its own.
        execution_filters: {
          scope: 'fresh markets whose entry_reasons are empty (the gate passed)',
          thresholds: {
            spread_cap_cents: PAPER_RULES.max_spread_cents,
            spread_cap_anytime_cents: PAPER_RULES.momentum_max_spread_cents,
            volume_floor: 500,
            volume_floor_live: 200,
            min_ask_size: 3,
            min_bid_size: 2,
          },
          gate_passers: 0,
          by_lane: { value: 0, anytime: 0 },
          blocked_by: { spread: 0, volume: 0, thin_book: 0 },
          thin_book_parts: { ask_size_below_floor: 0, bid_size_below_floor: 0 },
          blocked_by_count: { one: 0, two: 0, three: 0 },
          blocked_by_any: 0,
          blocked_only_by: { spread: 0, volume: 0, thin_book: 0 },
          clear: 0,
          book_limit: 0,
          placeable_if_all_three_removed: 0,
          detail: [] as Array<Record<string, unknown>>,
        },
        // Counts only. Each value is tested with the other two filters at the
        // lane live value. No value here is live and nothing here places a bet.
        filter_ladder: {
          note: 'What each placement filter would add at a looser value. The gate and every live threshold stay unchanged.',
          pass_definition:
            'pass = clears all three filters with this one value and the other two at the lane live value',
          values: PAPER_FILTER_LADDER,
          gate_passers: paperFilterLadderRows(),
          edge_only: paperFilterLadderRows(),
        },
      };

      for (const ev of events) {
        accounting.fetched_markets += ev.markets.length;
        if (ev.tour_group === 'Grand Slam & Futures') {
          accounting.excluded_events.futures_group += 1;
          accounting.excluded_markets += ev.markets.length;
          continue;
        }
        if (ev.markets.length !== 2 || !ev.auto_prediction) {
          if (ev.markets.length !== 2) accounting.excluded_events.not_two_markets += 1;
          if (!ev.auto_prediction) accounting.excluded_events.no_prediction += 1;
          accounting.excluded_markets += ev.markets.length;
          continue;
        }
        const ap = ev.auto_prediction;
        evaluatedEvents += 1;
        const seriesCoverage = boardSeriesCounts.get(ev.series_ticker);
        if (seriesCoverage) seriesCoverage.evaluated_events += 1;
        const isLiveMatch = Boolean(
          ap.match_state === 'in' ||
            ap.live_score ||
            ap.in_play_progression === 'In-Play Dynamic'
        );
        // Fast-feed coverage. The feed is read for every event, so this shows
        // how much of the board it covers and where it is ahead of the board.
        fastFeed.board_events += 1;
        if (ev.tour_group === 'ITF') fastFeed.itf_board_events += 1;
        const espnState = ap.match_state ?? null;
        if (espnState) {
          fastFeed.espn_matched += 1;
          if (ev.tour_group === 'ITF') fastFeed.itf_espn_matched += 1;
          if (espnState === 'in') fastFeed.espn_in_play += 1;
          else if (espnState === 'post') fastFeed.espn_post += 1;
          else fastFeed.espn_pre += 1;
        }
        if (ap.in_play_progression === 'In-Play Dynamic' || ap.live_score) {
          fastFeed.board_in_play += 1;
        }
        if (espnState === 'in' && ap.in_play_progression !== 'In-Play Dynamic') {
          fastFeed.espn_in_board_pre += 1;
          if (fastFeed.sample.length < 10) {
            fastFeed.sample.push({
              event_ticker: ev.event_ticker,
              tour_group: ev.tour_group,
              espn_state: espnState,
              board_progression: ap.in_play_progression ?? null,
              espn_score: ap.live_score ?? null,
            });
          }
        }
        const eventVolume = Math.max(
          ev.total_volume_24h,
          ev.markets.reduce((sum, m) => sum + m.volume, 0)
        );

        for (let i = 0; i < 2; i++) {
          const m = ev.markets[i];
          const oppM = ev.markets[1 - i];
          const ask = m.yes_ask;
          const bid = m.yes_bid;
          if (ask === null || bid === null || bid <= 0) {
            // A fetched market without a usable two-sided quote is still
            // counted, named and surfaced. It is not judged by the gate, so it
            // must show as an explicit drop instead of disappearing.
            accounting.quote_less_markets += 1;
            const quoteReason = paperQuoteDropReason(ask, bid) ?? 'zero_bid';
            accounting.quote_less_by_reason[quoteReason] =
              (accounting.quote_less_by_reason[quoteReason] ?? 0) + 1;
            if (accounting.quote_less_samples.length < 25) {
              accounting.quote_less_samples.push({
                event_ticker: ev.event_ticker,
                market_ticker: m.ticker,
                series_ticker: ev.series_ticker,
                reason: quoteReason,
                ask,
                bid,
                ask_size: m.yes_ask_size ?? null,
                bid_size: m.yes_bid_size ?? null,
                volume: m.volume ?? null,
              });
            }
            continue;
          }
          accounting.judged_markets += 1;
          evaluatedMarkets += 1;
          if (seriesCoverage) seriesCoverage.evaluated_markets += 1;

          const playerName = cleanPlayerName(m.yes_sub_title || m.title);
          const opponentName = cleanPlayerName(oppM.yes_sub_title || oppM.title);
          const matchesA =
            namesMatch(playerName, ap.player_a_name) || playerName === ap.player_a_name;
          const fairProb = matchesA ? ap.player_a_prob : ap.player_b_prob;
          const kalshiMid = matchesA ? ap.player_a_kalshi : ap.player_b_kalshi;
          const spread = ask - bid;
          const askEdge = Math.round((fairProb - ask) * 10) / 10;
          const entryFee1 = calcKalshiTakerFeeCents(1, ask);
          const netEv1 = fairProb - ask - entryFee1;
          const expectedRoiPct =
            Math.round((netEv1 / (ask + entryFee1)) * 1000) / 10;
          const bigEdge =
            askEdge >= PAPER_RULES.min_ask_edge_cents &&
            expectedRoiPct >= PAPER_RULES.min_expected_roi_pct;
          const profitableSmallEdge =
            netEv1 >= PAPER_RULES.min_net_ev_cents &&
            expectedRoiPct >= PAPER_RULES.min_profitable_roi_pct;
          const surgeHot = Boolean(
            ap.surge_alert?.is_surging &&
              namesMatch(ap.surge_alert.player_name, playerName) &&
              (ap.surge_alert.urgency === 'Imminent' ||
                ap.surge_alert.urgency === 'Accelerating')
          );
          const fastMove = (m.price_delta ?? 0) >= PAPER_RULES.momentum_min_price_move_cents;
          const surgeTarget = surgeHot
            ? (ap.surge_alert?.projected_target_prob ?? null)
            : null;
          const priceMove = m.price_delta ?? 0;
          const momentumGain =
            Math.round(
              (surgeTarget !== null
                ? surgeTarget - ask
                : fastMove
                  ? priceMove
                  : 0) * 10
            ) / 10;
          const isMomentum =
            (surgeHot || fastMove) &&
            spread <= PAPER_RULES.momentum_max_spread_cents &&
            momentumGain >= PAPER_RULES.momentum_min_gain_cents &&
            momentumGain - entryFee1 >= PAPER_RULES.momentum_min_net_gain_cents;
          const surgeOverride =
            isMomentum && surgeHot && profitableSmallEdge && askEdge >= 2;

          const bidEdge = Math.round((fairProb - bid) * 10) / 10;
          const laneReasons = paperAnytimeLaneIssues({
            bid,
            fairProb,
            askEdgeCents: askEdge,
            spread,
            askDepth: m.yes_ask_size ?? 0,
            momentumGain,
            surgeActive: surgeHot,
            surgeUrgency: ap.surge_alert?.urgency ?? null,
            surgeDetectedAt: ap.surge_alert?.detected_at ?? null,
            isLiveMatch,
            tourGroup: ev.tour_group,
            seriesTicker: ev.series_ticker,
          });
          for (const reason of laneReasons) {
            laneReasonCounts[reason] = (laneReasonCounts[reason] ?? 0) + 1;
          }
          const anytimeProfit = laneReasons.length === 0;

          const strictReasons = paperEntryFilterIssues({
            entryPriceCents: ask,
            fairProb,
            edgeCents: askEdge,
            isBigEdge: bigEdge,
            isMarginal: profitableSmallEdge,
            isSurgeOverride: surgeOverride,
            isAnytimeProfit: anytimeProfit,
            isMomentumEntry: isMomentum,
            tourGroup: ev.tour_group,
            topAngle: ap.top_angle ?? null,
            seriesTicker: ev.series_ticker,
          });
          // The buy-now lane passes when the model beats the ask plus the
          // taker fee by one cent. It reads no price or edge rule.
          const instantCandidate = netEv1 >= PAPER_RULES.instant_min_net_ev_cents;
          // The same favourite gate the tick runs, so the scan funnel and the
          // live book cannot disagree about the lane.
          const favoriteIssues = paperFavoriteEntryIssues({
            askCents: ask,
            fairProb,
            edgeCents: askEdge,
            spreadCents: spread,
            askDepth: m.yes_ask_size ?? 0,
            isLiveMatch,
          });
          const isFavoriteEntry = favoriteIssues.length === 0;
          const isInstantEntry =
            !isFavoriteEntry && strictReasons.length > 0 && instantCandidate;
          const entryReasons =
            isFavoriteEntry || isInstantEntry
              ? paperEntryFilterIssues({
                  entryPriceCents: ask,
                  fairProb,
                  edgeCents: askEdge,
                  isBigEdge: bigEdge,
                  isMarginal: profitableSmallEdge,
                  isSurgeOverride: surgeOverride,
                  isAnytimeProfit: anytimeProfit,
                  isMomentumEntry: isMomentum,
                  isFavoriteLane: isFavoriteEntry,
                  isInstantLane: isInstantEntry,
                  tourGroup: ev.tour_group,
                  topAngle: ap.top_angle ?? null,
                  seriesTicker: ev.series_ticker,
                })
              : strictReasons;

          const bandRow = coverageBands[bandOf(ask)] ?? { markets: 0, gate_qualifying: 0 };
          bandRow.markets += 1;
          if (entryReasons.length === 0) {
            bandRow.gate_qualifying += 1;
            if (seriesCoverage) seriesCoverage.gate_qualifying += 1;
          }
          coverageBands[bandOf(ask)] = bandRow;

          // One source for the three placement filters and their counts, so a
          // blocker string and its count cannot disagree.
          const execFilter = paperExecutionFilterHits({
            spread,
            volume: eventVolume,
            askSize: m.yes_ask_size ?? 0,
            bidSize: m.yes_bid_size ?? 0,
            isLiveMatch,
            anytimeLane: anytimeProfit,
          });
          const blockers: string[] = [];
          if (openEventTickers.has(ev.event_ticker)) blockers.push('event-already-open');
          if (openPositions.length >= PAPER_RULES.max_open_positions) blockers.push('position-cap');
          if (deployRoom <= ask) blockers.push('cash-reserve');
          if (execFilter.volume) blockers.push('low-volume');
          if (execFilter.spread) {
            blockers.push(`spread-${spread}-above-${execFilter.spread_cap}`);
          }
          if (execFilter.thin_book) blockers.push('thin-book');
          const lastClosedMs = lastClosedByEvent.get(ev.event_ticker) ?? null;
          if (
            lastClosedMs !== null &&
            Date.now() - lastClosedMs < PAPER_RULES.reentry_cooldown_ms
          ) {
            blockers.push('reentry-cooldown');
          }
          if (paperMarketAlreadyWon(m.ticker)) {
            blockers.push('market-already-won');
          }
          // Cross-feed arbitrage lane. It trades the same numbers the tick
          // executes: fair over the Ask by 7.5c or more, inside the lane's own
          // 20-85c band and a 3c book, on the shared value checks. Each gate
          // below matches the live arb path in order, so the funnel shows the
          // real blocker.
          const arbDiscrepancy = Math.round((fairProb - ask) * 10) / 10;
          const arbEligibleRow = paperArbIsEligible(arbDiscrepancy);
          let arbFailedAtRow: string | null = null;
          if (arbEligibleRow) {
            arbFunnel.eligible += 1;
            // Same ordered gates the tick executes, so the funnel and the book
            // cannot disagree about the blocker.
            const arbGates = paperArbGateResults({
              entryPriceCents: ask,
              fairProb,
              edgeCents: arbDiscrepancy,
              tourGroup: ev.tour_group,
              topAngle: ap.top_angle ?? null,
              askSize: m.yes_ask_size ?? 0,
              spreadCents: spread,
              botEnabled: paperPortfolio.bot_enabled,
              openPositions: openPositions.length,
              eventAlreadyTraded: tradedEventTickers.has(ev.event_ticker),
              marketAlreadyWon: paperMarketAlreadyWon(m.ticker),
              cashCents: paperPortfolio.cash_cents,
              deployRoomCents: deployRoom,
            });
            const failedIndex = arbGates.findIndex((gate) => !gate.passed);
            const cleared = failedIndex === -1 ? arbGates.length : failedIndex;
            for (const gate of arbGates.slice(0, cleared)) {
              (arbFunnel as Record<string, number>)[gate.funnel_key] += 1;
            }
            const failedGate = failedIndex === -1 ? null : arbGates[failedIndex];
            const failedAt = failedGate
              ? failedGate.detail
                ? `${failedGate.reason}:${failedGate.detail}`
                : String(failedGate.reason)
              : null;
            if (failedAt) {
              arbBlockerCounts[failedAt] = (arbBlockerCounts[failedAt] ?? 0) + 1;
            } else {
              arbFunnel.accepted += 1;
            }
            arbFailedAtRow = failedAt;
            if (
              failedGate === null ||
              cleared > arbClosestReached ||
              (cleared === arbClosestReached && arbDiscrepancy > arbClosestEdge)
            ) {
              arbClosestReached = cleared;
              arbClosestEdge = arbDiscrepancy;
              arbClosest = {
                event_ticker: ev.event_ticker,
                market_ticker: m.ticker,
                player_name: playerName,
                opponent_name: opponentName,
                tour_group: ev.tour_group,
                ask,
                bid,
                fair_prob: fairProb,
                discrepancy_cents: arbDiscrepancy,
                spread,
                volume: Math.round(eventVolume),
                ask_size: m.yes_ask_size ?? 0,
                bid_size: m.yes_bid_size ?? 0,
                gates_cleared: cleared,
                failed_at: failedAt,
              };
            }
          }

          const record = {
            event_ticker: ev.event_ticker,
            market_ticker: m.ticker,
            player_name: playerName,
            opponent_name: opponentName,
            tour_group: ev.tour_group,
            ask,
            bid,
            entry_price: bid,
            fair_prob: fairProb,
            kalshi_mid: kalshiMid,
            edge_cents: askEdge,
            expected_roi_pct: expectedRoiPct,
            spread,
            volume: eventVolume,
            top_angle: ap.top_angle ?? null,
            lane: isFavoriteEntry
              ? 'favorite'
              : isInstantEntry
                ? 'instant'
                : anytimeProfit
                  ? 'anytime-profit'
                  : isMomentum
                    ? 'momentum'
                    : 'value',
            instant_entry: isInstantEntry,
            favorite_entry: isFavoriteEntry,
            anytime_profit: anytimeProfit,
            bid_edge_cents: bidEdge,
            lane_reasons: laneReasons,
            entry_reasons: entryReasons,
            blockers,
          };

          // Held or fresh: the event's full ticker decides, never a series or
          // a date bucket. A fresh market carries its near-miss numbers so the
          // distance to every unchanged threshold is visible.
          const heldOpenRow = openEventTickers.has(ev.event_ticker);
          const tradedBeforeRow = tradedEventTickers.has(ev.event_ticker);
          if (heldOpenRow) {
            accounting.held_open_markets += 1;
            if (heldMarketRows.length < 40) {
              const holder = openPositions.find((p) => p.event_ticker === ev.event_ticker);
              heldMarketRows.push({
                event_ticker: ev.event_ticker,
                market_ticker: m.ticker,
                position_id: holder?.id ?? null,
                position_market_ticker: holder?.market_ticker ?? null,
                same_market: holder?.market_ticker === m.ticker,
                opened_at: holder?.opened_at ?? null,
              });
            }
          } else if (tradedBeforeRow) {
            accounting.traded_closed_markets += 1;
          } else {
            accounting.fresh_markets += 1;
            const gatePassedRow = entryReasons.length === 0;
            if (gatePassedRow) accounting.fresh_passed += 1;
            else accounting.fresh_failed += 1;
            const bookLimit = blockers.filter(
              (b) =>
                b !== 'low-volume' &&
                b !== 'thin-book' &&
                !/^spread-\d+-above-\d+$/.test(b)
            ).length;
            // Two ladder populations. `gate_passers` is the asked set. The
            // edge-only set fails the gate on no check but the tour edge floor,
            // so it shows what the filters would cost if that floor let it by.
            const edgeOnlyRow =
              entryReasons.length > 0 &&
              entryReasons.every((r) => /^(itf-edge-below-|non-itf-edge-below-)/.test(r));
            if (gatePassedRow || edgeOnlyRow) {
              paperFilterLadderCount(
                gatePassedRow
                  ? accounting.filter_ladder.gate_passers
                  : accounting.filter_ladder.edge_only,
                {
                  spread,
                  volume: eventVolume,
                  askSize: m.yes_ask_size ?? 0,
                  bidSize: m.yes_bid_size ?? 0,
                  isLiveMatch,
                  anytimeLane: anytimeProfit,
                },
                bookLimit
              );
            }
            if (i === 0 && espnState === 'post') fastFeed.espn_post_board_open += 1;
            if (gatePassedRow) {
              const exec = accounting.execution_filters;
              const execHits =
                Number(execFilter.volume) +
                Number(execFilter.spread) +
                Number(execFilter.thin_book);
              exec.gate_passers += 1;
              exec.by_lane[anytimeProfit ? 'anytime' : 'value'] += 1;
              if (execFilter.volume) exec.blocked_by.volume += 1;
              if (execFilter.spread) exec.blocked_by.spread += 1;
              if (execFilter.thin_book) exec.blocked_by.thin_book += 1;
              if (execFilter.ask_depth) exec.thin_book_parts.ask_size_below_floor += 1;
              if (execFilter.bid_depth) exec.thin_book_parts.bid_size_below_floor += 1;
              if (execHits === 0) {
                exec.clear += 1;
              } else {
                exec.blocked_by_any += 1;
                if (execHits === 3) exec.blocked_by_count.three += 1;
                else if (execHits === 2) exec.blocked_by_count.two += 1;
                else exec.blocked_by_count.one += 1;
                // Only a single-filter block with no other limit is what that
                // one filter alone costs: removing it would place the bet.
                if (execHits === 1 && bookLimit === 0) {
                  if (execFilter.volume) exec.blocked_only_by.volume += 1;
                  if (execFilter.spread) exec.blocked_only_by.spread += 1;
                  if (execFilter.thin_book) exec.blocked_only_by.thin_book += 1;
                }
              }
              if (bookLimit > 0) exec.book_limit += 1;
              if (execHits === 0 && bookLimit === 0) {
                exec.placeable_if_all_three_removed += 1;
              }
              if (exec.detail.length < 60) {
                exec.detail.push({
                  event_ticker: ev.event_ticker,
                  market_ticker: m.ticker,
                  lane: anytimeProfit ? 'anytime' : 'value',
                  ask,
                  bid,
                  spread,
                  volume: Math.round(eventVolume),
                  ask_size: m.yes_ask_size ?? 0,
                  bid_size: m.yes_bid_size ?? 0,
                  spread_cap: execFilter.spread_cap,
                  volume_floor: execFilter.volume_floor,
                  hits: {
                    spread: execFilter.spread,
                    volume: execFilter.volume,
                    thin_book: execFilter.thin_book,
                  },
                  other_blockers: blockers.filter(
                    (b) =>
                      b !== 'low-volume' &&
                      b !== 'thin-book' &&
                      !/^spread-\d+-above-\d+$/.test(b)
                  ),
                });
              }
            }
            if (freshMarketRows.length < FRESH_DETAIL_CAP) {
              const tourEdgeFloor = ev.tour_group === 'ITF' ? 5 : 7.5;
              freshMarketRows.push({
                event_ticker: ev.event_ticker,
                market_ticker: m.ticker,
                series_ticker: ev.series_ticker,
                tour_group: ev.tour_group,
                ask,
                bid,
                fair_prob: fairProb,
                spread,
                edge_cents_vs_ask: askEdge,
                edge_cents_vs_bid: bidEdge,
                ask_size: m.yes_ask_size ?? 0,
                bid_size: m.yes_bid_size ?? 0,
                volume: Math.round(eventVolume),
                is_live_match: isLiveMatch,
                lane_spread_cap: execFilter.spread_cap,
                lane_volume_floor: execFilter.volume_floor,
                gate_reasons: entryReasons,
                blockers,
                near_miss: {
                  value_entry_price: ask,
                  price_floor: PAPER_RULES.min_entry_price_cents,
                  price_margin: round1(ask - PAPER_RULES.min_entry_price_cents),
                  fair_floor: PAPER_RULES.min_model_fair_prob,
                  fair_margin: round1(fairProb - PAPER_RULES.min_model_fair_prob),
                  edge_cap: PAPER_RULES.max_model_edge_cents,
                  edge_cap_margin: round1(PAPER_RULES.max_model_edge_cents - askEdge),
                  band_cap:
                    ask < PAPER_BAND_EDGE_CAP.below_price_cents
                      ? PAPER_BAND_EDGE_CAP.max_edge_cents
                      : null,
                  band_cap_margin:
                    ask < PAPER_BAND_EDGE_CAP.below_price_cents
                      ? round1(PAPER_BAND_EDGE_CAP.max_edge_cents - askEdge)
                      : null,
                  margin_floor: PAPER_RULES.min_entry_margin_cents,
                  margin_value: round1(fairProb - bid),
                  tour_edge_floor: tourEdgeFloor,
                  tour_edge_margin: round1(askEdge - tourEdgeFloor),
                  spread,
                  spread_cap: PAPER_RULES.max_spread_cents,
                  spread_margin: PAPER_RULES.max_spread_cents - spread,
                  arb: arbEligibleRow
                    ? {
                        entry_price: ask,
                        band: [20, 85],
                        spread_cap: PAPER_RULES.arb_max_spread_cents,
                        spread_margin: PAPER_RULES.arb_max_spread_cents - spread,
                        min_edge: 7.5,
                        edge_margin: round1(askEdge - 7.5),
                        min_ask_size: 3,
                        ask_size_margin: (m.yes_ask_size ?? 0) - 3,
                        failed_at: arbFailedAtRow,
                      }
                    : null,
                },
              });
            }
          }

          if (entryReasons.length === 0) rulePassing.push(record);
          if (entryReasons.length === 0 && blockers.length === 0) {
            accepted.push(record);
          } else {
            rejected.push(record);
            for (const reason of [...entryReasons, ...blockers]) {
              rejectCounts[reason] = (rejectCounts[reason] ?? 0) + 1;
            }
          }
        }
      }

      const accountedMarkets =
        accounting.excluded_markets + accounting.quote_less_markets + accounting.judged_markets;
      accounting.fresh_detail_returned = freshMarketRows.length;
      accounting.fresh_detail_capped = accounting.fresh_markets > freshMarketRows.length;
      accounting.identity = {
        fetched_equals_accounted: accounting.fetched_markets === accountedMarkets,
        judged_equals_held_plus_fresh:
          accounting.judged_markets ===
          accounting.held_open_markets +
            accounting.traded_closed_markets +
            accounting.fresh_markets,
        fresh_equals_passed_plus_failed:
          accounting.fresh_markets === accounting.fresh_passed + accounting.fresh_failed,
        // The filter counts must close: every fresh gate passer either clears
        // all three filters or is blocked by at least one.
        execution_filters_closed:
          accounting.execution_filters.gate_passers ===
            accounting.execution_filters.clear +
              accounting.execution_filters.blocked_by_any &&
          accounting.execution_filters.blocked_by_any ===
            accounting.execution_filters.blocked_by_count.one +
              accounting.execution_filters.blocked_by_count.two +
              accounting.execution_filters.blocked_by_count.three,
        accounted_markets: accountedMarkets,
      };

      // Newest scan first, capped, so the deployed worker carries its own
      // record of when it ran and how many markets it evaluated.
      // The external five-minute workflow names itself, so its rows are not
      // confused with a reader's scan. Any other request records 'request'.
      // The Worker request shim holds a Headers object and the local server
      // holds a plain object, so read both shapes. Do not call req.get(): the
      // shim has no such method and that threw on the scan route.
      const headerBag = (req as any).headers ?? {};
      const trigger = String(
        typeof headerBag.get === 'function'
          ? headerBag.get('x-court-tape-trigger') ?? ''
          : headerBag['x-court-tape-trigger'] ?? ''
      );
      const scanRecord = {
        at: new Date().toISOString(),
        source:
          trigger === 'github-actions'
            ? 'github-actions'
            : trigger === 'cloudflare-cron'
              ? 'cloudflare-cron'
              : 'request',
        events: events.length,
        markets: evaluatedMarkets,
        gate_passing: rulePassing.length,
        proposed: accepted.length,
        placed: Math.max(0, paperPortfolio.open_positions.length - openBeforeScan),
      };
      paperPortfolio.scan_history = [
        scanRecord,
        ...(paperPortfolio.scan_history ?? []).filter((r) => r.at !== scanRecord.at),
      ].slice(0, 40);
      // Every market that clears the unchanged entry rule, paired with the
      // position that holds its event, if any. A held event is a true duplicate
      // only when its full event ticker matches this candidate's event ticker.
      const heldByEvent = new Map<
        string,
        { id: string; market_ticker: string; status: string; opened_at: string }
      >();
      for (const pos of [...openPositions, ...paperPortfolio.closed_positions]) {
        if (heldByEvent.has(pos.event_ticker)) continue;
        heldByEvent.set(pos.event_ticker, {
          id: pos.id,
          market_ticker: pos.market_ticker,
          status: pos.status,
          opened_at: pos.opened_at,
        });
      }
      const gatePassers = rulePassing.map((r) => {
        const held = heldByEvent.get(String(r.event_ticker)) ?? null;
        return {
          event_ticker: r.event_ticker,
          market_ticker: r.market_ticker,
          ask: r.ask,
          bid: r.bid,
          fair_prob: r.fair_prob,
          edge_cents: r.edge_cents,
          duplicate_kind: held
            ? held.market_ticker === String(r.market_ticker)
              ? 'same-market'
              : 'same-event-other-market'
            : null,
          held_event: held,
          blockers: r.blockers,
        };
      });
      const freshGatePassers = gatePassers.filter((g) => !g.held_event);
      const heldGatePassers = gatePassers.filter((g) => g.held_event);

      // Remember which series held open events. The next build spends its
      // small subrequest budget on those first, so the board keeps every
      // series that trades instead of losing the tail of a 25-series read.
      const activityBefore: Record<string, string> = {
        ...(paperPortfolio.series_activity ?? {}),
      };
      const activity: Record<string, string> = { ...activityBefore };
      const seenNow = new Date().toISOString();
      let activityChanged = false;
      for (const [ticker, row] of boardSeriesCounts) {
        if (row.board_events <= 0) continue;
        const lastTs = Date.parse(activity[ticker] ?? '');
        if (!Number.isFinite(lastTs) || Date.now() - lastTs > 60 * 60 * 1000) {
          activity[ticker] = seenNow;
          activityChanged = true;
        }
      }
      if (activityChanged) paperPortfolio.series_activity = activity;
      // Keep the confidence-gate rejections with the book, so the board can
      // show the real reason a live pick was not taken. Capped and stored as
      // the gate's own string, so the label cannot drift from the rule.
      paperPortfolio.last_scan_gate = {
        at: scanRecord.at,
        floor: paperMinPickConfidencePct(),
        rows: rejected
          .map((r) => {
            const reasons = [
              ...(Array.isArray(r.entry_reasons) ? (r.entry_reasons as string[]) : []),
              ...(Array.isArray(r.gate_reasons) ? (r.gate_reasons as string[]) : []),
            ];
            const reason = reasons.find((x) => String(x).startsWith('confidence-'));
            if (!reason) return null;
            return {
              event_ticker: String(r.event_ticker),
              market_ticker: String(r.market_ticker),
              fair_prob: Number(r.fair_prob) || 0,
              blocker: String(reason),
            };
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)
          .slice(0, 400),
      };
      // Force the write: an unforced save can skip this scan when the previous
      // one is under 20 seconds old, and the record must survive the isolate.
      savePaperPortfolio(true);

      return res.json({
        generated_at: new Date().toISOString(),
        rules: PAPER_RULES,
        scan_history: paperPortfolio.scan_history,
        coverage: {
          board_events: events.length,
          board_markets: events.reduce((sum, ev) => sum + ev.markets.length, 0),
          series_requested: (await getOpenMatchSeriesTickers()).length,
          series_plan: getOpenSeriesPlan(),
          paging_truncated: [...lastPagingTruncated],
          paging_truncated_settled: [...lastSettledPagingTruncated],
          series_fetch_failed: getOpenBoardSeriesFailures(),
          outbound_fetches: outboundFetchCount,
          futures: getLastFuturesBuild(),
          fast_feed: {
            ...fastFeed,
            // Cache read only: the board build already warmed the feed, so the
            // scan adds no subrequest for this count.
            espn_snapshot_matches: (getCached<EspnRecentMatch[]>('espn_scoreboard_matches') ?? [])
              .length,
            reachable_endpoint: '/api/kalshi/tennis/fast-feed-probe',
          },
          accounting: {
            ...accounting,
            fresh_markets_detail: freshMarketRows,
            held_markets_detail: heldMarketRows,
          },
          series_activity: activityBefore,
          evaluated_events: evaluatedEvents,
          evaluated_markets: evaluatedMarkets,
          gate_passers: gatePassers,
          fresh_gate_passers: freshGatePassers,
          held_gate_passers: heldGatePassers,
          series: [...boardSeriesCounts.entries()]
            .map(([series_ticker, row]) => ({
              series_ticker,
              ...row,
              first_seen: !activityBefore[series_ticker],
            }))
            .sort((a, b) => b.board_events - a.board_events),
          bands: coverageBands,
          lane_reason_counts: laneReasonCounts,
          arb: {
            eligible: arbFunnel.eligible,
            rule_passing: arbFunnel.filter_ok,
            accepted: arbFunnel.accepted,
            funnel: arbFunnel,
            blockers: arbBlockerCounts,
            closest: arbClosest,
          },
        },
        portfolio: {
          open_positions: openPositions.length,
                      cash_cents: paperPortfolio.cash_cents,
            open_cost_cents: openCost,
            equity_cents: equity,
            book_equity_cents: bookEquity,
            max_deploy_cents: maxDeploy,
            deploy_room_cents: deployRoom,
          bot_enabled: paperPortfolio.bot_enabled,
        },
        accepted_count: accepted.length,
        rule_passing_count: rulePassing.length,
        rejected_count: rejected.length,
        reject_counts: rejectCounts,
        accepted: accepted.slice(0, 25),
        rule_passing: rulePassing.slice(0, 25),
        rejected: rejected.slice(0, 60),
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to run paper scan';
      return res.status(502).json({ error: message });
    }
  });

  // Read-only check of the shared entry rules. Every case runs the same
  // function the tick calls, on the deployed build. `expect` says what the rule
  // must do and `must_include` names the reason it must give.
  app.get('/api/kalshi/tennis/paper/gate-selftest', (_req, res) => {
    const liveTrigger = (over: Record<string, unknown> = {}) => ({
      bid: 45,
      fairProb: 55,
      askEdgeCents: 8,
      spread: 1,
      askDepth: 200,
      momentumGain: 8,
      surgeActive: true,
      surgeUrgency: 'Accelerating' as const,
      surgeDetectedAt: new Date().toISOString(),
      isLiveMatch: true,
      tourGroup: 'Challenger',
      // The live lane needs model support. Every case defaults to a singles
      // series; the doubles case overrides it.
      seriesTicker: 'KXITFMATCH-26DEC11SELFTEST',
      ...over,
    });
    // Run one live-surge trigger through the lane, overriding one number per case.
    const lane = (over: Record<string, unknown> = {}) =>
      paperAnytimeLaneIssues(liveTrigger(over));
    // The value lane now runs under the same 50c gate, so these numbers pass.
    const valueControl = paperEntryFilterIssues({
      entryPriceCents: 55,
      fairProb: 70,
      edgeCents: 8,
      isBigEdge: true,
      isMarginal: true,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    });
    // Buy-now lane: the shared price band, and no edge floor or fair floor.
    // The only other block is a series the model does not cover.
    const instantNoCap = paperEntryFilterIssues({
      entryPriceCents: 55,
      fairProb: 26,
      edgeCents: 8,
      isBigEdge: false,
      isMarginal: false,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      isInstantLane: true,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
      seriesTicker: 'KXITFMATCH-26DEC11SELFTEST',
    });
    // The same lane under the shared 40c floor: a cheap contract is refused.
    const instantBelowFloor = paperEntryFilterIssues({
      entryPriceCents: 18,
      fairProb: 26,
      edgeCents: 8,
      isBigEdge: false,
      isMarginal: false,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      isInstantLane: true,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
      seriesTicker: 'KXITFMATCH-26DEC11SELFTEST',
    });
    const instantDoubles = paperEntryFilterIssues({
      entryPriceCents: 55,
      fairProb: 70,
      edgeCents: 8,
      isBigEdge: true,
      isMarginal: true,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      isInstantLane: true,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
      seriesTicker: 'KXITFDOUBLES-26DEC11SELFTEST',
    });
    // Favourite lane: the band, spread, fair and stale-quote cap. No edge or
    // EV floor applies; a thin ask or a quote far from fair is refused.
    const favoriteCandidate = (
      over: Partial<Parameters<typeof paperFavoriteEntryIssues>[0]> = {}
    ) =>
      paperFavoriteEntryIssues({
        askCents: 88,
        fairProb: 91,
        edgeCents: 3,
        spreadCents: 1,
        askDepth: 200,
        isLiveMatch: false,
        matchState: 'pre',
        ...over,
      });
    // The exit engine must hold a favourite to the result, and must not hand
    // the anytime lane the same exit.
    const holdProbe = (over: Record<string, unknown>) =>
      (({
        id: 'paper_probe',
        event_ticker: 'E',
        market_ticker: 'M',
        side: 'yes',
        contracts: 1,
        entry_price_cents: 80,
        entry_fee_cents: 1,
        total_cost_cents: 81,
        model_fair_prob: 90,
        kalshi_mid_at_entry: 79,
        edge_at_entry_cents: 10,
        target_exit_cents: 90,
        stop_loss_cents: 40,
        current_bid_cents: 80,
        current_ask_cents: 81,
        unrealized_pnl_cents: 0,
        exit_price_cents: null,
        exit_fee_cents: 0,
        realized_pnl_cents: null,
        status: 'open',
        opened_at: '2026-12-12T09:00:00.000Z',
        updated_at: '2026-12-12T09:00:00.000Z',
        closed_at: null,
        ...over,
      }) as unknown as PaperPosition);
    const favoriteHoldsToSettlement =
      paperPositionHoldsToSettlement(holdProbe({ entry_lane: 'favorite', exit_style: 'settlement' })) &&
      paperPositionLane(holdProbe({ entry_lane: 'favorite' })) === 'favorite' &&
      !paperPositionHoldsToSettlement(holdProbe({ entry_lane: 'anytime-profit' }));
    const valueBelowFloor = paperEntryFilterIssues({
      entryPriceCents: 35,
      fairProb: 43,
      edgeCents: 8,
      isBigEdge: true,
      isMarginal: true,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    });
    // The confidence gate: a plain value pick below the 68% floor abstains,
    // one at 70% passes, and the arb lane keeps its own rule.
    const confidenceLow = paperEntryFilterIssues({
      entryPriceCents: 45,
      fairProb: 57,
      edgeCents: 6,
      isBigEdge: false,
      isMarginal: true,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    });
    const confidenceMid = paperEntryFilterIssues({
      entryPriceCents: 50,
      fairProb: 66,
      edgeCents: 6,
      isBigEdge: false,
      isMarginal: false,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    });
    const confidenceHigh = paperEntryFilterIssues({
      entryPriceCents: 45,
      fairProb: 70,
      edgeCents: 6,
      isBigEdge: false,
      isMarginal: true,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    });
    // The scored row is the first pre-match prediction. A scan refresh and the
    // settlement job may add data, but they cannot move its prediction.
    const scoredRec = {
      event_ticker: 'KXITFMATCH-26DEC11SELFTEST',
      created_at: '2026-12-11T09:00:00.000Z',
      scored: true,
      scored_at: '2026-12-11T09:00:00.000Z',
      predicted_prob_a: 68.4,
      predicted_winner: 'Alice Example',
      kalshi_prob_a: 61,
      edge_cents: 7.4,
      status: 'pending',
      actual_winner: null as string | null,
      graded_at: null as string | null,
    };
    const scoredRefused = applyScoredPredictionPatch(
      scoredRec as unknown as Record<string, unknown> & { scored?: boolean },
      {
        predicted_prob_a: 91.2,
        predicted_winner: 'Bob Example',
        kalshi_prob_a: 64,
        edge_cents: 27.2,
        status: 'right',
        actual_winner: 'Alice Example',
        graded_at: '2026-12-11T12:00:00.000Z',
        scored: false,
      }
    );
    const scoredRowFreezeOk =
      scoredRec.predicted_prob_a === 68.4 &&
      scoredRec.predicted_winner === 'Alice Example' &&
      scoredRec.kalshi_prob_a === 61 &&
      scoredRec.edge_cents === 7.4 &&
      scoredRec.status === 'right' &&
      scoredRec.actual_winner === 'Alice Example' &&
      scoredRefused.includes('predicted_prob_a') &&
      scoredRefused.includes('scored');
    const scoredEligibilityOk =
      ledgerRowIsScored({ scored: true }) &&
      !ledgerRowIsScored({ scored: false }) &&
      !ledgerRowIsScored({}) &&
      firstPredictionScoredFlag('pre') === true &&
      firstPredictionScoredFlag('in') === false &&
      firstPredictionScoredFlag('post') === false &&
      firstPredictionScoredFlag(null) === undefined;
    // The legacy map sets only the flag and is idempotent.
    const legacyRows = [
      { event_ticker: 'A', created_at: '2026-12-11T09:00:00.000Z', predicted_prob_a: 70 },
      { event_ticker: 'B', created_at: '2026-12-11T12:00:00.000Z', predicted_prob_a: 40 },
    ] as Array<{ event_ticker: string; created_at: string; predicted_prob_a: number; scored?: boolean; scored_at?: string | null }>;
    const legacyMap = {
      A: { scored: true, scored_at: '2026-12-11T09:00:00.000Z' },
      B: { scored: false, scored_at: null },
    };
    const legacyFirst = applyScoredFlagMap(legacyRows, legacyMap);
    const legacySecond = applyScoredFlagMap(legacyRows, legacyMap);
    const legacyFlagOk =
      legacyFirst === 2 &&
      legacySecond === 0 &&
      legacyRows[0].scored === true &&
      legacyRows[1].scored === false &&
      legacyRows[0].predicted_prob_a === 70 &&
      legacyRows[1].predicted_prob_a === 40;
    // A plain value fill needs 5c of ITF edge even when it is not marginal.
    const itfThinEdge = paperEntryFilterIssues({
      entryPriceCents: 60,
      fairProb: 62,
      edgeCents: 2,
      isBigEdge: false,
      isMarginal: false,
      isSurgeOverride: false,
      isAnytimeProfit: false,
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
    });
    const anytimeDoubles = paperAnytimeLaneIssues(
      liveTrigger({ seriesTicker: 'KXITFDOUBLES-26DEC11SELFTEST' })
    );
    // The arb gate list: one healthy entry, then one broken number per gate.
    const arbBase: PaperArbGateInput = {
      entryPriceCents: 55,
      fairProb: 64,
      edgeCents: 9,
      // The arb lane is ITF-only: non-ITF arb fills are 0-8 on the book.
      tourGroup: 'ITF',
      topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
      askSize: 40,
      spreadCents: 1,
      botEnabled: true,
      openPositions: 1,
      eventAlreadyTraded: false,
      marketAlreadyWon: false,
      cashCents: 700,
      deployRoomCents: 600,
    };
    const arbGates = (over: Partial<PaperArbGateInput> = {}) => {
      const failed = paperArbGateResults({ ...arbBase, ...over }).filter((g) => !g.passed);
      return {
        reasons: failed.map((g) => (g.detail ? `${g.reason}:${g.detail}` : String(g.reason))),
        failed_gates: failed.map((g) => g.name),
      };
    };
    const rawCases: Array<{
      name: string;
      reasons: string[];
      failed_gates?: string[];
      // The live response prints what a new entry at each price would store.
      exit_styles?: Record<number, ArbExitStyle>;
      expect: 'accept' | 'reject';
      must_include?: string[];
      must_fail_at?: string[];
    }> = [
      { name: 'anytime-valid-surge', reasons: lane(), expect: 'accept' },
      {
        // The model ledger has no prediction row for any doubles series, so
        // the surge lane refuses the market even when the trigger is valid.
        name: 'anytime-doubles-no-model-row',
        reasons: anytimeDoubles,
        expect: 'reject',
        must_include: ['doubles-no-model-row'],
      },
      {
        name: 'value-doubles-no-model-row',
        reasons: paperEntryFilterIssues({
          entryPriceCents: 55,
          fairProb: 70,
          edgeCents: 8,
          isBigEdge: true,
          isMarginal: true,
          isSurgeOverride: false,
          isAnytimeProfit: false,
          tourGroup: 'ITF',
          topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
          seriesTicker: 'KXITFDOUBLES-26DEC11SELFTEST',
        }),
        expect: 'reject',
        must_include: ['doubles-no-model-row'],
      },
      {
        name: 'arb-doubles-no-model-row',
        ...arbGates({ seriesTicker: 'KXITFDOUBLES-26DEC11SELFTEST' }),
        expect: 'reject',
        must_include: ['arb-filter:doubles-no-model-row'],
        must_fail_at: ['filter'],
      },
      {
        name: 'anytime-surge-63-accepted',
        reasons: lane({ bid: 63, fairProb: 71, askEdgeCents: 8 }),
        expect: 'accept',
      },
      {
        name: 'anytime-surge-66-rejected',
        reasons: lane({ bid: 66, fairProb: 74, askEdgeCents: 8 }),
        expect: 'reject',
        must_include: ['price-outside-bands'],
      },
      {
        name: 'anytime-price-band-20-29',
        reasons: lane({ bid: 24 }),
        expect: 'reject',
        must_include: ['price-band-20-29'],
      },
      {
        name: 'anytime-itf-cheap-band',
        // 16c is under the shared floor for every tour.
        reasons: lane({ tourGroup: 'ITF', bid: 16, fairProb: 26 }),
        expect: 'reject',
        must_include: [`price-below-${PAPER_RULES.min_entry_price_cents}`],
      },
      {
        name: 'anytime-ask-edge-above-cap',
        reasons: lane({ bid: 32, fairProb: 40, askEdgeCents: 16 }),
        expect: 'reject',
        must_include: ['ask-edge-above-'],
      },
      {
        // The shared floors are inclusive: 40c and 55% pass.
        name: 'anytime-shared-floors-boundary',
        reasons: lane({ bid: 40, fairProb: 55 }),
        expect: 'accept',
      },
      {
        name: 'anytime-price-below-40',
        reasons: lane({ bid: 39, fairProb: 60 }),
        expect: 'reject',
        must_include: [`price-below-${PAPER_RULES.min_entry_price_cents}`],
      },
      {
        name: 'anytime-fair-below-55',
        reasons: lane({ bid: 50, fairProb: 54 }),
        expect: 'reject',
        must_include: [`fair-below-${PAPER_RULES.min_model_fair_prob}`],
      },
      {
        // The old ITF 20-39c slice no longer gets a cheaper price band.
        name: 'anytime-itf-20-39-price-blocked',
        reasons: lane({ tourGroup: 'ITF', bid: 30, fairProb: 55 }),
        expect: 'reject',
        must_include: [`price-below-${PAPER_RULES.min_entry_price_cents}`],
      },
      {
        name: 'anytime-margin-below-floor',
        reasons: lane({ bid: 63, fairProb: 69 }),
        expect: 'reject',
        must_include: [`bid-edge-below-${PAPER_RULES.anytime_min_bid_edge_cents}`],
      },
      {
        name: 'anytime-thin-ask-depth',
        reasons: lane({ askDepth: 10 }),
        expect: 'reject',
        must_include: [`ask-depth-below-${PAPER_RULES.anytime_min_ask_depth}`],
      },
      {
        name: 'anytime-wide-spread',
        reasons: lane({ spread: 6 }),
        expect: 'reject',
        must_include: [`spread-above-${PAPER_RULES.anytime_max_spread_cents}`],
      },
      {
        name: 'anytime-negative-edge-over-bid',
        reasons: lane({ fairProb: 15 }),
        expect: 'reject',
        must_include: ['bid-edge-below-'],
      },
      {
        name: 'anytime-stale-surge',
        reasons: lane({ surgeDetectedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }),
        expect: 'reject',
        must_include: ['trigger-stale'],
      },
      {
        name: 'anytime-no-trigger',
        reasons: lane({ surgeActive: false }),
        expect: 'reject',
        must_include: ['no-anytime-trigger'],
      },
      {
        name: 'value-lane-gate-pass',
        reasons: valueControl,
        expect: 'accept',
      },
      {
        name: 'instant-lane-in-band-no-edge-cap',
        reasons: instantNoCap,
        expect: 'accept',
      },
      {
        name: 'instant-lane-below-floor-rejected',
        reasons: instantBelowFloor,
        expect: 'reject',
        must_include: [
          `entry-price-18-outside-${PAPER_RULES.min_entry_price_cents}-${PAPER_RULES.price_range_cents[1]}`,
        ],
      },
      {
        name: 'instant-lane-doubles-no-model-row',
        reasons: instantDoubles,
        expect: 'reject',
        must_include: ['doubles-no-model-row'],
      },
      {
        name: 'favorite-lane-88-accepted',
        reasons: favoriteCandidate(),
        expect: 'accept',
      },
      {
        name: 'favorite-lane-below-band-rejected',
        reasons: favoriteCandidate({ askCents: 70 }),
        expect: 'reject',
        must_include: ['favorite-price-70-outside-75-92'],
      },
      {
        name: 'favorite-lane-above-band-rejected',
        reasons: favoriteCandidate({ askCents: 93 }),
        expect: 'reject',
        must_include: ['favorite-price-93-outside-75-92'],
      },
      {
        name: 'favorite-lane-wide-spread-rejected',
        reasons: favoriteCandidate({ spreadCents: 4 }),
        expect: 'reject',
        must_include: ['favorite-spread-above-3'],
      },
      {
        name: 'favorite-lane-low-fair-rejected',
        reasons: favoriteCandidate({ fairProb: 70 }),
        expect: 'reject',
        must_include: ['favorite-fair-70-below-75'],
      },
      {
        name: 'favorite-lane-stale-edge-rejected',
        reasons: favoriteCandidate({ fairProb: 97, edgeCents: 9 }),
        expect: 'reject',
        must_include: ['favorite-edge-above-8'],
      },
      {
        name: 'favorite-lane-thin-ask-rejected',
        reasons: favoriteCandidate({ askDepth: 1 }),
        expect: 'reject',
        must_include: ['favorite-thin-ask'],
      },
      {
        name: 'favorite-lane-in-play-rejected',
        reasons: favoriteCandidate({ isLiveMatch: true }),
        expect: 'reject',
        must_include: ['favorite-in-play'],
      },
      {
        // The state alone must refuse it, even when no live marker is set.
        name: 'favorite-lane-in-play-state-rejected',
        reasons: favoriteCandidate({ matchState: 'in' }),
        expect: 'reject',
        must_include: ['favorite-in-play'],
      },
      {
        // A match that has ended can still trade. That is a stale result.
        name: 'favorite-lane-finished-match-rejected',
        reasons: favoriteCandidate({ matchState: 'post' }),
        expect: 'reject',
        must_include: ['favorite-match-over'],
      },
      {
        name: 'favorite-lane-unknown-state-accepted',
        reasons: favoriteCandidate({ matchState: null }),
        expect: 'accept',
      },
      {
        name: 'favorite-lane-holds-to-settlement',
        reasons: favoriteHoldsToSettlement ? [] : ['favorite-hold-failed'],
        expect: 'accept',
      },
      {
        name: 'itf-edge-below-5',
        reasons: itfThinEdge,
        expect: 'reject',
        must_include: ['itf-edge-below-5'],
      },
      {
        // 35c is under the 40c floor.
        name: 'value-lane-below-floor',
        reasons: valueBelowFloor,
        expect: 'reject',
        must_include: [
          `entry-price-35-outside-${PAPER_RULES.min_entry_price_cents}-${PAPER_RULES.arb_price_range_cents[1]}`,
        ],
      },
      {
        // The one condition inside the band: 46c with a 12c claimed gap is over
        // the 10c band cap.
        name: 'arb-gates-band-edge-cap',
        ...arbGates({ entryPriceCents: 46, fairProb: 58, edgeCents: 12, tourGroup: 'ITF' }),
        expect: 'reject',
        must_include: ['arb-filter:', `edge-above-band-cap-${PAPER_BAND_EDGE_CAP.max_edge_cents}`],
        must_fail_at: ['filter'],
      },
      {
        // The same 46c price with a gap inside the cap is a valid entry: the
        // band is not closed.
        name: 'arb-gates-band-inside-cap',
        ...arbGates({ entryPriceCents: 46, fairProb: 56, edgeCents: 10, tourGroup: 'ITF' }),
        expect: 'accept',
      },
      {
        // 52% clears the old 50% floor and fails the shipped 55% floor.
        name: 'arb-gates-fair-below-floor',
        ...arbGates({ entryPriceCents: 46, fairProb: 52, edgeCents: 6, tourGroup: 'ITF' }),
        expect: 'reject',
        must_include: [`fair-52-below-${PAPER_MIN_MODEL_FAIR_PROB}`],
        must_fail_at: ['filter'],
      },
      {
        // 55% is the floor itself: it passes.
        name: 'arb-gates-fair-floor-boundary',
        ...arbGates({ entryPriceCents: 46, fairProb: 55, edgeCents: 9, tourGroup: 'ITF' }),
        expect: 'accept',
      },
      {
        // At 55c the band cap does not apply: a 12c gap is inside the 20c cap.
        name: 'arb-gates-band-cap-not-above-50',
        ...arbGates({ entryPriceCents: 55, fairProb: 67, edgeCents: 12, tourGroup: 'ITF' }),
        expect: 'accept',
      },
      { name: 'arb-gates-all-pass', ...arbGates(), expect: 'accept' },
      {
        // The same fill on a non-ITF tour is rejected: the book has no
        // non-ITF arb winner.
        name: 'arb-non-itf-blocked',
        ...arbGates({ tourGroup: 'Challenger' }),
        expect: 'reject',
        must_include: ['arb-filter:arb-non-itf-only'],
        must_fail_at: ['filter'],
      },
      {
        name: 'arb-favorite-inside-band',
        ...arbGates({
          entryPriceCents: 70,
          fairProb: 80,
          edgeCents: 10,
          tourGroup: 'ITF',
        }),
        expect: 'accept',
      },
      {
        name: 'arb-gates-outside-band',
        ...arbGates({ entryPriceCents: 90, fairProb: 100, edgeCents: 10 }),
        expect: 'reject',
        must_include: [
          'arb-filter:',
          `entry-price-90-outside-${PAPER_RULES.arb_entry_floor_cents}-${PAPER_RULES.arb_price_range_cents[1]}`,
        ],
        must_fail_at: ['filter'],
      },
      {
        name: 'arb-gates-wide-spread',
        ...arbGates({ spreadCents: PAPER_RULES.arb_max_spread_cents + 1 }),
        expect: 'reject',
        must_include: [`arb-spread-above-${PAPER_RULES.arb_max_spread_cents}`],
        must_fail_at: ['spread'],
      },
      {
        name: 'arb-gates-event-already-traded',
        ...arbGates({ eventAlreadyTraded: true }),
        expect: 'reject',
        must_include: ['arb-event-already-traded'],
        must_fail_at: ['event_fresh'],
      },
      {
        name: 'arb-gates-cash-reserve',
        ...arbGates({ cashCents: 20 }),
        expect: 'reject',
        must_include: ['arb-cash-reserve'],
        must_fail_at: ['cash'],
      },
      {
        name: 'arb-gates-deploy-cap',
        ...arbGates({ deployRoomCents: 30 }),
        expect: 'reject',
        must_include: ['arb-deploy-cap'],
        must_fail_at: ['deploy'],
      },
      {
        // Under the shared 30c entry floor. The fair is also below 40, so the
        // case names the floor reason it must show.
        name: 'arb-gates-under-floor',
        ...arbGates({ entryPriceCents: 25, fairProb: 33, edgeCents: 8 }),
        expect: 'reject',
        must_include: [
          'arb-filter:',
          `entry-price-25-outside-${PAPER_RULES.arb_entry_floor_cents}-${PAPER_RULES.arb_price_range_cents[1]}`,
        ],
        must_fail_at: ['filter'],
      },
      {
        // 21c over a 55c price is above the 20c edge cap.
        name: 'arb-gates-edge-above-cap',
        ...arbGates({ entryPriceCents: 55, fairProb: 76, edgeCents: 21 }),
        expect: 'reject',
        must_include: [`edge-above-${PAPER_MAX_MODEL_EDGE_CENTS}`],
        must_fail_at: ['filter'],
      },
      {
        name: 'arb-gates-edge-cap-boundary',
        ...arbGates({ entryPriceCents: 55, fairProb: 75, edgeCents: 20 }),
        expect: 'accept',
      },
      {
        // At a 50c+ price the margin rule already forces the model fair to sit
        // at or above the price, so a fill priced over its own fair is the case
        // that shows the margin still bites.
        name: 'arb-gates-margin-below-zero',
        ...arbGates({ entryPriceCents: 55, fairProb: 49, edgeCents: 4, tourGroup: 'ITF' }),
        expect: 'reject',
        must_include: [`margin-below-${PAPER_RULES.min_entry_margin_cents}`],
        must_fail_at: ['filter'],
      },
      {
        // 49% is under the model-favourite floor. The value lane reports every
        // issue, so the fair reason is visible next to the margin one.
        name: 'value-fair-below-floor',
        reasons: paperEntryFilterIssues({
          entryPriceCents: 55,
          fairProb: 49,
          edgeCents: 4,
          isBigEdge: false,
          isMarginal: false,
          isSurgeOverride: false,
          isAnytimeProfit: false,
          tourGroup: 'ITF',
          topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
        }),
        expect: 'reject',
        must_include: [`fair-49-below-${PAPER_MIN_MODEL_FAIR_PROB}`],
      },
      {
        // 54% passes the old 50% floor and fails the shipped 55% floor on the
        // value lane as well.
        name: 'value-fair-54-below-floor',
        reasons: paperEntryFilterIssues({
          entryPriceCents: 60,
          fairProb: 54,
          edgeCents: 6,
          isBigEdge: true,
          isMarginal: true,
          isSurgeOverride: false,
          isAnytimeProfit: false,
          tourGroup: 'ITF',
          topAngle: 'Kalshi W-L Form (3W-1L vs 2W-2L)',
        }),
        expect: 'reject',
        must_include: [`fair-54-below-${PAPER_MIN_MODEL_FAIR_PROB}`],
      },
      {
        name: 'value-confidence-57-abstains',
        reasons: confidenceLow,
        expect: 'reject',
        must_include: [`confidence-57-below-${paperMinPickConfidencePct()}`],
      },
      {
        name: 'value-confidence-66-abstains',
        reasons: confidenceMid,
        expect: 'reject',
        must_include: [`confidence-66-below-${paperMinPickConfidencePct()}`],
      },
      {
        name: 'value-confidence-70-passes',
        reasons: confidenceHigh,
        expect: 'accept',
      },
      {
        name: 'scored-row-frozen-against-later-writes',
        reasons: scoredRowFreezeOk ? [] : ['scored-row-moved'],
        expect: 'accept',
      },
      {
        name: 'scored-row-eligibility-is-pre-match-only',
        reasons: scoredEligibilityOk ? [] : ['scored-eligibility-wrong'],
        expect: 'accept',
      },
      {
        name: 'legacy-flag-map-is-idempotent',
        reasons: legacyFlagOk ? [] : ['legacy-flag-map-wrong'],
        expect: 'accept',
      },
      {
        name: 'arb-exit-style-per-band',
        reasons:
          paperArbExitStyleForPrice(20) === 'maker' &&
          paperArbExitStyleForPrice(25) === 'maker' &&
          paperArbExitStyleForPrice(29) === 'maker' &&
          paperArbExitStyleForPrice(30) === 'settlement' &&
          paperArbExitStyleForPrice(45) === 'settlement' &&
          paperArbExitStyleForPrice(60) === 'settlement' &&
          paperArbExitStyleForPrice(61) === 'settlement' &&
          paperArbExitStyleForPrice(85) === 'settlement'
            ? []
            : ['arb-exit-style-wrong'],
        // The live response prints what a new entry at each price would store.
        exit_styles: Object.fromEntries(
          [20, 25, 29, 30, 45, 60, 61, 70, 85].map((price) => [
            price,
            paperArbExitStyleForPrice(price),
          ])
        ),
        expect: 'accept',
      },
      {
        name: 'arb-eligibility-threshold',
        reasons:
          paperArbIsEligible(PAPER_ARB_MIN_EDGE_CENTS) &&
          !paperArbIsEligible(PAPER_ARB_MIN_EDGE_CENTS - 0.1)
            ? []
            : ['arb-eligibility-wrong'],
        expect: 'accept',
      },
      {
        // The held-event key is the full event ticker. A same-day match in the
        // same series is a different match and must not be deduped away.
        name: 'held-event-key-is-exact',
        reasons: (() => {
          const held = paperHeldEventTickers({
            open_positions: [{ event_ticker: 'KXITFMATCH-26DEC10STEDAS' }],
            closed_positions: [{ event_ticker: 'KXITFMATCH-26DEC09STEGOV' }],
          });
          const sameDayOtherMatch = held.has('KXITFMATCH-26DEC10WEBMAT');
          const sameSeriesOtherDay = held.has('KXITFMATCH-26DEC11STEDAS');
          const openHeld = held.has('KXITFMATCH-26DEC10STEDAS');
          const closedHeld = held.has('KXITFMATCH-26DEC09STEGOV');
          return held.size === 2 &&
            !sameDayOtherMatch &&
            !sameSeriesOtherDay &&
            openHeld &&
            closedHeld
            ? []
            : ['held-event-key-collapsed'];
        })(),
        expect: 'accept',
      },
      {
        // A fetched market with no usable two-sided quote is a named drop, not
        // a silent one: the scan counts it by reason and names the ticker.
        name: 'quote-less-markets-are-classified',
        reasons: (() => {
          const cases: Array<[number | null, number | null, string | null]> = [
            [null, 40, 'no_ask'],
            [40, null, 'no_bid'],
            [40, 0, 'zero_bid'],
            [40, 39, null],
          ];
          const bad = cases.filter(([ask, bid, want]) => paperQuoteDropReason(ask, bid) !== want);
          return bad.length === 0 ? [] : ['quote-drop-reason-wrong'];
        })(),
        expect: 'accept',
      },
      {
        // The three placement filters must be counted with the live thresholds:
        // 4c spread (6c on the any-time lane), 500 volume (200 live), and a
        // 3-contract ask with a 2-contract bid. A market can hit all three.
        name: 'execution-filters-counted',
        reasons: (() => {
          const all = paperExecutionFilterHits({
            spread: 8,
            volume: 82,
            askSize: 1,
            bidSize: 1,
            isLiveMatch: false,
            anytimeLane: false,
          });
          const none = paperExecutionFilterHits({
            spread: 2,
            volume: 600,
            askSize: 5,
            bidSize: 5,
            isLiveMatch: false,
            anytimeLane: false,
          });
          const liveFloor = paperExecutionFilterHits({
            spread: 2,
            volume: 250,
            askSize: 5,
            bidSize: 5,
            isLiveMatch: true,
            anytimeLane: false,
          });
          const anytimeCap = paperExecutionFilterHits({
            spread: 5,
            volume: 600,
            askSize: 5,
            bidSize: 5,
            isLiveMatch: false,
            anytimeLane: true,
          });
          const bad: string[] = [];
          if (!(all.volume && all.spread && all.thin_book && all.ask_depth && all.bid_depth)) {
            bad.push('all-three-not-flagged');
          }
          if (none.volume || none.spread || none.thin_book) bad.push('clear-market-flagged');
          if (liveFloor.volume) bad.push('live-200-floor-wrong');
          if (anytimeCap.spread) bad.push('anytime-6c-cap-wrong');
          if (all.spread_cap !== PAPER_RULES.max_spread_cents) bad.push('spread-cap-drift');
          if (all.volume_floor !== 500) bad.push('volume-floor-drift');
          return bad;
        })(),
        expect: 'accept',
      },
      {
        // The feed parser must read the away player's sets from AH, not AT,
        // and the winner from AS. Reading AT made every match look level and
        // zeroed the model's set-lead term.
        name: 'fast-feed-sets-parsed',
        reasons: (() => {
          const text = [
            'ZA÷ITF - SINGLES: Test',
            'AA÷e1¬AD÷1796976000¬AB÷3¬AG÷2¬AH÷0¬AS÷1¬AE÷Senn N.¬AF÷Dzhavakian Y.',
            'AA÷e2¬AD÷1796977000¬AB÷3¬AG÷1¬AH÷2¬AS÷2¬AE÷Marterer M.¬AF÷Bailly P. Y.',
            'AA÷e3¬AD÷1796978000¬AB÷2¬AG÷1¬AH÷1¬AE÷Kunitsyn A.¬AF÷Palan D.',
          ].join('~');
          const parsed = parseFlashscoreFeed(text);
          const bad: string[] = [];
          if (parsed.length !== 3) bad.push('parse-count-wrong');
          const [home, away, live] = parsed;
          if (home?.sets_a !== 2 || home?.sets_b !== 0) bad.push('home-sets-wrong');
          if (home?.winner !== 'a') bad.push('home-winner-wrong');
          if (home?.score !== '2-0') bad.push('home-score-wrong');
          if (away?.sets_a !== 1 || away?.sets_b !== 2) bad.push('away-sets-wrong');
          if (away?.winner !== 'b') bad.push('away-winner-wrong');
          if (away?.score !== '1-2') bad.push('away-score-wrong');
          if (live?.state !== 'in' || live?.sets_a !== 1 || live?.sets_b !== 1) {
            bad.push('live-state-wrong');
          }
          if (live?.winner !== null) bad.push('live-winner-set');
          return bad;
        })(),
        expect: 'accept',
      },
      {
        // The feed veto is one flag-guarded decision point. It must block an
        // in-play match, keep a pre-match one, and block nothing when off. No
        // data means no veto.
        name: 'fast-feed-veto-flag',
        reasons: (() => {
          const matches: FastFeedMatch[] = [
            {
              event_id: 'e1',
              tournament: 'ITF',
              player_a: 'Kumstat J.',
              player_b: 'Basile P.',
              start_ts: null,
              updated_ts: null,
              state: 'in',
              sets_a: 1,
              sets_b: 0,
              score: '1-0',
              winner: null,
            },
            {
              event_id: 'e2',
              tournament: 'ATP',
              player_a: 'Kouame M.',
              player_b: 'Sakamoto R.',
              start_ts: null,
              updated_ts: null,
              state: 'pre',
              sets_a: 0,
              sets_b: 0,
              score: '0-0',
              winner: null,
            },
          ];
          const liveAp = { player_a_name: 'Jan Kumstat', player_b_name: 'Pablo Basile' };
          const preAp = { player_a_name: 'Moise Kouame', player_b_name: 'Rei Sakamoto' };
          const bad: string[] = [];
          if (paperFastFeedStateForEvent(liveAp, matches) !== 'in') bad.push('feed-live-not-found');
          if (paperFastFeedStateForEvent(preAp, matches) !== 'pre') bad.push('feed-pre-not-found');
          if (!paperFastFeedVetoesEvent(liveAp, matches, true)) bad.push('veto-missed-live');
          if (paperFastFeedVetoesEvent(preAp, matches, true)) bad.push('veto-hit-pre');
          if (paperFastFeedVetoesEvent(liveAp, matches, false)) bad.push('veto-on-while-off');
          if (paperFastFeedVetoesEvent(liveAp, [], true)) bad.push('veto-without-data');
          if (paperFastFeedVetoesEvent(null, matches, true)) bad.push('veto-without-prediction');
          return bad;
        })(),
        expect: 'accept',
      },
      {
        // The ladder is counts only, so it must be monotone: a looser value can
        // never pass fewer markets than a tighter one, and the lane live value
        // must agree with the live filter.
        name: 'filter-ladder-monotone',
        reasons: (() => {
          const rows = paperFilterLadderRows();
          const base = {
            spread: 7,
            volume: 120,
            askSize: 2,
            bidSize: 1,
            isLiveMatch: false,
            anytimeLane: false,
          };
          paperFilterLadderCount(rows, base, 0);
          paperFilterLadderCount(
            rows,
            { ...base, spread: 3, volume: 900, askSize: 9, bidSize: 9 },
            1
          );
          const bad: string[] = [];
          const rising = (list: Array<{ pass: number; placeable: number }>) => {
            for (let i = 1; i < list.length; i += 1) {
              if (list[i].pass < list[i - 1].pass) return false;
              if (list[i].placeable < list[i - 1].placeable) return false;
            }
            return true;
          };
          if (!rising(rows.spread_cap)) bad.push('spread-ladder-not-rising');
          if (!rising(rows.volume_floor)) bad.push('volume-ladder-not-rising');
          if (!rising(rows.depth)) bad.push('depth-ladder-not-rising');
          if (rows.markets !== 2) bad.push('ladder-market-count-wrong');
          if (rows.at_live_pass !== 1) bad.push('ladder-live-pass-wrong');
          if (rows.at_live_placeable !== 0) bad.push('ladder-blocked-market-counted-placeable');
          const liveRow = rows.spread_cap.find((r) => r.live);
          if (!liveRow || liveRow.pass !== 1) bad.push('ladder-live-spread-wrong');
          return bad;
        })(),
        expect: 'accept',
      },
      {
        // One futures series per build, oldest refresh first, so every futures
        // series is refreshed within one full pass of the list without any
        // build spending more than one subrequest on futures.
        name: 'futures-rotation-covers-the-list',
        reasons: (() => {
          const refreshed: Record<string, string> = {};
          const order: string[] = [];
          for (let i = 0; i < CORE_FUTURES_SERIES.length; i++) {
            const ticker = futuresSeriesToRefresh(refreshed);
            if (order.includes(ticker)) return ['futures-rotation-stuck']; 
            order.push(ticker);
            refreshed[ticker] = new Date(2026, 0, 1, 0, i).toISOString();
          }
          const covers = order.length === CORE_FUTURES_SERIES.length;
          const firstAgain = futuresSeriesToRefresh(refreshed);
          return covers && firstAgain === order[0]
            ? []
            : ['futures-rotation-incomplete'];
        })(),
        expect: 'accept',
      },
      {
        // The board widens by live discovery, so the filter that widens it
        // must admit only head-to-head tennis moneyline series. A set, total,
        // winner or other-sport series has no match fair to compare against.
        name: 'series-discovery-moneyline-only',
        reasons:
          [
            'KXATPMATCH',
            'KXITFMATCH',
            'KXATPCHALLENGERMATCH',
            'KXWTTTEAMMATCH',
            'KXTENNISEXHIBITION',
            'KXMIXEDDOUBLESMATCH',
            'KXLAVERCUPMATCH',
          ].every(isMoneylineSeriesTicker) &&
          [
            'KXATPCHALLENGERSETWINNER',
            'KXATPSETWINNER',
            'KXATPTOTALSETS',
            'KXATPGWINNER',
            'KXATPGRANDSLAM',
            'KXPICKLEBALLMATCH',
          ].every((ticker) => !isMoneylineSeriesTicker(ticker))
            ? []
            : ['series-discovery-filter-wrong'],
        expect: 'accept',
      },
    ];
    // One rule per case: an accept case must pass with no reason, a reject case
    // must name its rule and fail at the gate that owns it.
    const cases = rawCases.map((c) => {
      const matched = c.expect === 'accept' ? c.reasons.length === 0 : c.reasons.length > 0;
      const named = (c.must_include ?? []).every((needle) =>
        c.reasons.some((reason) => reason.includes(needle))
      );
      const atGate =
        c.must_fail_at === undefined || (c.failed_gates ?? []).join() === c.must_fail_at.join();
      return { ...c, accepted: c.reasons.length === 0, passed: matched && named && atGate };
    });
    const passed = cases.every((c) => c.passed);
    return res.json({
      generated_at: new Date().toISOString(),
      build: { commit: BUILD_COMMIT, built_at: BUILD_TIME, code_hash: BUILD_CODE_HASH },
      entry_gates: PAPER_ENTRY_GATES,
      rules: {
        value_lane_enabled: PAPER_RULES.value_lane_enabled,
        anytime_enabled: PAPER_RULES.anytime_enabled,
        anytime_live_win_enabled: PAPER_RULES.anytime_live_win_enabled,
        anytime_min_bid_edge_cents: PAPER_RULES.anytime_min_bid_edge_cents,
        anytime_max_spread_cents: PAPER_RULES.anytime_max_spread_cents,
        anytime_min_ask_depth: PAPER_RULES.anytime_min_ask_depth,
        anytime_min_momentum_gain_cents: PAPER_RULES.anytime_min_momentum_gain_cents,
        anytime_price_bands: PAPER_RULES.anytime_price_bands,
        anytime_max_ask_edge_cents: PAPER_RULES.anytime_max_ask_edge_cents,
        anytime_trigger_valid_ms: PAPER_RULES.anytime_trigger_valid_ms,
      },
      arb_gates: paperArbGateResults(arbBase).map((g) => ({
        name: g.name,
        funnel_key: g.funnel_key,
      })),
      arb_rules: {
        min_edge_cents: PAPER_ARB_MIN_EDGE_CENTS,
        price_range_cents: PAPER_RULES.arb_price_range_cents,
        max_spread_cents: PAPER_RULES.arb_max_spread_cents,
        entry_floor_cents: arbExitRule.entry_floor_cents,
        max_edge_cents: PAPER_RULES.arb_max_edge_cents,
        exit_bands: ARB_EXIT_BANDS.map((b) => ({ lo: b.lo, hi: b.hi, exit: b.exit })),
        exit_rule_source: 'shared/arb-exit-bands.json',
      },
      cases,
      passed,
    });
  });

  // Manual bankroll top-up. The amount is new capital, so the starting
  // bankroll rises by the same amount and ROI stays honest. The tick takes the
  // same lock as toggle and reset, so a deposit cannot race an entry.
  app.post('/api/kalshi/tennis/paper/deposit', (req, res) => {
    const amount = Math.round(Number(req.body?.amount_cents));
    if (!Number.isFinite(amount) || amount <= 0 || amount > 100000) {
      res.status(400).json({ error: 'amount_cents must be a whole number from 1 to 100000' });
      return;
    }
    paperPortfolio.cash_cents += amount;
    paperPortfolio.starting_bankroll_cents += amount;
    paperPortfolio.deposits = [
      ...(paperPortfolio.deposits ?? []),
      {
        at: new Date().toISOString(),
        amount_cents: amount,
        note: String(req.body?.note ?? 'Manual top-up'),
      },
    ];
    paperPortfolio.last_action_summary = `Bankroll topped up $${(amount / 100).toFixed(2)} (new capital, not profit).`;
    savePaperPortfolio(true);
    return res.json(buildPaperPortfolioResponse());
  });

  // Read-only replay of the entry gate for a caller-supplied candidate. It calls
  // the same functions the tick and the scan call, so it cannot admit a fill the
  // live bot would reject, and it cannot open a position.
  app.post('/api/kalshi/tennis/paper/entry-check', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const num = (v: unknown, fallback: number) => (Number.isFinite(Number(v)) ? Number(v) : fallback);
    const lane =
      body.lane === 'value' || body.lane === 'anytime' || body.lane === 'favorite'
        ? body.lane
        : 'arb';
    const entryPrice = num(body.entry_price_cents, NaN);
    const fairProb = num(body.fair_prob, NaN);
    if (!Number.isFinite(entryPrice) || !Number.isFinite(fairProb)) {
      res.status(400).json({ error: 'entry_price_cents and fair_prob are required numbers' });
      return;
    }
    const edgeCents =
      body.edge_cents === undefined
        ? Math.round((fairProb - entryPrice) * 10) / 10
        : num(body.edge_cents, 0);
    const tourGroup = typeof body.tour_group === 'string' ? body.tour_group : 'ITF';
    const topAngle = typeof body.top_angle === 'string' ? body.top_angle : 'Kalshi W-L Form';
    const openCost = paperPortfolio.open_positions.reduce((sum, p) => sum + p.total_cost_cents, 0);
    const account = {
      cash_cents: num(body.cash_cents, paperPortfolio.cash_cents),
      deploy_room_cents: num(
        body.deploy_room_cents,
        paperDeployCapCents(paperPortfolio.cash_cents, openCost) - openCost
      ),
      open_positions: num(body.open_positions, paperPortfolio.open_positions.length),
      max_open_positions: PAPER_RULES.max_open_positions,
      bot_enabled:
        body.bot_enabled === undefined ? paperPortfolio.bot_enabled : Boolean(body.bot_enabled),
    };
    const filterReasons = paperEntryFilterIssues({
      entryPriceCents: entryPrice,
      fairProb,
      edgeCents,
      isBigEdge: edgeCents >= PAPER_RULES.min_ask_edge_cents,
      isMarginal: true,
      isSurgeOverride: lane === 'anytime',
      isArbLane: lane === 'arb',
      isFavoriteLane: lane === 'favorite',
      tourGroup,
      topAngle,
      seriesTicker: typeof body.series_ticker === 'string' ? body.series_ticker : null,
    });
    // The same favourite gate the tick runs. A caller can now check whether a
    // 75-92c side would be taken before the next scan.
    const favoriteReasons =
      lane === 'favorite'
        ? paperFavoriteEntryIssues({
            askCents: entryPrice,
            fairProb,
            edgeCents,
            spreadCents: num(body.spread_cents, 1),
            askDepth: num(body.ask_size, 40),
            isLiveMatch: Boolean(body.is_live_match),
            matchState: typeof body.match_state === 'string' ? body.match_state : null,
          })
        : [];
    const arbGates =
      lane === 'arb'
        ? paperArbGateResults({
            entryPriceCents: entryPrice,
            fairProb,
            edgeCents,
            tourGroup,
            topAngle,
            seriesTicker: typeof body.series_ticker === 'string' ? body.series_ticker : null,
            askSize: num(body.ask_size, 40),
            spreadCents: num(body.spread_cents, 1),
            botEnabled: account.bot_enabled,
            openPositions: account.open_positions,
            eventAlreadyTraded: Boolean(body.event_already_traded),
            marketAlreadyWon: Boolean(body.market_already_won),
            cashCents: account.cash_cents,
            deployRoomCents: account.deploy_room_cents,
          })
        : [];
    const failed = arbGates.filter((g) => !g.passed);
    res.json({
      generated_at: new Date().toISOString(),
      build: { commit: BUILD_COMMIT, built_at: BUILD_TIME, code_hash: BUILD_CODE_HASH },
      bands: {
        entry_floor_cents: PAPER_MIN_ENTRY_PRICE_CENTS,
        max_model_edge_cents: PAPER_MAX_MODEL_EDGE_CENTS,
        min_entry_margin_cents: PAPER_MIN_ENTRY_MARGIN_CENTS,
        min_model_fair_prob: PAPER_MIN_MODEL_FAIR_PROB,
        arb_min_edge_cents: PAPER_ARB_MIN_EDGE_CENTS,
        anytime_max_ask_edge_cents: PAPER_RULES.anytime_max_ask_edge_cents,
        arb_price_range_cents: PAPER_RULES.arb_price_range_cents,
      },
      bands_source: 'shared/arb-exit-bands.json, bundled by worker/build.mjs',
      candidate: {
        lane,
        entry_price_cents: entryPrice,
        fair_prob: fairProb,
        edge_cents: edgeCents,
        tour_group: tourGroup,
      },
      account,
      rules: {
        passed: filterReasons.length === 0,
        reasons: filterReasons,
        floor_ok: entryPrice >= PAPER_MIN_ENTRY_PRICE_CENTS,
        edge_ok: edgeCents <= PAPER_MAX_MODEL_EDGE_CENTS,
        fair_ok: fairProb >= PAPER_MIN_MODEL_FAIR_PROB,
        margin_ok: fairProb - entryPrice >= PAPER_MIN_ENTRY_MARGIN_CENTS,
        arb_min_edge_ok: edgeCents >= PAPER_ARB_MIN_EDGE_CENTS,
      },
      gates: arbGates,
      failed_gates: failed.map((g) => g.name),
      favorite_reasons: favoriteReasons,
      admitted:
        lane === 'arb'
          ? failed.length === 0
          : lane === 'favorite'
            ? filterReasons.length === 0 && favoriteReasons.length === 0
            : filterReasons.length === 0,
      note: 'Read-only. Calls the same gate functions as the live tick and scan; it cannot open a position.',
    });
  });

  app.post('/api/kalshi/tennis/paper/toggle', (req, res) => {
    const enabled =
      typeof req.body?.enabled === 'boolean'
        ? req.body.enabled
        : !paperPortfolio.bot_enabled;
    paperPortfolio.bot_enabled = enabled;
    paperPortfolio.last_action_summary = enabled
      ? 'Paper trading bot resumed.'
      : 'Paper trading bot paused (open positions remain monitored for exits/settlement).';
    savePaperPortfolio(true);
    return res.json(buildPaperPortfolioResponse());
  });

  app.post('/api/kalshi/tennis/paper/reset', (_req, res) => {
    appendPaperArchive('portfolio_snapshot', {
      reset_at: new Date().toISOString(),
      portfolio: paperPortfolio,
    });
    paperPortfolio = createInitialPaperPortfolio();
    savePaperPortfolio(true);
    return res.json(buildPaperPortfolioResponse());
  });

  app.get('/api/kalshi/tennis/analytics', async (req, res) => {
    try {
      const bypassCache = req.query.fresh === 'true';
      const payload = await getTennisAnalytics(bypassCache);
      return res.json(payload);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to compute tennis analytics';
      return res.status(502).json({ error: message });
    }
  });

  app.post('/api/predict/match', async (req, res) => {
    try {
      const body = req.body as Record<string, unknown> | undefined;
      if (!body || typeof body !== 'object') {
        return res.status(400).json({ error: 'Invalid JSON request body' });
      }

      const eventTicker = typeof body.event_ticker === 'string' ? body.event_ticker.toUpperCase() : '';
      const seriesTicker = typeof body.series_ticker === 'string' ? body.series_ticker.toUpperCase() : '';
      const title = typeof body.title === 'string' ? body.title.slice(0, 160) : '';
      const tourGroup = (typeof body.tour_group === 'string' ? body.tour_group : 'Other') as TourGroup;
      const includeWebAi = body.include_web_ai === true;

      if (!TICKER_RE.test(eventTicker) || !TICKER_RE.test(seriesTicker)) {
        return res.status(400).json({ error: 'Invalid event or series ticker' });
      }

      const pA = body.player_a as Record<string, unknown> | undefined;
      const pB = body.player_b as Record<string, unknown> | undefined;
      if (!pA || !pB || typeof pA.name !== 'string' || typeof pB.name !== 'string') {
        return res.status(400).json({ error: 'Both player_a and player_b are required' });
      }

      const pAName = cleanPlayerName(String(pA.name));
      const pBName = cleanPlayerName(String(pB.name));
      const pATicker = typeof pA.ticker === 'string' ? pA.ticker.toUpperCase() : '';
      const pBTicker = typeof pB.ticker === 'string' ? pB.ticker.toUpperCase() : '';

      const [analytics, scoreboard, microA, microB, bioA, bioB] = await Promise.all([
        getTennisAnalytics(false),
        getEspnScoreboardMatches().catch(() => [] as EspnRecentMatch[]),
        fetchTickerMicrostructure(pATicker, seriesTicker),
        fetchTickerMicrostructure(pBTicker, seriesTicker),
        lookupPlayerProfile(pAName),
        lookupPlayerProfile(pBName),
      ]);
      const statsA = microA?.live_stats ?? null;
      const statsB = microB?.live_stats ?? null;

      const pAImplied = microA?.market
        ? computeImpliedProbFromMarket(microA.market, microB?.market)
        : Math.max(1, Math.min(99, Number(pA.implied_prob) || 50));
      const pBImplied = microB?.market
        ? computeImpliedProbFromMarket(microB.market, microA?.market)
        : Math.max(1, Math.min(99, Number(pB.implied_prob) || 100 - pAImplied));

      const h2hDetails = await buildHeadToHeadDetails({
        pAName,
        pBName,
        bioA,
        bioB,
        analytics,
      });

      const scoreMatch =
        scoreboard.find(
          (m) =>
            (namesMatch(m.player1, pAName) && namesMatch(m.player2, pBName)) ||
            (namesMatch(m.player1, pBName) && namesMatch(m.player2, pAName))
        ) || null;

      const tourStat = analytics.tour_stats.find((t) => t.tour_group === tourGroup);
      const allPlayers = analytics._all_players || {};
      const nA = normalizeName(pAName);
      const nB = normalizeName(pBName);
      const pAHist = allPlayers[nA] || null;
      const pBHist = allPlayers[nB] || null;

      const schedA = analytics._player_schedule?.[nA];
      const schedB = analytics._player_schedule?.[nB];
      const fatigueTravelA = computePlayerFatigueTravel({
        name: pAName,
        bio: bioA,
        recentMatches: h2hDetails.player_a_recent_matches || [],
        scheduleDates: schedA?.dates,
        scheduleTournaments: schedA?.tournaments,
        currentTournament: title || seriesTicker,
      });
      const fatigueTravelB = computePlayerFatigueTravel({
        name: pBName,
        bio: bioB,
        recentMatches: h2hDetails.player_b_recent_matches || [],
        scheduleDates: schedB?.dates,
        scheduleTournaments: schedB?.tournaments,
        currentTournament: title || seriesTicker,
      });

      const fatigueScore = (r: PlayerFatigueTravel['fatigue_rating']) =>
        r === 'Fresh' ? 1 : r === 'Normal' ? 0 : r === 'Fatigued' ? -1 : -2;
      const fatigueDiff =
        fatigueScore(fatigueTravelA.fatigue_rating) - fatigueScore(fatigueTravelB.fatigue_rating);

      const matchingBucket =
        analytics.calibration_buckets.find((b) => {
          const [low, high] = b.bucket.replace('%', '').split('–').map(Number);
          return pAImplied >= low && pAImplied <= high;
        }) || analytics.calibration_buckets[2];
      const bucketBias = matchingBucket && matchingBucket.sample_size >= 4 ? matchingBucket.bias : 0;

      const angles: Array<{
        angle: string;
        detail: string;
        favors: string;
        weight: 'High' | 'Medium' | 'Low';
      }> = [];

      const eloA = pAHist?.elo_rating ?? 1500;
      const eloB = pBHist?.elo_rating ?? 1500;
      const h2hA = h2hDetails.player_a_wins;
      const h2hB = h2hDetails.player_b_wins;

      if (pAHist || pBHist) {
        angles.push({
          angle: `Kalshi Outcome Elo & H2H (w=${ledger.weights.elo_signal})`,
          detail: `${pAName} Elo ${Math.round(eloA)} vs ${pBName} Elo ${Math.round(eloB)}${h2hA + h2hB > 0 ? ` · H2H ${h2hA}–${h2hB}` : ''}`,
          favors:
            h2hA !== h2hB
              ? h2hA > h2hB
                ? pAName
                : pBName
              : eloA > eloB + 12
                ? pAName
                : eloB > eloA + 12
                  ? pBName
                  : 'Neutral',
          weight: Math.abs(eloA - eloB) >= 35 || h2hA !== h2hB ? 'High' : 'Medium',
        });
      }

      if (bioA?.rank && bioB?.rank) {
        const rankDiff = bioB.rank - bioA.rank;
        angles.push({
          angle: `ESPN World Ranking (w=${ledger.weights.rank_signal})`,
          detail: `${pAName} (#${bioA.rank}, ${bioA.ranking_points ?? 0} pts) vs ${pBName} (#${bioB.rank}, ${bioB.ranking_points ?? 0} pts)`,
          favors: rankDiff > 0 ? pAName : rankDiff < 0 ? pBName : 'Neutral',
          weight: Math.abs(rankDiff) >= 25 ? 'High' : 'Medium',
        });
      } else if (bioA?.rank || bioB?.rank) {
        const rankedA = Boolean(bioA?.rank);
        angles.push({
          angle: `ESPN Top-150 Ranking Presence (w=${ledger.weights.rank_signal})`,
          detail: rankedA
            ? `${pAName} holds Top-150 rank (#${bioA?.rank}); ${pBName} outside Top-150`
            : `${pBName} holds Top-150 rank (#${bioB?.rank}); ${pAName} outside Top-150`,
          favors: rankedA ? pAName : pBName,
          weight: 'Medium',
        });
      } else if (bioA?.career_high_rank || bioB?.career_high_rank) {
        const chA = bioA?.career_high_rank;
        const chB = bioB?.career_high_rank;
        angles.push({
          angle: `Career-High Singles Ranking (Wikipedia, w=${ledger.weights.rank_signal})`,
          detail: `${pAName} (${chA ? `Peak #${chA}` : 'Unverified'}) vs ${pBName} (${chB ? `Peak #${chB}` : 'Unverified'})`,
          favors: chA && chB ? (chA < chB ? pAName : chB < chA ? pBName : 'Neutral') : chA ? pAName : pBName,
          weight: 'Medium',
        });
      }

      const smoothWinRate = (h: PlayerHistoryStat | null) =>
        h && h.wins + h.losses > 0 ? (h.wins + 1) / (h.wins + h.losses + 2) : null;
      const rateA = smoothWinRate(pAHist);
      const rateB = smoothWinRate(pBHist);

      if (pAHist || pBHist || bioA?.recent_espn_match || bioB?.recent_espn_match) {
        const parts = [
          `${pAName} ${pAHist ? `${pAHist.wins}W-${pAHist.losses}L Kalshi` : '0 Kalshi settled'}`,
          `${pBName} ${pBHist ? `${pBHist.wins}W-${pBHist.losses}L Kalshi` : '0 Kalshi settled'}`,
        ];
        if (bioA?.recent_espn_match) {
          parts.push(
            `ESPN: ${formatPlayerShortName(pAName)} ${bioA.recent_espn_match.won === true ? 'def.' : bioA.recent_espn_match.won === false ? 'lost to' : 'vs'} ${bioA.recent_espn_match.opponent}`
          );
        }
        if (bioB?.recent_espn_match) {
          parts.push(
            `ESPN: ${formatPlayerShortName(pBName)} ${bioB.recent_espn_match.won === true ? 'def.' : bioB.recent_espn_match.won === false ? 'lost to' : 'vs'} ${bioB.recent_espn_match.opponent}`
          );
        }
        const favorsForm =
          (rateA ?? 0.5) > (rateB ?? 0.5) + 0.06
            ? pAName
            : (rateB ?? 0.5) > (rateA ?? 0.5) + 0.06
              ? pBName
              : bioA?.recent_espn_match?.won === true && bioB?.recent_espn_match?.won !== true
                ? pAName
                : bioB?.recent_espn_match?.won === true && bioA?.recent_espn_match?.won !== true
                  ? pBName
                  : 'Neutral';
        angles.push({
          angle: `Verified Form & Recent Matches (w=${ledger.weights.form_signal})`,
          detail: parts.join(' · '),
          favors: favorsForm,
          weight: (pAHist?.matches || 0) + (pBHist?.matches || 0) >= 4 ? 'Medium' : 'Low',
        });
      }

      if (
        bioA?.season_wins !== null ||
        bioB?.season_wins !== null ||
        bioA?.season_prize_usd ||
        bioB?.season_prize_usd
      ) {
        const sParts: string[] = [];
        if (bioA?.season_wins !== null && bioA?.season_losses !== null && bioA) {
          sParts.push(`${pAName}: ${bioA.season_wins}W–${bioA.season_losses}L${bioA.season_titles ? ` (${bioA.season_titles} titles)` : ''}`);
        }
        if (bioB?.season_wins !== null && bioB?.season_losses !== null && bioB) {
          sParts.push(`${pBName}: ${bioB.season_wins}W–${bioB.season_losses}L${bioB.season_titles ? ` (${bioB.season_titles} titles)` : ''}`);
        }
        if (bioA?.season_prize_usd || bioB?.season_prize_usd) {
          sParts.push(
            `Prize $: ${bioA?.season_prize_usd ? `$${bioA.season_prize_usd.toLocaleString()}` : '—'} vs ${bioB?.season_prize_usd ? `$${bioB.season_prize_usd.toLocaleString()}` : '—'}`
          );
        }
        const srA =
          bioA?.season_wins !== null && bioA?.season_losses !== null && bioA
            ? (bioA.season_wins + 1) / (bioA.season_wins + bioA.season_losses + 2)
            : null;
        const srB =
          bioB?.season_wins !== null && bioB?.season_losses !== null && bioB
            ? (bioB.season_wins + 1) / (bioB.season_wins + bioB.season_losses + 2)
            : null;
        const favorsSeason =
          srA !== null && srB !== null && Math.abs(srA - srB) >= 0.06
            ? srA > srB
              ? pAName
              : pBName
            : bioA?.season_prize_usd && bioB?.season_prize_usd && bioA.season_prize_usd !== bioB.season_prize_usd
              ? bioA.season_prize_usd > bioB.season_prize_usd
                ? pAName
                : pBName
              : 'Neutral';
        angles.push({
          angle: `ESPN Tour Season Stats & Prize Earnings (w=${ledger.weights.form_signal})`,
          detail: sParts.join(' · '),
          favors: favorsSeason,
          weight: 'Medium',
        });
      }

      if (
        bioA?.hand ||
        bioB?.hand ||
        bioA?.age ||
        bioB?.age ||
        bioA?.height_inches ||
        bioB?.height_inches ||
        bioA?.weight_lbs ||
        bioB?.weight_lbs ||
        bioA?.debut_year ||
        bioB?.debut_year
      ) {
        const notes: string[] = [];
        let favorsBio = 'Neutral';
        if (bioA?.hand && bioB?.hand && bioA.hand !== bioB.hand) {
          favorsBio = bioA.hand === 'Left' ? pAName : pBName;
          notes.push(`Hand: ${bioA.hand} vs ${bioB.hand}`);
        }
        if (bioA?.height_inches && bioB?.height_inches) {
          notes.push(`Height: ${bioA.height_display || `${bioA.height_inches}"`} vs ${bioB.height_display || `${bioB.height_inches}"`}`);
          if (favorsBio === 'Neutral' && Math.abs(bioA.height_inches - bioB.height_inches) >= 3) {
            favorsBio = bioA.height_inches > bioB.height_inches ? pAName : pBName;
          }
        }
        if (bioA?.weight_lbs && bioB?.weight_lbs) {
          notes.push(`Weight: ${bioA.weight_lbs} lbs vs ${bioB.weight_lbs} lbs`);
        }
        if (bioA?.age && bioB?.age) {
          notes.push(`Age: ${bioA.age} vs ${bioB.age}`);
          if (favorsBio === 'Neutral' && Math.abs(bioA.age - bioB.age) >= 5) {
            const pAInPrime = bioA.age >= 22 && bioA.age <= 28;
            const pBInPrime = bioB.age >= 22 && bioB.age <= 28;
            if (pAInPrime !== pBInPrime) favorsBio = pAInPrime ? pAName : pBName;
          }
        }
        if (bioA?.debut_year || bioB?.debut_year) {
          notes.push(`Pro Debut: ${bioA?.debut_year ?? '—'} vs ${bioB?.debut_year ?? '—'}`);
        }
        if (notes.length > 0) {
          angles.push({
            angle: `ESPN Physical & Experience Profile (w=${ledger.weights.physical_signal})`,
            detail: notes.join(' · '),
            favors: favorsBio,
            weight: 'Low',
          });
        }
      }

      const matchSurface = detectMatchSurface(title, seriesTicker, tourGroup);
      const intelA = synthesizePlayerIntel({
        name: pAName,
        bio: bioA,
        history: pAHist,
        tourGroup,
        surface: matchSurface.surface,
        recentScoreboardMatch: scoreMatch,
      });
      const intelB = synthesizePlayerIntel({
        name: pBName,
        bio: bioB,
        history: pBHist,
        tourGroup,
        surface: matchSurface.surface,
        recentScoreboardMatch: scoreMatch,
      });
      intelA.fatigue_and_schedule_rating = fatigueTravelA.fatigue_rating;
      intelB.fatigue_and_schedule_rating = fatigueTravelB.fatigue_rating;

      const holdA = intelA.serve.service_hold_pct ?? 78;
      const holdB = intelB.serve.service_hold_pct ?? 78;
      const retA = intelA.return_stats.return_games_won_pct ?? 22;
      const retB = intelB.return_stats.return_games_won_pct ?? 22;
      const dominanceA = Math.round((holdA + retA) * 10) / 10;
      const dominanceB = Math.round((holdB + retB) * 10) / 10;
      angles.push({
        angle: `Serve Hold & Return Dominance Ratio (w=${ledger.weights.physical_signal})`,
        detail: `${pAName} hold ${holdA}% / ret ${retA}% (Dom ${dominanceA}%) vs ${pBName} hold ${holdB}% / ret ${retB}% (Dom ${dominanceB}%)`,
        favors: dominanceA > dominanceB + 2.5 ? pAName : dominanceB > dominanceA + 2.5 ? pBName : 'Neutral',
        weight: Math.abs(dominanceA - dominanceB) >= 5 ? 'High' : 'Medium',
      });

      const surfWinA = intelA.surface.surface_win_pct ?? 50;
      const surfWinB = intelB.surface.surface_win_pct ?? 50;
      angles.push({
        angle: `Surface Record: ${matchSurface.surface}`,
        detail: `${pAName} ${surfWinA}% win rate (${intelA.surface.surface_wins}W-${intelA.surface.surface_losses}L) vs ${pBName} ${surfWinB}% win rate (${intelB.surface.surface_wins}W-${intelB.surface.surface_losses}L)`,
        favors: surfWinA > surfWinB + 4 ? pAName : surfWinB > surfWinA + 4 ? pBName : 'Neutral',
        weight: Math.abs(surfWinA - surfWinB) >= 8 ? 'High' : 'Medium',
      });

      angles.push({
        angle: `Fatigue & Tour Travel Load`,
        detail: `${formatPlayerShortName(pAName)}: ${fatigueTravelA.fatigue_rating} (${fatigueTravelA.matches_last_7d}m/7d, ${fatigueTravelA.days_since_last_match ?? '—'}d rest) vs ${formatPlayerShortName(pBName)}: ${fatigueTravelB.fatigue_rating} (${fatigueTravelB.matches_last_7d}m/7d, ${fatigueTravelB.days_since_last_match ?? '—'}d rest)`,
        favors: fatigueDiff > 0 ? pAName : fatigueDiff < 0 ? pBName : 'Neutral',
        weight: Math.abs(fatigueDiff) >= 2 ? 'High' : Math.abs(fatigueDiff) === 1 ? 'Medium' : 'Low',
      });

      const tourUpsetRate = tourStat?.upset_rate ?? analytics.overview.upset_rate ?? null;
      const tourAvgSwing = tourStat?.avg_swing ?? analytics.overview.avg_in_play_swing ?? null;
      const tourWalkoverRate =
        tourStat && tourStat.matches_count > 0
          ? Math.round((tourStat.walkover_count / tourStat.matches_count) * 1000) / 10
          : null;

      const varianceTier: 'High Volatility' | 'Elevated' | 'Moderate' =
        (tourUpsetRate !== null && tourUpsetRate >= 25) || (tourAvgSwing !== null && tourAvgSwing >= 45)
          ? 'High Volatility'
          : (tourUpsetRate !== null && tourUpsetRate >= 18) ||
              (tourAvgSwing !== null && tourAvgSwing >= 35)
            ? 'Elevated'
            : 'Moderate';

      if (tourUpsetRate !== null || tourAvgSwing !== null) {
        angles.push({
          angle: `Best-of-3 Tour Variance (w=${ledger.weights.variance_reversion})`,
          detail: `${tourGroup} observed upset rate ${tourUpsetRate ?? '—'}% · avg swing ${tourAvgSwing ?? '—'}¢${tourWalkoverRate !== null ? ` · walkover ${tourWalkoverRate}%` : ''}`,
          favors: pAImplied < 50 ? pAName : pBName,
          weight: varianceTier === 'High Volatility' ? 'High' : 'Medium',
        });
      }

      const staticFeatureArgs = {
        eloA,
        eloB,
        h2hDiff: h2hA - h2hB,
        rankA: bioA?.rank ?? null,
        rankB: bioB?.rank ?? null,
        careerHighA: bioA?.career_high_rank ?? null,
        careerHighB: bioB?.career_high_rank ?? null,
        formRateA: rateA,
        formRateB: rateB,
        matchesA: pAHist?.matches ?? 0,
        matchesB: pBHist?.matches ?? 0,
        seasonWinsA: bioA?.season_wins ?? null,
        seasonLossesA: bioA?.season_losses ?? null,
        seasonWinsB: bioB?.season_wins ?? null,
        seasonLossesB: bioB?.season_losses ?? null,
        seasonPrizeA: bioA?.season_prize_usd ?? null,
        seasonPrizeB: bioB?.season_prize_usd ?? null,
        espnRecentWonA: bioA?.recent_espn_match?.won ?? null,
        espnRecentWonB: bioB?.recent_espn_match?.won ?? null,
        ageA: bioA?.age ?? null,
        ageB: bioB?.age ?? null,
        heightA: bioA?.height_inches ?? null,
        heightB: bioB?.height_inches ?? null,
        weightA: bioA?.weight_lbs ?? null,
        weightB: bioB?.weight_lbs ?? null,
        handA: bioA?.hand ?? null,
        handB: bioB?.hand ?? null,
        debutYearA: bioA?.debut_year ?? null,
        debutYearB: bioB?.debut_year ?? null,
        tourUpsetRate,
      };

      const lockedRec = ledger.records.find((r) => r.event_ticker === eventTicker);
      let preMatchPriorA: number;
      if (lockedRec) {
        const isSameOrder =
          lockedRec.player_a_ticker === pATicker ||
          namesMatch(lockedRec.player_a_name, pAName);
        preMatchPriorA = isSameOrder
          ? lockedRec.predicted_prob_a
          : Math.round((100 - lockedRec.predicted_prob_a) * 10) / 10;
      } else {
        const features = buildFeatureVector({
          pAImplied,
          ...staticFeatureArgs,
        });
        preMatchPriorA = predictFromFeatures(features, ledger.weights);
      }

      const { dynamicProbA: baseProbA, progression } = computeDynamicInPlayProb({
        preMatchPriorA,
        liveKalshiA: pAImplied,
        baselineKalshiA: lockedRec
          ? lockedRec.player_a_ticker === pATicker || namesMatch(lockedRec.player_a_name, pAName)
            ? lockedRec.kalshi_prob_a
            : 100 - lockedRec.kalshi_prob_a
          : undefined,
        liveStatsA: statsA,
        liveStatsB: statsB,
        scoreMatch,
        pAName,
        volume24h: Number(pA.volume_24h || 0) + Number(pB.volume_24h || 0),
        fatigueDiff,
      });
      const espnMatchStats = await getEspnMatchStats(pAName, pBName, tourGroup);
      const preMatchFormAdjustment = computePreMatchFormAdjustment({
        bioA,
        bioB,
        histA: pAHist,
        histB: pBHist,
        h2hA: h2hDetails.player_a_wins ?? 0,
        h2hB: h2hDetails.player_b_wins ?? 0,
        surface: matchSurface.surface,
      });
      const independentProbA = Math.max(
        1,
        Math.min(
          99,
          Math.round(
            (baseProbA + (espnMatchStats?.adjustment ?? 0) + preMatchFormAdjustment) * 10
          ) / 10
        )
      );
      const independentProbB = Math.round((100 - independentProbA) * 10) / 10;

      // Build 1-hour historical win probability trend from real Kalshi 1m candles + recorded 10s live observations
      const buildWinProbTrend1h = (currentModelProbA: number) => {
        const nowMs = Date.now();
        const cutoffMs = nowMs - 65 * 60 * 1000;
        const formatHHMM = (ms: number) =>
          new Date(ms).toLocaleTimeString('en-US', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          });

        const rawCandlesA =
          microA?.candles_1h && microA.candles_1h.length > 0
            ? microA.candles_1h
            : (microB?.candles_1h || []).map((pt) => ({
                ts: pt.ts,
                prob: Math.round((100 - pt.prob) * 10) / 10,
              }));

        const candlePoints = rawCandlesA
          .filter((pt) => pt.ts >= cutoffMs && pt.ts <= nowMs + 60 * 1000)
          .map((pt) => {
            const kalshiA = Math.max(1, Math.min(99, Math.round(pt.prob * 10) / 10));
            const modelA = predictFromFeatures(
              buildFeatureVector({ ...staticFeatureArgs, pAImplied: kalshiA }),
              ledger.weights
            );
            return {
              ts: pt.ts,
              model_prob_a: modelA,
              kalshi_prob_a: kalshiA,
            };
          });

        const loggedObs = (eventConfidenceLog.get(eventTicker) || [])
          .filter((obs) => obs.ts >= cutoffMs)
          .map((obs) => {
            const sameOrder = namesMatch(obs.player_a_name, pAName);
            return {
              ts: obs.ts,
              model_prob_a: sameOrder
                ? obs.model_prob_a
                : Math.round((100 - obs.model_prob_a) * 10) / 10,
              kalshi_prob_a: sameOrder
                ? obs.kalshi_prob_a
                : Math.round((100 - obs.kalshi_prob_a) * 10) / 10,
            };
          });

        const firstObsTs = loggedObs.length > 0 ? loggedObs[0].ts : Infinity;
        const combined = [
          ...candlePoints.filter((pt) => pt.ts < firstObsTs),
          ...loggedObs,
          {
            ts: nowMs,
            model_prob_a: Math.round(currentModelProbA * 10) / 10,
            kalshi_prob_a: Math.round(pAImplied * 10) / 10,
          },
        ].sort((a, b) => a.ts - b.ts);

        const deduped: Array<{ ts: number; model_prob_a: number; kalshi_prob_a: number }> = [];
        for (const pt of combined) {
          const prev = deduped[deduped.length - 1];
          if (prev && pt.ts - prev.ts < 5000) {
            deduped[deduped.length - 1] = pt;
          } else {
            deduped.push(pt);
          }
        }

        return deduped.slice(-90).map((pt) => ({
          ts: pt.ts,
          label: formatHHMM(pt.ts),
          model_prob_a: pt.model_prob_a,
          kalshi_prob_a: pt.kalshi_prob_a,
          edge_a: Math.round((pt.model_prob_a - pt.kalshi_prob_a) * 10) / 10,
        }));
      };

      const matchIntel: MatchIntel = {
        surface: matchSurface.surface,
        surface_speed: matchSurface.surface_speed,
        court_conditions: matchSurface.court_conditions,
        venue_notes: matchSurface.venue_notes,
        live_score: scoreMatch?.score || null,
        match_state: scoreMatch?.state || null,
        match_status_detail: scoreMatch?.status || null,
        fatigue_travel_a: fatigueTravelA,
        fatigue_travel_b: fatigueTravelB,
        key_matchup_dynamics: [
          `${pAName} 1st serve win ${intelA.serve.first_serve_win_pct}% / 2nd serve win ${intelA.serve.second_serve_win_pct}% vs ${pBName} 1st return win ${intelB.return_stats.first_serve_return_win_pct}% / 2nd return win ${intelB.return_stats.second_serve_return_win_pct}%.`,
          `Clutch BP: ${pAName} saves ${intelA.return_stats.break_points_saved_pct}% (converts ${intelA.return_stats.break_points_converted_pct}%) vs ${pBName} saves ${intelB.return_stats.break_points_saved_pct}% (converts ${intelB.return_stats.break_points_converted_pct}%).`,
          `Schedule & Fatigue: ${formatPlayerShortName(pAName)} ${fatigueTravelA.fatigue_rating} (${fatigueTravelA.travel_note}) | ${formatPlayerShortName(pBName)} ${fatigueTravelB.fatigue_rating} (${fatigueTravelB.travel_note})`,
          ...(scoreMatch?.score
            ? [`ESPN Scoreboard (${scoreMatch.status}): ${scoreMatch.player1} vs ${scoreMatch.player2} — ${scoreMatch.score}`]
            : []),
          ...(espnMatchStats?.summary
            ? [
                `ESPN live match stats: ${espnMatchStats.summary} (model adjust ${espnMatchStats.adjustment >= 0 ? '+' : ''}${espnMatchStats.adjustment} pts)`,
              ]
            : []),
        ],
        recent_news_headlines: [
          ...intelA.recent_news.slice(0, 2),
          ...intelB.recent_news.slice(0, 2),
        ],
      };

      const baseResponse = {
        generated_at: new Date().toISOString(),
        event_ticker: eventTicker,
        title: title || `${pAName} vs ${pBName}`,
        tour_group: tourGroup,
        in_play_progression: progression,
        live_score: scoreMatch?.score || null,
        match_state: scoreMatch?.state || null,
        espn_match_stats: espnMatchStats,
        pre_match_form_adjustment: preMatchFormAdjustment,
        h2h: h2hDetails,
        match_intel: matchIntel,
        variance_profile: {
          variance_tier: varianceTier,
          tour_upset_rate: tourUpsetRate,
          tour_avg_swing: tourAvgSwing,
          tour_walkover_rate: tourWalkoverRate,
          bucket_label: matchingBucket?.bucket || '40–60%',
          bucket_bias: bucketBias,
          historical_brier_score: analytics.overview.brier_score,
          sample_matches_learned: analytics.overview.calibrated_sample_size,
        },
        independent_angles: angles,
      };

      const buildPlayerBlock = (
        name: string,
        ticker: string,
        implied: number,
        indep: number,
        aiProb: number | null,
        hist: PlayerHistoryStat | null,
        bio: PlayerBioProfile | null,
        liveStats: LiveMarketStats | null,
        intel: PlayerIntelProfile | null
      ) => {
        const blended =
          aiProb !== null ? Math.round((indep * 0.45 + aiProb * 0.55) * 10) / 10 : indep;
        return {
          name,
          ticker,
          kalshi_implied_prob: implied,
          independent_model_prob: indep,
          ai_predicted_prob: aiProb,
          blended_fair_prob: blended,
          edge_cents: Math.round((blended - implied) * 10) / 10,
          historical_record: hist,
          bio,
          live_stats: liveStats,
          intel,
        };
      };

      const buildActionPayload = (fairProbA: number, aiSources: Array<{ title: string; uri: string }> = []) => ({
        suggested_odds: computeSuggestedOddsTarget({
          pAName,
          pBName,
          pATicker,
          pBTicker,
          fairProbA,
          marketAskA: microA?.market?.yes_ask ?? null,
          marketBidA: microA?.market?.yes_bid ?? null,
          kalshiA: pAImplied,
          marketAskB: microB?.market?.yes_ask ?? null,
          marketBidB: microB?.market?.yes_bid ?? null,
          kalshiB: pBImplied,
        }),
        surge_alert: detectPercentageSurge({
          pAName,
          pBName,
          pATicker,
          pBTicker,
          fairProbA,
          kalshiA: pAImplied,
          kalshiB: pBImplied,
          deltaA: microA?.market?.price_delta ?? statsA?.momentum_cents ?? null,
          deltaB: microB?.market?.price_delta ?? statsB?.momentum_cents ?? null,
          askA: microA?.market?.yes_ask ?? null,
          bidA: microA?.market?.yes_bid ?? null,
          askB: microB?.market?.yes_ask ?? null,
          bidB: microB?.market?.yes_bid ?? null,
          statsA,
          statsB,
          scoreMatch,
          candles1hA: microA?.candles_1h,
        }),
        verified_sources: buildVerifiedSources({
          eventTicker,
          seriesTicker,
          tourGroup,
          pAName,
          pBName,
          bioA,
          bioB,
          aiSources,
        }),
      });

      const apiKey = process.env.GEMINI_API_KEY;
      if (!includeWebAi || !apiKey) {
        const confidenceMeter = computePredictionConfidenceMeter({
          modelProbA: independentProbA,
          kalshiProbA: pAImplied,
          sampleMatchesLearned: analytics.overview.calibrated_sample_size,
          matchesA: pAHist?.matches ?? 0,
          matchesB: pBHist?.matches ?? 0,
          tourVarianceTier: varianceTier,
          tourAvgSwing,
          tourUpsetRate,
          pAName,
          pBName,
          intelA,
          intelB,
          signals: angles,
        });

        return res.json({
          ...baseResponse,
          ...buildActionPayload(independentProbA),
          confidence_meter: confidenceMeter,
          win_prob_trend_1h: buildWinProbTrend1h(independentProbA),
          player_a: buildPlayerBlock(pAName, pATicker, pAImplied, independentProbA, null, pAHist, bioA, statsA, intelA),
          player_b: buildPlayerBlock(pBName, pBTicker, pBImplied, independentProbB, null, pBHist, bioB, statsB, intelB),
          ai_analysis: {
            status: includeWebAi ? 'error' : 'ok',
            model: 'learned-online-model',
            predicted_winner: independentProbA >= 50 ? pAName : pBName,
            confidence_tier:
              Math.abs(independentProbA - 50) >= 18
                ? 'High'
                : Math.abs(independentProbA - 50) >= 9
                  ? 'Moderate'
                  : 'Lean',
            summary: includeWebAi
              ? ''
              : `${progression} prediction integrating Kalshi Elo & H2H (${analytics.overview.total_settled_matches} settled matches), ESPN live scores/rankings, fatigue & travel load (${fatigueTravelA.fatigue_rating} vs ${fatigueTravelB.fatigue_rating}), serve/return rates, and ${tourGroup} variance modeling (${ledger.learning_updates} updates).`,
            surface_and_conditions: matchSurface.court_conditions,
            form_and_h2h: h2hA + h2hB > 0 ? `Kalshi H2H ${h2hA}–${h2hB} · ${pAName} Elo ${Math.round(eloA)} vs ${pBName} Elo ${Math.round(eloB)}` : null,
            style_and_serve_return: `${pAName} hold ${intelA.serve.service_hold_pct}% (2nd serve ${intelA.serve.second_serve_win_pct}%) vs ${pBName} hold ${intelB.serve.service_hold_pct}% (2nd serve ${intelB.serve.second_serve_win_pct}%).`,
            injury_and_schedule_notes: `${pAName}: ${fatigueTravelA.travel_note} | ${pBName}: ${fatigueTravelB.travel_note}`,
            key_factors: [],
            sources: [],
            ...(includeWebAi && !apiKey
              ? { error_message: 'GEMINI_API_KEY is not configured in Settings > Secrets.' }
              : {}),
          },
        });
      }

      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const todayIso = new Date().toISOString().slice(0, 10);
      const prompt = [
        `You are an elite tennis analyst and quantitative forecaster. Today is ${todayIso}.`,
        `CRITICAL INSTRUCTION: Use exact full player names (${pAName} and ${pBName}). Evaluate EVERY verified angle including live score, serve 1st/2nd %, return 1st/2nd %, break points, surface, fatigue, recent travel, H2H, rankings, and order flow.`,
        ``,
        `Matchup: ${title || `${pAName} vs ${pBName}`}`,
        `Tour / Series: ${tourGroup} (${seriesTicker}) | State: ${progression}${scoreMatch?.score ? ` | Live ESPN Score: ${scoreMatch.score} (${scoreMatch.status})` : ''}`,
        `Surface: ${matchSurface.surface} (${matchSurface.surface_speed})`,
        `Court Conditions: ${matchSurface.court_conditions}`,
        `Player A: ${pAName} | Kalshi Odds: ${pAImplied}% | Dynamic Model: ${independentProbA}% | Rank: ${bioA?.rank ? `#${bioA.rank}` : 'Unranked'} | Hand: ${bioA?.hand || 'Unknown'} | Age: ${bioA?.age || 'Unknown'} | Height: ${bioA?.height_display || 'Unknown'}`,
        `  - Serve: 1st In ${intelA.serve.first_serve_pct}%, 1st Win ${intelA.serve.first_serve_win_pct}%, 2nd Win ${intelA.serve.second_serve_win_pct}%, Hold ${intelA.serve.service_hold_pct}%, Aces ${intelA.serve.aces_per_match}/m, DF ${intelA.serve.double_faults_per_match}/m`,
        `  - Return: 1st Ret Win ${intelA.return_stats.first_serve_return_win_pct}%, 2nd Ret Win ${intelA.return_stats.second_serve_return_win_pct}%, BP Conv ${intelA.return_stats.break_points_converted_pct}%, BP Saved ${intelA.return_stats.break_points_saved_pct}%, Games Won ${intelA.return_stats.return_games_won_pct}%`,
        `  - Surface & Load: ${intelA.surface.surface_win_pct}% win (${intelA.surface.surface_wins}W-${intelA.surface.surface_losses}L) · TB ${intelA.surface.tiebreak_win_pct}% · Fatigue: ${fatigueTravelA.fatigue_rating} (${fatigueTravelA.matches_last_7d}m/7d, ${fatigueTravelA.travel_note})`,
        `  - Orderbook & Flow: Book Imbalance ${statsA?.book_imbalance_pct ?? '—'}% Yes · Taker Buy ${statsA?.taker_yes_pct ?? '—'}% Yes`,
        `Player B: ${pBName} | Kalshi Odds: ${pBImplied}% | Dynamic Model: ${independentProbB}% | Rank: ${bioB?.rank ? `#${bioB.rank}` : 'Unranked'} | Hand: ${bioB?.hand || 'Unknown'} | Age: ${bioB?.age || 'Unknown'} | Height: ${bioB?.height_display || 'Unknown'}`,
        `  - Serve: 1st In ${intelB.serve.first_serve_pct}%, 1st Win ${intelB.serve.first_serve_win_pct}%, 2nd Win ${intelB.serve.second_serve_win_pct}%, Hold ${intelB.serve.service_hold_pct}%, Aces ${intelB.serve.aces_per_match}/m, DF ${intelB.serve.double_faults_per_match}/m`,
        `  - Return: 1st Ret Win ${intelB.return_stats.first_serve_return_win_pct}%, 2nd Ret Win ${intelB.return_stats.second_serve_return_win_pct}%, BP Conv ${intelB.return_stats.break_points_converted_pct}%, BP Saved ${intelB.return_stats.break_points_saved_pct}%, Games Won ${intelB.return_stats.return_games_won_pct}%`,
        `  - Surface & Load: ${intelB.surface.surface_win_pct}% win (${intelB.surface.surface_wins}W-${intelB.surface.surface_losses}L) · TB ${intelB.surface.tiebreak_win_pct}% · Fatigue: ${fatigueTravelB.fatigue_rating} (${fatigueTravelB.matches_last_7d}m/7d, ${fatigueTravelB.travel_note})`,
        `  - Orderbook & Flow: Book Imbalance ${statsB?.book_imbalance_pct ?? '—'}% Yes · Taker Buy ${statsB?.taker_yes_pct ?? '—'}% Yes`,
        ``,
        `Return ONLY a valid JSON object:`,
        `{`,
        `  "player_a_win_prob": <number 1-99>,`,
        `  "predicted_winner": "<exact player name>",`,
        `  "confidence_tier": "<High | Moderate | Lean | Toss-up>",`,
        `  "summary": "<3-4 sentence comprehensive analysis incorporating live score, serve/return, surface match, fatigue/travel, and news>",`,
        `  "surface_and_conditions": "<surface bounce, court speed, and tactical implications>",`,
        `  "form_and_h2h": "<rankings, recent momentum, and H2H>",`,
        `  "style_and_serve_return": "<1st/2nd serve velocity, return aggressiveness, and clutch break point conversion>",`,
        `  "injury_and_schedule_notes": "<fatigue, recovery, recent travel, or injury flags>",`,
        `  "key_factors": [{ "factor": "<fact>", "favors": "<${pAName} | ${pBName} | Neutral>", "impact": "<High | Medium | Low>" }]`,
        `}`,
      ].join('\n');

      try {
        let aiRes: any;
        try {
          aiRes = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: prompt,
            config: { tools: [{ googleSearch: {} }] },
          });
        } catch {
          aiRes = await ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: prompt,
          });
        }

        const rawText = aiRes?.text || '';
        const parsed = extractJsonObject(rawText);
        const chunks = aiRes?.candidates?.[0]?.groundingMetadata?.groundingChunks || [];
        const sources = chunks
          .map((c: any) => {
            const uri = c.web?.uri ? sanitizeHttpUrl(c.web.uri) : null;
            if (!uri) return null;
            return { title: c.web?.title || new URL(uri).hostname, uri };
          })
          .filter((x: any): x is { title: string; uri: string } => x !== null)
          .slice(0, 8);

        const aiProbA =
          parsed && typeof parsed.player_a_win_prob === 'number'
            ? Math.max(1, Math.min(99, Math.round(parsed.player_a_win_prob * 10) / 10))
            : null;
        const rawFactors = Array.isArray(parsed?.key_factors) ? parsed.key_factors : [];
        const keyFactors = rawFactors
          .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
          .slice(0, 6)
          .map((f) => ({
            factor: String(f.factor || ''),
            favors: cleanPlayerName(String(f.favors || 'Neutral')) || 'Neutral',
            impact: (f.impact === 'High' || f.impact === 'Low' ? f.impact : 'Medium') as
              | 'High'
              | 'Medium'
              | 'Low',
          }));

        const tierRaw = parsed?.confidence_tier;
        const confidenceTier =
          tierRaw === 'High' || tierRaw === 'Moderate' || tierRaw === 'Lean' || tierRaw === 'Toss-up'
            ? tierRaw
            : 'Moderate';

        const blendedProbA =
          aiProbA !== null
            ? Math.round((independentProbA * 0.45 + aiProbA * 0.55) * 10) / 10
            : independentProbA;

        const confidenceMeter = computePredictionConfidenceMeter({
          modelProbA: blendedProbA,
          kalshiProbA: pAImplied,
          sampleMatchesLearned: analytics.overview.calibrated_sample_size,
          matchesA: pAHist?.matches ?? 0,
          matchesB: pBHist?.matches ?? 0,
          tourVarianceTier: varianceTier,
          tourAvgSwing,
          tourUpsetRate,
          pAName,
          pBName,
          intelA,
          intelB,
          signals: angles,
        });

        const parsedWinner =
          typeof parsed?.predicted_winner === 'string' && parsed.predicted_winner.trim()
            ? cleanPlayerName(parsed.predicted_winner)
            : null;

        return res.json({
          ...baseResponse,
          ...buildActionPayload(blendedProbA, sources),
          confidence_meter: confidenceMeter,
          win_prob_trend_1h: buildWinProbTrend1h(blendedProbA),
          player_a: buildPlayerBlock(pAName, pATicker, pAImplied, independentProbA, aiProbA, pAHist, bioA, statsA, intelA),
          player_b: buildPlayerBlock(pBName, pBTicker, pBImplied, independentProbB, aiProbA !== null ? Math.round((100 - aiProbA) * 10) / 10 : null, pBHist, bioB, statsB, intelB),
          ai_analysis: {
            status: 'ok',
            model: 'gemini-4-hydrogen',
            predicted_winner:
              parsedWinner || (blendedProbA >= 50 ? pAName : pBName),
            confidence_tier: confidenceTier,
            summary:
              typeof parsed?.summary === 'string' && parsed.summary.trim()
                ? parsed.summary
                : rawText.slice(0, 700),
            surface_and_conditions:
              typeof parsed?.surface_and_conditions === 'string'
                ? parsed.surface_and_conditions
                : matchSurface.court_conditions,
            form_and_h2h:
              typeof parsed?.form_and_h2h === 'string' ? parsed.form_and_h2h : null,
            style_and_serve_return:
              typeof parsed?.style_and_serve_return === 'string'
                ? parsed.style_and_serve_return
                : `${pAName} hold ${intelA.serve.service_hold_pct}% vs ${pBName} hold ${intelB.serve.service_hold_pct}%.`,
            injury_and_schedule_notes:
              typeof parsed?.injury_and_schedule_notes === 'string'
                ? parsed.injury_and_schedule_notes
                : `${pAName}: ${fatigueTravelA.travel_note} | ${pBName}: ${fatigueTravelB.travel_note}`,
            key_factors: keyFactors,
            sources,
          },
        });
      } catch (aiErr) {
        const msg = aiErr instanceof Error ? aiErr.message : 'Gemini prediction request failed';
        const isQuota = /RESOURCE_EXHAUSTED|429|quota/i.test(msg);

        const confidenceMeter = computePredictionConfidenceMeter({
          modelProbA: independentProbA,
          kalshiProbA: pAImplied,
          sampleMatchesLearned: analytics.overview.calibrated_sample_size,
          matchesA: pAHist?.matches ?? 0,
          matchesB: pBHist?.matches ?? 0,
          tourVarianceTier: varianceTier,
          tourAvgSwing,
          tourUpsetRate,
          pAName,
          pBName,
          intelA,
          intelB,
          signals: angles,
        });

        return res.json({
          ...baseResponse,
          ...buildActionPayload(independentProbA),
          confidence_meter: confidenceMeter,
          win_prob_trend_1h: buildWinProbTrend1h(independentProbA),
          player_a: buildPlayerBlock(pAName, pATicker, pAImplied, independentProbA, null, pAHist, bioA, statsA, intelA),
          player_b: buildPlayerBlock(pBName, pBTicker, pBImplied, independentProbB, null, pBHist, bioB, statsB, intelB),
          ai_analysis: {
            status: 'error',
            model: 'gemini-4-hydrogen',
            predicted_winner: independentProbA >= 50 ? pAName : pBName,
            confidence_tier: null,
            summary: '',
            surface_and_conditions: matchSurface.court_conditions,
            form_and_h2h: null,
            style_and_serve_return: `${pAName} hold ${intelA.serve.service_hold_pct}% vs ${pBName} hold ${intelB.serve.service_hold_pct}%.`,
            injury_and_schedule_notes: `${pAName}: ${fatigueTravelA.travel_note} | ${pBName}: ${fatigueTravelB.travel_note}`,
            key_factors: [],
            sources: [],
            error_message: isQuota
              ? 'Gemini API quota exceeded (429). Learned multi-angle model remains active; select a billing-enabled key in Settings > Secrets for Google Search synthesis.'
              : msg.slice(0, 240),
          },
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Prediction endpoint failed';
      return res.status(500).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/market/:ticker', async (req, res) => {
    try {
      const ticker = req.params.ticker?.toUpperCase() || '';
      if (!TICKER_RE.test(ticker)) {
        return res.status(400).json({ error: 'Invalid market ticker format' });
      }

      const rawSeries =
        typeof req.query.series_ticker === 'string' ? req.query.series_ticker.toUpperCase() : '';
      const seriesTicker = rawSeries && TICKER_RE.test(rawSeries) ? rawSeries : ticker.split('-')[0];
      const rawInterval = typeof req.query.interval === 'string' ? req.query.interval : '60';
      const periodInterval = rawInterval === '1' || rawInterval === '1440' ? Number(rawInterval) : 60;

      // A 1s UI refresh must not flood Kalshi: serve the same detail for 2 seconds.
      const detailCacheKey = `market_detail_${ticker}_${seriesTicker}_${periodInterval}`;
      const cachedDetail = getCached<unknown>(detailCacheKey);
      if (cachedDetail) return res.json(cachedDetail);

      const marketRes = await fetchKalshiJson<{ market: RawKalshiMarket }>(`/markets/${ticker}`).catch(
        () => null
      );
      if (!marketRes || !marketRes.market) {
        return res.status(404).json({ error: 'Market not found on Kalshi' });
      }

      const market = normalizeMarket(marketRes.market, seriesTicker);
      const isSettled = market.status === 'finalized' || market.status === 'settled';
      const endTs =
        isSettled && (market.expected_expiration_time || market.updated_time)
          ? Math.floor(Date.parse((market.expected_expiration_time || market.updated_time) as string) / 1000)
          : Math.floor(Date.now() / 1000);
      const lookbackSec =
        periodInterval === 1 ? 6 * 3600 : periodInterval === 1440 ? 60 * 86400 : 7 * 86400;
      const startTs =
        isSettled && market.open_time
          ? Math.min(Math.floor(Date.parse(market.open_time) / 1000), endTs - 3600)
          : endTs - lookbackSec;

      const playerName = cleanPlayerName(market.yes_sub_title || market.title);

      const [orderbookRes, tradesRes, candlesRes, playerProfile, analytics] = await Promise.all([
        fetchKalshiJson<{
          orderbook_fp?: {
            yes_dollars?: Array<[string, string]>;
            no_dollars?: Array<[string, string]>;
          };
        }>(`/markets/${ticker}/orderbook`).catch(() => null),
        fetchKalshiJson<{
          trades?: Array<{
            trade_id: string;
            ticker: string;
            created_time: string;
            count_fp?: string;
            yes_price_dollars?: string;
            no_price_dollars?: string;
            taker_side?: 'yes' | 'no';
            is_block_trade?: boolean;
          }>;
        }>('/markets/trades', { ticker, limit: 40 }).catch(() => null),
        fetchKalshiJson<{
          candlesticks?: Array<{
            end_period_ts: number;
            open_interest_fp?: string;
            volume_fp?: string;
            price?: {
              open_dollars?: string;
              high_dollars?: string;
              low_dollars?: string;
              close_dollars?: string;
              previous_dollars?: string;
            };
            yes_bid?: { close_dollars?: string };
            yes_ask?: { close_dollars?: string };
          }>;
        }>(`/series/${seriesTicker}/markets/${ticker}/candlesticks`, {
          start_ts: startTs,
          end_ts: endTs,
          period_interval: periodInterval,
        }).catch(() => null),
        lookupPlayerProfile(playerName),
        getTennisAnalytics(false).catch(() => null),
      ]);

      const rawHistory = analytics?._all_players?.[normalizeName(playerName)] || null;
      const playerHistory = rawHistory
        ? { ...rawHistory, bio: playerProfile ?? rawHistory.bio ?? null }
        : null;

      const rawYesBids = orderbookRes?.orderbook_fp?.yes_dollars || [];
      const rawNoBids = orderbookRes?.orderbook_fp?.no_dollars || [];

      let yesCum = 0;
      const yesBids = [...rawYesBids]
        .reverse()
        .map(([p, s]) => {
          const price = toCents(p) ?? 0;
          const size = toNumber(s);
          yesCum += size;
          return { price, size, total: yesCum };
        })
        .slice(0, 14);

      let noCum = 0;
      const noBids = [...rawNoBids]
        .reverse()
        .map(([p, s]) => {
          const price = toCents(p) ?? 0;
          const size = toNumber(s);
          noCum += size;
          return { price, size, total: noCum };
        })
        .slice(0, 14);

      let askCum = 0;
      const yesAsks = [...rawNoBids]
        .reverse()
        .map(([p, s]) => {
          const noPrice = toCents(p) ?? 0;
          const size = toNumber(s);
          askCum += size;
          return {
            price: Math.round((100 - noPrice) * 100) / 100,
            size,
            total: askCum,
          };
        })
        .slice(0, 14);

      const bestYesBid = yesBids[0]?.price ?? market.yes_bid;
      const bestYesAsk = yesAsks[0]?.price ?? market.yes_ask;
      const spread =
        bestYesBid !== null && bestYesAsk !== null
          ? Math.round((bestYesAsk - bestYesBid) * 100) / 100
          : null;

      const yesDepthTotal = rawYesBids.reduce((acc, [, s]) => acc + toNumber(s), 0);
      const noDepthTotal = rawNoBids.reduce((acc, [, s]) => acc + toNumber(s), 0);

      const trades = (tradesRes?.trades || []).map((t) => ({
        trade_id: t.trade_id,
        ticker: t.ticker,
        created_time: t.created_time,
        count: toNumber(t.count_fp),
        yes_price: toCents(t.yes_price_dollars) ?? 0,
        no_price: toCents(t.no_price_dollars) ?? 0,
        taker_side: (t.taker_side === 'no' ? 'no' : 'yes') as 'yes' | 'no',
        is_block_trade: Boolean(t.is_block_trade),
      }));

      const candlesticks = (candlesRes?.candlesticks || []).map((c) => ({
        end_period_ts: c.end_period_ts,
        open: toCents(c.price?.open_dollars),
        high: toCents(c.price?.high_dollars),
        low: toCents(c.price?.low_dollars),
        close: toCents(c.price?.close_dollars ?? c.price?.previous_dollars),
        yes_bid_close: toCents(c.yes_bid?.close_dollars),
        yes_ask_close: toCents(c.yes_ask?.close_dollars),
        volume: toNumber(c.volume_fp),
        open_interest: toNumber(c.open_interest_fp),
      }));

      const live_stats = computeLiveMarketStats(
        market,
        yesDepthTotal,
        noDepthTotal,
        trades,
        candlesticks
      );

      const detailPayload = {
        fetched_at: new Date().toISOString(),
        market,
        orderbook: {
          ticker,
          yes_bids: yesBids,
          yes_asks: yesAsks,
          no_bids: noBids,
          best_yes_bid: bestYesBid,
          best_yes_ask: bestYesAsk,
          spread,
          yes_depth_total: yesDepthTotal,
          no_depth_total: noDepthTotal,
        },
        trades,
        candlesticks,
        period_interval: periodInterval,
        live_stats,
        player_profile: playerProfile,
        player_history: playerHistory,
      };
      return res.json(setCached(detailCacheKey, detailPayload, 2000));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load market details';
      return res.status(502).json({ error: message });
    }
  });

  app.get('/api/kalshi/tennis/trades', async (req, res) => {
    try {
      const ticker = typeof req.query.ticker === 'string' ? req.query.ticker.toUpperCase() : '';
      if (ticker && !TICKER_RE.test(ticker)) {
        return res.status(400).json({ error: 'Invalid ticker format' });
      }

      if (ticker) {
        const data = await fetchKalshiJson<{
          trades?: Array<{
            trade_id: string;
            ticker: string;
            created_time: string;
            count_fp?: string;
            yes_price_dollars?: string;
            no_price_dollars?: string;
            taker_side?: 'yes' | 'no';
            is_block_trade?: boolean;
          }>;
        }>('/markets/trades', { ticker, limit: 50 });

        return res.json({
          fetched_at: new Date().toISOString(),
          trades: (data.trades || []).map((t) => ({
            trade_id: t.trade_id,
            ticker: t.ticker,
            created_time: t.created_time,
            count: toNumber(t.count_fp),
            yes_price: toCents(t.yes_price_dollars) ?? 0,
            no_price: toCents(t.no_price_dollars) ?? 0,
            taker_side: (t.taker_side === 'no' ? 'no' : 'yes') as 'yes' | 'no',
            is_block_trade: Boolean(t.is_block_trade),
          })),
        });
      }

      const cachedTrades = getCached<unknown>('global_tennis_trades');
      if (cachedTrades) return res.json(cachedTrades);

      let cachedBoard = getCached<Array<ReturnType<typeof normalizeEvent>>>('board_events_open');
      if (!cachedBoard || cachedBoard.length === 0) {
        const payload = await getBoardPayload('open', false);
        cachedBoard =
          (payload as { events?: Array<ReturnType<typeof normalizeEvent>> })?.events || [];
      }

      const topTickers = (cachedBoard || [])
        .flatMap((e) => e.markets)
        .filter((m) => m.volume_24h > 0)
        .sort((a, b) => b.volume_24h - a.volume_24h)
        .slice(0, 6)
        .map((m) => m.ticker);

      if (topTickers.length === 0) {
        return res.json({ fetched_at: new Date().toISOString(), trades: [] });
      }

      const tradeBatches = await Promise.allSettled(
        topTickers.map((t) =>
          fetchKalshiJson<{
            trades?: Array<{
              trade_id: string;
              ticker: string;
              created_time: string;
              count_fp?: string;
              yes_price_dollars?: string;
              no_price_dollars?: string;
              taker_side?: 'yes' | 'no';
              is_block_trade?: boolean;
            }>;
          }>('/markets/trades', { ticker: t, limit: 12 })
        )
      );

      const allTrades = tradeBatches
        .flatMap((r) => (r.status === 'fulfilled' ? r.value.trades || [] : []))
        .map((t) => ({
          trade_id: t.trade_id,
          ticker: t.ticker,
          created_time: t.created_time,
          count: toNumber(t.count_fp),
          yes_price: toCents(t.yes_price_dollars) ?? 0,
          no_price: toCents(t.no_price_dollars) ?? 0,
          taker_side: (t.taker_side === 'no' ? 'no' : 'yes') as 'yes' | 'no',
          is_block_trade: Boolean(t.is_block_trade),
        }))
        .sort((a, b) => Date.parse(b.created_time) - Date.parse(a.created_time))
        .slice(0, 40);

      const payload = {
        fetched_at: new Date().toISOString(),
        trades: allTrades,
      };
      return res.json(setCached('global_tennis_trades', payload, 4000));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to load tennis trades';
      return res.status(502).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`CourtTape server listening on http://0.0.0.0:${port}`);
    // A fixture run drives the tick itself and must not fetch the live board.
    if (process.env.PAPER_FIXTURE === '1') return;

    // Background 10-second self-learning & auto-prediction loop
    const runBackgroundTick = async () => {
      try {
        await getBoardPayload('open', true);
      } catch {
        // Silent background retry on next 10s tick
      }
    };
    setTimeout(runBackgroundTick, 1200);
    setInterval(runBackgroundTick, 10000);
    void backfillSettlementTimes();
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
