import net from 'node:net';
import { PREVIEW_MARKER_PREFIX } from '../../../src/shared/preview-headers.js';
import { applyPreviewUpstreamHeaders } from '../../../src/shared/preview-upstream.js';
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from '../../../src/shared/preview-port.js';
import { previewResponseHasNoBody } from '../../../src/shared/preview-tunnel-protocol.js';
import { closeWebSocketQuietly as closeQuietly } from '../../../src/shared/websocket-close.js';

/**
 * Forwards one preview request to a dev server on loopback. It targets only
 * 127.0.0.1, then ::1, and refuses the provider's reserved ports and the live
 * Kilo server ports. The caller (the preview tunnel) owns the transport.
 */

export type PreviewForwardFailure = 'reserved' | 'not_listening' | 'timeout' | 'invalid';

export type PreviewForwarderDeps = {
  /** Provider reserved ports and live Kilo ports, read on each request. */
  refusedPorts: () => readonly number[];
  /** Time to the response headers. */
  headTimeoutMs: number;
  /** Time to an open upstream WebSocket. */
  socketTimeoutMs: number;
  /** How long a resolved loopback host stays cached. */
  loopbackCacheTtlMs?: number;
  /** Maximum number of ports kept in the loopback host cache. */
  loopbackCacheMaxEntries?: number;
  /** Clock used by the loopback host cache; tests may replace it. */
  now?: () => number;
};

export type PreviewHttpRequest = {
  port: number;
  method: string;
  /** Path and query; it must start with `/`. */
  path: string;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  signal: AbortSignal;
};

export type PreviewSocketRequest = {
  port: number;
  path: string;
  headers: Headers;
  protocols: string[];
};

export type PreviewForwardResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: PreviewForwardFailure };

export type PreviewForwarder = {
  fetch(request: PreviewHttpRequest): Promise<PreviewForwardResult<Response>>;
  openSocket(request: PreviewSocketRequest): Promise<PreviewForwardResult<WebSocket>>;
};

const DROPPED_UPSTREAM_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'forwarded',
  'x-real-ip',
  'accept-encoding',
]);

const DROPPED_UPSTREAM_PREFIXES = [
  'proxy-',
  'sec-websocket-',
  'x-forwarded-',
  PREVIEW_MARKER_PREFIX,
];

/** The request headers a dev server sees: no proxy, marker or hop-by-hop header. */
export function upstreamHeaders(source: Headers, port: number): Headers {
  const headers = new Headers();
  for (const [name, value] of source) {
    const lower = name.toLowerCase();
    if (DROPPED_UPSTREAM_HEADERS.has(lower)) continue;
    if (DROPPED_UPSTREAM_PREFIXES.some(prefix => lower.startsWith(prefix))) continue;
    headers.append(name, value);
  }
  applyPreviewUpstreamHeaders(headers, port, 'if-present');
  // Bun asks for a compressed body unless told otherwise.
  headers.set('accept-encoding', 'identity');
  return headers;
}

const DROPPED_DOWNSTREAM_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'set-cookie',
]);

/** The dev server's response headers, without hop-by-hop or marker headers. */
export function downstreamHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const [name, value] of source) {
    const lower = name.toLowerCase();
    if (DROPPED_DOWNSTREAM_HEADERS.has(lower)) continue;
    if (lower.startsWith(PREVIEW_MARKER_PREFIX)) continue;
    headers.append(name, value);
  }
  for (const cookie of source.getSetCookie()) headers.append('set-cookie', cookie);
  return headers;
}

const LOOPBACK_HOSTS = ['127.0.0.1', '::1'] as const;
type LoopbackHost = (typeof LOOPBACK_HOSTS)[number];

