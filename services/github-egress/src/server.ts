import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  githubEgressAudience,
  type GitHubEgressAudience,
} from '@kilocode/github-egress-client/contract';
import type { EgressRequest, EgressResponse } from './egress';

/** The ALB closes an idle connection after 60 s; Node must close it later than that. */
const KEEP_ALIVE_TIMEOUT_MS = 65_000;
/** The ALB sends the request head at once; a slow or partial head is refused here. */
const HEADERS_TIMEOUT_MS = 10_000;

const STANDARD_ERRORS = new Map<object, string>([
  [Error, 'Error'],
  [EvalError, 'EvalError'],
  [RangeError, 'RangeError'],
  [ReferenceError, 'ReferenceError'],
  [SyntaxError, 'SyntaxError'],
  [TypeError, 'TypeError'],
  [URIError, 'URIError'],
  [AggregateError, 'AggregateError'],
]);

type EgressInternalErrorRoute = 'healthz' | GitHubEgressAudience | null;

/** One line per unexpected handler failure: never a message, stack, header, token or path. */
export type EgressInternalErrorLog = {
  event: 'github_egress_internal_error';
  method: string;
  route: EgressInternalErrorRoute;
  status: 500;
  reason: 'internal_error';
  errorName: string;
  ms: number;
};

function classifyError(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return STANDARD_ERRORS.get(error.constructor) ?? 'UnknownError';
}

function classifyRoute(target: string): EgressInternalErrorRoute {
  const question = target.indexOf('?');
  const path = question === -1 ? target : target.slice(0, question);
  if (path === '/healthz') return 'healthz';
  const segments = path.split('/');
  return githubEgressAudience(segments[2] ?? '');
}

function webHeaders(incoming: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
  }
  return headers;
}

/**
 * The Node HTTP adapter: it passes the request body as a stream to the handler and streams the
 * handler's response back. It terminates no TLS (the load balancer does) and does not bind a
 * socket itself; `main.ts` binds all interfaces on a private-subnet instance behind the load
 * balancer.
 */
export function createEgressServer(
  handle: (request: EgressRequest) => Promise<EgressResponse>,
  onInternalError?: (line: EgressInternalErrorLog) => void,
  now: () => number = Date.now
): Server {
  const server = createServer((req, res) => {
    const startedAt = now();
    const method = req.method ?? 'GET';
    const target = req.url ?? '/';
    const route = classifyRoute(target);
    const controller = new AbortController();
    // The caller went away before the answer was written: stop the upstream exchange too.
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    const length = req.headers['content-length'];
    const hasBody =
      req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');

    void (async () => {
      let response: EgressResponse;
      try {
        response = await handle({
          method,
          target,
          headers: webHeaders(req.headers),
          body: hasBody ? req : null,
          signal: controller.signal,
        });
      } catch (error) {
        // A handler that throws is a bug, not a client error; record it without its detail.
        onInternalError?.({
          event: 'github_egress_internal_error',
          method,
          route,
          status: 500,
          reason: 'internal_error',
          errorName: classifyError(error),
          ms: Math.max(0, now() - startedAt),
        });
        response = {
          status: 500,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: Readable.from([Buffer.from(JSON.stringify({ error: 'internal_error' }))]),
        };
      }
      // A body that has not finished arriving was not (fully) consumed by the handler: refusing
      // it (or failing early) must not drain unbounded unread bytes over a keep-alive socket.
      // Close the connection after flushing the response instead. Bodies fully consumed by the
      // handler and bodyless requests keep using keep-alive.
      const hasUnreadBody = hasBody && !req.readableEnded;
      if (hasUnreadBody) {
        res.shouldKeepAlive = false;
        // Node otherwise waits for the unread body before closing; destroy the socket once the
        // response has flushed so remaining upload bytes are never drained.
        res.once('finish', () => req.socket?.destroy());
      }
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        ...(hasUnreadBody ? { connection: 'close' } : {}),
      });
      // A caller waits for the headers even when the first body chunk is delayed.
      res.flushHeaders();
      if (response.body === null) {
        res.end();
        return;
      }
      await pipeline(response.body, res);
    })().catch(() => res.destroy());
  });
  // The ALB keeps an idle connection for 60 s. Node's 5 s default closes the socket first, and a
  // request the ALB sends on that socket then fails as a 502. Node adds its 1 s keep-alive buffer
  // when it sets the socket timeout.
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  // A slow or partial head is a denial-of-service bound, so it stays at 10 s, below the keep-alive
  // value. Raising it above 65 s, as the usual ordering suggests, would let a client hold a
  // connection for over a minute. Node only requires headersTimeout to be at most requestTimeout
  // when requestTimeout is non-zero, and that is disabled below. Node checks the header age on its
  // 30 s connections interval, so a slow head is cut off at the next check.
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  // No total server request deadline: the forwarded upstream exchange bounds the upload with its
  // connect budget, and the in-flight bound and load balancer idle timeout bound a stalled body.
  server.requestTimeout = 0;
  // Bound concurrent connections per instance so a connection flood cannot exhaust file
  // descriptors or memory; legitimate keep-alive traffic is far below this.
  server.maxConnections = 1024;
  return server;
}
