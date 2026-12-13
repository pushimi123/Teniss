// Cloudflare Worker entry for CourtTape.
// 1. Load saved JSON files from D1 into the virtual file system.
// 2. Start the existing Express app on top of small shims.
// 3. Serve assets, route /api/* to the app, save changed files after the reply.

import { collectDirty, getText, hydrate, setText } from './shims/fs';
import * as expressShim from './shims/express';
import seed from './seed.json';

const DATA_PREFIX = '/app/data/';
const FILES = [
  'prediction_ledger.json',
  'paper_portfolio.json',
  'paper_archive.jsonl',
  'prediction_archive.jsonl',
];
const PAPER_KEY = DATA_PREFIX + 'paper_portfolio.json';
const PAPER_ROW = 'paper_portfolio.json';
const LOCK_NAME = 'paper_portfolio_tick';
// A tick takes well under a second. The short lease lets a crashed instance
// hand the book back without a manual repair.
const LOCK_LEASE_MS = 20_000;

let bootPromise: Promise<any> | null = null;
let saveChain: Promise<void> = Promise.resolve();

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

async function gzipText(text: string): Promise<string> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream('gzip'));
  const buffer = await new Response(stream).arrayBuffer();
  return toBase64(new Uint8Array(buffer));
}

async function gunzipText(encoded: string): Promise<string> {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Response(stream).text();
}

async function ensureTable(env: any): Promise<void> {
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS files (name TEXT PRIMARY KEY, data TEXT NOT NULL)'
  ).run();
  await env.DB.prepare(
    'CREATE TABLE IF NOT EXISTS book_locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL)'
  ).run();
  // One row per market per scan. Append-only, so the table grows with the book
  // and an older row is never rewritten. Missing upstream fields stay NULL.
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS market_history (
       ts INTEGER NOT NULL,
       market_ticker TEXT NOT NULL,
       event_ticker TEXT,
       series_ticker TEXT,
       tour_group TEXT,
       bid REAL,
       ask REAL,
       last REAL,
       spread REAL,
       bid_depth REAL,
       ask_depth REAL,
       volume REAL,
       open_interest REAL,
       close_time TEXT,
       expected_expiration_time TEXT,
       status TEXT,
       PRIMARY KEY (ts, market_ticker)
     )`
  ).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_market_history_ticker ON market_history (market_ticker, ts)'
  ).run();
}

// D1 write path for the per-market quote history. Chunked so a busy scan stays
// under the statement limit, and INSERT OR IGNORE so a retried scan cannot make
// duplicate rows.
async function recordMarketHistory(env: any, rows: Array<Record<string, any>>): Promise<number> {
  // Hard cap, whatever the caller sent: each row is a metered database write.
  const capped = rows.slice(0, 60);
  if (!capped.length) return 0;
  const statement = env.DB.prepare(
    `INSERT OR IGNORE INTO market_history
       (ts, market_ticker, event_ticker, series_ticker, tour_group, bid, ask, last, spread,
        bid_depth, ask_depth, volume, open_interest, close_time, expected_expiration_time, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const statements = capped.map((r) =>
    statement.bind(
      Number(r.ts) || Date.now(),
      String(r.market_ticker ?? ''),
      r.event_ticker ?? null,
      r.series_ticker ?? null,
      r.tour_group ?? null,
      r.bid ?? null,
      r.ask ?? null,
      r.last ?? null,
      r.spread ?? null,
      r.bid_depth ?? null,
      r.ask_depth ?? null,
      r.volume ?? null,
      r.open_interest ?? null,
      r.close_time ?? null,
      r.expected_expiration_time ?? null,
      r.status ?? null
    )
  );
  for (let i = 0; i < statements.length; i += 100) {
    await env.DB.batch(statements.slice(i, i + 100));
  }
  return capped.length;
}

async function readMarketHistory(env: any, limit: number): Promise<unknown> {
  const countRow = await env.DB.prepare(
    'SELECT COUNT(*) AS n, COUNT(DISTINCT market_ticker) AS m, MIN(ts) AS min_ts, MAX(ts) AS max_ts FROM market_history'
  ).first();
  const recent = await env.DB.prepare(
    'SELECT * FROM market_history ORDER BY ts DESC, market_ticker ASC LIMIT ?'
  )
    .bind(limit)
    .all();
  const row: any = countRow ?? {};
  return {
    source: 'd1',
    rows_total: Number(row.n ?? row.N ?? 0),
    markets: Number(row.m ?? row.M ?? 0),
    first_ts: row.min_ts ?? row.MIN_TS ?? null,
    last_ts: row.max_ts ?? row.MAX_TS ?? null,
    recent: recent.results ?? [],
  };
}

