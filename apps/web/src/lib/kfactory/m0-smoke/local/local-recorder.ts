import http from 'node:http';

export type RecordingProxyRequest = {
  seq: number;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  organizationHeaders: string[];
  credential: 'bearer' | 'cookie' | 'none';
  hasIdempotencyKey: boolean;
};

type HoldRule = {
  method: string | null;
  pathPrefix: string | null;
  remaining: number;
};

type DropRule = {
  method: string | null;
  pathPrefix: string | null;
  remaining: number;
};

type PendingRequest = {
  id: number;
  method: string;
  path: string;
  release: () => void;
};

export type RecordingProxyOptions = {
  port: number;
  host?: string;
  targetBaseUrl: string;
};

export type RecordingProxy = {
  url: string;
  port: number;
  requests: () => RecordingProxyRequest[];
  pending: () => Array<{ id: number; method: string; path: string }>;
  clearRequests: () => void;
  holdNext: (rule: { method?: string; pathPrefix?: string; count?: number }) => void;
  dropNextResponse: (rule: { method?: string; pathPrefix?: string; count?: number }) => void;
  releaseAll: () => void;
  close: () => Promise<void>;
};

function organizationHeaderValues(rawHeaders: string[]): string[] {
  const values: string[] = [];
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if ((rawHeaders[index] ?? '').toLowerCase() === 'x-kilocode-organizationid') {
      values.push(rawHeaders[index + 1] ?? '');
    }
  }
  return values;
}

