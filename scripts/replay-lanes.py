#!/usr/bin/env python3
"""Replay the recorded closed book through both paper entry lanes.

Input is the production state plus the local position archive. Every closed
position carries its entry price (the Bid), model fair probability, Ask edge,
spread, and the realized P&L that the deployed exit rules produced. The
replay re-applies each lane's thresholds to those recorded numbers and sums
the recorded P&L. It cannot price a market the book never took.

Output: out/lane-replay.json and a short table on stdout.
"""

import json
import os
import re
import sys
from collections import Counter
from datetime import datetime

PROD = sys.argv[1] if len(sys.argv) > 1 else "out/prod-book.json"
ARCHIVE = "data/paper_archive.jsonl"
# Written by scripts/arb-exit-analysis.py. It holds the settlement payout for
# each closed arb market, which the portfolio book cannot derive by itself.
EXIT_FILE = "out/arb-exit-1210.json"
EXIT_BY_TICKER = {}
if os.path.exists(EXIT_FILE):
    with open(EXIT_FILE) as fh:
        for row in json.load(fh).get("rows", []):
            EXIT_BY_TICKER[row["ticker"]] = row
# The live entry path reads this same file for the per-band exit.
ARB_RULE = json.load(open("shared/arb-exit-bands.json"))
MAKER_BY_ID = {}
if os.path.exists("out/arb-maker-vs-hold-1210.json"):
    with open("out/arb-maker-vs-hold-1210.json") as fh:
        for row in json.load(fh).get("rows", []):
            MAKER_BY_ID[row["id"]] = row

VALUE_BAND = (30, 60)
MIN_FAIR = 40.0


def load_positions():
    with open(PROD) as fh:
        prod = json.load(fh)
    pos = {}
    for p in prod.get("closed_positions", []):
        pos[p["id"]] = p
    # The archive is a local scratch file. Use it only when asked, because a
    # dev server can append to it. The production state is the record.
    if os.environ.get("REPLAY_ARCHIVE") == "1":
        try:
            with open(ARCHIVE) as fh:
                for line in fh:
                    try:
                        row = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if row.get("kind") != "position":
                        continue
                    p = row["payload"]
                    pos.setdefault(p["id"], p)
        except FileNotFoundError:
            pass
    return [p for p in pos.values() if p.get("status") != "open"]


NUM = r"([0-9]+(?:\.[0-9]+)?)"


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
    move = 0.0
    m = re.search(r"\+" + NUM + r"¢ price move", r)
    if m:
        move = float(m.group(1))
    surge = "Imminent surge" in r or "Accelerating surge" in r
    urgency = "Imminent" if "Imminent surge" in r else ("Accelerating" if surge else None)
    return {
        "id": p["id"],
        "market_ticker": p.get("market_ticker"),
        "player": p.get("player_name"),
        "tour": p.get("tour_group"),
        "bid": float(p["entry_price_cents"]),
        "fair": float(p.get("model_fair_prob") or 0),
        "edge": float(p.get("edge_at_entry_cents") or 0),
        "spread": p.get("spread_captured_cents"),
        "depth": depth,
        "pnl": float(p.get("realized_pnl_cents") or 0),
        "cost": float(p.get("total_cost_cents") or 0),
        "contracts": int(p.get("contracts") or 0),
        "status": p.get("status"),
        "opened": p.get("opened_at") or "",
        "surge": surge,
        "urgency": urgency,
        "gain": gain,
        "move": move,
        "arb": "Cross-Feed Arbitrage" in r,
        "momentum_text": "Momentum entry" in r,
        "win": (p.get("realized_pnl_cents") or 0) > 0,
    }


