#!/usr/bin/env python3
"""Break the live closed-bet ledger into cohorts and test entry gates.

Reads the production book JSON (default out/live-book.json), reconstructs the
lane and entry rule from the stored position fields and rationale, and reports
bets, wins, win rate and realized cents per cohort. Also marks each bet with
whether today's live rules would accept it.

Use: python3 scripts/analyze-cohorts.py [book.json]
"""

import json
import re
import sys
from collections import defaultdict

PROD = sys.argv[1] if len(sys.argv) > 1 else "out/live-book.json"
NUM = r"([0-9]+(?:\.[0-9]+)?)"

BANDS = [(10, 19), (20, 29), (30, 39), (40, 60), (61, 100)]


def band_of(price):
    for lo, hi in BANDS:
        if lo <= price <= hi:
            return f"{lo}-{hi}"
    return "outside"


def parse(p):
    r = p.get("rationale") or ""
    depth = None
    m = re.search(NUM + r"\s+ask depth", r)
    if m:
        depth = float(m.group(1))
    gain = None
    m = re.search(r"toward \+" + NUM + r"¢", r)
    if m:
        gain = float(m.group(1))
    surge = "Imminent surge" in r or "Accelerating surge" in r
    urgency = "Imminent" if "Imminent surge" in r else ("Accelerating" if surge else None)
    arb = "Cross-Feed Arbitrage" in r
    momentum_text = "Momentum entry" in r
    lane = p.get("entry_lane")
    if not lane or lane == "none":
        if arb:
            lane = "arb"
        elif momentum_text or surge:
            lane = "anytime"
        else:
            lane = "value"
    return {
        "id": p["id"],
        "player": p.get("player_name"),
        "tour": p.get("tour_group"),
        "bid": float(p["entry_price_cents"]),
        "fair": float(p.get("model_fair_prob") or 0),
        "edge": float(p.get("edge_at_entry_cents") or 0),
        "spread": p.get("spread_captured_cents"),
        "depth": depth,
        "gain": gain,
        "pnl": float(p.get("realized_pnl_cents") or 0),
        "contracts": int(p.get("contracts") or 0),
        "status": p.get("status"),
        "opened": p.get("opened_at") or "",
        "lane": lane,
        "lane_tag": p.get("entry_lane"),
        "surge": surge,
        "urgency": urgency,
        "arb": arb,
        "momentum_text": momentum_text,
        "win": (p.get("realized_pnl_cents") or 0) > 0,
    }


def stats(rows):
    n = len(rows)
    if not n:
        return "n=0"
    wins = sum(1 for x in rows if x["win"])
    pnl = sum(x["pnl"] for x in rows)
    return f"n={n:3d} W={wins:3d} {100.0*wins/n:5.1f}% {pnl:+7.1f}c"


def show(title, groups):
    print(f"\n== {title}")
    for key in sorted(groups, key=str):
        print(f"  {str(key):28s} {stats(groups[key])}")


def today_rule(x):
    """Today's deployed accept check for the records we can replay."""
    # The value lane is off, so only the anytime surge path can accept.
    reasons = []
    if not (x["momentum_text"] or x["surge"]):
        return False, ["no-anytime-trigger"]
    if not any(lo <= x["bid"] <= hi for lo, hi in [(10, 19), (30, 60)]):
        return False, ["price-outside-bands"]
    if x["gain"] is None or x["gain"] < 6:
        return False, ["momentum-gain-below-6"]
    if x["fair"] - x["bid"] < 1:
        return False, ["bid-edge-below-1"]
    if x["spread"] is None or x["spread"] > 4:
        return False, ["spread-above-4"]
    if x["depth"] is None or x["depth"] < 50:
        return False, ["depth-below-50"]
    return True, reasons


def main():
    book = json.load(open(PROD))
    rows = [parse(p) for p in book["closed_positions"]]
    rows.sort(key=lambda x: x["opened"])
    print("source", PROD, "closed", len(rows), "window", rows[0]["opened"], "->", rows[-1]["opened"])
    print("total", stats(rows))

    groups = defaultdict(list)
    for x in rows:
        groups[x["lane"]].append(x)
    show("lane", groups)

    groups = defaultdict(list)
    for x in rows:
        groups[band_of(x["bid"])].append(x)
    show("band (all lanes)", groups)

    for lane in ("anytime", "value", "arb"):
        groups = defaultdict(list)
        for x in rows:
            if x["lane"] == lane:
                groups[band_of(x["bid"])].append(x)
        show(f"band ({lane})", groups)

    anomalies = [x for x in rows if x["lane_tag"] and x["lane_tag"] != "none"]
    if anomalies:
        print("\n== tagged bets")
        for x in anomalies:
            print(f"  {x['opened'][:16]} {x['lane_tag']:15s} bid={x['bid']:.0f} fair={x['fair']:.1f} "
                  f"edge={x['edge']:.1f} spread={x['spread']} depth={x['depth']} pnl={x['pnl']:+.0f} {x['status']}")

    accepted, blocked = [], []
    for x in rows:
        ok, reasons = today_rule(x)
        (accepted if ok else blocked).append(x)
    print("\n== today's rules on the ledger")
    print("  accepted", stats(accepted))
    print("  blocked ", stats(blocked))
    groups = defaultdict(list)
    for x in blocked:
        for r in today_rule(x)[1]:
            groups[r].append(x)
    show("blocked by reason", groups)
    print("  accepted bets:")
    for x in accepted:
        print(f"    {x['opened'][:16]} {x['player'][:22]:22s} {x['tour'] or '?':11s} bid={x['bid']:.0f} "
              f"fair={x['fair']:.1f} edge={x['edge']:.1f} gain={x['gain']} depth={x['depth']} pnl={x['pnl']:+.0f}")

    # Feature splits on the anytime pool (the only lane that can bet today).
    pool = [x for x in rows if x["lane"] == "anytime" and x["surge"]]
    print("\n== surge pool feature splits", stats(pool))
    for key, fn in [
        ("urgency", lambda x: x["urgency"]),
        ("tour", lambda x: x["tour"]),
        ("fair>=50", lambda x: "yes" if x["fair"] >= 50 else "no"),
        ("edge>=5", lambda x: "yes" if x["edge"] >= 5 else "no"),
        ("edge>=10", lambda x: "yes" if x["edge"] >= 10 else "no"),
        ("gain>=10", lambda x: "yes" if (x["gain"] or 0) >= 10 else "no"),
        ("depth>=250", lambda x: "yes" if (x["depth"] or 0) >= 250 else "no"),
        ("spread<=1", lambda x: "yes" if (x["spread"] or 0) <= 1 else "no"),
    ]:
        groups = defaultdict(list)
        for x in pool:
            groups[fn(x)].append(x)
        show(f"surge by {key}", groups)

    # Band detail inside the surge pool, win/loss sizes.
    for lo, hi in BANDS:
        seg = [x for x in pool if lo <= x["bid"] <= hi]
        if not seg:
            continue
        wins = [x["pnl"] for x in seg if x["win"]]
        losses = [x["pnl"] for x in seg if not x["win"]]
        print(f"\n  surge band {lo}-{hi}: {stats(seg)} avgW={sum(wins)/len(wins) if wins else 0:.1f} "
              f"avgL={sum(losses)/len(losses) if losses else 0:.1f}")


if __name__ == "__main__":
    main()
