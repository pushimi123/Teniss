// Live probe: run N consecutive scans on the deployed site and print the
// per-build market accounting, so fetch-to-gate losses are visible.
const base = process.env.BASE || 'https://court-tape-teafu1.freebuff.site';
const cycles = Number(process.argv[2] || 3);
const gapMs = Number(process.argv[3] || 45000);
const tag = process.argv[4] || 'A';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 1; i <= cycles; i++) {
  const started = Date.now();
  let d = null;
  try {
    const res = await fetch(`${base}/api/kalshi/tennis/paper/scan`, {
      signal: AbortSignal.timeout(240000),
    });
    d = await res.json();
  } catch (err) {
    console.log(`${tag}${i} ERROR ${err.message}`);
    continue;
  }
  const c = d.coverage || {};
  const a = c.accounting || {};
  const plan = c.series_plan || {};
  const fut = c.futures || {};
  const ef = a.execution_filters || {};
  const hit = ef.blocked_by || {};
  const only = ef.blocked_only_by || {};
  const ladder = a.filter_ladder || {};
  const pop = (name) => {
    const p = ladder[name] || {};
    const fmt = (arr) =>
      (arr || []).map((r) => `${r.value}:${r.pass}/${r.placeable}`).join(',');
    return {
      n: p.markets || 0,
      live: `${p.at_live_pass || 0}/${p.at_live_placeable || 0}`,
      spread: fmt(p.spread_cap),
      volume: fmt(p.volume_floor),
      depth: fmt(p.depth),
    };
  };
  const ff = c.fast_feed || {};
  const row = {
    cycle: `${tag}${i}`,
    at: d.scan_history?.[0]?.at,
    ms: Date.now() - started,
    events: c.board_events,
    markets: c.board_markets,
    series: c.series_requested,
    skipped: (plan.skipped || []).length,
    failed: (c.series_fetch_failed || []).length,
    fetches: c.outbound_fetches,
    paging_truncated: (c.paging_truncated || []).length,
    fetched_markets: a.fetched_markets,
    excluded_markets: a.excluded_markets,
    quote_less: a.quote_less_markets,
    judged: a.judged_markets,
    held: a.held_open_markets,
    traded: a.traded_closed_markets,
    fresh: a.fresh_markets,
    passed: a.fresh_passed,
    failed_gate: a.fresh_failed,
    identity: a.identity,
    gate_passers: ef.gate_passers,
    ef_clear: ef.clear,
    ef_blocked: ef.blocked_by_any,
    ef_spread: hit.spread,
    ef_volume: hit.volume,
    ef_thin: hit.thin_book,
    ef_only_spread: only.spread,
    ef_only_volume: only.volume,
    ef_only_thin: only.thin_book,
    ef_book_limit: ef.book_limit,
    ef_placeable: ef.placeable_if_all_three_removed,
    ladder_passers: pop('gate_passers'),
    ladder_edge_only: pop('edge_only'),
    ff_matched: ff.espn_matched,
    ff_in_play: ff.espn_in_play,
    ff_board_in: ff.board_in_play,
    ff_lead: ff.espn_in_board_pre,
    ff_itf: `${ff.itf_espn_matched}/${ff.itf_board_events}`,
    futures_mode: fut.mode,
    futures_events: fut.snapshot_events,
    futures_stale: (fut.stale_series || []).length,
    futures_expired: fut.expired_rows,
    placed: d.scan_history?.[0]?.placed,
  };
  console.log(JSON.stringify(row));
  const fs = await import('node:fs');
  fs.writeFileSync(`/tmp/${tag}${i}.json`, JSON.stringify(d));
  if (i < cycles) await sleep(gapMs);
}
