import type { ClientRequest, IncomingMessage } from 'node:http';
import { Agent, request as httpsRequest, type RequestOptions } from 'node:https';
import type { Socket } from 'node:net';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { TLSSocket } from 'node:tls';
import { EGRESS_TLS_COMPAT_CURVES, EGRESS_TLS_STRICT_CIPHERS } from '@kilocode/sts-contracts';
import {
  GITHUB_EGRESS_CONNECT_TIMEOUT_MS,
  GITHUB_EGRESS_DEFAULT_UPSTREAM_TIMEOUT_MS,
} from '@kilocode/github-egress-client/contract';
import { DestinationError, isPublicAddress } from './destination';

/** The one request function the transport uses; a test injects a local one. */
export type HttpsRequestFactory = (options: RequestOptions) => ClientRequest;

export type UpstreamRequest = {
  /** One of the contract hosts, such as `api.github.com`. */
  host: string;
  /** The absolute path and query, exactly as received after the host segment. */
  path: string;
  method: string;
  /** The allowlisted request headers; the transport adds `Host`. */
  headers: Headers;
  body: Readable | null;
  signal: AbortSignal;
};

export type UpstreamErrorCode =
  | 'destination_denied'
  | 'dns_unavailable'
  | 'connection_failed'
  | 'tls_failed'
  | 'timeout'
  | 'aborted';

export class UpstreamError extends Error {
  constructor(readonly code: UpstreamErrorCode) {
    super(code);
    this.name = 'UpstreamError';
  }
}

export type UpstreamHooks = {
  /** Called once when the response body passes the configured limit. */
  responseTooLarge: () => void;
};

export type UpstreamResponse = {
  status: number;
  headers: Headers;
  body: Readable | null;
};

export type Upstream = (
  request: UpstreamRequest,
  hooks: UpstreamHooks
) => Promise<UpstreamResponse>;

export type UpstreamDeps = {
  /** Resolves a host to one checked address; the process wires `resolveDestination`. */
  resolve: (hostname: string) => Promise<string>;
  /** Drops a cached address after a connect-level failure to that address. */
  invalidateAddress?: (hostname: string, address: string) => void;
  request?: HttpsRequestFactory;
  /** Bounds setup (agent queueing, connect, TLS) and an idle upload; capped by the request signal. */
  connectTimeoutMs?: number;
  /** Bounds the wait for response headers from the end of upload; capped by the request signal. */
  upstreamTimeoutMs?: number;
  /** Bounds one streamed response body. */
  maxResponseBytes?: number;
};

export const DEFAULT_CONNECT_TIMEOUT_MS = GITHUB_EGRESS_CONNECT_TIMEOUT_MS;
export const DEFAULT_UPSTREAM_TIMEOUT_MS = GITHUB_EGRESS_DEFAULT_UPSTREAM_TIMEOUT_MS;
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

// Prefer CNSA 2.0 hybrid / CNSA 1.0 P-384 first, keeping X25519/P-256 fallback because GitHub's
// TLS 1.3 edge currently rejects secp384r1-only offers.
export const UPSTREAM_TLS_POLICY = {
  minVersion: 'TLSv1.3',
  ecdhCurve: EGRESS_TLS_COMPAT_CURVES,
  ciphers: EGRESS_TLS_STRICT_CIPHERS,
} as const;

const CONNECT_FAILURE_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT']);

const TLS_ERROR_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'EPROTO',
]);

function isTlsError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code ?? '';
  return (
    TLS_ERROR_CODES.has(code) ||
    code.startsWith('ERR_TLS_') ||
    code.startsWith('ERR_SSL_') ||
    /certificate/i.test(error.message)
  );
}

/** A response body that fails once it passes the limit; the source is destroyed with it. */
function limitedBody(
  incoming: IncomingMessage,
  maxBytes: number,
  tooLarge: () => void,
  onChunk?: () => void
): Readable {
  let received = 0;
  let reported = false;
  const counter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      onChunk?.();
      received += chunk.length;
      if (received > maxBytes) {
        if (!reported) {
          reported = true;
          tooLarge();
        }
        done(new Error('response_too_large'));
        return;
      }
      done(null, chunk);
    },
  });
  void pipeline(incoming, counter).catch(() => undefined);
  return counter;
}

