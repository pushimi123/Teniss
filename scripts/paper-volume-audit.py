"""Why the paper bot makes so few bets, and whether relaxing a gate pays.

Reads the saved /paper/archive response and the live paper snapshot. Rebuilds
the shipped entry gate, then relaxes one gate at a time and scores the extra
fills: win rate, PnL, return on cost, and the two chronological halves. A
relaxation is worth shipping only when the extra fills make money and the
whole set still makes at least as much as the shipped set.

Also tests the "no edge needed" claim on the prediction ledger: buy the
model's pick at the market price, with no fee, and measure the net result.

Run: python3 scripts/paper-volume-audit.py [archive.json] [paper.json]
Output: out/paper-volume-audit-<day>.json
"""
import json
import sys
import collections
import datetime

ARCHIVE = sys.argv[1] if len(sys.argv) > 2 else 'out/paper-archive-live-1211d.json'
PAPER = sys.argv[2] if len(sys.argv) > 2 else 'out/paper-live-1211d.json'
LEDGER = 'data/prediction_ledger.json'
OUT = 'out/paper-volume-audit-%s.json' % datetime.date.today().isoformat()

d = json.load(open(ARCHIVE))
by = {}
for p in d['positions']:
    prev = by.get(p['id'])
    if not prev or str(p.get('closed_at')) > str(prev.get('closed_at')):
        by[p['id']] = p
rows = [
    p for p in by.values()
    if p.get('closed_at') and p.get('status') in
    ('exited_tp', 'exited_sl', 'exited_trail', 'exited_timeout', 'settled_win', 'settled_loss')
]


def lane(p):
    if p.get('entry_lane'):
        return p['entry_lane']
    if str(p['id']).startswith('paper_arb'):
        return 'arb'
    if 'Cross-Feed Arbitrage' in (p.get('rationale') or ''):
        return 'arb'
    return 'value'


price = lambda p: float(p['entry_price_cents'])
fair = lambda p: float(p['model_fair_prob'])
edge = lambda p: float(p.get('edge_at_entry_cents') or 0)
won = lambda p: p['realized_pnl_cents'] > 0
pnl = lambda p: p['realized_pnl_cents']
cost = lambda p: float(p.get('total_cost_cents') or 0)
doubles = lambda p: 'DOUBLES' in (p.get('series_ticker') or '').upper()


def stats(rs):
    n = len(rs)
    w = sum(1 for p in rs if won(p))
    pn = sum(pnl(p) for p in rs)
    c = sum(cost(p) for p in rs)
    return {
        'fills': n,
        'wins': w,
        'losses': n - w,
        'win_rate_pct': round(100.0 * w / n, 1) if n else None,
        'pnl_cents': pn,
        'roi_pct': round(100.0 * pn / c, 1) if c else None,
    }


def halves(rs):
    rs = sorted(rs, key=lambda p: p['opened_at'])
    cut = len(rs) // 2
    return {'first': stats(rs[:cut]), 'second': stats(rs[cut:])}


DEFAULT = {
    'price_floor': 40,
    'price_top': 85,
    'fair_floor': 55,
    'value_fair_floor': 68,
    'edge_floor_itf': 5,
    'edge_floor_other': 7.5,
    'edge_cap': 20,
    'band_edge_cap': 10,
    'band_cap_below': 50,
    'arb_itf_only': True,
    'skip_doubles': True,
    'anytime_price_floor': 40,
    'anytime_fair_floor': 55,
}


def passes(p, cfg):
    l = lane(p)
    pr, f, e = price(p), fair(p), edge(p)
    if cfg['skip_doubles'] and doubles(p):
        return False
    if l == 'momentum':
        return True
    if l == 'anytime-profit':
        return pr >= cfg['anytime_price_floor'] and f >= cfg['anytime_fair_floor']
    if not (cfg['price_floor'] <= pr <= cfg['price_top']):
        return False
    if e > cfg['edge_cap']:
        return False
    if pr < cfg['band_cap_below'] and e > cfg['band_edge_cap']:
        return False
    if f - pr < 0:
        return False
    floor = cfg['edge_floor_itf'] if p.get('tour_group') == 'ITF' else cfg['edge_floor_other']
    if e < floor:
        return False
    if l == 'arb':
        if cfg['arb_itf_only'] and p.get('tour_group') != 'ITF':
            return False
        return f >= cfg['fair_floor']
    if l == 'value':
        return f >= cfg['value_fair_floor']
    return False


base = [p for p in rows if passes(p, DEFAULT)]
base_stats = stats(base)
print('shipped accepted', base_stats)

