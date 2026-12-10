#!/usr/bin/env python3
"""Does `arb-event-already-traded` cost wins?

The live arb path blocks any event the book has ever traded. This script reads a
closed book and, for every closed arbitrage entry, asks whether an earlier
position on the same event existed at the moment the arb entry opened:

  * first_entry        - no earlier position on the event (the gate lets it pass)
  * reentry_open       - an earlier position on the event was still open
  * reentry_closed     - every earlier position on the event had closed

The last two are the entries `arb-event-already-traded` would have blocked.

Usage: python3 scripts/arb-reentry-analysis.py <book.json> [<book.json> ...]
Writes out/arb-reentry-1210.json.
"""
import json
import sys

MIN_SAMPLE = 10  # bets needed before we treat a segment as evidence


def load_positions(path):
    data = json.load(open(path))
    book = data.get("portfolio", data)
    positions = [
        p
        for p in list(book.get("closed_positions", [])) + list(book.get("open_positions", []))
        if p.get("status") != "open" and p.get("realized_pnl_cents") is not None
    ]
    positions.sort(key=lambda p: p.get("opened_at") or "")
    return book, positions


def is_arb(p):
    # Same label the lane replay uses, with the id prefix as a fallback.
    return "Cross-Feed Arbitrage" in str(p.get("rationale", "")) or str(p.get("id", "")).startswith(
        "paper_arb"
    )


def stats(rows):
    bets = len(rows)
    wins = sum(1 for r in rows if (r.get("realized_pnl_cents") or 0) > 0)
    pnl = sum(r.get("realized_pnl_cents") or 0 for r in rows)
    cost = sum(r.get("total_cost_cents") or 0 for r in rows)
    return {
        "bets": bets,
        "wins": wins,
        "win_rate_pct": round(100.0 * wins / bets, 1) if bets else None,
        "realized_pnl_cents": round(pnl, 1),
        "cents_per_bet": round(pnl / bets, 1) if bets else None,
        "total_cost_cents": round(cost, 1),
        "roi_pct": round(100.0 * pnl / cost, 1) if cost else None,
        "min_sample_met": bets >= MIN_SAMPLE,
    }


def classify(positions):
    """Tag each arb entry with the earlier positions on its own event."""
    out = []
    for i, p in enumerate(positions):
        entry_ts = p.get("opened_at") or ""
        earlier = [q for q in positions[:i] if q.get("event_ticker") == p.get("event_ticker")]
        prior_open = [
            q
            for q in earlier
            if not q.get("closed_at") or (q.get("closed_at") or "") > entry_ts
        ]
        if not earlier:
            kind = "first_entry"
        elif prior_open:
            kind = "reentry_open"
        else:
            kind = "reentry_closed"
        row = dict(p)
        row["_kind"] = kind
        row["_prior_same_event"] = len(earlier)
        row["_prior_still_open"] = len(prior_open)
        out.append(row)
    return out


def analyze(path):
    book, positions = load_positions(path)
    tagged = classify(positions)
    arb = [r for r in tagged if is_arb(r)]
    band = [r for r in arb if 30 <= (r.get("entry_price_cents") or 0) <= 60]
    # Context: does the book ever re-enter an event in any lane, and what did
    # those second and later entries pay? The arb lane's own count is the
    # number in question; the other lanes show whether re-entry is a loser in
    # general on this record.
    seen_events = {}
    later_entries = []
    for p in tagged:
        ev = p.get("event_ticker")
        if seen_events.get(ev, 0) >= 1:
            later_entries.append(p)
        seen_events[ev] = seen_events.get(ev, 0) + 1
    groups = {}
    for name, rows in [
        ("first_entry", [r for r in arb if r["_kind"] == "first_entry"]),
        ("reentry_open", [r for r in arb if r["_kind"] == "reentry_open"]),
        ("reentry_closed", [r for r in arb if r["_kind"] == "reentry_closed"]),
        ("reentry_all", [r for r in arb if r["_kind"] != "first_entry"]),
        ("arb_all", arb),
        ("arb_30_60_first_entry", [r for r in band if r["_kind"] == "first_entry"]),
        ("arb_30_60_reentry_all", [r for r in band if r["_kind"] != "first_entry"]),
        ("arb_30_60_all", band),
        ("all_lanes_second_plus", later_entries),
        (
            "anytime_second_plus",
            [r for r in later_entries if not is_arb(r)],
        ),
    ]:
        groups[name] = stats(rows)
    return {
        "book": path,
        "closed_positions": len(book.get("closed_positions", [])),
        "book_realized_pnl_cents": book.get("realized_pnl_cents"),
        "arb_closed": len(arb),
        "groups": groups,
        "reentries": sorted(
            [
                {
                    "id": r["id"],
                    "event_ticker": r.get("event_ticker"),
                    "player_name": r.get("player_name"),
                    "opened_at": r.get("opened_at"),
                    "entry_price_cents": r.get("entry_price_cents"),
                    "realized_pnl_cents": r.get("realized_pnl_cents"),
                    "kind": r["_kind"],
                    "prior_same_event": r["_prior_same_event"],
                    "prior_still_open": r["_prior_still_open"],
                }
                for r in arb
                if r["_kind"] != "first_entry"
            ],
            key=lambda r: r["opened_at"] or "",
        ),
    }


def main():
    paths = sys.argv[1:] or ["out/live-book7.json", "out/prod-live-1210.json"]
    result = {"min_sample_bets": MIN_SAMPLE, "books": [analyze(p) for p in paths]}
    json.dump(result, open("out/arb-reentry-1210.json", "w"), indent=2)
    for book in result["books"]:
        print(f"== {book['book']}  closed={book['closed_positions']}  arb={book['arb_closed']}")
        for name, s in book["groups"].items():
            print(
                f"  {name:24s} bets={s['bets']:3d} wins={s['wins']:3d} "
                f"win={s['win_rate_pct']} pnl={s['realized_pnl_cents']}c "
                f"per_bet={s['cents_per_bet']} roi={s['roi_pct']}% "
                f"enough={s['min_sample_met']}"
            )
        for r in book["reentries"]:
            print(
                f"   REENTRY {r['id']} {r['kind']} price={r['entry_price_cents']} "
                f"pnl={r['realized_pnl_cents']} prior={r['prior_same_event']} "
                f"open_at_entry={r['prior_still_open']}"
            )


if __name__ == "__main__":
    main()