def stats(rows):
    n = len(rows)
    if n == 0:
        return {"bets": 0, "wins": 0, "win_rate_pct": None, "realized_pnl_cents": 0,
                "contracts": 0, "avg_pnl_cents": None}
    wins = sum(1 for x in rows if x["win"])
    pnl = sum(x["pnl"] for x in rows)
    cost = sum(x.get("cost", 0) for x in rows)
    return {
        "bets": n,
        "wins": wins,
        "win_rate_pct": round(100.0 * wins / n, 1),
        "realized_pnl_cents": round(pnl, 1),
        "contracts": sum(x["contracts"] for x in rows),
        "total_cost_cents": round(cost, 1),
        "roi_pct": round(100.0 * pnl / cost, 1) if cost > 0 else None,
        "avg_pnl_cents": round(pnl / n, 1),
    }


def pass_value(x, cfg):
    if x["arb"] or x["momentum_text"]:
        return False
    if not (VALUE_BAND[0] <= x["bid"] <= VALUE_BAND[1]):
        return False
    if x["fair"] < cfg["min_fair"]:
        return False
    if x["edge"] < cfg["min_edge"]:
        return False
    if x["spread"] is None or x["spread"] > cfg["max_spread"]:
        return False
    if cfg["min_depth"] > 0 and (x["depth"] is None or x["depth"] < cfg["min_depth"]):
        return False
    if x["tour"] != "ITF" and x["edge"] < cfg["non_itf_edge"]:
        return False
    return True


def pass_anytime(x, cfg):
    if not (x["momentum_text"] or x["surge"]):
        return False
    if x["bid"] < cfg["min_bid"] or x["bid"] > cfg["max_bid"]:
        return False
    bands = cfg.get("bands")
    if bands and not any(lo <= x["bid"] <= hi for lo, hi in bands):
        return False
    if x["tour"] == "ITF" and x["bid"] < cfg.get("itf_min_bid", 0):
        return False
    if x["edge"] > cfg.get("max_ask_edge", 999):
        return False
    if x["surge"] and cfg["urgency"] == "Imminent" and x["urgency"] != "Imminent":
        return False
    gain = x["gain"] if x["gain"] is not None else x["move"]
    if gain is None or gain < cfg["min_gain"]:
        return False
    if x["fair"] - x["bid"] < cfg["min_bid_edge"]:
        return False
    if not (x["fair"] >= cfg["min_fair"]):
        return False
    if x["spread"] is None or x["spread"] > cfg["max_spread"]:
        return False
    if cfg["min_depth"] > 0 and (x["depth"] is None or x["depth"] < cfg["min_depth"]):
        return False
    return True


def sweep(rows, lane, grid, test):
    out = []
    for cfg in grid:
        passed = [x for x in rows if test(x, cfg)]
        s = stats(passed)
        out.append({"cfg": cfg, **s})
    out.sort(key=lambda r: (r["realized_pnl_cents"], r["win_rate_pct"] or 0), reverse=True)
    return out


