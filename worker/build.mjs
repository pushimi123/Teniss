// Build the Worker bundle and the seed file for the Sites deploy.
// Run: node worker/build.mjs

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const shim = (name) => path.resolve(root, 'worker/shims', name);

const seed = {};
for (const name of [
  'prediction_ledger.json',
  'paper_portfolio.json',
  'paper_archive.jsonl',
  'prediction_archive.jsonl',
]) {
  const file = path.resolve(root, 'data', name);
  if (fs.existsSync(file)) seed[name] = fs.readFileSync(file, 'utf8');
}
fs.writeFileSync(
  path.resolve(root, 'worker/seed.json'),
  JSON.stringify(seed),
  'utf8'
);

fs.mkdirSync(path.resolve(root, 'worker/dist'), { recursive: true });

await build({
  entryPoints: [path.resolve(root, 'worker/entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  target: 'es2022',
  outfile: path.resolve(root, 'worker/dist/entry.js'),
  absWorkingDir: root,
  alias: {
    'node:fs': shim('fs.ts'),
    'node:path': shim('path.ts'),
    'node:url': shim('url.ts'),
    'dotenv/config': shim('empty.ts'),
    express: shim('express.ts'),
    vite: shim('vite.ts'),
    '@google/genai': shim('genai.ts'),
  },
  loader: { '.json': 'json' },
  logLevel: 'info',
});

console.log('Worker bundle written to worker/dist/entry.js');
