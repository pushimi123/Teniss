#!/usr/bin/env python3
"""Compare the arb exits on real recorded quotes.

The portfolio book stores only what each bet paid. It does not store the bid
path, so it cannot price a different exit. Kalshi publishes 1-minute candles
with the Yes bid and ask. This script replays each closed arb bet through those
candles and prices three exits on the same entry:

  recorded   what the bet actually paid
  hold       the market's settlement payout (100 for yes, 0 for no)
  maker      a resting sell at fair - 1c, filled when the bid reaches it,
             with the hard stop first and a timeout fallback at the bid

The output is out/arb-candles-1210.json: one row per bet and a per-band table.
A timeout is measured from the entry; several values are tested.
"""

import json
import os
import sys
import time
import urllib.request
import datetime

BOOK = sys.argv[1] if len(sys.argv) > 1 else "out/prod-live-1210b.json"
EXIT_FILE = "out/arb-exit-1210.json"
OUT = "out/arb-maker-vs-hold-1210.json"
CANDLES = "out/arb-candles-1210.json"
KALSHI = "https://api.elections.kalshi.com/trade-api/v2/series/%s/markets/%s/candlesticks"
TIMEOUTS = (10, 20, 30, 60)
# The live entry path imports this same file, so the table and the runtime use
# one rule. A mismatch below stops the script.
RULE_FILE = "shared/arb-exit-bands.json"
RULE = json.load(open(RULE_FILE))
BANDS = tuple((b["lo"], b["hi"]) for b in RULE["bands"])


def cents(v):
    if v is None:
        return None
    return round(float(v) * 100)


def ts(iso):
    return int(datetime.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp())


def load_candles(row, cache):
    ticker = row.get("ticker") or row["market_ticker"]
    if ticker in cache:
        return cache[ticker]
    start = ts(row["opened_at"]) - 120
    end = start + 24 * 3600
    url = KALSHI % (row["series_ticker"], ticker) + f"?period_interval=1&start_ts={start}&end_ts={end}"
    try:
        with urllib.request.urlopen(url, timeout=20) as fh:
            candles = json.load(fh).get("candlesticks", [])
    except Exception as exc:
        candles = []
        print("candle error", ticker, exc, file=sys.stderr)
    cache[ticker] = candles
    time.sleep(0.12)
    return candles


def parse_candles(candles):
    out = []
    for c in candles:
        bid = c.get("yes_bid") or {}
        ask = c.get("yes_ask") or {}
        out.append(
            {
                "ts": c["end_period_ts"],
                "bid": cents(bid.get("close_dollars")),
                "bid_low": cents(bid.get("low_dollars")),
                "bid_high": cents(bid.get("high_dollars")),
                "ask": cents(ask.get("close_dollars")),
            }
        )
    return out


def maker_exit(pos, candles, timeout_min):
    """Return (pnl, reason, exit_price, exit_ts) for the maker exit."""
    contracts = pos["contracts"]
    cost = pos["total_cost_cents"]
    entry_ts = ts(pos["opened_at"])
    target = max(pos["entry_price_cents"] + 1, round((pos["model_fair_prob"] or 0) - 1))
    target = min(99, target)
    stop = max(2, round(pos["entry_price_cents"] * 0.45))
    deadline = entry_ts + timeout_min * 60 if timeout_min else None
    last = None
    for c in candles:
        if c["ts"] < entry_ts:
            continue
        last = c
        if c["bid_low"] is not None and c["bid_low"] <= stop:
            price = c["bid_low"]
            fee = pos["entry_fee_cents"] // max(1, contracts) * contracts
            fee = 1 if price < 100 else 0
            return (contracts * price - fee - cost, "stop", price, c["ts"])
        if c["bid_high"] is not None and c["bid_high"] >= target:
            # The engine fills at max(bid, target), so a gap past the target
            # pays the bid, not the target.
            price = max(target, c["bid"] or target)
            return (contracts * price - cost, "maker_fill", price, c["ts"])
        if deadline is not None and c["ts"] >= deadline:
            price = c["bid"] or c["bid_low"] or 0
            fee = 1 if price > 0 else 0
            return (contracts * price - fee - cost, "timeout", price, c["ts"])
    if last is None:
        return (None, "no_quotes", None, None)
    price = last["bid"] or last["bid_low"] or 0
    fee = 1 if price > 0 else 0
    return (contracts * price - fee - cost, "end_of_quotes", price, last["ts"])


