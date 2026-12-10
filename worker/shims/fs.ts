// In-memory stand-in for node:fs on Cloudflare Workers.
// The worker entry loads saved content before the app starts and saves
// changed files after a request finishes.

const files = new Map<string, string>();
const dirty = new Set<string>();
const stamps = new Map<string, number>();

function enoent(p: string): Error {
  const err = new Error(`ENOENT: no such file or directory, open '${p}'`);
  (err as unknown as { code: string }).code = 'ENOENT';
  return err;
}

export function hydrate(entries: Array<[string, string]>): void {
  files.clear();
  dirty.clear();
  stamps.clear();
  for (const [key, value] of entries) {
    files.set(key, value);
    stamps.set(key, Date.now());
  }
}

export function collectDirty(): string[] {
  const out = [...dirty];
  dirty.clear();
  return out;
}

export function getText(key: string): string | undefined {
  return files.get(key);
}

// Replace one file with the durable copy. The dirty flag is cleared because the
// new text already matches what the database holds.
export function setText(key: string, value: string): void {
  files.set(key, value);
  dirty.delete(key);
  stamps.set(key, Date.now());
}

export function hasText(key: string): boolean {
  return files.has(key);
}

export const shim = {
  existsSync(p: string): boolean {
    return files.has(p);
  },
  readFileSync(p: string, _enc?: unknown): string {
    const value = files.get(p);
    if (value === undefined) throw enoent(p);
    return value;
  },
  writeFileSync(p: string, data: unknown): void {
    files.set(p, typeof data === 'string' ? data : String(data));
    dirty.add(p);
    stamps.set(p, Date.now());
  },
  appendFileSync(p: string, data: unknown): void {
    const prev = files.get(p) ?? '';
    files.set(p, prev + (typeof data === 'string' ? data : String(data)));
    dirty.add(p);
    stamps.set(p, Date.now());
  },
  mkdirSync(): void {
    // No directories in the virtual file system.
  },
  rmSync(p: string): void {
    files.delete(p);
    dirty.add(p);
  },
  unlinkSync(p: string): void {
    files.delete(p);
    dirty.add(p);
  },
  statSync(p: string) {
    if (!files.has(p)) throw enoent(p);
    return { mtimeMs: stamps.get(p) ?? Date.now(), size: (files.get(p) ?? '').length };
  },
  copyFileSync(from: string, to: string): void {
    const value = files.get(from);
    if (value === undefined) throw enoent(from);
    files.set(to, value);
    dirty.add(to);
  },
  promises: {
    async readFile(p: string) {
      return shim.readFileSync(p);
    },
    async writeFile(p: string, data: unknown) {
      shim.writeFileSync(p, data);
    },
  },
  default: undefined as unknown,
};

shim.default = shim;

export default shim;
