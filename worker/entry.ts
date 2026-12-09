// Cloudflare Worker entry for CourtTape.
// 1. Load saved JSON files from D1 into the virtual file system.
// 2. Start the existing Express app on top of small shims.
// 3. Serve assets, route /api/* to the app, save changed files after the reply.

import { collectDirty, getText, hydrate } from './shims/fs';
import * as expressShim from './shims/express';
import seed from './seed.json';

const DATA_PREFIX = '/app/data/';
const FILES = [
  'prediction_ledger.json',
  'paper_portfolio.json',
  'paper_archive.jsonl',
  'prediction_archive.jsonl',
];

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
  globalAny.process = {
    env: { NODE_ENV: 'production' },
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

  // Must run after hydrate(): the app reads the files at import time.
  await import('../server.ts');
  const app = expressShim.currentApp;
  if (!app) throw new Error('CourtTape app did not start.');

  if (toSeed.length) {
    saveChain = saveChain.then(() => saveFiles(env, toSeed)).catch(() => {});
    await saveChain;
  }
  return app;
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

export default {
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

      // Public aliases for the two read-only paper endpoints. The worker only
      // hands /api/* to the app, so map them to their canonical routes here.
      const apiPathname =
        url.pathname === '/paper/scan'
          ? '/api/kalshi/tennis/paper/scan'
          : url.pathname === '/paper/gate-selftest'
            ? '/api/kalshi/tennis/paper/gate-selftest'
            : url.pathname;

      if (url.pathname.startsWith('/api/') || apiPathname !== url.pathname) {
        const body =
          request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
        const result = await app.handle({
          method: request.method,
          pathname: apiPathname,
          searchParams: url.searchParams,
          headers: request.headers,
          body,
        });
        if (result.file) {
          return env.ASSETS.fetch(new Request(new URL('/' + result.file, url), request));
        }
        const headers = new Headers(result.headers);
        headers.set('cache-control', 'no-store');
        scheduleSave(env);
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(saveChain);
        return new Response(result.body ?? null, { status: result.statusCode, headers });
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