/** Resolves the host within the request deadline and stops waiting when the caller aborts. */
async function resolveWithDeadline(
  resolve: (hostname: string) => Promise<string>,
  hostname: string,
  signal: AbortSignal,
  deadlineAt: number
): Promise<string> {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new UpstreamError('timeout');
  if (signal.aborted) throw new UpstreamError('aborted');
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new UpstreamError('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => reject(new UpstreamError('timeout')), remaining);
    timer.unref();
  });
  try {
    return await Promise.race([resolve(hostname), stopped]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * Forwards one request to a GitHub host over TLS, pinned to a checked public address and verifying
 * the certificate against the host name. It never follows a redirect: a 3xx is returned as it came.
 * Request and response bodies stream through; neither is read to the end first.
 */
export function createUpstream(deps: UpstreamDeps): Upstream {
  const request = deps.request ?? httpsRequest;
  // One agent per host: a pooled TLS socket is reused only for the host it was verified for.
  const agents = new Map<string, Agent>();
  const agentFor = (host: string): Agent => {
    const existing = agents.get(host);
    if (existing !== undefined) return existing;
    const created = new Agent({ keepAlive: true, maxSockets: 64 });
    agents.set(host, created);
    return created;
  };
  const connectTimeoutMs = deps.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const upstreamTimeoutMs = deps.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const maxResponseBytes = deps.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  return async (input, hooks) => {
    // DNS gets its own bound so a late answer never starts a connection; the response deadline
    // starts only after the request has been sent.
    const deadlineAt = Date.now() + upstreamTimeoutMs;
    let address: string;
    try {
      address = await resolveWithDeadline(deps.resolve, input.host, input.signal, deadlineAt);
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      if (error instanceof DestinationError) throw new UpstreamError(error.code);
      throw new UpstreamError('dns_unavailable');
    }
    if (!isPublicAddress(address)) throw new UpstreamError('destination_denied');
    if (input.signal.aborted) throw new UpstreamError('aborted');
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) throw new UpstreamError('timeout');

    return await new Promise<UpstreamResponse>((resolve, reject) => {
      let settled = false;
      let upstream: ClientRequest | null = null;
      let deadline: NodeJS.Timeout | null = null;
      let setup: NodeJS.Timeout | null = null;
      let watchedSocket: Socket | null = null;
      let stopBodyReading: (() => void) | null = null;
      let onBodyError: (() => void) | null = null;

      function clearSetup(): void {
        if (setup !== null) {
          clearTimeout(setup);
          setup = null;
        }
      }
      function setupReady(): void {
        clearSetup();
        stopWatching();
      }
      function onSocketConnect(): void {
        if (settled || watchedSocket === null) return;
        // A TLS socket is ready after the handshake, not at TCP connect. `authorized` flips at
        // `secureConnect`; a pooled socket has already flipped it.
        const tls = watchedSocket as Partial<TLSSocket>;
        if (tls.encrypted === true && tls.authorized !== true) {
          watchedSocket.once('secureConnect', setupReady);
          return;
        }
        setupReady();
      }
      function stopWatching(): void {
        if (watchedSocket !== null) {
          watchedSocket.removeListener('connect', onSocketConnect);
          watchedSocket.removeListener('secureConnect', setupReady);
          watchedSocket = null;
        }
      }
      function watchSocket(socket: Socket): void {
        if (settled || watchedSocket === socket) return;
        stopWatching();
        watchedSocket = socket;
        if (socket.connecting) socket.once('connect', onSocketConnect);
        else onSocketConnect();
      }
      function watchRequestSockets(request: ClientRequest): void {
        request.once('socket', watchSocket);
        // A pooled socket can be assigned inside the request call, before the listener above.
        if (request.socket) watchSocket(request.socket);
      }
      function clean(): void {
        clearSetup();
        stopWatching();
        if (deadline !== null) clearTimeout(deadline);
        upstream?.removeListener('socket', watchSocket);
        input.signal.removeEventListener('abort', onAbort);
        if (input.body !== null && onBodyError !== null) {
          input.body.removeListener('error', onBodyError);
          onBodyError = null;
        }
      }
      function fail(code: UpstreamErrorCode): void {
        if (settled) return;
        settled = true;
        clean();
        upstream?.destroy();
        reject(new UpstreamError(code));
      }
      function succeed(response: UpstreamResponse): void {
        if (settled) return;
        settled = true;
        clean();
        resolve(response);
      }
      function onAbort(): void {
        fail('aborted');
      }

      input.signal.addEventListener('abort', onAbort, { once: true });
      // An abort between the check above and the listener must not start an exchange.
      if (input.signal.aborted) {
        fail('aborted');
        return;
      }
      if (input.body !== null && (input.body.destroyed || input.body.errored !== null)) {
        fail('connection_failed');
        return;
      }

      // Node arms `ClientRequest.setTimeout` only after a socket connects, so a request waiting for
      // a pooled socket, a TCP connect or the TLS handshake had no bound. This timer covers those
      // setup steps and clears as soon as the socket is ready.
      setup = setTimeout(() => fail('timeout'), connectTimeoutMs);

      const headers: Record<string, string> = Object.fromEntries(input.headers);
      headers.host = input.host;

      const created = (() => {
        try {
          return request({
            hostname: address,
            port: 443,
            servername: input.host,
            path: input.path,
            method: input.method,
            headers,
            agent: agentFor(input.host),
            ...UPSTREAM_TLS_POLICY,
            maxHeaderSize: 32_768,
          });
        } catch {
          return null;
        }
      })();
      if (created === null) {
        fail('connection_failed');
        return;
      }
      upstream = created;
      watchRequestSockets(created);

      // The setup timer covers agent queueing, connect and TLS. Once the socket is ready, this
      // bounds an idle upload; the response deadline starts only after the request has been sent.
      created.setTimeout(connectTimeoutMs, () => fail('timeout'));
      created.once('finish', () => {
        if (settled) return;
        created.setTimeout(0);
        deadline = setTimeout(() => fail('timeout'), upstreamTimeoutMs);
      });
      created.once('error', error => {
        if (input.signal.aborted) {
          fail('aborted');
          return;
        }
        if (settled) return;
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (CONNECT_FAILURE_CODES.has(code)) deps.invalidateAddress?.(input.host, address);
        fail(isTlsError(error) ? 'tls_failed' : 'connection_failed');
      });
      created.once('upgrade', () => fail('connection_failed'));
      created.once('response', incoming => {
        try {
          if (settled) {
            incoming.destroy();
            return;
          }
          const uploadIncomplete = input.body !== null && !created.writableFinished;
          created.setTimeout(0);
          const status = incoming.statusCode ?? 0;
          if (status < 200 || status > 599) {
            incoming.destroy();
            fail('connection_failed');
            return;
          }
          if (uploadIncomplete) {
            // Upstream answered before the upload finished: stop reading the caller's body right
            // away and keep a bounded teardown on the unfinished request instead of leaving it
            // piping untimed on a pooled socket.
            stopBodyReading?.();
          }
          const responseHeaders = new Headers();
          for (let index = 0; index < incoming.rawHeaders.length; index += 2)
            responseHeaders.append(incoming.rawHeaders[index], incoming.rawHeaders[index + 1]);
          if (input.method === 'HEAD' || [204, 205, 304].includes(status)) {
            incoming.resume();
            if (uploadIncomplete) {
              created.on('error', () => undefined);
              created.destroy();
            }
            succeed({ status, headers: responseHeaders, body: null });
            return;
          }
          let onEarlyChunk: (() => void) | undefined;
          const responseBody = limitedBody(incoming, maxResponseBytes, hooks.responseTooLarge, () =>
            onEarlyChunk?.()
          );
          if (uploadIncomplete) {
            let uploadDestroyed = false;
            let earlyTimer: NodeJS.Timeout | null = null;
            const clearEarlyTimer = (): void => {
              if (earlyTimer !== null) {
                clearTimeout(earlyTimer);
                earlyTimer = null;
              }
            };
            const cleanupEarly = (): void => {
              clearEarlyTimer();
              onEarlyChunk = undefined;
              incoming.removeListener('end', destroyUpload);
              incoming.removeListener('close', destroyUpload);
              incoming.removeListener('error', destroyUpload);
              responseBody.removeListener('close', destroyUpload);
              responseBody.removeListener('error', destroyUpload);
              input.signal.removeEventListener('abort', onEarlyAbort);
            };
            const destroyUpload = (): void => {
              if (uploadDestroyed) return;
              uploadDestroyed = true;
              cleanupEarly();
              stopBodyReading?.();
              created.on('error', () => undefined);
              created.destroy();
            };
            const onEarlyAbort = (): void => {
              incoming.destroy();
              destroyUpload();
            };
            const onEarlyTimeout = (): void => {
              incoming.destroy(new Error('timeout'));
              destroyUpload();
            };
            const resetEarlyTimer = (): void => {
              clearEarlyTimer();
              if (uploadDestroyed) return;
              earlyTimer = setTimeout(onEarlyTimeout, connectTimeoutMs);
            };
            // Bound a stalled or unconsumed early response while the upload request is still open.
            onEarlyChunk = resetEarlyTimer;
            resetEarlyTimer();
            incoming.once('end', destroyUpload);
            incoming.once('close', destroyUpload);
            incoming.once('error', destroyUpload);
            responseBody.once('close', destroyUpload);
            responseBody.once('error', destroyUpload);
            input.signal.addEventListener('abort', onEarlyAbort, { once: true });
            if (input.signal.aborted) {
              onEarlyAbort();
            } else if (incoming.readableEnded || incoming.destroyed) {
              destroyUpload();
            }
          }
          succeed({
            status,
            headers: responseHeaders,
            body: responseBody,
          });
        } catch {
          incoming.destroy();
          fail('connection_failed');
        }
      });

      if (input.body === null) {
        created.end();
      } else {
        // A pipeline would destroy the caller's request stream when the upstream fails, so the
        // caller would see a reset instead of the refusal. Stop reading on an upstream error:
        // pause instead of draining the caller body, so the refusal is written with
        // `Connection: close` and the socket closes without draining unbounded upload bytes.
        const body = input.body;
        const stopReading = (): void => {
          body.unpipe(created);
          if (!body.readableEnded) body.pause();
        };
        stopBodyReading = stopReading;
        onBodyError = () => fail('connection_failed');
        created.once('error', stopReading);
        created.once('close', stopReading);
        body.once('error', onBodyError);
        body.pipe(created);
      }
    });
  };
}
