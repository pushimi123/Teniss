// Small POSIX path helper for the Worker build (only a few calls are used).

function normalize(input: string): string {
  const absolute = input.startsWith('/');
  const parts: string[] = [];
  for (const part of input.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(part);
  }
  const joined = parts.join('/');
  return absolute ? '/' + joined : joined;
}

export function resolve(...args: string[]): string {
  const joined = args.filter((part) => typeof part === 'string' && part.length > 0).join('/');
  const absolute = joined.startsWith('/');
  const cleaned = normalize(joined);
  return absolute ? cleaned || '/' : '/' + cleaned;
}

export function join(...args: string[]): string {
  return normalize(args.filter(Boolean).join('/'));
}

export function dirname(input: string): string {
  const clean = normalize(input);
  const idx = clean.lastIndexOf('/');
  if (idx <= 0) return '/';
  return clean.slice(0, idx);
}

export function basename(input: string): string {
  const clean = normalize(input);
  const idx = clean.lastIndexOf('/');
  return idx === -1 ? clean : clean.slice(idx + 1);
}

export function extname(input: string): string {
  const base = basename(input);
  const idx = base.lastIndexOf('.');
  return idx <= 0 ? '' : base.slice(idx);
}

export const sep = '/';

const path = { resolve, join, dirname, basename, extname, sep, default: undefined as unknown };
path.default = path;

export default path;
