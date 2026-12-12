"""Pre-entry quote signals for closed paper fills.

Every scan now appends a row per market to market_history. This script joins
those snapshots to closed paper fills and prints four tables: price drift,
spread change, depth change and time to close. Each table is split by entry
time, so a rule can be chosen on the fit half and scored once on the test half.

Definitions (all on the side the bot bought, in that contract's cents):

- ref    = newest snapshot at least 15 minutes before entry (configurable).
- near   = newest snapshot at or before entry.
- drift  = side mid at near - side mid at ref. Positive means the price rose
           before entry, so the bot bought after the move.
- spread change = spread at near - spread at ref. Positive means a wider book.
- depth change  = depth on the bought side at near - at ref, in contracts.
- time to close = minutes from entry to the expected expiry shown at near.
                  This field is known before entry. The final close_time is not
                  used, because it is known only after the match and leaks.

Eligible fill: a closed fill whose market has a snapshot at least 15 minutes
before opened_at. A fill without such a snapshot is not counted.

Win = realized_pnl_cents > 0, the same definition as the volume audit. The
accepted-book tables apply a copy of the shipped entry gate, so their baseline
is the 81.1% book rather than the full paper book.

Run: python3 scripts/market-history-signals.py [history] [portfolio]
  history   data/market_history.jsonl, a JSON array, or a saved response from
            /api/kalshi/tennis/market-history. Default: data/market_history.jsonl
  portfolio data/paper_portfolio.json. Default: data/paper_portfolio.json

Output: out/market-history-signals-<day>.json
"""

import datetime
import json
import math
import sys

HISTORY = sys.argv[1] if len(sys.argv) > 1 else 'data/market_history.jsonl'
PAPER = sys.argv[2] if len(sys.argv) > 2 else 'data/paper_portfolio.json'
LEAD_MINUTES = 15
OUT = 'out/market-history-signals-%s.json' % datetime.date.today().isoformat()

FIT_SHARE = 0.7
CLOSED = ('exited_tp', 'exited_sl', 'exited_trail', 'exited_timeout', 'settled_win', 'settled_loss')


def load_history(path):
    try:
        text = open(path).read().strip()
    except FileNotFoundError:
        print('history file not found: %s' % path)
        return []
    if not text:
        return []
    if path.endswith('.jsonl'):
        rows = []
        for line in text.splitlines():
            if not line.strip():
                continue
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
        return rows
    data = json.loads(text)
    if isinstance(data, list):
        return data
    for key in ('rows', 'recent'):
        if isinstance(data.get(key), list):
            return data[key]
    return []


def ms(value):
    if value is None:
        return None
    if isinstance(value, (int, float)):
        return int(value)
    try:
        return int(datetime.datetime.fromisoformat(str(value).replace('Z', '+00:00')).timestamp() * 1000)
    except ValueError:
        return None


def iso_minutes_later(start_ms, iso_text):
    end = ms(iso_text)
    if end is None or start_ms is None:
        return None
    return (end - start_ms) / 60000.0


def side_mid(row, side):
    bid, ask = row.get('bid'), row.get('ask')
    if bid is None or ask is None:
        return None
    mid = (float(bid) + float(ask)) / 2.0
    return mid if side == 'yes' else 100.0 - mid


def side_depth(row, side):
    key = 'ask_depth' if side == 'yes' else 'bid_depth'
    value = row.get(key)
    return None if value is None else float(value)


def is_doubles(fill):
    return 'DOUBLES' in (fill.get('series_ticker') or '').upper()


def lane(fill):
    if fill.get('entry_lane'):
        return fill['entry_lane']
    if str(fill.get('id', '')).startswith('paper_arb'):
        return 'arb'
    if 'Cross-Feed Arbitrage' in (fill.get('rationale') or ''):
        return 'arb'
    return 'value'


