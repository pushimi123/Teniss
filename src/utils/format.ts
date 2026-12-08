import type { PlayerStatSnapshot } from '../types/kalshi';

export function formatCents(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return '—';
  const rounded = Math.round(cents * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}¢` : `${rounded.toFixed(1)}¢`;
}

export function formatProb(cents: number | null | undefined): string {
  if (cents === null || cents === undefined || !Number.isFinite(cents)) return '—';
  return `${cents.toFixed(0)}%`;
}

export function formatContracts(num: number | null | undefined): string {
  if (num === null || num === undefined || !Number.isFinite(num)) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
  return Math.round(num).toLocaleString('en-US');
}

export function formatExactContracts(num: number | null | undefined): string {
  if (num === null || num === undefined || !Number.isFinite(num)) return '0';
  return num.toLocaleString('en-US', { maximumFractionDigits: 2 });
}

export function formatUsdShort(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd) || usd <= 0) return '—';
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}k`;
  return `$${Math.round(usd).toLocaleString('en-US')}`;
}

export function formatPlayerStatParts(s: PlayerStatSnapshot | null | undefined): string[] {
  if (!s) return [];
  const parts: string[] = [];
  if (s.rank) {
    parts.push(
      s.ranking_points
        ? `Rank #${s.rank} (${s.ranking_points.toLocaleString('en-US')} pts)`
        : `Rank #${s.rank}`
    );
  } else if (s.career_high_rank) {
    parts.push(`Peak #${s.career_high_rank}`);
  }
  if (s.rank && s.career_high_rank && s.career_high_rank < s.rank) {
    parts.push(`Peak #${s.career_high_rank}`);
  }
  if (s.elo_rating !== null) {
    parts.push(`Elo ${Math.round(s.elo_rating)}`);
  }
  if (s.kalshi_wins + s.kalshi_losses > 0) {
    parts.push(
      `Kalshi ${s.kalshi_wins}W–${s.kalshi_losses}L${s.kalshi_win_rate !== null ? ` (${s.kalshi_win_rate}%)` : ''}`
    );
  }
  if (s.season_wins !== null && s.season_losses !== null) {
    parts.push(
      `Season ${s.season_wins}W–${s.season_losses}L${s.season_titles ? ` · ${s.season_titles} Titles` : ''}`
    );
  }
  if (s.season_prize_usd && s.season_prize_usd > 0) {
    parts.push(`Prize ${formatUsdShort(s.season_prize_usd)}`);
  }
  if (s.age) parts.push(`Age ${s.age}`);
  if (s.height_display) parts.push(s.height_display);
  else if (s.height_inches) parts.push(`${s.height_inches}"`);
  if (s.weight_lbs) parts.push(`${s.weight_lbs} lbs`);
  if (s.hand) parts.push(s.hand);
  if (s.country) parts.push(s.country);
  if (s.debut_year) parts.push(`Pro ${s.debut_year}`);
  if (s.recent_espn_summary) parts.push(`ESPN ${s.recent_espn_summary}`);
  return parts;
}

export function formatClockTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleTimeString('en-US', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function formatShortDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function formatRelativeSeconds(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return `${Math.floor(diffHr / 24)}d ago`;
}