candidates = [
    ('confidence 68 -> 60', {'value_fair_floor': 60}),
    ('confidence 68 -> 65', {'value_fair_floor': 65}),
    ('fair floor 55 -> 50 (arb)', {'fair_floor': 50}),
    ('fair floor 55 -> 52 (arb)', {'fair_floor': 52}),
    ('price floor 40 -> 35', {'price_floor': 35, 'anytime_price_floor': 35}),
    ('price floor 40 -> 30', {'price_floor': 30, 'anytime_price_floor': 30}),
    ('edge floor 5 -> 3 (ITF)', {'edge_floor_itf': 3}),
    ('edge floor 5 -> 2 (ITF)', {'edge_floor_itf': 2}),
    ('edge floor 5 -> 0 (ITF)', {'edge_floor_itf': 0}),
    ('edge floor 7.5 -> 5 (other)', {'edge_floor_other': 5}),
    ('edge floor 7.5 -> 0 (other)', {'edge_floor_other': 0}),
    ('edge cap 20 -> 25', {'edge_cap': 25}),
    ('band cap 10 -> 12 under 50c', {'band_edge_cap': 12}),
    ('arb on every tour', {'arb_itf_only': False}),
    ('trade doubles again', {'skip_doubles': False}),
    ('anytime fair floor 55 -> 50', {'anytime_fair_floor': 50}),
]

report = {
    'generated_at': datetime.datetime.utcnow().isoformat() + 'Z',
    'archive': ARCHIVE,
    'closed_fills': stats(rows),
    'shipped': base_stats,
    'candidates': [],
}

print('\n%-34s %-46s %-46s' % ('relaxation', 'extra fills', 'whole set after'))
for name, change in candidates:
    cfg = dict(DEFAULT)
    cfg.update(change)
    after = [p for p in rows if passes(p, cfg)]
    extra = [p for p in after if p not in base]
    removed = [p for p in base if p not in after]
    row = {
        'change': name,
        'config': change,
        'extra': stats(extra),
        'removed': stats(removed),
        'after': stats(after),
        'extra_halves': halves(extra),
        'after_halves': halves(after),
        'delta_pnl_cents': stats(after)['pnl_cents'] - base_stats['pnl_cents'],
        'delta_fills': len(after) - len(base),
    }
    report['candidates'].append(row)
    e = row['extra']
    a = row['after']
    print('%-34s n=%3d %2d-%2d %5.1f%% %+5dc | n=%3d %5.1f%% %+6dc (delta %+5dc)' % (
        name, e['fills'], e['wins'], e['losses'], e['win_rate_pct'] or 0, e['pnl_cents'],
        a['fills'], a['win_rate_pct'] or 0, a['pnl_cents'], row['delta_pnl_cents']))

# The no-edge claim on the ledger: buy the model pick at the market price.
ledger = json.load(open(LEDGER))['records']


def pick_stats(r):
    if r.get('status') not in ('right', 'wrong'):
        return None
    a = r.get('predicted_winner') == r.get('player_a_name')
    p = r.get('predicted_prob_a') if a else 100 - r.get('predicted_prob_a')
    q = r.get('kalshi_prob_a') if a else 100 - r.get('kalshi_prob_a')
    if p is None or q is None:
        return None
    return {'p': p, 'q': q, 'won': r['status'] == 'right'}


picks = [x for x in (pick_stats(r) for r in ledger) if x]


def ledger_stats(ps):
    n = len(ps)
    w = sum(1 for x in ps if x['won'])
    units = sum(((100 - x['q']) / x['q']) if x['won'] else -1 for x in ps)
    return {
        'rows': n,
        'wins': w,
        'losses': n - w,
        'win_rate_pct': round(100.0 * w / n, 1) if n else None,
        'avg_price_cents': round(sum(x['q'] for x in ps) / n, 1) if n else None,
        'net_units_per_unit_staked': round(units, 2),
    }


report['no_edge_ledger_test'] = {
    'rule': 'buy the model pick at the market mid, no fee, win pays 100c per 100c staked',
    'all': ledger_stats(picks),
    'by_edge': {
        '%d..%d' % (lo, hi): ledger_stats([x for x in picks if lo <= x['p'] - x['q'] < hi])
        for lo, hi in ((-20, -5), (-5, 0), (0, 2), (2, 5), (5, 10), (10, 20), (20, 100))
    },
    'by_price': {
        '%d..%d' % (lo, hi): ledger_stats([x for x in picks if lo <= x['q'] < hi])
        for lo, hi in ((0, 40), (40, 50), (50, 60), (60, 70), (70, 80), (80, 101))
    },
    'note': 'A net unit at or below zero means the wins do not pay for the losses at that price. Fees make it worse.',
}

# Live scan funnel: what blocked the fresh markets in the saved snapshot.
paper = json.load(open(PAPER))
scan = paper.get('scan_history') or []
report['live_funnel'] = {
    'latest_scan': scan[0] if scan else None,
    'trade_history_rows': len(paper.get('trade_history') or []),
    'fills_by_day': dict(collections.Counter(p['opened_at'][:10] for p in rows)),
    'fills_by_lane': dict(collections.Counter(lane(p) for p in rows)),
}

json.dump(report, open(OUT, 'w'), indent=2)
print('\nno-edge ledger test:', report['no_edge_ledger_test']['all'])
print('live scan:', report['live_funnel']['latest_scan'])
print('wrote', OUT)