def accepted(fill):
    """Copy of the shipped entry gate, used only to label book membership."""
    price = fill.get('entry_price_cents')
    fair = fill.get('model_fair_prob')
    if price is None or fair is None:
        return False
    price, fair = float(price), float(fair)
    edge = float(fill.get('edge_at_entry_cents') or 0)
    if is_doubles(fill):
        return False
    l = lane(fill)
    if l == 'momentum':
        return True
    if l == 'anytime-profit':
        return price >= 40 and fair >= 55
    if not (40 <= price <= 85):
        return False
    if edge > 20 or (price < 50 and edge > 10):
        return False
    if fair - price < 0:
        return False
    floor = 5 if fill.get('tour_group') == 'ITF' else 7.5
    if edge < floor:
        return False
    if l == 'arb':
        return fill.get('tour_group') == 'ITF' and fair >= 55
    if l == 'value':
        return fair >= 68
    return False


def wilson(w, n):
    if not n:
        return None
    z = 1.959963984540054
    p = w / float(n)
    d = 1 + z * z / n
    c = p + z * z / (2 * n)
    s = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return [round(100 * (c - s) / d, 1), round(100 * (c + s) / d, 1)]


def stats(rs):
    n = len(rs)
    w = sum(1 for x in rs if x['won'])
    return {
        'n': n,
        'wins': w,
        'losses': n - w,
        'win_rate_pct': round(100.0 * w / n, 1) if n else None,
        'wilson_95': wilson(w, n),
    }


def fmt(s):
    if not s['n']:
        return 'n=0'
    return 'n=%3d %2d-%2d %5.1f%%' % (s['n'], s['wins'], s['losses'], s['win_rate_pct'])


# --- load -------------------------------------------------------------------
history = [r for r in load_history(HISTORY) if r.get('market_ticker') and ms(r.get('ts')) is not None]
by_ticker = {}
for r in history:
    by_ticker.setdefault(r['market_ticker'], []).append(r)
for rows in by_ticker.values():
    rows.sort(key=lambda r: ms(r['ts']))

paper = json.load(open(PAPER))
fills = [
    p for p in (paper.get('closed_positions') or [])
    if p.get('status') in CLOSED and p.get('opened_at') and p.get('realized_pnl_cents') is not None
]

joined, skipped_no_snapshot, skipped_fields = [], 0, 0
for fill in fills:
    opened = ms(fill['opened_at'])
    rows = by_ticker.get(fill.get('market_ticker'), [])
    if opened is None or not rows:
        skipped_no_snapshot += 1
        continue
    side = fill.get('side')
    if side not in ('yes', 'no'):
        skipped_fields += 1
        continue
    lead_ms = LEAD_MINUTES * 60000
    ref_candidates = [r for r in rows if ms(r['ts']) <= opened - lead_ms]
    near_candidates = [r for r in rows if ms(r['ts']) <= opened]
    if not ref_candidates:
        skipped_no_snapshot += 1
        continue
    ref, near = ref_candidates[-1], near_candidates[-1]
    mid_ref, mid_near = side_mid(ref, side), side_mid(near, side)
    spread_ref, spread_near = ref.get('spread'), near.get('spread')
    depth_ref, depth_near = side_depth(ref, side), side_depth(near, side)
    if mid_ref is None or mid_near is None:
        skipped_fields += 1
        continue
    expiry = near.get('expected_expiration_time')
    minutes = iso_minutes_later(opened, expiry) if expiry else None
    drift = mid_near - mid_ref
    spread_change = None if spread_ref is None or spread_near is None else float(spread_near) - float(spread_ref)
    depth_change = None if depth_ref is None or depth_near is None else depth_near - depth_ref
    joined.append({
        'fill': fill,
        'won': float(fill['realized_pnl_cents']) > 0,
        'opened_at': fill['opened_at'],
        'accepted': accepted(fill),
        'drift': round(drift, 2),
        'spread_change': None if spread_change is None else round(spread_change, 2),
        'depth_change': None if depth_change is None else round(depth_change, 1),
        'minutes_to_close': None if minutes is None else round(minutes, 1),
        'lead_minutes': round((opened - ms(ref['ts'])) / 60000.0, 1),
    })

joined.sort(key=lambda x: x['opened_at'])
cut = int(len(joined) * FIT_SHARE)
fit, test = joined[:cut], joined[cut:]