def main():
    book = json.load(open(BOOK))
    with open(EXIT_FILE) as fh:
        exits = {r["id"]: r for r in json.load(fh)["rows"]}
    positions = [p for p in book.get("closed_positions", []) if p["id"] in exits]
    cache = {}
    if os.path.exists(CANDLES):
        cache = json.load(open(CANDLES))
    rows = []
    for p in positions:
        e = exits[p["id"]]
        candles = parse_candles(load_candles(p, cache))
        row = {
            "id": p["id"],
            "ticker": p["market_ticker"],
            "band": next((f"{lo}-{hi}" for lo, hi in BANDS if lo <= p["entry_price_cents"] <= hi), "other"),
            "entry": p["entry_price_cents"],
            "fair": p.get("model_fair_prob"),
            "edge": p.get("edge_at_entry_cents"),
            "recorded": e["pnl"],
            "hold": e["hold_pnl"],
            "stop_hold": e.get("stop_hold_pnl"),
            "candles": len(candles),
        }
        for t in TIMEOUTS:
            pnl, reason, price, at = maker_exit(p, candles, t)
            row[f"maker_{t}"] = pnl
            row[f"maker_{t}_reason"] = reason
            row[f"maker_{t}_price"] = price
        pnl, reason, price, at = maker_exit(p, candles, 0)
        row["maker_rest"] = pnl
        row["maker_rest_reason"] = reason
        row["maker_rest_price"] = price
        rows.append(row)
    json.dump(cache, open(CANDLES, "w"))

    def total(key, sel):
        vals = [r[key] for r in sel if r.get(key) is not None]
        return {"bets": len(vals), "pnl": sum(vals), "wins": sum(1 for v in vals if v > 0)}

    table = {}
    for lo, hi in BANDS:
        sel = [r for r in rows if r["band"] == f"{lo}-{hi}"]
        makers = {f"maker_{t}": total(f"maker_{t}", sel) for t in TIMEOUTS}
        makers["maker_rest"] = total("maker_rest", sel)
        settlement = total("stop_hold", sel)
        best_key = max(makers, key=lambda k: makers[k]["pnl"])
        # The shipped maker exit uses the 20 minute timeout.
        shipped_maker = makers["maker_20"]
        table[f"{lo}-{hi}"] = {
            "recorded": total("recorded", sel),
            "hold": total("hold", sel),
            "settlement_stop": settlement,
            **makers,
            "best_maker": {"exit": best_key, **makers[best_key]},
            "shipped_maker": {"exit": "maker_20", **shipped_maker},
            "choice": "maker" if shipped_maker["pnl"] > settlement["pnl"] else "settlement",
        }
    # The rule file and the table must agree on every band.
    rule_choices = {f"{b['lo']}-{b['hi']}": b["exit"] for b in RULE["bands"]}
    for name, row in table.items():
        row["rule"] = rule_choices.get(name)
        if row["rule"] != row["choice"]:
            raise SystemExit(
                f"rule/runtime mismatch for {name}: rule={row['rule']} table={row['choice']}"
            )
    all_out = {
        "recorded": total("recorded", rows),
        "hold": total("hold", rows),
        **{f"maker_{t}": total(f"maker_{t}", rows) for t in TIMEOUTS},
        "maker_rest": total("maker_rest", rows),
    }
    report = {
        "source": BOOK,
        "bets": len(rows),
        "timeouts_min": list(TIMEOUTS),
        "rule": "resting sell at fair-1c fills when the 1-min bid high reaches it; the stop is checked first at the bid low; the timeout sells at the bid with one taker fee.",
        "rule_file": RULE_FILE,
        "entry_floor_cents": RULE["entry_floor_cents"],
        "floor_decision": RULE["floor_decision"],
        "bands": table,
        "all": all_out,
        "floor_20": {
            "best_maker": table["20-29"]["best_maker"],
            "settlement_stop": table["20-29"]["settlement_stop"],
            "viable": table["20-29"]["best_maker"]["pnl"] > 0,
        },
        "rows": rows,
    }
    json.dump(report, open(OUT, "w"), indent=2)
    print("all", all_out)
    for name, row in table.items():
        print(name, "rule=", row["rule"], "choice=", row["choice"], row["settlement_stop"], row["shipped_maker"], "best", row["best_maker"])
    print("floor", RULE["entry_floor_cents"], "decision", RULE["floor_decision"])
    print("rows without candles", sum(1 for r in rows if r["candles"] == 0))
    print("wrote", OUT, CANDLES)


if __name__ == "__main__":
    main()
