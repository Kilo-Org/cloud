import { stripPreviewMarkerHeaders } from '../shared/preview-headers.js';
import { isValidPreviewPort } from './host.js';
import { previewUpstreamHost, previewUpstreamUrl } from './upstream.js';
import {
  bridgeSockets,
  utsSocketGate,
  type PreviewSocketAuthorization,
  type SocketRelayGate,
} from './websocket-bridge.js';
import { closeWebSocketQuietly } from '../shared/websocket-close.js';

// Time to response headers. A dev server can compile a page on its first request.
export const PREVIEW_UPSTREAM_TIMEOUT_MS = 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const PREVIEW_SESSION_EXPIRED_TEXT = 'Preview session expired';

export type PreviewContainerTcpPort = {
  fetch(url: string, request: Request): Promise<Response>;
};

export type PreviewContainerPort = {
  readonly running: boolean;
  getTcpPort(port: number): PreviewContainerTcpPort;
};

export const PREVIEW_NOT_RUNNING_TEXT = 'The sandbox is not running';
export const PREVIEW_RESERVED_PORT_TEXT = 'That port is reserved';
export const PREVIEW_NOT_LISTENING_TEXT = 'Nothing is listening on that port';
export const PREVIEW_UPSTREAM_TIMEOUT_TEXT = 'The server on that port did not respond in time';
export const PREVIEW_UNAVAILABLE_TEXT = 'Preview is temporarily unavailable';
export const PREVIEW_NOT_READY_TEXT = 'The sandbox is not ready';
/** A preview URL opened without its cookie, for example from a copied link. */
export const PREVIEW_SESSION_MISSING_TEXT =
  'Preview session is missing or expired. Open the preview again from the chat.';

export function previewNotRunningResponse(): Response {
  return fixedResponse(503, PREVIEW_NOT_RUNNING_TEXT);
}

function fixedResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

function isAbortError(error: unknown): boolean {
  const seen = new Set<unknown>();
  const stack: unknown[] = [error];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || current === null || seen.has(current)) continue;
    seen.add(current);
    if (typeof current !== 'object') continue;
    const record = current as { name?: unknown; cause?: unknown };
    if (record.name === 'AbortError' || record.name === 'TimeoutError') return true;
    if (record.cause !== undefined) stack.push(record.cause);
  }
  return false;
}

function expired(expiresAtMs: number | undefined): boolean {
  return expiresAtMs !== undefined && (!Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now());
}

function statusForCloseCode(closeCode: number): number {
  return closeCode === 1013 ? 503 : 401;
}

async function cancelBody(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) return;
  await body.cancel().catch(() => undefined);
}

function guardResponseBody(
  source: ReadableStream<Uint8Array>,
  expiresAtMs?: number,
  gate?: SocketRelayGate
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  let recheckTimer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let completed = false;

  const clearTimers = () => {
    if (expiryTimer !== undefined) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
    if (recheckTimer !== undefined) {
      clearInterval(recheckTimer);
      recheckTimer = undefined;
    }
  };

  const fail = (error: Error) => {
    if (stopped || completed) return;
    stopped = true;
    clearTimers();
    void reader.cancel(error).catch(() => undefined);
    controller?.error(error);
  };

  const armExpiry = () => {
    if (stopped || completed || expiresAtMs === undefined) return;
    const remaining = expiresAtMs - Date.now();
    if (remaining <= 0) {
      fail(new Error(PREVIEW_SESSION_EXPIRED_TEXT));
      return;
    }
    expiryTimer = setTimeout(
      () => {
        expiryTimer = undefined;
        armExpiry();
      },
      Math.min(MAX_TIMER_MS, remaining)
    );
  };

  const checkAuthorization = async (): Promise<Error | null> => {
    if (expired(expiresAtMs)) return new Error(PREVIEW_SESSION_EXPIRED_TEXT);
    if (gate === undefined) return null;
    const result = await gate.check();
    if (stopped || completed) return null;
    if (expired(expiresAtMs)) return new Error(PREVIEW_SESSION_EXPIRED_TEXT);
    return result.action === 'close' ? new Error(result.reason) : null;
  };

  return new ReadableStream<Uint8Array>(
    {
      start(streamController) {
        controller = streamController;
        if (gate !== undefined) {
          recheckTimer = setInterval(() => {
            if (stopped || completed) return;
            void checkAuthorization().then(error => {
              if (error !== null) fail(error);
            });
          }, gate.intervalMs);
        }
        if (expiresAtMs !== undefined) armExpiry();
      },
      async pull(streamController) {
        if (stopped || completed) return;
        const before = await checkAuthorization();
        if (before !== null) {
          fail(before);
          return;
        }
        if (stopped) return;
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          if (stopped) return;
          stopped = true;
          clearTimers();
          streamController.error(error);
          return;
        }
        if (stopped) return;
        if (next.done) {
          completed = true;
          clearTimers();
          streamController.close();
          return;
        }
        const after = await checkAuthorization();
        if (after !== null) {
          fail(after);
          return;
        }
        if (stopped) return;
        streamController.enqueue(next.value);
      },
      async cancel(reason) {
        if (stopped || completed) return;
        stopped = true;
        clearTimers();
        await reader.cancel(reason).catch(() => undefined);
      },
    },
    { highWaterMark: 0 }
  );
}

