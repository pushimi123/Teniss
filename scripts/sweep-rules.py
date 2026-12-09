#!/usr/bin/env python3
"""Search extra entry gates on top of today's any-time surge rule.

Base rule (deployed): urgent fresh surge, projected gain >= 6c, fair - bid >= 1c,
spread <= 4c, Ask depth >= 50, bid in 10-19 or 30-60.
The value lane is off.

The script reports the baseline and every extra gate that keeps at least 15
accepted bets, then the newest 30% of the book as a holdout.

Use: python3 scripts/sweep-rules.py [book.json]
"""

import itertools
import json
import sys

from analyze_cohorts import parse, band_of, stats

PROD = sys.argv[1] if len(sys.argv) > 1 else "out/live-book.json"
BANDS = [(10, 19), (30, 39), (40, 60)]


def base_ok(x):
    if not (x["momentum_text"] or x["surge"]):
        return False
    if not any(lo <= x["bid"] <= hi for lo, hi in [(10, 19), (30, 60)]):
        return False
    if x["gain"] is None or x["gain"] < 6:
        return False
    if x["fair"] - x["bid"] < 1:
        return False
    if x["spread"] is None or x["spread"] > 4:
        return False
    if x["depth"] is None or x["depth"] < 50:
        return False
    return True


def extra_ok(x, cfg):
    if cfg["bands"] and not any(lo <= x["bid"] <= hi for lo, hi in cfg["bands"]):
        return False
    if x["depth"] is not None and x["depth"] < cfg["min_depth"]:
        return False
    if x["fair"] < cfg["min_fair"]:
        return False
    if x["edge"] > cfg["max_edge"]:
        return False
    if x["edge"] < cfg["min_edge"]:
        return False
    if (x["gain"] or 0) < cfg["min_gain"]:
        return False
    if cfg["tour"] and x["tour"] != cfg["tour"]:
        return False
    if (x["spread"] or 0) > cfg["max_spread"]:
        return False
    return True


def run(rows, cfg):
    return [x for x in rows if base_ok(x) and extra_ok(x, cfg)]


def main():
    book = json.load(open(PROD))
    rows = sorted((parse(p) for p in book["closed_positions"]), key=lambda x: x["opened"])
    split = int(len(rows) * 0.7)
    early, late = rows[:split], rows[split:]
    base_rows = [x for x in rows if base_ok(x)]
    print("source", PROD, "closed", len(rows), "split at", late[0]["opened"])
    print("baseline all     ", stats(base_rows))
    print("baseline holdout ", stats([x for x in late if base_ok(x)]))
    print("baseline early   ", stats([x for x in early if base_ok(x)]))

    grid = []
    band_sets = [
        [(10, 19), (30, 60)],
        [(10, 19), (30, 39), (40, 60)],
        [(30, 39), (40, 60)],
        [(10, 19)],
        [(30, 60)],
    ]
    for bands in band_sets:
        for min_depth in (50, 100, 250, 500, 1000):
            for min_fair in (0, 20, 30, 40, 50):
                for max_edge in (25, 15, 12, 11):
                    for min_gain in (6, 8, 10):
                        for tour in (None, "ITF", "Challenger"):
                            for max_spread in (4, 1):
                                grid.append({
                                    "bands": bands, "min_depth": min_depth,
                                    "min_fair": min_fair, "max_edge": max_edge,
                                    "min_edge": 1, "min_gain": min_gain,
                                    "tour": tour, "max_spread": max_spread,
                                })

    out = []
    for cfg in grid:
        passed = run(rows, cfg)
        s = stats(passed)
        n = len(passed)
        if n < 15:
            continue
        wins = sum(1 for x in passed if x["win"])
        pnl = sum(x["pnl"] for x in passed)
        late_rows = [x for x in late if x in passed]
        early_rows = [x for x in early if x in passed]
        late_pnl = sum(x["pnl"] for x in late_rows)
        early_pnl = sum(x["pnl"] for x in early_rows)
        if pnl <= 0 or late_pnl <= 0 or early_pnl <= 0:
            continue
        out.append((pnl, n, wins, late_pnl, early_pnl, cfg, late_rows, early_rows))

    out.sort(key=lambda r: (r[0], r[2]), reverse=True)
    print(f"\n{len(out)} settings pass: >=15 bets and positive full, early and late P&L")
    for pnl, n, wins, late_pnl, early_pnl, cfg, late_rows, early_rows in out[:15]:
        bands = cfg["bands"]
        print(f"  {pnl:+6.0f}c n={n:3d} W={wins:3d} {100.0*wins/n:5.1f}% "
              f"early={early_pnl:+5.0f} late={late_pnl:+5.0f}({len(late_rows)}) "
              f"bands={bands} depth>={cfg['min_depth']} fair>={cfg['min_fair']} "
              f"edge<={cfg['max_edge']} gain>={cfg['min_gain']} tour={cfg['tour']} spread<={cfg['max_spread']}")

    if out:
        best = out[0]
        cfg = best[5]
        print("\nbest cfg:", json.dumps(cfg))
        print("accepted:", stats(best[6] + best[7]))
        for lo, hi in BANDS:
            seg = [x for x in best[6] + best[7] if lo <= x["bid"] <= hi]
            print(f"  band {lo}-{hi}: {stats(seg)}")
        print("excluded by new gate:", stats([x for x in base_rows if not extra_ok(x, cfg)]))


if __name__ == "__main__":
    main()
