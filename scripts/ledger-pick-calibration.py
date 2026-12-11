"""Why the model's picks lose to the market favourite, and whether a selection
rule can beat it out of sample.

The graded prediction ledger holds one pick per settled match: the side the
model called, the model probability for that side, the market probability for
that side, the tour, the price and the result. Everything here is known before
the match. The split is chronological: the first 70% of rows fit, the last 30%
test. A rule may use only the fit half to choose its threshold.

Win = the chosen side won. Net units = buy the chosen side at the market price,
pay no fee, win pays 100c per 100c staked (the optimistic case; real fees are
worse). Wilson 95% is the binomial interval of the win rate.

Run: python3 scripts/ledger-pick-calibration.py [ledger.json]
Output: out/ledger-pick-calibration-<day>.json
"""
import json
import math
import sys
import datetime

LEDGER = sys.argv[1] if len(sys.argv) > 1 else 'data/prediction_ledger.json'
OUT = 'out/ledger-pick-calibration-%s.json' % datetime.date.today().isoformat()
ledger = json.load(open(LEDGER))['records']


def row(r):
    if r.get('status') not in ('right', 'wrong'):
        return None
    if r.get('predicted_prob_a') is None or r.get('kalshi_prob_a') is None:
        return None
    pick_a = r.get('predicted_winner') == r.get('player_a_name')
    p = r['predicted_prob_a'] if pick_a else 100 - r['predicted_prob_a']
    q = r['kalshi_prob_a'] if pick_a else 100 - r['kalshi_prob_a']
    qa = r['kalshi_prob_a']
    pa = r['predicted_prob_a']
    actual = r.get('actual_winner')
    if actual is None:
        return None
    return {
        'r': r,
        'pa': pa,
        'qa': qa,
        'p': p,
        'q': q,
        'pick_side_a': pick_a,
        'fav_side_a': qa >= 50,
        'won': r['status'] == 'right',
        'date': r['created_at'],
        'tour': r.get('tour_group'),
        'edge': round(p - q, 2),
    }


rows = [row(r) for r in ledger]
rows = [x for x in rows if x]
rows.sort(key=lambda x: x['date'])
cut = int(len(rows) * 0.7)
fit, test = rows[:cut], rows[cut:]


def wilson(w, n):
    if not n:
        return None
    z = 1.959963984540054
    p = w / n
    d = 1 + z * z / n
    c = p + z * z / (2 * n)
    s = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))
    return [round(100 * (c - s) / d, 1), round(100 * (c + s) / d, 1)]


def stats(rs, units=False):
    n = len(rs)
    w = sum(1 for x in rs if x['won'])
    out = {'n': n, 'wins': w, 'losses': n - w, 'win_rate_pct': round(100 * w / n, 1) if n else None}
    if units:
        net = sum(((100 - x['q']) / x['q']) if x['won'] else -1 for x in rs)
        out['net_units'] = round(net, 2)
    out['wilson_95'] = wilson(w, n)
    return out


def favourite_won(x):
    actual = x['r'].get('actual_winner')
    return (x['fav_side_a']) == (actual == x['r'].get('player_a_name'))


def pick_stats(rs, picker):
    """picker(x) returns True to bet side A, False for side B, None to abstain."""
    sel = []
    for x in rs:
        side = picker(x)
        if side is None:
            continue
        a_name = x['r'].get('player_a_name')
        won = (x['r'].get('actual_winner') == a_name) if side else (
            x['r'].get('actual_winner') != a_name
        )
        q = x['qa'] if side else 100 - x['qa']
        sel.append({**x, 'won': won, 'q': q})
    return stats(sel, units=True)


def fmt(s):
    if s['n'] == 0:
        return 'n=0'
    u = ' net=%+.2f' % s['net_units'] if 'net_units' in s else ''
    return 'n=%3d %2d-%2d %5.1f%%%s wilson=%s' % (
        s['n'], s['wins'], s['losses'], s['win_rate_pct'], u, s['wilson_95'])


