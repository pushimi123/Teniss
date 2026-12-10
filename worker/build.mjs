// Build the Worker bundle and the seed file for the Sites deploy.
// Run: node worker/build.mjs

import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

// The live bundle reports exactly which source it was built from, so a deployed
// instance cannot be confused with the working tree. The code hash covers the
// files that decide the entry rules, so an evidence-only commit does not change
// it and a rule change always does.
const RUNTIME_FILES = ['server.ts', 'worker/entry.ts', 'shared/arb-exit-bands.json'];
function buildStamp() {
  let commit = 'unknown';
  let dirty = '';
  try {
    commit = execSync('git rev-parse --short HEAD', { cwd: root }).toString().trim();
    if (
      execSync(`git status --porcelain -- ${RUNTIME_FILES.join(' ')}`, { cwd: root })
        .toString()
        .trim()
    ) {
      dirty = '-dirty';
    }
  } catch {
    // A source archive without git still builds; the stamp says unknown.
  }
  const hash = crypto.createHash('sha256');
  for (const file of RUNTIME_FILES) hash.update(fs.readFileSync(path.resolve(root, file)));
  return { commit: commit + dirty, codeHash: hash.digest('hex').slice(0, 12), builtAt: new Date().toISOString() };
}
const stamp = buildStamp();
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
  define: {
    __BUILD_COMMIT__: JSON.stringify(stamp.commit),
    __BUILD_TIME__: JSON.stringify(stamp.builtAt),
    __BUILD_CODE_HASH__: JSON.stringify(stamp.codeHash),
  },
  logLevel: 'info',
});

console.log('Worker bundle written to worker/dist/entry.js');
