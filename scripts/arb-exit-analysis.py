#!/usr/bin/env python3
"""Price the arb lane's exit rule against the market's own settlement.

The closed book stores what each arb bet paid under the capped take-profit and
stop that ran at the time. It does not store the bid path, so a different exit
cannot be replayed from the book alone. Kalshi does publish each market's final
result, and the arb lane's edge is a claim about the model, so the settlement
payout is the honest test of "stop capping the winners".

This script reads a portfolio snapshot, fetches the result for every closed arb
market, and writes out/arb-exit-1210.json with one row per bet:
  pnl            what the recorded exit paid
  hold_pnl       what holding to settlement would have paid
  stop_hold_pnl  stop-out keeps its recorded loss, every other bet settles
It also prints the band totals that decide the arb price gate.

Usage: python3 scripts/arb-exit-analysis.py [portfolio.json] [output.json]
"""

import json
import sys
import time
import urllib.request

BOOK = sys.argv[1] if len(sys.argv) > 1 else "out/prod-live-1210b.json"
OUT = sys.argv[2] if len(sys.argv) > 2 else "out/arb-exit-1210.json"
KALSHI = "https://api.elections.kalshi.com/trade-api/v2/markets/"

BANDS = ((10, 19), (20, 29), (30, 60), (61, 85))


def fetch_market(ticker):
    with urllib.request.urlopen(KALSHI + ticker, timeout=10) as fh:
        return json.load(fh)["market"]


def is_arb(p):
    return "Cross-Feed Arbitrage" in (p.get("rationale") or "")


def main():
    with open(BOOK) as fh:
        book = json.load(fh)
    rows = [p for p in book.get("closed_positions", []) if is_arb(p)]

    cache = {}
    out = []
    for p in rows:
        ticker = p["market_ticker"]
        if ticker not in cache:
            try:
                cache[ticker] = fetch_market(ticker)
            except Exception as exc:  # a missing market is a missing result
                cache[ticker] = {"error": str(exc)}
            time.sleep(0.12)
        market = cache[ticker]
        result = market.get("result")
        entry = p["entry_price_cents"]
        contracts = p["contracts"]
        hold = None
        if result in ("yes", "no"):
            hold = (100 - entry) * contracts - p["entry_fee_cents"] if result == "yes" else -p["total_cost_cents"]
        # A stop-out keeps the recorded loss. A settlement keeps the payout.
        stops = p["status"] == "exited_sl"
        stop_hold = (p.get("realized_pnl_cents") or 0) if stops else hold
        out.append(
            {
                "id": p["id"],
                "ticker": ticker,
                "entry_price_cents": entry,
                "fair_prob": p.get("model_fair_prob"),
                "edge_cents": p.get("edge_at_entry_cents"),
                "status": p["status"],
                "pnl": p.get("realized_pnl_cents") or 0,
                "result": result,
                "hold_pnl": hold,
                "stop_hold_pnl": stop_hold,
                "cost_cents": p["total_cost_cents"],
            }
        )

    def total(key, rows_):
        vals = [r[key] for r in rows_ if r[key] is not None]
        return {
            "bets": len(vals),
            "wins": sum(1 for v in vals if v > 0),
            "pnl_cents": sum(vals),
        }

    bands = {}
    for lo, hi in BANDS:
        sel = [r for r in out if lo <= r["entry_price_cents"] <= hi]
        bands[f"{lo}-{hi}"] = {
            "recorded": total("pnl", sel),
            "hold": total("hold_pnl", sel),
            "stop_hold": total("stop_hold_pnl", sel),
        }

    report = {
        "source": BOOK,
        "bets": len(out),
        "with_result": sum(1 for r in out if r["result"] in ("yes", "no")),
        "bands": bands,
        "rows": out,
        "limits": "The book does not store the bid path, so a resting sell at a new level cannot be replayed. Settlement is the only alternative exit the market can price. Small samples: each band above 30c has 4-16 bets.",
    }
    with open(OUT, "w") as fh:
        json.dump(report, fh, indent=2)

    print("source", BOOK, "bets", len(out), "with result", report["with_result"])
    for name, row in bands.items():
        print(name, "recorded", row["recorded"], "hold", row["hold"], "stop+hold", row["stop_hold"])
    print("wrote", OUT)


if __name__ == "__main__":
    main()
