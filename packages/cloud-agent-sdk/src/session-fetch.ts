import type { KiloSessionId } from './types';

export const SPAWNED_NOT_FOUND_MAX_ATTEMPTS = 8;
export const FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS = 1000;

const NOT_FOUND_RETRY_BASE_DELAY_MS = 500;
const NOT_FOUND_RETRY_MIN_JITTER = 0.5;

/**
 * Exponential backoff with jitter for NOT_FOUND retries: delay doubles per
 * attempt, caps at the greater of the configured base delay and
 * `FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS`, then applies 50-100% jitter.
 */
function notFoundRetryDelayMs(attempt: number, baseDelayMs: number): number {
  const maxDelayMs = Math.max(baseDelayMs, FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS);
  const exponential = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
  const jittered = exponential * (NOT_FOUND_RETRY_MIN_JITTER + Math.random() * 0.5);
  return Math.max(1, Math.round(jittered));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** Read `data.code`, then `shape.data.code`, then top-level `code`. */
export function readFetchSessionErrorCode(error: unknown): string | undefined {
  if (!isObject(error)) {
    return undefined;
  }
  const { data } = error;
  if (isObject(data)) {
    const code = asString(data['code']);
    if (code !== undefined) {
      return code;
    }
  }
  const { shape } = error;
  if (isObject(shape)) {
    const shapeData = shape['data'];
    if (isObject(shapeData)) {
      const code = asString(shapeData['code']);
      if (code !== undefined) {
        return code;
      }
    }
  }
  return asString(error['code']);
}

async function defaultFetchSessionSleep(ms: number): Promise<void> {
  // eslint-disable-next-line promise/avoid-new -- setTimeout wrapper is the simplest cross-runtime sleep
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

/** Retry NOT_FOUND with bounded jittered backoff so a just-created session can open. */
export async function fetchSessionWithNotFoundRetry<Session>(
  kiloSessionId: KiloSessionId,
  options: {
    query: (id: KiloSessionId) => Promise<Session>;
    sleep?: (ms: number) => Promise<void>;
    maxAttempts?: number;
    delayMs?: number;
  }
): Promise<Session> {
  const sleep = options.sleep ?? defaultFetchSessionSleep;
  const maxAttempts = options.maxAttempts ?? SPAWNED_NOT_FOUND_MAX_ATTEMPTS;
  const delayMs = options.delayMs ?? NOT_FOUND_RETRY_BASE_DELAY_MS;

  let attempt = 0;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry loop
      return await options.query(kiloSessionId);
    } catch (error) {
      if (readFetchSessionErrorCode(error) !== 'NOT_FOUND' || attempt >= maxAttempts) {
        throw error;
      }
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry delay
      await sleep(notFoundRetryDelayMs(attempt, delayMs));
      attempt += 1;
    }
  }
}
