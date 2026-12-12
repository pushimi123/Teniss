export type TourGroup =
  | 'ATP'
  | 'WTA'
  | 'Challenger'
  | 'ITF'
  | 'Team & Exhibition'
  | 'Grand Slam & Futures'
  | 'Other';

export interface KalshiMarket {
  ticker: string;
  event_ticker: string;
  series_ticker: string;
  title: string;
  subtitle: string;
  yes_sub_title: string;
  no_sub_title: string;
  status: string;
  result: string;
  yes_bid: number | null;
  yes_ask: number | null;
  no_bid: number | null;
  no_ask: number | null;
  last_price: number | null;
  previous_price: number | null;
  price_delta: number | null;
  yes_bid_size: number;
  yes_ask_size: number;
  volume: number;
  volume_24h: number;
  open_interest: number;
  open_time: string | null;
  close_time: string | null;
  expected_expiration_time: string | null;
  updated_time: string | null;
  rules_primary: string;
}

export interface PlayerStatSnapshot {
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

export interface SuggestedOddsTarget {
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

export interface PercentageSurgeAlert {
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

export interface EspnLiveStatLine {
  aces: number | null;
  double_faults: number | null;
  break_points_won: number | null;
  break_points_faced: number | null;
  break_points_saved: number | null;
  service_games_won: number | null;
  first_serve_pct: number | null;
}

export interface EspnMatchStatsPayload {
  event_id: string;
  event_name: string;
  competition_id: string;
  date: string;
  fetched_at: string;
  adjustment: number;
  summary: string;
  players: Array<{ name: string; stats: EspnLiveStatLine }>;
}

export interface AutoEventPrediction {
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

export interface KalshiEvent {
  event_ticker: string;
  series_ticker: string;
  series_title: string;
  tour_group: TourGroup;
  title: string;
  sub_title: string;
  strike_date: string | null;
  last_updated_ts: string | null;
  total_volume: number;
  total_volume_24h: number;
  total_open_interest: number;
  markets: KalshiMarket[];
  auto_prediction?: AutoEventPrediction | null;
  // Why the last scan did not take a live pick on this event. Comes from the
  // confidence gate, for example { blocker: 'confidence-27.5-below-60' }.
  gate_blocker?: { event_ticker: string; market_ticker: string; fair_prob: number; blocker: string } | null;
}

export interface KalshiSeries {
  ticker: string;
  title: string;
  category: string;
  tags: string[];
  frequency: string;
  last_updated_ts: string | null;
  tour_group: TourGroup;
  is_match_series: boolean;
  open_event_count?: number;
}

export interface OrderbookLevel {
  price: number;
  size: number;
  total: number;
}

export interface KalshiOrderbook {
  ticker: string;
  yes_bids: OrderbookLevel[];
  yes_asks: OrderbookLevel[];
  no_bids: OrderbookLevel[];
  best_yes_bid: number | null;
  best_yes_ask: number | null;
  spread: number | null;
  yes_depth_total: number;
  no_depth_total: number;
}

export interface KalshiTrade {
  trade_id: string;
  ticker: string;
  created_time: string;
  count: number;
  yes_price: number;
  no_price: number;
  taker_side: 'yes' | 'no';
  is_block_trade: boolean;
}

export interface KalshiCandle {
  end_period_ts: number;
  open: number | null;
  high: number | null;
  low: number | null;
  close: number | null;
  yes_bid_close: number | null;
  yes_ask_close: number | null;
  volume: number;
  open_interest: number;
}

export interface LiveMarketStats {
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

export interface PlayerBioProfile {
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

export interface HeadToHeadEncounter {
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

export interface PlayerRecentMatchItem {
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

export interface TennisBoardResponse {
  fetched_at: string;
  source: string;
  events: KalshiEvent[];
  summary: {
    open_events: number;
    open_markets: number;
    total_volume_24h: number;
    total_open_interest: number;
    active_series_count: number;
  };
  learning_summary?: {
    graded_count: number;
    correct_count: number;
    wrong_count: number;
    pending_count: number;
    accuracy_pct: number | null;
    learning_updates: number;
  };
}

export interface MarketDetailResponse {
  fetched_at: string;
  market: KalshiMarket;
  orderbook: KalshiOrderbook;
  trades: KalshiTrade[];
  candlesticks: KalshiCandle[];
  period_interval: number;
  live_stats: LiveMarketStats;
  player_profile: PlayerBioProfile | null;
  player_history: PlayerHistoryStat | null;
}

export interface CalibrationBucket {
  bucket: string;
  midpoint: number;
  predicted_avg: number;
  actual_win_rate: number;
  sample_size: number;
  bias: number;
}

export interface TourStat {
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

export type SurfaceCategory = 'Clay' | 'Hard' | 'Grass' | 'Indoor Hard' | 'Unknown';

export interface PlayerSurfaceStatBreakdown {
  elo: number;
  matches: number;
  wins: number;
  losses: number;
  win_rate: number | null;
}

export interface PlayerSurfaceStats {
  clay: PlayerSurfaceStatBreakdown;
  hard: PlayerSurfaceStatBreakdown;
  grass: PlayerSurfaceStatBreakdown;
  indoor_hard: PlayerSurfaceStatBreakdown;
  specialist_surface?: 'Clay' | 'Hard' | 'Grass' | 'Indoor Hard' | null;
  specialist_advantage_elo?: number | null;
}

export interface PlayerHistoryStat {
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

export interface SettledMatchSummary {
  event_ticker: string;
  series_ticker: string;
  series_title: string;
  tour_group: TourGroup;
  title: string;
  winner: string;
  loser: string;
  winner_ticker: string | null;
  is_walkover: boolean;
  total_volume: number;
  settled_ts: string | null;
  winner_pre_match_prob: number | null;
  loser_pre_match_prob: number | null;
  in_play_swing: number | null;
  is_upset: boolean | null;
}

export interface TennisAnalyticsResponse {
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
}

export interface PredictionGroundingSource {
  title: string;
  uri: string;
}

export interface PredictionAngleSignal {
  angle: string;
  detail: string;
  favors: string;
  weight: 'High' | 'Medium' | 'Low';
}

export interface WinProbTrendPoint {
  ts: number;
  label: string;
  model_prob_a: number;
  kalshi_prob_a: number;
  edge_a: number;
}

export interface PlayerServeStats {
  first_serve_pct: number | null;
  first_serve_win_pct: number | null;
  second_serve_win_pct: number | null;
  aces_per_match: number | null;
  double_faults_per_match: number | null;
  service_hold_pct: number | null;
}

export interface PlayerReturnStats {
  first_serve_return_win_pct: number | null;
  second_serve_return_win_pct: number | null;
  break_points_converted_pct: number | null;
  break_points_saved_pct: number | null;
  return_games_won_pct: number | null;
}

export interface PlayerSurfaceRecord {
  surface: string;
  surface_wins: number | null;
  surface_losses: number | null;
  surface_win_pct: number | null;
  tiebreak_win_pct: number | null;
  deciding_set_win_pct: number | null;
}

export interface PlayerIntelProfile {
  serve: PlayerServeStats;
  return_stats: PlayerReturnStats;
  surface: PlayerSurfaceRecord;
  recent_news: string[];
  fatigue_and_schedule_rating?: 'Fresh' | 'Normal' | 'Fatigued' | 'Heavy Load' | null;
  injury_status?: string | null;
}

export interface ConfidenceDriver {
  label: string;
  detail: string;
  impact: 'positive' | 'negative' | 'neutral';
}

export interface PredictionConfidenceMeter {
  rating: 'Low' | 'Medium' | 'High';
  score: number; // 0 to 100
  z_score: number; // e.g. 2.1 standard errors
  p_value_approx: number; // e.g. 0.035
  market_variance_cents: number; // absolute cents difference between model fair and Kalshi
  sample_size_learned: number;
  tour_variance_penalty: number;
  signal_agreement_count: number;
  total_signals_tested: number;
  verdict_summary: string;
  drivers: ConfidenceDriver[];
}

export interface PlayerFatigueTravel {
  matches_last_7d: number;
  matches_last_14d: number;
  days_since_last_match: number | null;
  recent_tournaments: string[];
  fatigue_rating: 'Fresh' | 'Normal' | 'Fatigued' | 'Heavy Load';
  travel_note: string;
}

export interface VerifiedSourceItem {
  title: string;
  uri: string;
  category: string;
}

export interface MatchIntel {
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

export interface MatchPredictionResponse {
  generated_at: string;
  event_ticker: string;
  title: string;
  tour_group: TourGroup;
  in_play_progression?: 'Pre-Match Prior' | 'In-Play Dynamic' | 'Late Match Settlement';
  live_score?: string | null;
  match_state?: 'pre' | 'in' | 'post' | null;
  espn_match_stats?: EspnMatchStatsPayload | null;
  pre_match_form_adjustment?: number;
  confidence_meter?: PredictionConfidenceMeter;
  match_intel?: MatchIntel;
  suggested_odds?: SuggestedOddsTarget;
  surge_alert?: PercentageSurgeAlert | null;
  verified_sources?: VerifiedSourceItem[];
  player_a: {
    name: string;
    ticker: string;
    kalshi_implied_prob: number;
    independent_model_prob: number;
    ai_predicted_prob: number | null;
    blended_fair_prob: number;
    edge_cents: number;
    historical_record: PlayerHistoryStat | null;
    bio: PlayerBioProfile | null;
    live_stats: LiveMarketStats | null;
    intel?: PlayerIntelProfile | null;
  };
  player_b: {
    name: string;
    ticker: string;
    kalshi_implied_prob: number;
    independent_model_prob: number;
    ai_predicted_prob: number | null;
    blended_fair_prob: number;
    edge_cents: number;
    historical_record: PlayerHistoryStat | null;
    bio: PlayerBioProfile | null;
    live_stats: LiveMarketStats | null;
    intel?: PlayerIntelProfile | null;
  };
  h2h?: {
    player_a_wins: number;
    player_b_wins: number;
    previous_encounters: HeadToHeadEncounter[];
    player_a_recent_matches: PlayerRecentMatchItem[];
    player_b_recent_matches: PlayerRecentMatchItem[];
  };
  win_prob_trend_1h?: WinProbTrendPoint[];
  variance_profile: {
    variance_tier: 'High Volatility' | 'Elevated' | 'Moderate';
    tour_upset_rate: number | null;
    tour_avg_swing: number | null;
    tour_walkover_rate: number | null;
    bucket_label: string;
    bucket_bias: number;
    historical_brier_score: number | null;
    sample_matches_learned: number;
  };
  independent_angles: PredictionAngleSignal[];
  ai_analysis: {
    status: 'ok' | 'error';
    model: string;
    predicted_winner: string | null;
    confidence_tier: 'High' | 'Moderate' | 'Lean' | 'Toss-up' | null;
    summary: string;
    surface_and_conditions: string | null;
    form_and_h2h: string | null;
    style_and_serve_return: string | null;
    injury_and_schedule_notes: string | null;
    key_factors: Array<{
      factor: string;
      favors: string;
      impact: 'High' | 'Medium' | 'Low';
    }>;
    sources: PredictionGroundingSource[];
    error_message?: string;
  };
}

export interface FeatureWeightInfo {
  key: string;
  label: string;
  initial_weight: number;
  current_weight: number;
  delta: number;
}

export interface TrackedPredictionRecord {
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
  match_state?: string | null;
  live_score?: string | null;
  status: 'pending' | 'right' | 'wrong' | 'walkover';
  actual_winner: string | null;
  brier_error: number | null;
  kalshi_brier_error: number | null;
  created_at: string;
  updated_at: string;
  graded_at: string | null;
  // True on the first pre-match prediction, the only row the yardstick scores.
  scored?: boolean;
  scored_at?: string | null;
  source: 'live_auto';
}

export interface PredictionLedgerResponse {
  updated_at: string;
  summary: {
    total_predictions: number;
    pending_count: number;
    graded_count: number;
    right_count: number;
    wrong_count: number;
    walkover_count: number;
    accuracy_pct: number | null;
    kalshi_baseline_accuracy_pct: number | null;
    avg_brier_error: number | null;
    kalshi_avg_brier_error: number | null;
    current_streak: string;
    learning_updates: number;
  };
  // The scored live rate: flag-true rows joined to a settled event and a
  // finished feed match, one row per event. Same rule as
  // /api/kalshi/tennis/predictions/scored. The summary counts every graded row.
  scored_live: {
    rule: string;
    ledger_rows_total: number;
    graded_rows: number;
    scored_true_rows: number;
    scored_false_rows: number;
    unflagged_rows: number;
    joined_rows: number;
    eligible_rows: number;
    post_start_rows: number;
    flag_true_post_start_rows: number;
    duplicate_rows_dropped: number;
    wins: number;
    losses: number;
    win_rate_pct: number | null;
    brier: number | null;
    n: number;
  };
  weights: FeatureWeightInfo[];
  accuracy_trend: Array<{
    step: number;
    label: string;
    model_accuracy: number;
    kalshi_accuracy: number;
  }>;
  records: TrackedPredictionRecord[];
}

export type PaperPositionStatus =
  | 'open'
  | 'settled_win'
  | 'settled_loss'
  | 'exited_tp'
  | 'exited_sl'
  | 'exited_trail'
  | 'exited_timeout'
  | 'void_refund';

export interface PaperPosition {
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
  settlement_error?: string | null;
  hold_reason?: string | null;
  peak_bid_cents?: number | null;
  trailing_stop_cents?: number | null;
}

export interface PaperEquityPoint {
  ts: string;
  equity_cents: number;
  cash_cents: number;
  unrealized_cents: number;
  realized_pnl_cents: number;
}

export type PaperTradeAction =
  | 'BUY'
  | 'TAKE_PROFIT'
  | 'STOP_LOSS'
  | 'TIMEOUT_EXIT'
  | 'TRAILING_STOP'
  | 'SETTLED_WIN'
  | 'SETTLED_LOSS'
  | 'VOID_REFUND';

export interface PaperTradeExecution {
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

export interface CrossFeedArbitrageOpportunity {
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

// Real match results for one rule set. wins counts a stored result equal to
// the side; hold_pnl_cents is the payout if every settled fill were held.
export interface GateSettlementStats {
  fills: number;
  settled: number;
  wins: number;
  losses: number;
  win_rate_pct: number;
  price_implied_pct: number;
  hold_pnl_cents: number;
}

export interface PaperPortfolioResponse {
  bot_enabled: boolean;
  execution_mode?: 'resting_limit_maker' | 'market_taker';
  starting_bankroll_cents: number;
  cash_cents: number;
  open_cost_cents: number;
  open_market_value_cents: number;
  book_equity_cents: number;
  max_deploy_cents: number;
  deploy_room_cents: number;
  total_equity_cents: number;
  realized_pnl_cents: number;
  unrealized_pnl_cents: number;
  net_pnl_cents: number;
  roi_pct: number;
  total_fees_cents: number;
  // Win rate of the closed fills the current entry rules would accept, replayed
  // from the stored book. The page win rate is history and stays as it is.
  gate_win_rate?: {
    rule: string;
    execution_note?: string;
    basis: string;
    settlement_note?: string;
    all_fills: { fills: number; wins: number; losses: number; win_rate_pct: number };
    accepted_all_lanes: { fills: number; wins: number; losses: number; win_rate_pct: number };
    note: string;
    // Real match results from the closed book, not a P&L replay.
    settlement?: {
      source: string;
      new_gate: GateSettlementStats;
      old_gate: GateSettlementStats;
      all_fills: GateSettlementStats;
      note: string;
    };
  };
  deposits?: Array<{ at: string; amount_cents: number; note: string }>;
  total_deposits_cents?: number;
  maker_stats?: {
    maker_orders_count: number;
    taker_orders_count: number;
    fees_saved_cents: number;
    spread_captured_cents: number;
  };
  arbitrage_stats?: {
    total_detected: number;
    total_executed: number;
    total_profit_cents: number;
    active_opportunities: CrossFeedArbitrageOpportunity[];
  };
  // Per-band exit tags on arb fills. first_settlement stays null until a live
  // entry priced 30¢ or higher lands.
  arb_exit_tags?: {
    arb_positions: number;
    settlement_count: number;
    maker_count: number;
    // Rows opened before the rule kept no tag. They are included in
    // settlement_count and are managed as settlement holds.
    legacy_settlement_count?: number;
    untagged_count: number;
    first_settlement: {
      market_ticker: string;
      event_ticker: string;
      player_name: string;
      entry_price_cents: number;
      contracts: number;
      exit_style: 'settlement' | 'maker';
      opened_at: string;
      status: string;
      realized_pnl_cents: number | null;
    } | null;
  };
  open_positions: PaperPosition[];
  closed_positions: PaperPosition[];
  trade_history: PaperTradeExecution[];
  archive_stats?: {
    archived_positions: number;
    archived_snapshots: number;
    archive_file: string;
  };
  stats: {
    total_trades: number;
    // Every stored row, so the page can prove that nothing was trimmed.
    closed_count: number;
    total_executions: number;
    open_count: number;
    wins: number;
    losses: number;
    // Take-profit exits that closed above the entry price. They are inside
    // wins, not outside it.
    take_profit_wins: number;
    // Void refunds and break-even exits. They are neither a win nor a loss.
    break_even: number;
    early_tp: number;
    early_sl: number;
    voids: number;
    win_rate_pct: number | null;
    profit_factor: number | null;
  };
  equity_curve: PaperEquityPoint[];
  rules: {
    max_open_positions: number;
    max_deployed_pct: number;
    max_risk_per_trade_pct: number;
    min_ask_edge_cents: number;
    min_expected_roi_pct: number;
    instant_min_net_ev_cents?: number;
    max_spread_cents: number;
    price_range_cents: [number, number];
    anytime_min_fair_prob?: number;
    anytime_min_bid_edge_cents?: number;
    anytime_max_price_cents?: number;
    value_lane_enabled?: boolean;
    arb_lane_enabled?: boolean;
    arb_min_edge_cents?: number;
    // Entry floor and edge cap from shared/arb-exit-bands.json.
    arb_entry_floor_cents?: number;
    arb_max_edge_cents?: number;
    arb_price_range_cents?: [number, number];
    arb_max_spread_cents?: number;
    // Minimum gap between the model fair and the entry price.
    min_entry_margin_cents?: number;
    // The model must rate the side a favourite at this percentage or more.
    min_model_fair_prob?: number;
    arb_exit_bands?: Array<{ lo: number; hi: number; exit: 'maker' | 'settlement' }>;
    anytime_enabled?: boolean;
    anytime_live_win_enabled?: boolean;
    anytime_max_spread_cents?: number;
    anytime_min_ask_depth?: number;
    anytime_min_momentum_gain_cents?: number;
    anytime_price_bands?: Array<[number, number]>;
    anytime_max_ask_edge_cents?: number;
    anytime_trigger_valid_ms?: number;
  };
  entry_gates?: string[];
  entry_lanes?: Array<{
    lane: string;
    closed: number;
    wins: number;
    losses: number;
    flat: number;
    realized_pnl_cents: number;
    win_rate_pct: number | null;
  }>;
  // The one-second poll leaves out the closed fills, the executions and the
  // equity curve. This key tells the page when its copy of them is stale.
  history_meta?: {
    key: string;
    closed_count: number;
    total_executions: number;
    equity_points: number;
    last_closed_at: string | null;
    last_execution_at: string | null;
  };
  last_tick_at: string | null;
  last_action_summary: string | null;
}