async function saveFiles(env: any, keys: string[]): Promise<void> {
  for (const key of keys) {
    const text = getText(key);
    if (text === undefined) continue;
    const name = key.slice(key.lastIndexOf('/') + 1);
    const data = await gzipText(text);
    await env.DB.prepare(
      'INSERT INTO files (name, data) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET data = excluded.data'
    )
      .bind(name, data)
      .run();
  }
}

function seedText(name: string): string | undefined {
  const value = (seed as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : undefined;
}

// Deploy safety: never replace a longer paper-trading history with a shorter
// one. A missing or damaged D1 row used to boot a fresh book, and the first
// save then erased the record. Keep whichever file has more closed positions.
function richerPaperPortfolio(persisted: string): { text: string; fromSeed: boolean } {
  const seeded = seedText('paper_portfolio.json');
  if (seeded === undefined) return { text: persisted, fromSeed: false };
  try {
    const kept = JSON.parse(persisted);
    const fromSeed = JSON.parse(seeded);
    const keptCount = Array.isArray(kept.closed_positions) ? kept.closed_positions.length : -1;
    const seedCount = Array.isArray(fromSeed.closed_positions) ? fromSeed.closed_positions.length : -1;
    if (seedCount > keptCount) return { text: seeded, fromSeed: true };
    return { text: persisted, fromSeed: false };
  } catch {
    return { text: persisted, fromSeed: false };
  }
}

async function boot(env: any): Promise<any> {
  const globalAny = globalThis as any;
  // String bindings and secrets reach the app as environment variables, so a
  // project flag can be read with process.env even on the Worker. Object
  // bindings (DB, R2) are not strings and stay out of it.
  const stringEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value === 'string') stringEnv[key] = value;
  }
  globalAny.process = {
    env: { ...stringEnv, NODE_ENV: 'production' },
    exit() {},
    on() {},
    platform: 'worker',
    versions: { node: '20.0.0' },
  };

  await ensureTable(env);
  const rows = await env.DB.prepare('SELECT name, data FROM files').all();
  const saved = new Map<string, string>();
  for (const row of (rows.results ?? []) as Array<{ name: string; data: string }>) {
    try {
      saved.set(row.name, await gunzipText(row.data));
    } catch {
      // Skip a damaged row and fall back to the seed file.
    }
  }

  const entries: Array<[string, string]> = [];
  const toSeed: string[] = [];
  for (const name of FILES) {
    const persisted = saved.get(name);
    if (persisted !== undefined) {
      if (name === 'paper_portfolio.json') {
        const kept = richerPaperPortfolio(persisted);
        entries.push([DATA_PREFIX + name, kept.text]);
        if (kept.fromSeed) toSeed.push(DATA_PREFIX + name);
      } else {
        entries.push([DATA_PREFIX + name, persisted]);
      }
      continue;
    }
    const initial = seedText(name);
    if (initial !== undefined) {
      entries.push([DATA_PREFIX + name, initial]);
      toSeed.push(DATA_PREFIX + name);
    }
  }
  hydrate(entries);

  // The app cannot hold a D1 handle, so the quote-history paths cross this
  // bridge. Both are optional: a local run writes JSONL instead.
  globalAny.__courtTapeRecordMarketHistory = (rows: Array<Record<string, any>>) =>
    recordMarketHistory(env, rows).catch(() => 0);
  globalAny.__courtTapeReadMarketHistory = (limit: number) =>
    readMarketHistory(env, Math.max(1, Math.min(200, Number(limit) || 50))).catch(() => ({
      source: 'd1',
      rows_total: 0,
      markets: 0,
      first_ts: null,
      last_ts: null,
      recent: [],
    }));

  // Must run after hydrate(): the app reads the files at import time.
  await import('../server.ts');
  const app = expressShim.currentApp;
  if (!app) throw new Error('CourtTape app did not start.');

  // The app asks for this before every live tick.
  (globalThis as any).__courtTapePaperLock = (fn: () => Promise<void>) => withPaperLock(env, fn);

  if (toSeed.length) {
    saveChain = saveChain.then(() => saveFiles(env, toSeed)).catch(() => {});
    await saveChain;
  }
  return app;
}

