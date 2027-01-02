import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  BodyTooLargeError,
  matchStsGithubAppTarget,
  type StsGithubAppRoute,
} from './sts-github-app';
import type { RelayRequest } from './relay';
import {
  parseTraceContext,
  traceLogFields,
} from '../../../packages/ai-gateway-secure-proxy-contracts/src/trace';

/** Caddy sends the whole request head at once; a GET has no body to wait for. */
const HEADERS_TIMEOUT_MS = 10_000;
/**
 * Bounds receiving the complete request from the client, not handler execution or the upstream
 * GitHub call (which UPSTREAM_TIMEOUT_MS in relay.ts bounds).
 */
const REQUEST_TIMEOUT_MS = 30_000;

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

/** One line per unexpected handler failure: never a message, stack, header, token or body. */
export type RelayInternalErrorLog = {
  event: 'github_app_relay_internal_error';
  method: string;
  route: StsGithubAppRoute['name'] | null;
  status: 500;
  reason: 'internal_error';
  errorName: string;
  traceId?: string;
  ms: number;
};

export type RelayServerOptions = {
  onInternalError?: (line: RelayInternalErrorLog) => void;
  now?: () => number;
};

function classifyError(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return STANDARD_ERRORS.get(error.constructor) ?? 'UnknownError';
}

function webHeaders(incoming: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) for (const entry of value) headers.append(name, entry);
  }
  return headers;
}

/** The Node HTTP adapter of a relay handler: Web `Request` fields in, a streamed `Response` out. */
export function createRelayServer(
  handle: (request: RelayRequest) => Promise<Response>,
  options?: RelayServerOptions
): Server {
  const now = options?.now ?? Date.now;
  const server = createServer((req, res) => {
    const startedAt = now();
    const method = req.method ?? 'GET';
    const target = req.url ?? '/';
    const match = matchStsGithubAppTarget(target);
    const route = match.matched && match.allowed ? match.route.name : null;
    const headers = webHeaders(req.headers);
    const traceContext = parseTraceContext(headers);
    const controller = new AbortController();
    // The caller went away before the answer was written: stop the GitHub call too.
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    const length = req.headers['content-length'];
    const hasBody =
      req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
    let bodyConsumed = false;
    const readBody = async (maxBytes: number): Promise<Uint8Array> => {
      bodyConsumed = true;
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of req) {
        if (controller.signal.aborted) throw new Error('request_aborted');
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array);
        total += bytes.byteLength;
        if (total > maxBytes) {
          req.resume();
          throw new BodyTooLargeError();
        }
        chunks.push(bytes);
      }
      return Buffer.concat(chunks, total);
    };
    if (!hasBody) req.resume();

    void (async () => {
      let response: Response;
      try {
        response = await handle({
          method,
          target,
          headers,
          hasBody,
          readBody,
          signal: controller.signal,
        });
      } catch (error) {
        options?.onInternalError?.({
          event: 'github_app_relay_internal_error',
          method,
          route,
          status: 500,
          reason: 'internal_error',
          errorName: classifyError(error),
          ...traceLogFields(traceContext),
          ms: now() - startedAt,
        });
        response = Response.json({ error: 'internal_error' }, { status: 500 });
      } finally {
        if (!bodyConsumed) req.resume();
      }
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body === null) {
        res.end();
        return;
      }
      await pipeline(Readable.fromWeb(response.body), res);
      // A failed write or a broken stream ends this one response, never the process.
    })().catch(() => res.destroy());
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  return server;
}
