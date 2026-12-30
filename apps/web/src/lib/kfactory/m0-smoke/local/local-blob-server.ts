import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export type LocalBlobFaultOperation = 'put' | 'get' | 'delete' | 'any';

export type LocalBlobFault = {
  operation: LocalBlobFaultOperation;
  status?: number;
  code?: string;
  error?: string;
  remaining?: number | null;
  match?: string | null;
};

type StoredObject = {
  pathname: string;
  contentType: string;
  bodyBase64: string;
  etag: string;
  createdAt: string;
};

type PersistedIndex = {
  objects: Record<string, StoredObject>;
};

type RequestLogEntry = {
  method: string;
  operation: string;
  status: number;
  storeOk: boolean | null;
  faulted: boolean;
};

type ActiveFault = Required<Pick<LocalBlobFault, 'operation' | 'status' | 'code' | 'error'>> & {
  remaining: number | null;
  match: string | null;
};

export type LocalBlobStats = {
  storeId: string;
  count: number;
  bytes: number;
  keys: string[];
  faults: ActiveFault[];
  requests: RequestLogEntry[];
};

export type LocalBlobServerOptions = {
  port: number;
  host?: string;
  storeId: string;
  token: string;
  dataDir: string;
  publicUrl?: string;
};

export type LocalBlobServer = {
  url: string;
  storeId: string;
  dataDir: string;
  port: number;
  stats: () => LocalBlobStats;
  setFault: (fault: LocalBlobFault) => ActiveFault;
  clearFaults: () => void;
  close: () => Promise<void>;
};

export function createLocalOidcToken(): string {
  const payload = Buffer.from(
    JSON.stringify({
      exp: Math.floor(Date.now() / 1000) + 86_400,
      sub: 'kfactory-m0-local-e2e',
    })
  ).toString('base64url');
  return `local.${payload}.signature`;
}

function objectHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}

function normalizeStoreId(value: string): string {
  return value.startsWith('store_') ? value.slice('store_'.length) : value;
}