BANDS = {
    'drift': (
        [('< -10', -1000, -10), ('-10..-5', -10, -5), ('-5..0', -5, 0), ('0..5', 0, 5), ('5..10', 5, 10), ('10+', 10, 1000)],
        'price drift before entry, cents',
    ),
    'spread_change': (
        [('< -2', -1000, -2), ('-2..0', -2, 0), ('0..2', 0, 2), ('2+', 2, 1000)],
        'spread change before entry, cents',
    ),
    'depth_change': (
        [('< -50', -100000, -50), ('-50..0', -50, 0), ('0..50', 0, 50), ('50+', 50, 100000)],
        'bought-side depth change, contracts',
    ),
    'minutes_to_close': (
        [('< 30', -100000, 30), ('30..60', 30, 60), ('60..120', 60, 120), ('120..240', 120, 240), ('240+', 240, 100000)],
        'minutes from entry to expected expiry',
    ),
}


def table(key, rows):
    bands, _ = BANDS[key]
    out = []
    for label, lo, hi in bands:
        group = [x for x in rows if x[key] is not None and lo <= x[key] < hi]
        f = [x for x in fit if x in group]
        t = [x for x in test if x in group]
        out.append({'band': label, 'fit': stats(f), 'test': stats(t)})
    return out


report = {
    'generated_at': datetime.datetime.now(datetime.UTC).isoformat(),
    'history_file': HISTORY,
    'paper_file': PAPER,
    'lead_minutes': LEAD_MINUTES,
    'history_rows': len(history),
    'history_markets': len(by_ticker),
    'closed_fills': len(fills),
    'eligible_fills': len(joined),
    'skipped_without_snapshot': skipped_no_snapshot,
    'skipped_missing_fields': skipped_fields,
    'split': {
        'fit_fills': len(fit),
        'test_fills': len(test),
        'fit_end': fit[-1]['opened_at'] if fit else None,
        'test_start': test[0]['opened_at'] if test else None,
    },
    'baseline_all': {'fit': stats(fit), 'test': stats(test)},
    'baseline_accepted': {
        'fit': stats([x for x in fit if x['accepted']]),
        'test': stats([x for x in test if x['accepted']]),
    },
    'tables_all': {},
    'tables_accepted': {},
    'definitions': {
        'drift': 'side mid at entry minus side mid at the reference snapshot; positive means the price rose before entry',
        'spread_change': 'spread at entry minus spread at the reference snapshot; positive means a wider book',
        'depth_change': 'contracts on the bought side at entry minus at the reference snapshot',
        'minutes_to_close': 'minutes from opened_at to expected_expiration_time shown at entry; final close_time is not used',
        'reference': 'newest snapshot at least %d minutes before entry' % LEAD_MINUTES,
        'win': 'realized_pnl_cents > 0',
        'accepted': 'copy of the shipped entry gate (doubles skipped, price 40-85c, confidence and edge floors)',
    },
}
for key in BANDS:
    report['tables_all'][key] = table(key, joined)
    report['tables_accepted'][key] = table(key, [x for x in joined if x['accepted']])

# --- print ------------------------------------------------------------------
print('history rows %d, markets %d | closed fills %d | eligible %d (fit %d, test %d)' % (
    len(history), len(by_ticker), len(fills), len(joined), len(fit), len(test)))
print('skipped: no snapshot 15+ min before entry %d, missing quote fields %d' % (
    skipped_no_snapshot, skipped_fields))
print('baseline all      fit %s | test %s' % (fmt(report['baseline_all']['fit']), fmt(report['baseline_all']['test'])))
print('baseline accepted fit %s | test %s' % (fmt(report['baseline_accepted']['fit']), fmt(report['baseline_accepted']['test'])))

for key, (bands, label) in BANDS.items():
    for title, rows in (('all joined fills', joined), ('accepted book', [x for x in joined if x['accepted']])):
        print('\n%s, %s (%s)' % (key, label, title))
        if not rows:
            print('  no fills')
            continue
        print('  %-12s %-22s %-22s' % ('band', 'fit', 'test'))
        for row in table(key, rows):
            print('  %-12s %-22s %-22s' % (row['band'], fmt(row['fit']), fmt(row['test'])))

if not joined:
    print('\nNo eligible fill yet. A fill needs a snapshot at least %d minutes before entry.' % LEAD_MINUTES)
    print('The first 30 eligible fills with pre-entry history should exist around 14 Dec.')

json.dump(report, open(OUT, 'w'), indent=2)
print('\nwrote', OUT)