/**
 * Enforces the preview credential deadline and parent authorization before the
 * response is handed on and while its body streams. A denial returns 401/503
 * and cancels the upstream body instead of returning its headers.
 */
export async function guardPreviewHttpResponse(
  response: Response,
  expiresAtMs?: number,
  gate?: SocketRelayGate
): Promise<Response> {
  if (expired(expiresAtMs)) {
    await cancelBody(response.body);
    return fixedResponse(401, PREVIEW_SESSION_EXPIRED_TEXT);
  }
  if (gate !== undefined) {
    const result = await gate.check();
    if (result.action === 'close') {
      await cancelBody(response.body);
      return fixedResponse(statusForCloseCode(result.closeCode), result.reason);
    }
    if (expired(expiresAtMs)) {
      await cancelBody(response.body);
      return fixedResponse(401, PREVIEW_SESSION_EXPIRED_TEXT);
    }
  }
  if (response.body === null) {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return new Response(guardResponseBody(response.body, expiresAtMs, gate), {
    status: response.status,
    headers: response.headers,
  });
}

function buildUpstreamRequest(
  request: Request,
  url: string,
  port: number,
  signal: AbortSignal
): Request {
  const headers = stripPreviewMarkerHeaders(request.headers);
  headers.set('Host', previewUpstreamHost(port));
  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    redirect: 'manual',
    signal,
  };
  if (request.body !== null && request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = request.body;
    init.duplex = 'half';
  }
  return new Request(url, init);
}

function bridgeWebSocket(
  response: Response,
  expiresAtMs?: number,
  gate?: SocketRelayGate
): Response {
  const containerSocket = response.webSocket;
  if (containerSocket === null || containerSocket === undefined) {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  if (expiresAtMs !== undefined && expiresAtMs <= Date.now()) {
    containerSocket.accept();
    closeWebSocketQuietly(containerSocket, 1008, 'Preview session expired');
    return new Response('Preview session expired', { status: 401 });
  }
  const pair = new WebSocketPair();
  bridgeSockets(pair[1], containerSocket, expiresAtMs, undefined, gate);
  return new Response(null, {
    status: response.status,
    webSocket: pair[0],
    headers: response.headers,
  });
}

export async function fetchPreviewPort(
  container: PreviewContainerPort,
  port: number,
  request: Request,
  isReserved: (port: number) => boolean,
  expiresAtMs?: number,
  authorization?: PreviewSocketAuthorization
): Promise<Response> {
  if (!isValidPreviewPort(port) || isReserved(port)) {
    return fixedResponse(403, PREVIEW_RESERVED_PORT_TEXT);
  }
  if (container.running !== true) {
    return previewNotRunningResponse();
  }
  if (expired(expiresAtMs)) {
    return fixedResponse(401, PREVIEW_SESSION_EXPIRED_TEXT);
  }

  const gate = authorization === undefined ? undefined : utsSocketGate(authorization);
  const controller = new AbortController();
  const timeoutMs =
    expiresAtMs === undefined
      ? PREVIEW_UPSTREAM_TIMEOUT_MS
      : Math.min(PREVIEW_UPSTREAM_TIMEOUT_MS, expiresAtMs - Date.now());
  const timer = setTimeout(() => controller.abort(), Math.max(0, timeoutMs));
  let response: Response;
  try {
    const incoming = new URL(request.url);
    const url = previewUpstreamUrl(incoming.pathname, incoming.search, port);
    response = await container
      .getTcpPort(port)
      .fetch(url, buildUpstreamRequest(request, url, port, controller.signal));
  } catch (error) {
    clearTimeout(timer);
    if (isAbortError(error)) {
      return expired(expiresAtMs)
        ? fixedResponse(401, PREVIEW_SESSION_EXPIRED_TEXT)
        : fixedResponse(504, PREVIEW_UPSTREAM_TIMEOUT_TEXT);
    }
    return fixedResponse(502, PREVIEW_NOT_LISTENING_TEXT);
  }
  clearTimeout(timer);

  if (response.webSocket !== null && response.webSocket !== undefined) {
    return bridgeWebSocket(response, expiresAtMs, gate);
  }
  return guardPreviewHttpResponse(response, expiresAtMs, gate);
}