async function readBody(request: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

function pathnameFromRequestUrl(url: URL): string {
  return decodeURIComponent(url.pathname.replace(/^\/+/, ''));
}

function pathnameFromBlobUrl(target: string): string {
  try {
    return pathnameFromRequestUrl(new URL(target));
  } catch {
    return target.replace(/^\/+/, '');
  }
}

export async function startLocalBlobServer(
  options: LocalBlobServerOptions
): Promise<LocalBlobServer> {
  const host = options.host ?? '0.0.0.0';
  let baseUrl = options.publicUrl ?? `http://127.0.0.1:${options.port}`;
  const indexPath = path.join(options.dataDir, 'index.json');
  mkdirSync(options.dataDir, { recursive: true });

  const objects = new Map<string, StoredObject>();
  if (existsSync(indexPath)) {
    const parsed = JSON.parse(readFileSync(indexPath, 'utf8')) as PersistedIndex;
    for (const [key, value] of Object.entries(parsed.objects ?? {})) {
      objects.set(key, value);
    }
  }

  const faults: ActiveFault[] = [];
  const requests: RequestLogEntry[] = [];

  function persist(): void {
    const persisted: PersistedIndex = { objects: Object.fromEntries(objects) };
    const temp = `${indexPath}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(persisted)}\n`);
    renameSync(temp, indexPath);
  }

  function takeFault(operation: LocalBlobFaultOperation, key: string): ActiveFault | null {
    for (const fault of faults) {
      if (fault.operation !== 'any' && fault.operation !== operation) continue;
      if (fault.match && !key.includes(fault.match)) continue;
      if (fault.remaining !== null) {
        fault.remaining -= 1;
        if (fault.remaining <= 0) faults.splice(faults.indexOf(fault), 1);
      }
      return fault;
    }
    return null;
  }

  function record(entry: RequestLogEntry): void {
    requests.push(entry);
    if (requests.length > 500) requests.splice(0, requests.length - 500);
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${host}:${options.port}`);
    if (url.pathname.startsWith('/__control/')) {
      try {
        if (request.method === 'GET' && url.pathname === '/__control/stats') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify(stats()));
          return;
        }
        if (request.method === 'GET' && url.pathname === '/__control/objects') {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ keys: [...objects.keys()].sort() }));
          return;
        }
        if (request.method === 'POST' && url.pathname === '/__control/fault') {
          const body = JSON.parse((await readBody(request)).toString('utf8')) as LocalBlobFault;
          const created = addFault(body);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ fault: created }));
          return;
        }
        if (request.method === 'POST' && url.pathname === '/__control/clear-faults') {
          faults.length = 0;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ cleared: true }));
          return;
        }
        if (request.method === 'POST' && url.pathname === '/__control/clear-requests') {
          requests.length = 0;
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ cleared: true }));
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

    const authorization = request.headers.authorization;
    if (authorization !== `Bearer ${options.token}`) {
      record({
        method: request.method ?? '',
        operation: 'auth',
        status: 401,
        storeOk: null,
        faulted: false,
      });
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }

    const rawStoreHeader = request.headers['x-vercel-blob-store-id'];
    const storeHeader = typeof rawStoreHeader === 'string' ? rawStoreHeader : null;
    const storeMismatch =
      storeHeader !== null && normalizeStoreId(storeHeader) !== normalizeStoreId(options.storeId);
    if (storeMismatch || (request.method !== 'GET' && storeHeader === null)) {
      record({
        method: request.method ?? '',
        operation: 'store',
        status: 404,
        storeOk: false,
        faulted: false,
      });
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          error: { code: 'store_not_found', message: 'The specified blob store was not found.' },
        })
      );
      return;
    }

    try {
      if (request.method === 'PUT' && url.pathname === '/') {
        const pathname = url.searchParams.get('pathname');
        if (!pathname) {
          record({ method: 'PUT', operation: 'put', status: 400, storeOk: true, faulted: false });
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'missing_pathname' }));
          return;
        }
        const fault = takeFault('put', pathname);
        if (fault) {
          record({
            method: 'PUT',
            operation: 'put',
            status: fault.status,
            storeOk: true,
            faulted: true,
          });
          response.writeHead(fault.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: fault.code, message: fault.error } }));
          return;
        }
        if (objects.has(pathname)) {
          record({ method: 'PUT', operation: 'put', status: 409, storeOk: true, faulted: false });
          response.writeHead(409, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: 'blob_already_exists' } }));
          return;
        }
        const body = await readBody(request);
        const contentTypeHeader = request.headers['x-content-type'];
        const contentType =
          typeof contentTypeHeader === 'string' ? contentTypeHeader : 'application/octet-stream';
        const stored: StoredObject = {
          pathname,
          contentType,
          bodyBase64: body.toString('base64'),
          etag: `"local-${objectHash(`${pathname}:${body.length}:${body.toString('base64').slice(0, 64)}`)}"`,
          createdAt: new Date().toISOString(),
        };
        objects.set(pathname, stored);
        persist();
        record({ method: 'PUT', operation: 'put', status: 200, storeOk: true, faulted: false });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            url: `${baseUrl}/${pathname}`,
            downloadUrl: `${baseUrl}/${pathname}`,
            pathname,
            contentType,
            contentDisposition: 'inline',
            etag: stored.etag,
          })
        );
        return;
      }
      if (request.method === 'GET') {
        const pathname = pathnameFromRequestUrl(url);
        const fault = takeFault('get', pathname);
        if (fault) {
          record({
            method: 'GET',
            operation: 'get',
            status: fault.status,
            storeOk: true,
            faulted: true,
          });
          response.writeHead(fault.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: fault.code, message: fault.error } }));
          return;
        }
        const object = objects.get(pathname);
        if (!object) {
          record({ method: 'GET', operation: 'get', status: 404, storeOk: true, faulted: false });
          response.writeHead(404, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: 'not_found' }));
          return;
        }
        record({ method: 'GET', operation: 'get', status: 200, storeOk: true, faulted: false });
        response.writeHead(200, {
          'content-type': object.contentType,
          'content-length': Buffer.from(object.bodyBase64, 'base64').length,
          etag: object.etag,
          'x-content-type-options': 'nosniff',
        });
        response.end(Buffer.from(object.bodyBase64, 'base64'));
        return;
      }
      if (request.method === 'POST' && url.pathname === '/delete') {
        const body = JSON.parse((await readBody(request)).toString('utf8')) as { urls?: unknown };
        const urls = Array.isArray(body.urls) ? body.urls : [];
        const keys = urls.filter((item): item is string => typeof item === 'string');
        const fault = takeFault('delete', keys.join(','));
        if (fault) {
          record({
            method: 'POST',
            operation: 'delete',
            status: fault.status,
            storeOk: true,
            faulted: true,
          });
          response.writeHead(fault.status, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { code: fault.code, message: fault.error } }));
          return;
        }
        let deleted = 0;
        for (const target of keys) {
          const pathname = pathnameFromBlobUrl(target);
          if (objects.delete(pathname)) deleted += 1;
        }
        if (deleted > 0) persist();
        record({ method: 'POST', operation: 'delete', status: 200, storeOk: true, faulted: false });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ deleted }));
        return;
      }
      record({
        method: request.method ?? '',
        operation: 'unknown',
        status: 405,
        storeOk: true,
        faulted: false,
      });
      response.writeHead(405, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'method_not_allowed' }));
    } catch {
      record({
        method: request.method ?? '',
        operation: 'error',
        status: 500,
        storeOk: true,
        faulted: false,
      });
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'local_blob_failure' }));
    }
  });

  function addFault(input: LocalBlobFault): ActiveFault {
    const fault: ActiveFault = {
      operation: input.operation,
      status: input.status ?? 503,
      code: input.code ?? 'service_unavailable',
      error: input.error ?? 'injected_failure',
      remaining: input.remaining === undefined ? 1 : input.remaining,
      match: input.match ?? null,
    };
    faults.push(fault);
    return fault;
  }

  function stats(): LocalBlobStats {
    const values = [...objects.values()];
    return {
      storeId: options.storeId,
      count: values.length,
      bytes: values.reduce((sum, item) => sum + Buffer.from(item.bodyBase64, 'base64').length, 0),
      keys: values.map(item => item.pathname).sort(),
      faults: faults.map(item => ({ ...item })),
      requests: requests.slice(-200),
    };
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      const address = server.address();
      const boundPort = typeof address === 'object' && address ? address.port : options.port;
      baseUrl = options.publicUrl ?? `http://127.0.0.1:${boundPort}`;
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : options.port;
  return {
    url: baseUrl,
    storeId: options.storeId,
    dataDir: options.dataDir,
    port,
    stats,
    setFault: addFault,
    clearFaults: () => {
      faults.length = 0;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close(error => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
