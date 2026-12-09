// The bundled worker has no real file URL, so report a stable app path.

export function fileURLToPath(_url?: unknown): string {
  return '/app/server.ts';
}

export function pathToFileURL(p: string): URL {
  return new URL('file://' + p);
}

export const URL_ = URL;

const url = { fileURLToPath, pathToFileURL, URL: URL_ };
export default url;
