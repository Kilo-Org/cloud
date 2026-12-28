export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type HttpRetryOptions = {
  fetch?: FetchLike;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxRetryAfterMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export class RemoteApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;

  constructor(message: string, status: number, retryable: boolean, retryAfterMs?: number) {
    super(message);
    this.name = 'RemoteApiError';
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;
/** Deadline of one attempt, response body included. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Largest JSON body a provider may return. */
const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024;

function defaultSleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function parseProviderRetryDelayMs(response: Response): number | undefined {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    const timestamp = Date.parse(retryAfter);
    if (Number.isFinite(timestamp)) {
      return Math.max(0, timestamp - Date.now());
    }
  }
  // Only treat x-ratelimit-reset as a cooldown when the primary quota is actually exhausted.
  if (response.headers.get('x-ratelimit-remaining') === '0') {
    const resetEpoch = response.headers.get('x-ratelimit-reset');
    if (resetEpoch) {
      const seconds = Number(resetEpoch);
      if (Number.isFinite(seconds) && seconds > 0) {
        return Math.max(0, seconds * 1000 - Date.now());
      }
    }
  }
  return undefined;
}

function isRetryableResponse(response: Response, method: string): boolean {
  const { status } = response;
  const isPost = method.toUpperCase() === 'POST';

  // For non-idempotent POST requests, retry ONLY on explicit pre-execution rate-limit / unavailable
  // responses (429, 503, or rate-limited 403), never on ambiguous 500/502/504 after a write may have committed.
  if (status === 429 || status === 503) {
    return true;
  }
  if (status === 403) {
    if (response.headers.get('retry-after') !== null) return true;
    if (response.headers.get('x-ratelimit-remaining') === '0') return true;
  }
  if (!isPost && (status === 408 || (status >= 500 && status <= 599))) {
    return true;
  }
  return false;
}

/**
 * Builds the adapter error for a failed provider response, deriving retryability from the same
 * method-aware policy that `fetchWithRetry` applies.
 */
export function remoteApiErrorFromResponse(
  message: string,
  response: Response,
  method: string
): RemoteApiError {
  return new RemoteApiError(message, response.status, isRetryableResponse(response, method));
}

function bodyTooLarge(response: Response): RemoteApiError {
  return new RemoteApiError(
    `Provider response exceeded ${String(MAX_JSON_BODY_BYTES)} bytes`,
    response.status,
    false
  );
}

/** Reads a provider's JSON body, and stops the download when it exceeds the size limit. */
export async function readJsonBody(response: Response): Promise<unknown> {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const whole = await response.text();
    if (new TextEncoder().encode(whole).byteLength > MAX_JSON_BODY_BYTES) {
      throw bodyTooLarge(response);
    }
    return JSON.parse(whole);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let received = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      const bytes = chunk.value instanceof Uint8Array ? chunk.value : new Uint8Array(chunk.value);
      received += bytes.byteLength;
      if (received > MAX_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw bodyTooLarge(response);
      }
      text += decoder.decode(bytes, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(text + decoder.decode());
}

/**
 * Executes an HTTP request with bounded retries on retryable responses:
 * - Gives each attempt its own deadline, and returns a failed response without its body.
 * - Honors the full provider `Retry-After` / `x-ratelimit-reset` wait when within `maxRetryAfterMs`;
 *   if the provider asks to wait longer than the local budget, stops immediately and throws a
 *   retryable `RemoteApiError` with `retryAfterMs` instead of retrying early.
 * - Never replays non-idempotent `POST` requests after ambiguous transport errors.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: HttpRetryOptions = {}
): Promise<Response> {
  const fetchFn: FetchLike = options.fetch ?? ((input, reqInit) => fetch(input, reqInit));
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const maxRetryAfterMs = options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  const sleep = options.sleep ?? defaultSleep;
  const method = (init.method ?? 'GET').toUpperCase();
  const isPost = method === 'POST';

  const safeInit: RequestInit = { ...init, redirect: 'manual' };
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetchFn(url, {
        ...safeInit,
        signal: init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (response.ok) return response;
      if (!isRetryableResponse(response, method) || attempt === maxAttempts) {
        await response.body?.cancel().catch(() => undefined);
        return response;
      }
      const providerDelay = parseProviderRetryDelayMs(response);
      if (providerDelay !== undefined && providerDelay > maxRetryAfterMs) {
        await response.body?.cancel().catch(() => undefined);
        throw new RemoteApiError(
          `Rate limited (${String(response.status)}); provider requested retry after ${String(Math.ceil(providerDelay / 1000))}s (exceeds local wait budget)`,
          response.status,
          true,
          providerDelay
        );
      }
      const delayMs = providerDelay ?? baseDelayMs * 2 ** (attempt - 1);
      await response.body?.cancel().catch(() => undefined);
      await sleep(delayMs);
    } catch (error) {
      if (error instanceof RemoteApiError) throw error;
      lastError = error;
      if (isPost || attempt === maxAttempts) break;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }

  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new RemoteApiError(`Network error calling ${url}: ${reason}`, 0, !isPost);
}