/** Rejects and closes the pending connect when `signal` aborts. */
function accepts(host: LoopbackHost, port: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const finish = (): void => {
      signal.removeEventListener('abort', onAbort);
      socket.destroy();
    };
    const onAbort = (): void => {
      finish();
      reject(new PreviewDeadlineError());
    };
    // A connect can end with a close and no error; the first event settles the probe.
    const onFailure = (): void => {
      finish();
      resolve(false);
    };
    socket.on('error', onFailure);
    socket.once('close', onFailure);
    socket.once('connect', () => {
      finish();
      resolve(true);
    });
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

/** The loopback address that accepts on `port`. */
async function listeningHost(port: number, signal: AbortSignal): Promise<LoopbackHost | null> {
  for (const hostname of LOOPBACK_HOSTS) {
    if (await accepts(hostname, port, signal)) return hostname;
  }
  return null;
}

/** The loopback URL for `path`, or null when the path could leave the loopback origin. */
function loopbackUrl(
  scheme: 'http' | 'ws',
  host: LoopbackHost,
  port: number,
  path: string
): string | null {
  if (!path.startsWith('/')) return null;
  const origin = `${scheme}://${host === '::1' ? '[::1]' : host}:${port}`;
  try {
    const url = new URL(`${origin}${path}`);
    return url.origin === new URL(origin).origin ? url.toString() : null;
  } catch {
    return null;
  }
}

function isPreviewPort(port: number): boolean {
  return Number.isInteger(port) && port >= PREVIEW_PORT_MIN && port <= PREVIEW_PORT_MAX;
}

class PreviewDeadlineError extends Error {
  constructor() {
    super('Preview upstream deadline passed');
  }
}

/** Races `work` against a deadline; the timer never outlives `work`. */
async function withDeadline<T>(
  timeoutMs: number,
  work: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new PreviewDeadlineError()), timeoutMs);
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => reject(new PreviewDeadlineError()), {
          once: true,
        });
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Bun's client accepts headers and protocols; the DOM constructor type does not show them. */
type WebSocketWithOptionsCtor = new (
  url: string,
  options: { headers: Headers; protocols: string[] }
) => WebSocket;
const WebSocketWithOptions = WebSocket as unknown as WebSocketWithOptionsCtor;

/** Opens the upstream socket; rejects on error, close or abort before open. */
function openUpstreamSocket(
  url: string,
  headers: Headers,
  protocols: string[],
  signal: AbortSignal
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocketWithOptions(url, { headers, protocols });
    socket.binaryType = 'arraybuffer';
    const cleanup = (): void => {
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onFailure);
      socket.removeEventListener('close', onFailure);
      signal.removeEventListener('abort', onAbort);
    };
    const onOpen = (): void => {
      cleanup();
      resolve(socket);
    };
    const onFailure = (): void => {
      cleanup();
      reject(new Error('Preview upstream WebSocket failed'));
    };
    const onAbort = (): void => {
      cleanup();
      closeQuietly(socket, 1000, '');
      reject(new PreviewDeadlineError());
    };
    socket.addEventListener('open', onOpen);
    socket.addEventListener('error', onFailure);
    socket.addEventListener('close', onFailure);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

function failureOf(error: unknown): PreviewForwardFailure {
  return error instanceof PreviewDeadlineError ? 'timeout' : 'not_listening';
}

const CONNECTION_REFUSED_CODES = new Set([
  'ECONNREFUSED',
  'ConnectionRefused',
  'FailedToOpenSocket',
]);

/** Bound on `cause` traversal, in case a chain is cyclic. */
const MAX_CAUSE_DEPTH = 5;

function isConnectionRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return false;
    const record = current as { code?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && CONNECTION_REFUSED_CODES.has(record.code)) return true;
    current = record.cause;
  }
  return false;
}

const DEFAULT_LOOPBACK_CACHE_TTL_MS = 30_000;
const DEFAULT_LOOPBACK_CACHE_MAX_ENTRIES = 64;

type LoopbackHostCache = {
  get(port: number): LoopbackHost | null;
  set(port: number, host: LoopbackHost): void;
  delete(port: number): void;
};