# --- calibration tables -----------------------------------------------------
def by(rows, key, bands):
    out = {}
    for lo, hi in bands:
        rs = [x for x in rows if lo <= key(x) < hi]
        out['%d-%d' % (lo, hi)] = stats(rs)
    return out


model_pick = lambda x: x['pick_side_a']
fav_pick = lambda x: x['fav_side_a']

calibration = {
    'model_by_predicted_prob': by(rows, lambda x: x['p'], [(50, 55), (55, 60), (60, 65), (65, 70), (70, 75), (75, 80), (80, 90), (90, 101)]),
    'model_by_market_prob': by(rows, lambda x: x['q'], [(0, 40), (40, 50), (50, 60), (60, 70), (70, 80), (80, 90), (90, 101)]),
    'model_by_edge': by(rows, lambda x: x['p'] - x['q'], [(-40, -10), (-10, -5), (-5, 0), (0, 5), (5, 10), (10, 20), (20, 100)]),
    'model_by_tour': {},
    'favourite_by_market_prob': by(rows, lambda x: max(x['qa'], 100 - x['qa']), [(50, 55), (55, 60), (60, 65), (65, 70), (70, 75), (75, 80), (80, 90), (90, 101)]),
    'model_vs_favourite': {
        'model': fmt(pick_stats(rows, model_pick)),
        'favourite': fmt(pick_stats(rows, fav_pick)),
        'model_pick_is_favourite': fmt(pick_stats([x for x in rows if x['pick_side_a'] == x['fav_side_a']], model_pick)),
        'model_pick_is_underdog': fmt(pick_stats([x for x in rows if x['pick_side_a'] != x['fav_side_a']], model_pick)),
    },
}
for t in ('ITF', 'Challenger', 'ATP'):
    rs = [x for x in rows if x['tour'] == t]
    calibration['model_by_tour'][t] = {
        'model': fmt(pick_stats(rs, model_pick)),
        'favourite': fmt(pick_stats(rs, fav_pick)),
    }


# --- candidates: choose a threshold on fit, score it once on test ------------
def best_threshold(score, floor_side):
    """Pick the threshold with the best fit-half win rate at n>=20."""
    best = None
    for t in range(50, 96, 5):
        rs = [x for x in fit if floor_side(x) >= t]
        s = pick_stats(rs, model_pick)
        if s['n'] >= 20 and (best is None or (s['win_rate_pct'] or 0) > (best[1]['win_rate_pct'] or 0)):
            best = (t, s)
    return best


candidates = []


def add_candidate(name, note, picker, threshold=None, fit_stats=None):
    t = pick_stats(test, picker)
    candidates.append({
        'name': name,
        'note': note,
        'threshold': threshold,
        'fit': fit_stats,
        'test': t,
    })


# 1. Model pick as it stands.
add_candidate('model pick', 'take the side the model names', model_pick)

# 2. Market favourite.
add_candidate('market favourite', 'take the side the market prices above 50%', fav_pick)

# 3. Model, but only when it is also the market favourite (no disagreement).
add_candidate(
    'model pick, favourite only',
    'take the model pick only when the market agrees it is the favourite',
    lambda x: x['pick_side_a'] if x['pick_side_a'] == x['fav_side_a'] else None,
)

# 4. Model, but flip a model underdog to the market favourite.
add_candidate(
    'model with dog flip',
    'when the model picks the underdog, buy the market favourite instead',
    lambda x: x['pick_side_a'] if x['pick_side_a'] == x['fav_side_a'] else x['fav_side_a'],
)

# 5. Favourite with a market-probability floor, threshold chosen on fit.
best = best_threshold(lambda x: max(x['qa'], 100 - x['qa']), lambda x: max(x['qa'], 100 - x['qa']))
if best:
    t, s = best
    add_candidate('favourite at market prob >= T', 'fit picks T; the same T scores the test half',
                  lambda x, t=t: x['fav_side_a'] if max(x['qa'], 100 - x['qa']) >= t else None,
                  threshold=t, fit_stats=s)

