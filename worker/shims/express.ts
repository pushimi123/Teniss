// Tiny Express stand-in for the Worker build. It keeps the route table that
// server.ts registers and runs one request through it.

export interface WorkerRequest {
  method: string;
  pathname: string;
  searchParams: URLSearchParams;
  headers: Headers;
  body?: string;
}

interface Route {
  method: string;
  re: RegExp;
  keys: string[];
  handler: (req: any, res: any) => unknown;
}

function compile(path: string): { re: RegExp; keys: string[] } {
  if (path === '*') return { re: /^.*$/, keys: [] };
  const keys: string[] = [];
  const pattern = path
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:([A-Za-z0-9_]+)/g, (_m, key: string) => {
      keys.push(key);
      return '([^/]+)';
    });
  return { re: new RegExp(`^${pattern}$`), keys };
}

function jsonResponse(body: unknown) {
  const headers = new Headers({ 'content-type': 'application/json; charset=utf-8' });
  return { statusCode: 200, headers, body: JSON.stringify(body), file: null as string | null };
}

function createRes() {
  const res: any = {
    statusCode: 200,
    headers: new Headers(),
    body: null as string | null,
    file: null as string | null,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.headers.set('content-type', 'application/json; charset=utf-8');
      res.body = JSON.stringify(payload);
      return res;
    },
    send(payload: unknown) {
      res.body = typeof payload === 'string' ? payload : JSON.stringify(payload);
      return res;
    },
    end(payload?: unknown) {
      if (typeof payload === 'string') res.body = payload;
      return res;
    },
    setHeader(name: string, value: string) {
      res.headers.set(name, String(value));
      return res;
    },
    type(value: string) {
      res.headers.set('content-type', value);
      return res;
    },
    sendFile(_p: string) {
      res.file = 'index.html';
      return res;
    },
  };
  return res;
}

export let currentApp: any = null;

export function express() {
  const routes: Route[] = [];
  const middlewares: Array<(req: any, res: any, next: () => void) => unknown> = [];
  const app: any = function () {};

  app.disable = () => app;
  app.enable = () => app;
  app.set = () => app;
  app.use = (fn: unknown) => {
    if (typeof fn === 'function') middlewares.push(fn as any);
    return app;
  };
  const add = (method: string) => (path: string, handler: any) => {
    routes.push({ method, ...compile(path), handler });
    return app;
  };
  app.get = add('GET');
  app.post = add('POST');
  app.put = add('PUT');
  app.patch = add('PATCH');
  app.delete = add('DELETE');
  app.all = add('*');
  app.listen = () => ({ close() {} });
  app.routes = routes;
  app.handle = async (request: WorkerRequest) => {
    const res = createRes();
    for (const mw of middlewares) {
      try {
        mw({ headers: request.headers }, res, () => {});
      } catch {
        // Ignore middleware that the Worker does not support.
      }
    }
    const method = request.method === 'HEAD' ? 'GET' : request.method;
    const route = routes.find((r) => r.method === method && r.re.test(request.pathname));
    if (!route) {
      return jsonResponse({ error: 'Not found' });
    }
    const match = request.pathname.match(route.re) as RegExpMatchArray;
    const params: Record<string, string> = {};
    route.keys.forEach((key, index) => {
      params[key] = decodeURIComponent(match[index + 1] ?? '');
    });
    const query: Record<string, string> = {};
    for (const [key, value] of request.searchParams) query[key] = value;
    let body: unknown = {};
    if (request.body) {
      try {
        body = JSON.parse(request.body);
      } catch {
        body = {};
      }
    }
    const req = {
      method,
      path: request.pathname,
      originalUrl: request.pathname,
      url: request.pathname,
      query,
      params,
      body,
      headers: request.headers,
    };
    try {
      await route.handler(req, res);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Server error';
      res.status(500).json({ error: message });
    }
    return res;
  };

  currentApp = app;
  return app;
}

express.json = () => (_req: any, _res: any, next: () => void) => next && next();
express.static = () => (_req: any, _res: any, next: () => void) => next && next();
express.urlencoded = express.json;
express.default = express;

export default express;