function createLoopbackHostCache(
  ttlMs: number,
  maxEntries: number,
  now: () => number
): LoopbackHostCache {
  const entries = new Map<number, { host: LoopbackHost; expiresAt: number }>();
  const limit = Math.max(1, Math.floor(maxEntries));
  return {
    get(port) {
      const entry = entries.get(port);
      if (entry === undefined) return null;
      if (now() >= entry.expiresAt) {
        entries.delete(port);
        return null;
      }
      entries.delete(port);
      entries.set(port, entry);
      return entry.host;
    },
    set(port, host) {
      entries.delete(port);
      entries.set(port, { host, expiresAt: now() + ttlMs });
      while (entries.size > limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    delete(port) {
      entries.delete(port);
    },
  };
}

export function createPreviewForwarder(deps: PreviewForwarderDeps): PreviewForwarder {
  const cache = createLoopbackHostCache(
    deps.loopbackCacheTtlMs ?? DEFAULT_LOOPBACK_CACHE_TTL_MS,
    deps.loopbackCacheMaxEntries ?? DEFAULT_LOOPBACK_CACHE_MAX_ENTRIES,
    deps.now ?? Date.now
  );
  const isRefused = (port: number): boolean =>
    !isPreviewPort(port) || deps.refusedPorts().includes(port);

  async function fetchLoopback(
    request: PreviewHttpRequest
  ): Promise<PreviewForwardResult<Response>> {
    if (isRefused(request.port)) {
      cache.delete(request.port);
      return { ok: false, reason: 'reserved' };
    }
    if (loopbackUrl('http', '127.0.0.1', request.port, request.path) === null) {
      return { ok: false, reason: 'invalid' };
    }
    const method = request.method.toUpperCase();
    const streamsBody = method !== 'GET' && method !== 'HEAD' && request.body !== null;
    const fetchHost = (host: LoopbackHost, signal: AbortSignal): Promise<Response> =>
      fetch(loopbackUrl('http', host, request.port, request.path) ?? '', {
        method: request.method,
        headers: upstreamHeaders(request.headers, request.port),
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: request.body }),
        redirect: 'manual',
        decompress: false,
        signal,
      });
    try {
      const upstream = await withDeadline(deps.headTimeoutMs, async deadline => {
        const signal = AbortSignal.any([request.signal, deadline]);
        const cached = cache.get(request.port);
        if (streamsBody) {
          let host = cached;
          if (host === null) {
            host = await listeningHost(request.port, signal);
            if (host === null) return null;
            cache.set(request.port, host);
          }
          try {
            return await fetchHost(host, signal);
          } catch (error) {
            if (!signal.aborted && isConnectionRefused(error)) cache.delete(request.port);
            throw error;
          }
        }
        const firstHost: LoopbackHost = cached ?? '127.0.0.1';
        const fallbackHost: LoopbackHost = firstHost === '127.0.0.1' ? '::1' : '127.0.0.1';
        try {
          const response = await fetchHost(firstHost, signal);
          cache.set(request.port, firstHost);
          return response;
        } catch (error) {
          if (signal.aborted || !isConnectionRefused(error)) throw error;
          cache.delete(request.port);
        }
        try {
          const response = await fetchHost(fallbackHost, signal);
          cache.set(request.port, fallbackHost);
          return response;
        } catch (error) {
          if (!signal.aborted && isConnectionRefused(error)) cache.delete(request.port);
          throw error;
        }
      });
      if (upstream === null) return { ok: false, reason: 'not_listening' };
      const body = previewResponseHasNoBody(method, upstream.status) ? null : upstream.body;
      if (body === null) void upstream.body?.cancel().catch(() => undefined);
      return {
        ok: true,
        value: new Response(body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: downstreamHeaders(upstream.headers),
        }),
      };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  async function openLoopbackSocket(
    request: PreviewSocketRequest
  ): Promise<PreviewForwardResult<WebSocket>> {
    if (isRefused(request.port)) {
      cache.delete(request.port);
      return { ok: false, reason: 'reserved' };
    }
    if (loopbackUrl('ws', '127.0.0.1', request.port, request.path) === null) {
      return { ok: false, reason: 'invalid' };
    }
    const openHost = (host: LoopbackHost, signal: AbortSignal): Promise<WebSocket> =>
      openUpstreamSocket(
        loopbackUrl('ws', host, request.port, request.path) ?? '',
        upstreamHeaders(request.headers, request.port),
        request.protocols,
        signal
      );
    try {
      const socket = await withDeadline(deps.socketTimeoutMs, async deadline => {
        const cached = cache.get(request.port);
        const firstHost: LoopbackHost = cached ?? '127.0.0.1';
        const fallbackHost: LoopbackHost = firstHost === '127.0.0.1' ? '::1' : '127.0.0.1';
        try {
          const socket = await openHost(firstHost, deadline);
          cache.set(request.port, firstHost);
          return socket;
        } catch (error) {
          if (error instanceof PreviewDeadlineError || deadline.aborted) throw error;
          cache.delete(request.port);
        }
        try {
          const socket = await openHost(fallbackHost, deadline);
          cache.set(request.port, fallbackHost);
          return socket;
        } catch (error) {
          if (!(error instanceof PreviewDeadlineError) && !deadline.aborted) {
            cache.delete(request.port);
          }
          throw error;
        }
      });
      return { ok: true, value: socket };
    } catch (error) {
      return { ok: false, reason: failureOf(error) };
    }
  }

  return { fetch: fetchLoopback, openSocket: openLoopbackSocket };
}