# 6. Model with a model-probability floor, threshold chosen on fit.
best = best_threshold(lambda x: x['p'], lambda x: x['p'])
if best:
    t, s = best
    add_candidate('model pick at model prob >= T', 'fit picks T; the same T scores the test half',
                  lambda x, t=t: x['pick_side_a'] if x['p'] >= t else None,
                  threshold=t, fit_stats=s)

# 7. Model, but only when it agrees with a strong market favourite.
best = best_threshold(lambda x: max(x['qa'], 100 - x['qa']), lambda x: max(x['qa'], 100 - x['qa']))
if best:
    t, s = best
    add_candidate('model and favourite at market prob >= T', 'agreement set at the fit-chosen floor',
                  lambda x, t=t: x['pick_side_a'] if x['pick_side_a'] == x['fav_side_a']
                  and max(x['qa'], 100 - x['qa']) >= t else None,
                  threshold=t, fit_stats=s)

# 8. Market-anchored blend: side with the higher blended probability, weight
# chosen on fit. w=1 is the model, w=0 is the market.
best_w, best_acc = None, None
for w in [i / 10 for i in range(11)]:
    sel = [x for x in fit if abs((w * x['pa'] + (1 - w) * x['qa']) - 50) >= 0]
    if len(sel) < 20:
        continue
    wins = 0
    for x in sel:
        side_a = (w * x['pa'] + (1 - w) * x['qa']) > 50
        won_a = x['r'].get('actual_winner') == x['r'].get('player_a_name')
        wins += 1 if side_a == won_a else 0
    acc = wins / len(sel)
    if best_acc is None or acc > best_acc:
        best_acc, best_w = acc, w


def blend_picker(w):
    def pick(x):
        b = w * x['pa'] + (1 - w) * x['qa']
        return b > 50
    return pick


if best_w is not None:
    add_candidate(
        'market-anchored blend',
        'pick the side with the higher blend of model and market; weight chosen on fit',
        blend_picker(best_w), threshold=best_w,
        fit_stats=pick_stats(fit, blend_picker(best_w)),
    )

report = {
    'generated_at': datetime.datetime.now(datetime.UTC).isoformat(),
    'ledger': LEDGER,
    'graded_rows': len(rows),
    'split': {
        'fit_rows': len(fit),
        'test_rows': len(test),
        'fit_end': fit[-1]['date'] if fit else None,
        'test_start': test[0]['date'] if test else None,
    },
    'baselines_all': {
        'model': fmt(pick_stats(rows, model_pick)),
        'favourite': fmt(pick_stats(rows, fav_pick)),
    },
    'baselines_test': {
        'model': fmt(pick_stats(test, model_pick)),
        'favourite': fmt(pick_stats(test, fav_pick)),
    },
    'calibration': calibration,
    'candidates': candidates,
    'decision_rule': 'adopt only if test win rate > 81.1% (paper accepted book), test n >= 30, and test net units >= 0',
}

# --- print ------------------------------------------------------------------
print('graded', len(rows), '| fit', len(fit), '| test', len(test))
print('all   model ', fmt(pick_stats(rows, model_pick)))
print('all   fav   ', fmt(pick_stats(rows, fav_pick)))
print('test  model ', fmt(pick_stats(test, model_pick)))
print('test  fav   ', fmt(pick_stats(test, fav_pick)))
print('\ncalibration of the model pick by predicted probability')
for k, s in calibration['model_by_predicted_prob'].items():
    print('%-8s %s' % (k, fmt(s)))
print('\nmodel pick by market price')
for k, s in calibration['model_by_market_prob'].items():
    print('%-8s %s' % (k, fmt(s)))
print('\nmodel pick by tour')
for k, v in calibration['model_by_tour'].items():
    print('%s model %s | fav %s' % (k, v['model'], v['favourite']))
print('\nmodel against the favourite')
for k, v in calibration['model_vs_favourite'].items():
    print('%-28s %s' % (k, v))
print('\ncandidates, scored once on the test half')
for c in candidates:
    print('%-38s T=%-4s test %s' % (c['name'], c['threshold'], fmt(c['test'])))

json.dump(report, open(OUT, 'w'), indent=2)
print('\nwrote', OUT)
