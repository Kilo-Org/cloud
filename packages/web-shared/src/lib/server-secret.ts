import 'server-only';

import type { SecretUnavailableReason } from '@kilocode/secrets-client';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { reportStsSecretReadFailure } from '@kilocode/web-shared/lib/sts-secret-read-failure';

export type ServerSecretRead = {
  (name: string, envValue: string): Promise<string>;
  fromSts?(name: string): boolean;
  /**
   * A selected name whose bundle value may be absent until the manager publishes it: the caller's
   * environment value serves that window instead of a `missing` failure.
   */
  optional?(name: string): boolean;
  /** Reads several names from one bundle snapshot, so a rotated pair never mixes halves. */
  many?(names: readonly string[], envValues: readonly string[]): Promise<string[]>;
};

declare global {
  // Instrumentation and route modules can live in different Next.js bundle layers.
  var __kilocodeServerSecretRead: ServerSecretRead | undefined;
}

export function installServerSecretRead(read: ServerSecretRead): void {
  globalThis.__kilocodeServerSecretRead = read;
}

export function serverSecretReadInstalled(): boolean {
  return globalThis.__kilocodeServerSecretRead !== undefined;
}

/** Checks selection without attempting a read or testing STS availability. */
export function serverSecretFromSts(name: string): boolean {
  return globalThis.__kilocodeServerSecretRead?.fromSts?.(name) === true;
}

/** Read in the request, not at module load: STS uses the function's request identity. */
export async function readServerSecret(
  name: string,
  envValue?: string | (() => string)
): Promise<string> {
  const read = globalThis.__kilocodeServerSecretRead;
  const selected = read?.fromSts?.(name) === true;
  // Only an optional selected name keeps its environment value: it is absent from the bundle
  // until the manager publishes it, and the reader answers with that value meanwhile.
  const optional = selected && read?.optional?.(name) === true;
  const fallback =
    selected && !optional
      ? ''
      : typeof envValue === 'function'
        ? envValue()
        : (envValue ?? getEnvVariable(name));
  if (read === undefined) return fallback;
  const pending = read(name, fallback);
  if (!selected || optional) return await pending;
  const value = await pending;
  return /\S/.test(value) ? value : await missingSelectedValue(name);
}

/**
 * Reads several secrets from one bundle snapshot. A background refresh between two single reads
 * can deliver one half of a rotated pair, so every pair (an access key id and its secret) reads
 * through here. A deployment that selects none of the names, or a reader without a snapshot read,
 * keeps the single-read behavior. Values come back in `names` order.
 */
export async function readServerSecrets(names: readonly string[]): Promise<string[]> {
  const read = globalThis.__kilocodeServerSecretRead;
  if (read === undefined || read.many === undefined) {
    return await Promise.all(names.map(name => readServerSecret(name)));
  }
  const selected = names.map(name => read.fromSts?.(name) === true);
  if (!selected.some(Boolean)) return await Promise.all(names.map(name => readServerSecret(name)));
  const values = await read.many(
    names,
    names.map(name => getEnvVariable(name))
  );
  for (const [index, value] of values.entries()) {
    const name = names[index];
    if (selected[index] && read.optional?.(name) !== true && !/\S/.test(value)) {
      return await missingSelectedValue(name);
    }
  }
  return values;
}

const MAX_SECRET_ERROR_CAUSE_DEPTH = 8;
const SECRET_UNAVAILABLE_REASONS: readonly SecretUnavailableReason[] = [
  'missing',
  'not_granted',
  'denied',
  'unavailable',
];
const NON_RETRYABLE_SECRET_REASONS: ReadonlySet<SecretUnavailableReason> = new Set([
  'missing',
  'not_granted',
  'denied',
]);

function isSecretUnavailableReason(value: unknown): value is SecretUnavailableReason {
  return (
    typeof value === 'string' && (SECRET_UNAVAILABLE_REASONS as readonly string[]).includes(value)
  );
}

/**
 * Walks `error` and its `cause` chain (bounded, in case a chain has a cycle) to find the
 * failed secret read. Structural, so the secrets client stays out of every bundle that only
 * checks.
 */
function findSecretUnavailableError(error: unknown): Error | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_SECRET_ERROR_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (current.name === 'SecretUnavailableError') return current;
    current = current.cause;
  }
  return undefined;
}

/**
 * Whether `error` is a failed secret read, or wraps one as its `cause` (a Drizzle query error
 * whose connection could not read the database URL).
 */
export function isSecretUnavailableError(error: unknown): boolean {
  return findSecretUnavailableError(error) !== undefined;
}

/** The canonical reason of the failed secret read `error` carries or wraps, if any. */
export function getSecretUnavailableReason(error: unknown): SecretUnavailableReason | undefined {
  const secret = findSecretUnavailableError(error);
  if (secret === undefined) return undefined;
  const reason = (secret as { reason?: unknown }).reason;
  return isSecretUnavailableReason(reason) ? reason : undefined;
}

/**
 * Whether a failed secret read may succeed on a later attempt: transient outages only, never a
 * missing secret, missing grant, or policy denial (even when a producer marked it retryable).
 */
export function isRetryableSecretUnavailableError(error: unknown): boolean {
  const secret = findSecretUnavailableError(error);
  if (secret === undefined) return false;
  const { retryable, reason } = secret as { retryable?: unknown; reason?: unknown };
  if (retryable === false) return false;
  if (isSecretUnavailableReason(reason) && NON_RETRYABLE_SECRET_REASONS.has(reason)) return false;
  if (retryable === true) return true;
  return reason === 'unavailable';
}

/** How long a caller waits after a failed secret read before it tries again, in seconds. */
export const SECRET_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

/**
 * The answer for a request that failed only because a server secret could not be read: the
 * caller did nothing wrong, so it is a retryable 503, never a 401 or an untyped 500.
 */
export function secretUnavailableResponse(): Response {
  return Response.json(
    { error: 'TEMPORARILY_UNAVAILABLE' },
    {
      status: 503,
      headers: {
        'Cache-Control': 'no-store',
        'Retry-After': String(SECRET_UNAVAILABLE_RETRY_AFTER_SECONDS),
      },
    }
  );
}

/** A selected read that delivered nothing is `missing`, whichever read delivered it. */
async function missingSelectedValue(name: string): Promise<never> {
  reportStsSecretReadFailure('missing');
  // Static import cannot work here: scripts and the database bootstrap import this module and
  // must not load the STS client, so the error class loads only on a failed selected read.
  const { SecretUnavailableError } = await import('@kilocode/secrets-client');
  throw new SecretUnavailableError('missing', { secretName: name });
}
