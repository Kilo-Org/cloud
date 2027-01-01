import type { KiloSessionId } from './types';

export const SPAWNED_NOT_FOUND_MAX_ATTEMPTS = 8;
export const FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS = 1000;
const SPAWNED_NOT_FOUND_RETRY_BASE_DELAY_MS = 200;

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

function notFoundRetryDelayMs(options: {
  retryIndex: number;
  baseMs: number;
  capMs: number;
  random: () => number;
}): number {
  const { retryIndex, baseMs, capMs, random } = options;
  const exponentialMs = Math.min(capMs, baseMs * 2 ** retryIndex);
  const jitteredMs = exponentialMs * (0.5 + random());
  return Math.floor(Math.min(capMs, jitteredMs));
}

/**
 * Retry NOT_FOUND with bounded exponential backoff and jitter so a
 * just-created session can open after a brief propagation miss without
 * stalling for a flat delay.
 */
export async function fetchSessionWithNotFoundRetry<Session>(
  kiloSessionId: KiloSessionId,
  options: {
    query: (id: KiloSessionId) => Promise<Session>;
    sleep?: (ms: number) => Promise<void>;
    maxAttempts?: number;
    delayMs?: number;
    random?: () => number;
  }
): Promise<Session> {
  const sleep = options.sleep ?? defaultFetchSessionSleep;
  const maxAttempts = options.maxAttempts ?? SPAWNED_NOT_FOUND_MAX_ATTEMPTS;
  const baseMs = options.delayMs ?? SPAWNED_NOT_FOUND_RETRY_BASE_DELAY_MS;
  const capMs = Math.max(FETCH_SESSION_NOT_FOUND_RETRY_DELAY_MS, baseMs);
  const random = options.random ?? Math.random;

  let attempt = 0;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry loop
      return await options.query(kiloSessionId);
    } catch (error) {
      if (readFetchSessionErrorCode(error) !== 'NOT_FOUND' || attempt >= maxAttempts) {
        throw error;
      }
      const delayMs = notFoundRetryDelayMs({ retryIndex: attempt, baseMs, capMs, random });
      attempt += 1;
      // eslint-disable-next-line no-await-in-loop -- intentional sequential retry delay
      await sleep(delayMs);
    }
  }
}
