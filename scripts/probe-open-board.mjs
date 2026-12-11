// Diagnostic: which tennis series have open, quoted markets right now.
// Usage: node scripts/probe-open-board.mjs [SERIES ...]
const BASE = 'https://api.elections.kalshi.com/trade-api/v2';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function j(path, q) {
  const u = new URL(BASE + path);
  for (const [k, v] of Object.entries(q)) u.searchParams.set(k, String(v));
  for (let a = 0; a < 3; a++) {
    const r = await fetch(u, {
      headers: { Accept: 'application/json', 'User-Agent': 'CourtTape/1.0' },
    });
    if (r.status === 429) {
      await sleep(800);
      continue;
    }
    if (!r.ok) return null;
    return r.json();
  }
  return null;
}

let tickers = process.argv.slice(2);
if (!tickers.length) {
  const d = await j('/series', { category: 'Sports', tags: 'Tennis' });
  tickers = (d?.series || [])
    .map((s) => s.ticker)
    .filter((t) => /MATCH|DOUBLES|SETWINNER|GAME|TOTAL|SPREAD|TIEBREAK|EXHIBITION|KINGS/i.test(t))
    .sort();
}
const rows = [];
for (const t of tickers) {
  const d = await j('/events', {
    series_ticker: t,
    status: 'open',
    with_nested_markets: 'true',
    limit: 200,
  });
  const ev = d?.events || [];
  let quoted2 = 0;
  let quotedAny = 0;
  let markets = 0;
  for (const e of ev) {
    const mk = e.markets || [];
    markets += mk.length;
    const q = mk.filter((m) => m.yes_ask_dollars && Number(m.yes_ask_dollars) > 0);
    if (q.length) quotedAny++;
    if (mk.length === 2 && q.length === 2) quoted2++;
  }
  if (ev.length) {
    rows.push({
      series: t,
      events: ev.length,
      markets,
      quoted_any: quotedAny,
      quoted_2way: quoted2,
    });
  }
  await sleep(120);
}
rows.sort((a, b) => b.events - a.events);
console.log(JSON.stringify(rows, null, 1));
console.log('series with open events:', rows.length);
