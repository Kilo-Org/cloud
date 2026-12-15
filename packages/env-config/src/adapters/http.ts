export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type HttpRetryOptions = {
  fetch?: FetchLike;
  maxAttempts?: number;
  baseDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
};

export class RemoteApiError extends Error {
  readonly status: number;
  readonly retryable: boolean;

  constructor(message: string, status: number, retryable: boolean) {
    super(message);
    this.name = 'RemoteApiError';
    this.status = status;
    this.retryable = retryable;
  }
}

const DEFAULT_MAX_ATTEMPTS = 4;
const DEFAULT_BASE_DELAY_MS = 500;
const MAX_RETRY_AFTER_MS = 30_000;

function defaultSleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function parseRetryAfterMs(response: Response): number | undefined {
  const retryAfter = response.headers.get('retry-after');
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
    const timestamp = Date.parse(retryAfter);
    if (Number.isFinite(timestamp)) {
      return Math.min(Math.max(0, timestamp - Date.now()), MAX_RETRY_AFTER_MS);
    }
  }
  const resetEpoch = response.headers.get('x-ratelimit-reset');
  if (resetEpoch) {
    const seconds = Number(resetEpoch);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.max(0, seconds * 1000 - Date.now()), MAX_RETRY_AFTER_MS);
    }
  }
  return undefined;
}

function isRetryableResponse(response: Response): boolean {
  const { status } = response;
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return true;
  }
  // GitHub reports primary and secondary rate limits with HTTP 403 plus rate-limit headers.
  if (status === 403) {
    if (response.headers.get('retry-after') !== null) return true;
    if (response.headers.get('x-ratelimit-remaining') === '0') return true;
  }
  return false;
}

/**
 * Executes an HTTP request with bounded retries on transport failures, 408, 429, rate-limited 403,
 * and 5xx. Non-retryable 4xx permission/validation responses fail fast without retrying.
 */
export async function fetchWithRetry(
  url: string,
  init: RequestInit,
  options: HttpRetryOptions = {}
): Promise<Response> {
  const fetchFn: FetchLike = options.fetch ?? ((input, reqInit) => fetch(input, reqInit));
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const baseDelayMs = options.baseDelayMs ?? DEFAULT_BASE_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetchFn(url, init);
      if (response.ok || !isRetryableResponse(response) || attempt === maxAttempts) {
        return response;
      }
      const retryAfter = parseRetryAfterMs(response);
      const delayMs = retryAfter ?? baseDelayMs * 2 ** (attempt - 1);
      await response.body?.cancel().catch(() => undefined);
      await sleep(delayMs);
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts) break;
      await sleep(baseDelayMs * 2 ** (attempt - 1));
    }
  }

  const reason = lastError instanceof Error ? lastError.message : String(lastError);
  throw new RemoteApiError(`Network error calling ${url}: ${reason}`, 0, true);
}