async function readBody(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function matchesRule(
  rule: { method: string | null; pathPrefix: string | null },
  method: string,
  path: string
): boolean {
  if (rule.method && rule.method.toUpperCase() !== method.toUpperCase()) return false;
  if (rule.pathPrefix && !path.startsWith(rule.pathPrefix)) return false;
  return true;
}

export async function startRecordingProxy(options: RecordingProxyOptions): Promise<RecordingProxy> {
  const host = options.host ?? '127.0.0.1';
  const target = new URL(options.targetBaseUrl);
  const requests: RecordingProxyRequest[] = [];
  const holds: HoldRule[] = [];
  const drops: DropRule[] = [];
  const pending: PendingRequest[] = [];
  let seq = 0;
  let pendingId = 0;

  function log(entry: Omit<RecordingProxyRequest, 'seq'>): void {
    seq += 1;
    requests.push({ seq, ...entry });
    if (requests.length > 2000) requests.splice(0, requests.length - 2000);
  }

  async function forward(
    request: http.IncomingMessage,
    method: string,
    pathWithQuery: string,
    body: Buffer
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
    const headers: Record<string, string | string[]> = {};
    for (let index = 0; index < request.rawHeaders.length; index += 2) {
      const name = request.rawHeaders[index] ?? '';
      const value = request.rawHeaders[index + 1] ?? '';
      const lower = name.toLowerCase();
      if (
        lower === 'host' ||
        lower === 'connection' ||
        lower === 'content-length' ||
        lower === 'transfer-encoding'
      )
        continue;
      const existing = headers[lower];
      if (existing === undefined) headers[lower] = value;
      else if (Array.isArray(existing)) existing.push(value);
      else headers[lower] = [existing, value];
    }
    headers.host = target.host;
    if (body.length > 0 || !['GET', 'HEAD'].includes(method))
      headers['content-length'] = String(body.length);
    return new Promise((resolve, reject) => {
      const upstream = http.request(
        {
          hostname: target.hostname,
          port: target.port || 80,
          method,
          path: pathWithQuery,
          headers,
        },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', chunk => chunks.push(Buffer.from(chunk)));
          response.on('end', () => {
            resolve({
              status: response.statusCode ?? 502,
              headers: response.headers,
              body: Buffer.concat(chunks),
            });
          });
          response.on('error', reject);
        }
      );
      upstream.on('error', reject);
      upstream.end(body);
    });
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${host}:${options.port}`);
    const method = request.method ?? 'GET';

    if (url.pathname.startsWith('/__control/')) {
      try {
        if (method === 'GET' && url.pathname === '/__control/requests') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ requests }));
          return;
        }
        if (method === 'GET' && url.pathname === '/__control/pending') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(
            JSON.stringify({
              pending: pending.map(item => ({ id: item.id, method: item.method, path: item.path })),
            })
          );
          return;
        }
        if (method === 'POST' && url.pathname === '/__control/clear') {
          requests.length = 0;
          seq = 0;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ cleared: true }));
          return;
        }
        if (method === 'POST' && url.pathname === '/__control/hold') {
          const body = JSON.parse((await readBody(request)).toString('utf8')) as {
            method?: string;
            pathPrefix?: string;
            count?: number;
          };
          holds.push({
            method: body.method ?? null,
            pathPrefix: body.pathPrefix ?? null,
            remaining: body.count ?? 1,
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ holds: holds.length }));
          return;
        }
        if (method === 'POST' && url.pathname === '/__control/drop-response') {
          const body = JSON.parse((await readBody(request)).toString('utf8')) as {
            method?: string;
            pathPrefix?: string;
            count?: number;
          };
          drops.push({
            method: body.method ?? null,
            pathPrefix: body.pathPrefix ?? null,
            remaining: body.count ?? 1,
          });
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ drops: drops.length }));
          return;
        }
        if (method === 'POST' && url.pathname === '/__control/release') {
          const held = pending.splice(0, pending.length);
          for (const item of held) item.release();
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ released: held.length }));
          return;
        }
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'unknown_control' }));
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'invalid_control' }));
      }
      return;
    }

    const startedAt = Date.now();
    const body = await readBody(request);
    const organizationHeaders = organizationHeaderValues(request.rawHeaders);
    const authorization = request.headers.authorization;
    const cookie = request.headers.cookie;
    const credential: RecordingProxyRequest['credential'] =
      typeof authorization === 'string' && authorization.toLowerCase().startsWith('bearer ')
        ? 'bearer'
        : cookie
          ? 'cookie'
          : 'none';
    const idempotencyKey = request.headers['idempotency-key'];

    const hold = holds.find(rule => rule.remaining > 0 && matchesRule(rule, method, url.pathname));
    if (hold) {
      hold.remaining -= 1;
      if (hold.remaining <= 0) holds.splice(holds.indexOf(hold), 1);
      await new Promise<void>(resolve => {
        pendingId += 1;
        pending.push({ id: pendingId, method, path: url.pathname, release: resolve });
      });
    }

    const shouldDrop = drops.find(
      rule => rule.remaining > 0 && matchesRule(rule, method, url.pathname)
    );
    if (shouldDrop) {
      shouldDrop.remaining -= 1;
      if (shouldDrop.remaining <= 0) drops.splice(drops.indexOf(shouldDrop), 1);
    }

    try {
      const forwarded = await forward(request, method, `${url.pathname}${url.search}`, body);
      log({
        method,
        path: url.pathname,
        status: forwarded.status,
        durationMs: Date.now() - startedAt,
        organizationHeaders,
        credential,
        hasIdempotencyKey: idempotencyKey !== undefined,
      });
      if (shouldDrop) {
        response.writeHead(502, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'injected_uncertain_outcome' }));
        return;
      }
      const headers: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(forwarded.headers)) {
        if (value === undefined) continue;
        if (name === 'transfer-encoding' || name === 'connection' || name === 'content-length')
          continue;
        headers[name] = value;
      }
      headers['content-length'] = String(forwarded.body.length);
      response.writeHead(forwarded.status, headers);
      response.end(method === 'HEAD' ? undefined : forwarded.body);
    } catch {
      log({
        method,
        path: url.pathname,
        status: 502,
        durationMs: Date.now() - startedAt,
        organizationHeaders,
        credential,
        hasIdempotencyKey: idempotencyKey !== undefined,
      });
      response.writeHead(502, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'local_proxy_upstream_failure' }));
    }
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;

  return {
    url: `http://${host}:${port}`,
    port,
    requests: () =>
      requests.map(item => ({ ...item, organizationHeaders: [...item.organizationHeaders] })),
    pending: () => pending.map(item => ({ id: item.id, method: item.method, path: item.path })),
    clearRequests: () => {
      requests.length = 0;
      seq = 0;
    },
    holdNext: rule => {
      holds.push({
        method: rule.method ?? null,
        pathPrefix: rule.pathPrefix ?? null,
        remaining: rule.count ?? 1,
      });
    },
    dropNextResponse: rule => {
      drops.push({
        method: rule.method ?? null,
        pathPrefix: rule.pathPrefix ?? null,
        remaining: rule.count ?? 1,
      });
    },
    releaseAll: () => {
      const held = pending.splice(0, pending.length);
      for (const item of held) item.release();
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