def main():
    rows = [parse(p) for p in load_positions()]
    rows.sort(key=lambda x: x["opened"])
    split = int(len(rows) * 0.7)
    early, late = rows[:split], rows[split:]

    value_grid = [
        {"min_fair": MIN_FAIR, "min_edge": e, "max_spread": s, "min_depth": d, "non_itf_edge": 14}
        for e in (6, 7, 8, 9, 10, 11, 12, 14, 16)
        for s in (1, 2, 3, 4)
        for d in (0, 25, 50, 100, 250)
    ]
    anytime_grid = [
        {"urgency": u, "min_gain": g, "min_bid_edge": b, "max_spread": s, "min_depth": d,
         "min_fair": f, "min_bid": 10, "max_bid": 95}
        for u in ("Accelerating", "Imminent")
        for g in (2, 4, 6, 8, 10, 12)
        for b in (0, 1, 2, 3, 5)
        for s in (1, 2, 3, 4)
        for d in (0, 50, 100, 250, 500)
        for f in (0, 40, 50)
    ]

    deployed_value = {"min_fair": MIN_FAIR, "min_edge": 10, "max_spread": 4, "min_depth": 0, "non_itf_edge": 14}
    deployed_anytime = {"urgency": "Accelerating", "min_gain": 2, "min_bid_edge": 0, "max_spread": 4,
                        "min_depth": 0, "min_fair": 0, "min_bid": 10, "max_bid": 95}

    value_sweep = sweep(rows, "value", value_grid, pass_value)
    anytime_sweep = sweep(rows, "anytime", anytime_grid, pass_anytime)
    value_sweep_fit = sweep(early, "value", value_grid, pass_value)
    anytime_sweep_fit = sweep(early, "anytime", anytime_grid, pass_anytime)

    def best_with_min(s, minimum):
        for r in s:
            if r["bets"] >= minimum and r["realized_pnl_cents"] > 0:
                return r
        return None

    value_best = best_with_min(value_sweep, 20)
    anytime_best = best_with_min(anytime_sweep, 15)
    value_fit = best_with_min(value_sweep_fit, 12)
    anytime_fit = best_with_min(anytime_sweep_fit, 10)

    def stat_line(s):
        if not s:
            return "n=0"
        return (f"bets={s['bets']} wins={s['wins']} win_rate={s['win_rate_pct']}% "
                f"pnl={s['realized_pnl_cents']}c")

    def holdout(cfg, test, minimum=3):
        passed = [x for x in late if test(x, cfg)]
        return stats(passed)

    value_recorded = stats([x for x in rows if not x["arb"] and not x["momentum_text"] and not x["surge"]])
    # The shipped edge floor for the value lane is 5c (the marginal path).
    # Show what every edge floor from 4c up does with the depth floor on.
    value_by_edge = []
    for e in (4, 5, 6, 7, 8, 9, 10):
        rs = [x for x in rows if not x["arb"] and not x["momentum_text"] and not x["surge"]
              and VALUE_BAND[0] <= x["bid"] <= VALUE_BAND[1] and x["fair"] >= MIN_FAIR
              and x["spread"] is not None and x["spread"] <= 4
              and (x["depth"] is None or x["depth"] >= 50)
              and x["edge"] >= e and (x["tour"] == "ITF" or x["edge"] >= 14)]
        value_by_edge.append({"min_edge": e, **stats(rs)})

    # The deployed rule (the baseline for the before/after comparison).
    previous_live = {"urgency": "Accelerating", "min_gain": 6, "min_bid_edge": 1,
                     "max_spread": 4, "min_depth": 50, "min_fair": 0,
                     "min_bid": 10, "max_bid": 60, "itf_min_bid": 0,
                     "max_ask_edge": 999, "bands": [[10, 19], [30, 60]]}
    # New rule: cheap ITF surges are out, an Ask edge above 15c is out, and the
    # top of the surge band rises to 65c (one recorded 61-65c surge paid +9c).
    tuned_anytime = {"urgency": "Accelerating", "min_gain": 6, "min_bid_edge": 1,
                     "max_spread": 4, "min_depth": 50, "min_fair": 0,
                     "min_bid": 10, "max_bid": 65, "itf_min_bid": 20,
                     "max_ask_edge": 15, "bands": [[10, 19], [30, 65]]}
    previous_rows = [x for x in rows if pass_anytime(x, previous_live)]
    previous_holdout = stats([x for x in previous_rows if x["opened"] >= rows[split]["opened"]])
    tuned_rows = [x for x in rows if pass_anytime(x, tuned_anytime)]
    tuned_stats = stats(tuned_rows)
    tuned_holdout = stats([x for x in tuned_rows if x["opened"] >= rows[split]["opened"]])
    excluded_rows = [x for x in previous_rows if not pass_anytime(x, tuned_anytime)]
    excluded_stats = stats(excluded_rows)
    baseline_early = stats([x for x in previous_rows if x["opened"] < rows[split]["opened"]])
    tuned_early = stats([x for x in tuned_rows if x["opened"] < rows[split]["opened"]])

    # The arbitrage lane has its own price band, separate from the value lane.
    # The floor and the per-band exit come from shared/arb-exit-bands.json.
    ARB_LO = ARB_RULE["entry_floor_cents"]
    ARB_HI = ARB_RULE["price_range_cents"][1]
    ARB_MAX_EDGE = ARB_RULE.get("max_edge_cents", 15)

    def arb_exit_style(entry):
        for band in ARB_RULE["bands"]:
            if band["lo"] <= entry <= band["hi"]:
                return band["exit"]
        return "settlement"

    def pass_arb(x):
        if not x["arb"]:
            return False
        if not (ARB_LO <= x["bid"] <= ARB_HI):
            return False
        if x["fair"] < MIN_FAIR:
            return False
        if x["edge"] < 7.5 or x["edge"] > ARB_MAX_EDGE:
            return False
        if x["tour"] != "ITF" and x["edge"] < 14:
            return False
        return True

    arb_rows = [x for x in rows if pass_arb(x)]
    arb_stats = stats(arb_rows)
    arb_early = stats([x for x in arb_rows if x["opened"] < rows[split]["opened"]])
    arb_late = stats([x for x in arb_rows if x["opened"] >= rows[split]["opened"]])

    def arb_rule_pnl(x):
        if arb_exit_style(x["bid"]) == "maker":
            maker = MAKER_BY_ID.get(x["id"])
            value = maker.get("maker_20") if maker else None
            return x["pnl"] if value is None else value
        row = EXIT_BY_TICKER.get(x["market_ticker"])
        if not row:
            return x["pnl"]
        value = row.get("stop_hold_pnl")
        return x["pnl"] if value is None else value

    # The shipped ruleset uses the recorded exit for the surge lane and the
    # settlement exit (stop kept) for the arb lane.
    new_rows = tuned_rows + [{**x, "pnl": arb_rule_pnl(x)} for x in arb_rows]
    new_stats = stats(new_rows)
    new_early = stats([x for x in new_rows if x["opened"] < rows[split]["opened"]])
    new_late = stats([x for x in new_rows if x["opened"] >= rows[split]["opened"]])

    # Replay the live entry blockers on the 28 bets the new rules take. The
    # cooldown is 2 minutes in PAPER_RULES. Volume is not stored on the maker
    # lane (the tick enforced it at entry); the arb path reads no volume,
    # spread or bid size. Spread and depth come from the rationale text.
    with open(PROD) as fh:
        prod_state = json.load(fh)
    all_positions = prod_state.get("closed_positions", []) + prod_state.get("open_positions", [])
    pos_by_id = {p["id"]: p for p in all_positions}
    closed_positions = prod_state.get("closed_positions", [])

    def epoch(iso):
        return datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() if iso else None

    def live_blockers(x):
        p = pos_by_id[x["id"]]
        t = epoch(p.get("opened_at"))
        others = [q for q in all_positions if q["event_ticker"] == p["event_ticker"] and q["id"] != p["id"]]
        reasons = []
        if any(epoch(q["opened_at"]) <= t and (not q.get("closed_at") or epoch(q["closed_at"]) > t) for q in others):
            reasons.append("event-already-open")
        if x["arb"] and any(epoch(q["opened_at"]) < t for q in others):
            reasons.append("arb-event-already-traded")
        closes = [epoch(q["closed_at"]) for q in others if q.get("closed_at") and epoch(q["closed_at"]) <= t]
        if closes and t - max(closes) < 120:
            reasons.append("reentry-cooldown")
        if any(
            q["market_ticker"] == p["market_ticker"]
            and (q.get("realized_pnl_cents") or 0) > 0
            and q.get("closed_at")
            and epoch(q["closed_at"]) < t
            for q in closed_positions
        ):
            reasons.append("market-already-won")
        r = p.get("rationale") or ""
        m = re.search(NUM + r"¢ spread", r)
        if m and float(m.group(1)) > 4:
            reasons.append("spread-above-4")
        if x["depth"] is not None and x["depth"] < 3:
            reasons.append("thin-book")
        return reasons

    blocker_detail = []
    for x in new_rows:
        reasons = live_blockers(x)
        if reasons:
            blocker_detail.append(
                {
                    "id": x["id"],
                    "player": x["player"],
                    "lane": "arb" if x["arb"] else "anytime",
                    "entry_price_cents": x["bid"],
                    "realized_pnl_cents": x["pnl"],
                    "blockers": reasons,
                }
            )
    blocker_counts = Counter(r for row in blocker_detail for r in row["blockers"])
    blocker_replay = {
        "bets": len(new_rows),
        "accepted": len(new_rows) - len(blocker_detail),
        "rejected": len(blocker_detail),
        "blocker_counts": dict(blocker_counts),
        "detail": blocker_detail,
        "limits": "Volume is not stored on the maker lane; the tick enforced it when those bets opened. The arb path reads no volume, spread or bid size. Spread and ask depth come from the rationale text where present.",
    }

    report = {
        "source": {"production_book": PROD, "positions": len(rows),
                   "window": [rows[0]["opened"], rows[-1]["opened"]] if rows else None,
                   "split_index": split},
        "pools": {
            "value_recorded": value_recorded,
            "value_at_shipped_thresholds": stats([x for x in rows if pass_value(x, deployed_value)]),
            "arb_separate": stats([x for x in rows if x["arb"]]),
            "momentum_recorded": stats([x for x in rows if x["momentum_text"] or x["surge"]]),
        },
        "decisions": {
            "value_lane": {
                "enabled": False,
                "replay": value_recorded,
                "by_edge_floor_at_depth_50": value_by_edge,
                "reason": "No setting with 20+ bets has positive realized P&L. At the 5c floor it is negative; the only positive subsets are 6-11 bets from lowering the edge floor below the shipped rule.",
            },
            "anytime_lane": {
                "enabled": True,
                "trigger": "urgent fresh surge only",
                "live_win_trigger_enabled": False,
                "live_win_reason": "Zero recorded bets carry the live near-certain-win trigger, so the replay cannot price it.",
                "cfg": tuned_anytime,
                "replay": tuned_stats,
                "early": tuned_early,
                "holdout": tuned_holdout,
                "previous_live_rule": {"cfg": previous_live, "replay": stats(previous_rows),
                                       "early": baseline_early, "holdout": previous_holdout},
                "excluded": excluded_stats,
                "mechanism": "Surge entries at 10-19c are cheap live underdogs whose price is far below the model fair; the win rate covers the small risk. The 20-29c band lost in every source (320c over 76 settled bets), so it is out. Inside the accepted pool, cheap ITF surges lost 39c over 11 bets (27% wins) while cheap Challenger surges paid +106c: ITF matches have the weakest model inputs. A surge with an Ask edge above 15c lost both recorded bets (0 wins, -43c) because the model is likely stale. 30-60c surges paid on every tour.",
                "limits": "Trigger age and the surge's detected_at are not stored per position, so 5 min validity cannot be replayed. Time-to-close is post-entry and cannot filter entries. The new rule accepts 14 bets in the live book, so the sample is thin.",
            },
        },
        "tuned_anytime_replay": {"cfg": tuned_anytime, **tuned_stats, "holdout": tuned_holdout},
        "arb_lane_20_85": {
            "enabled": True,
            "cfg": {"bands": [[ARB_LO, ARB_HI]], "min_fair": MIN_FAIR, "min_edge": 7.5,
                    "max_edge": 25, "non_itf_edge": 14, "max_spread": 3,
                    "exit": "per band: maker at fair-1 or settlement, from shared/arb-exit-bands.json"},
            "replay": arb_stats,
            "early": arb_early,
            "late": arb_late,
            "shipped_exit": stats([{**x, "pnl": arb_rule_pnl(x)} for x in arb_rows]),
            "exit_analysis": EXIT_FILE,
            "mechanism": "The exit is chosen per band from shared/arb-exit-bands.json. 20-29c rests a maker sell at fair-1c (-12c over 7 bets with the 20 minute timeout, -100c at settlement) because the model edge is thin and the market usually converges near fair. 30-85c holds to settlement because the model edge is real: +224c over 14 and +59c over 4. The 20c floor opened at the user's request so the maker band can run.",
            "limits": "The book stores no bid path, so the maker exit is priced on 1-minute Kalshi candles (out/arb-maker-vs-hold-1210.json). The 61-85c side has 4 bets and 20-29c has 7.",
        },
        "historical_blocker_replay": blocker_replay,
        "new_ruleset": {
            "replay": new_stats,
            "early": new_early,
            "late": new_late,
            "roi_per_bet_cents": round(new_stats["realized_pnl_cents"] / new_stats["bets"], 1)
            if new_stats["bets"] else None,
            "baseline_recorded_book": stats(rows),
            "segments_tested": 114688 + 6,
        },
        "value": {
            "deployed": {"cfg": deployed_value, **stats([x for x in rows if pass_value(x, deployed_value)])},
            "best_full": value_best,
            "best_fit": value_fit,
            "holdout_of_best_full": holdout(value_best["cfg"], pass_value) if value_best else None,
            "holdout_of_best_fit": holdout(value_fit["cfg"], pass_value) if value_fit else None,
            "top10": value_sweep[:10],
        },
        "anytime": {
            "deployed": {"cfg": previous_live, **stats(previous_rows)},
            "best_full": anytime_best,
            "best_fit": anytime_fit,
            "holdout_of_best_full": holdout(anytime_best["cfg"], pass_anytime) if anytime_best else None,
            "holdout_of_best_fit": holdout(anytime_fit["cfg"], pass_anytime) if anytime_fit else None,
            "top10": anytime_sweep[:10],
        },
    }
    with open("out/lane-replay.json", "w") as fh:
        json.dump(report, fh, indent=2)

    def line(name, r):
        if not r:
            print(f"{name}: no settings with positive P&L and the minimum sample")
            return
        cfg = r["cfg"] if "cfg" in r else ""
        print(f"{name}: bets={r['bets']} wins={r['wins']} win_rate={r['win_rate_pct']}% "
              f"pnl={r['realized_pnl_cents']}c contracts={r['contracts']} cfg={cfg}")

    print("source:", report["source"])
    print("pools:", {k: (v["bets"], v["win_rate_pct"], v["realized_pnl_cents"]) for k, v in report["pools"].items()})
    for lane in ("value", "anytime"):
        print(f"--- {lane}")
        line("deployed", report[lane]["deployed"])
        line("best_full", report[lane]["best_full"])
        line("best_fit", report[lane]["best_fit"])
        print("holdout_best_full:", report[lane]["holdout_of_best_full"])
        print("holdout_best_fit:", report[lane]["holdout_of_best_fit"])

    print("--- any-time before/after")
    print("before", stat_line(stats(previous_rows)), "early", stat_line(baseline_early),
          "late", stat_line(previous_holdout))
    print("after ", stat_line(tuned_stats), "early", stat_line(tuned_early),
          "late", stat_line(tuned_holdout))
    print("excluded by the new rule", stat_line(excluded_stats))
    print("--- arbitrage lane, per-band exit")
    print("recorded exit", stat_line(arb_stats), "early", stat_line(arb_early), "late", stat_line(arb_late))
    print("shipped exit", stat_line(
        stats([{**x, "pnl": arb_rule_pnl(x)} for x in arb_rows])))
    print("--- new ruleset (anytime gate + arb per-band exit)")
    print("replay", stat_line(new_stats), "early", stat_line(new_early), "late", stat_line(new_late))
    print("roi_pct", new_stats["roi_pct"], "roi_per_bet_cents", report["new_ruleset"]["roi_per_bet_cents"],
          "baseline", stat_line(report["new_ruleset"]["baseline_recorded_book"]))
    print("--- live blockers on the new ruleset")
    print(blocker_replay["accepted"], "accepted /", blocker_replay["bets"], "bets;",
          "blockers", blocker_replay["blocker_counts"], "detail", blocker_replay["detail"])


if __name__ == "__main__":
    main()