// D1 is the only place every Worker instance can meet. One row names the
// instance that may trade the book; the UPDATE only fires when the lease is
// free or expired, so two instances cannot both win.
async function acquirePaperLock(env: any, owner: string): Promise<boolean> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO book_locks (name, owner, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
     WHERE book_locks.expires_at < ?`
  )
    .bind(LOCK_NAME, owner, now + LOCK_LEASE_MS, now)
    .run();
  const row = await env.DB.prepare('SELECT owner FROM book_locks WHERE name = ?')
    .bind(LOCK_NAME)
    .first();
  return Boolean(row && row.owner === owner);
}

async function releasePaperLock(env: any, owner: string): Promise<void> {
  await env.DB.prepare('DELETE FROM book_locks WHERE name = ? AND owner = ?')
    .bind(LOCK_NAME, owner)
    .run();
}

async function waitForPaperLock(env: any, owner: string): Promise<boolean> {
  // Wait up to about twelve seconds for a running tick. Three seconds was too
  // short around a handover: the previous instance can still be saving its
  // book, and a tick that gives up leaves the scan with nothing to record.
  for (let i = 0; i < 40; i += 1) {
    if (await acquirePaperLock(env, owner)) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

async function readPaperBookRow(env: any): Promise<string | undefined> {
  const row = await env.DB.prepare('SELECT data FROM files WHERE name = ?')
    .bind(PAPER_ROW)
    .first();
  const data = row && typeof row.data === 'string' ? row.data : undefined;
  if (data === undefined) return undefined;
  try {
    return await gunzipText(data);
  } catch {
    return undefined;
  }
}

// Put the stored book in the virtual file system and in the app's own memory.
// Without this a second instance would keep trading the copy it booted with.
async function refreshPaperBook(env: any): Promise<void> {
  const text = await readPaperBookRow(env);
  if (text === undefined) return;
  setText(PAPER_KEY, text);
  const reload = (globalThis as any).__courtTapeReloadPaperBook;
  if (typeof reload === 'function') reload();
}

async function withPaperLock(env: any, fn: () => Promise<void>): Promise<boolean> {
  const owner = crypto.randomUUID();
  if (!(await waitForPaperLock(env, owner))) return false;
  try {
    await refreshPaperBook(env);
    await fn();
    // Write the new book before the next instance can take the lock.
    const keys = collectDirty();
    if (keys.length) await saveFiles(env, keys);
    return true;
  } finally {
    await releasePaperLock(env, owner);
  }
}

function scheduleSave(env: any): void {
  saveChain = saveChain
    .then(async () => {
      // Let the app's own deferred (250 ms) writes land first.
      await new Promise((resolve) => setTimeout(resolve, 400));
      const keys = collectDirty();
      if (keys.length) await saveFiles(env, keys);
    })
    .catch(() => {});
}

// One unattended scan. The scheduled trigger and the fetch path call the same
// app route (/paper/scan), so the cron cannot run a scan the live page would
// reject. The header names the source in scan_history, which is how a cron run
// is told apart from a page load.
async function runScheduledScan(env: any): Promise<void> {
  if (!bootPromise) {
    bootPromise = boot(env).catch((err) => {
      bootPromise = null;
      throw err;
    });
  }
  const app = await bootPromise;
  await refreshPaperBook(env);
  const result = await app.handle({
    method: 'GET',
    pathname: '/api/kalshi/tennis/paper/scan',
    searchParams: new URLSearchParams(),
    headers: new Headers({ 'x-court-tape-trigger': 'cloudflare-cron' }),
    body: undefined,
  });
  if (result) {
    scheduleSave(env);
    await saveChain;
  }
}

// The platform manifest carries no cron trigger, so the scheduled handler is
// idle and the GitHub workflows are the active trigger. If a trigger is added,
// the handler runs the same scan the live page runs, so the book trades
// with no page traffic. The five-minute GitHub workflow stays as a second entry.
export default {
  async scheduled(_event: unknown, env: any, ctx: any): Promise<void> {
    const work = runScheduledScan(env).catch(() => {});
    if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(work);
    else await work;
  },
  async fetch(request: Request, env: any, ctx: any): Promise<Response> {
    const url = new URL(request.url);
    try {
      if (!bootPromise) {
        bootPromise = boot(env).catch((err) => {
          bootPromise = null;
          throw err;
        });
      }
      const app = await bootPromise;

      // Diagnostic: can this Worker reach its own public hostname? A yes here
      // means an in-worker trigger is possible; a 522 means it is not.
      if (url.pathname === '/paper/self-ping') {
        const started = Date.now();
        try {
          const r = await fetch(new URL('/api/health', url).toString());
          return new Response(
            JSON.stringify({ reached: true, status: r.status, ms: Date.now() - started }),
            { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }
          );
        } catch (err) {
          return new Response(
            JSON.stringify({
              reached: false,
              error: err instanceof Error ? err.message : String(err),
              ms: Date.now() - started,
            }),
            { status: 502, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } }
          );
        }
      }

      // Public aliases for the two read-only paper endpoints. The worker only
      // hands /api/* to the app, so map them to their canonical routes here.
      const apiPathname =
        url.pathname === '/paper/scan'
          ? '/api/kalshi/tennis/paper/scan'
          : url.pathname === '/paper/gate-selftest'
            ? '/api/kalshi/tennis/paper/gate-selftest'
            : url.pathname === '/paper/entry-check'
              ? '/api/kalshi/tennis/paper/entry-check'
              : url.pathname === '/paper/deposit'
                ? '/api/kalshi/tennis/paper/deposit'
                : url.pathname;

      if (url.pathname.startsWith('/api/') || apiPathname !== url.pathname) {
        const body =
          request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
        const handle = () =>
          app.handle({
            method: request.method,
            pathname: apiPathname,
            searchParams: url.searchParams,
            headers: request.headers,
            body,
          });
        // A paper read and every scan answer from the stored book, not from
        // whatever copy this instance booted with. A stale copy would judge
        // "already held" on old positions and could open a duplicate fill.
        if (
          request.method === 'GET' &&
          (apiPathname === '/api/kalshi/tennis/paper' ||
            apiPathname === '/api/kalshi/tennis/paper/scan')
        ) {
          await refreshPaperBook(env);
        }
        // Pause and reset rewrite the whole book, so they take the same lock.
        const isPaperBookWrite =
          request.method === 'POST' &&
          (apiPathname === '/api/kalshi/tennis/paper/toggle' ||
            apiPathname === '/api/kalshi/tennis/paper/deposit' ||
            apiPathname === '/api/kalshi/tennis/paper/reset');
        let result: any;
        if (isPaperBookWrite) {
          let handled: any = null;
          await withPaperLock(env, async () => {
            handled = await handle();
          });
          result = handled;
        } else {
          result = await handle();
        }
        if (!result) {
          return new Response(JSON.stringify({ error: 'Paper book is busy. Try again.' }), {
            status: 503,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        if (result.file) {
          return env.ASSETS.fetch(new Request(new URL('/' + result.file, url), request));
        }
        const headers = new Headers(result.headers);
        headers.set('cache-control', 'no-store');
        scheduleSave(env);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(saveChain);
        return new Response(result.body ?? null, { status: result.statusCode, headers });
      }

      // A visit to the page is also a scan. The single-page app polls the book
      // itself, but a crawler or a plain link check does not run JavaScript, so
      // the entry page starts one background tick here. The route is the same
      // portfolio read the app makes, so the same gate and the same lock run.
      if (
        request.method === 'GET' &&
        (url.pathname === '/' || url.pathname === '/index.html') &&
        ctx &&
        typeof ctx.waitUntil === 'function'
      ) {
        ctx.waitUntil(
          app
            .handle({
              method: 'GET',
              pathname: '/api/kalshi/tennis/paper',
              searchParams: new URLSearchParams(),
              headers: new Headers({ 'x-court-tape-trigger': 'page-load' }),
              body: undefined,
            })
            .then(() => {
              scheduleSave(env);
              return saveChain;
            })
            .catch(() => {})
        );
      }

      const asset = await env.ASSETS.fetch(request);
      if (asset.status !== 404) return asset;
      return env.ASSETS.fetch(new Request(new URL('/index.html', url), request));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Server error';
      return new Response(JSON.stringify({ error: message }), {
        status: 500,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }
  },
};
