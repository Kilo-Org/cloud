import 'server-only';

import { createHash } from 'crypto';
import { waitUntil } from '@vercel/functions';
import { z } from 'zod';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import PostHogClient from '@kilocode/web-shared/lib/posthog';
import { getDeferredRedisClient, getReplicaReadRedisClient } from '@kilocode/web-shared/lib/redis';
import { posthogFeatureFlagRedisKey } from '@kilocode/web-shared/lib/redis-keys';

import { captureException, startSpan } from '@sentry/nextjs';

const posthogClient = PostHogClient();

/**
 * How long one resolved flag value serves every read of the same key.
 *
 * This bound also governs `isReleaseToggleEnabled`, which gates authorization
 * decisions: disabling the native Apple nonce relaxation or the organization
 * auto-model write gate in PostHog is honored on each warm instance within this
 * window, not on the next request. The window was chosen for that trade: a
 * disable applies within 30 seconds, and the flags these reads gate change
 * rarely enough that the saving is worth it. A failed read never extends a
 * grant, because a failure serves the caller's default (`false` for release
 * toggles) instead of the last enabled answer.
 */
const FLAG_CACHE_TTL_MS = 30_000;

/**
 * Upper bound on one flag read, as the caller waits for it. posthog-node takes no
 * per-call signal. The SDK's stateless default flag request deadline is 3000 ms and
 * the stateful client's default is 10000 ms; the shared client in `posthog.ts` sets
 * 2000 ms, so an abandoned read releases its socket one second after this 1000 ms
 * caller deadline.
 */
const FLAG_READ_TIMEOUT_MS = 1_000;

/**
 * Upper bound on one shared Redis L2 read, including credential acquisition, so
 * a stalled Redis or STS read leaves most of `FLAG_READ_TIMEOUT_MS` for the
 * PostHog fallback.
 */
const FLAG_L2_READ_TIMEOUT_MS = 200;

/**
 * Window a second consecutive miss of the same key opens. Reads of that key
 * answer with their caller's default for this window, so an unreachable PostHog
 * costs one deadline per key per window instead of one per request, and reports
 * one failure per flag name per window instead of one per failed check.
 */
const FLAG_FAILURE_BACKOFF_MS = 30_000;

/**
 * Window the first miss of a key opens. One slow PostHog response must not mask
 * a key for the whole window above, because release toggles fail closed: a
 * single 1-2 s response would otherwise read as disabled for 30 seconds and look
 * like rollout flapping. A second consecutive miss means the upstream is not
 * merely slow, so it opens `FLAG_FAILURE_BACKOFF_MS` instead.
 */
const FLAG_FIRST_FAILURE_BACKOFF_MS = 10_000;

/**
 * Keys carry a distinct id and optionally person properties, so a user- or
 * email-keyed flag would otherwise grow this map without limit in a long-lived
 * isolate. Settled entries are evicted first, least recently used key first; an
 * in-flight read is kept unless every key is in flight.
 */
const MAX_CACHED_FLAGS = 500;

/**
 * Cap on the flag names tracked for failure reporting. The repo reads a small
 * fixed flag set, so this only bounds a caller that passes arbitrary names.
 */
const MAX_REPORTED_FLAGS = 100;

/** A resolved PostHog flag value; `undefined` means the flag has no value. */
type FlagValue = string | boolean | undefined;

/** One read's answer: the variant value, or the flag's JSON payload (the two read kinds). */
type FlagAnswer = { read: 'value'; value: FlagValue } | { read: 'payload'; payload: unknown };

/** One read attempt, settled: either the SDK's answer or the reason there is none. */
type FlagReadResult = { ok: true; answer: FlagAnswer } | { ok: false; error: unknown };

/** One settled read with the time its answer was resolved, for the L1 and L2 entries. */
type FlagReadSettled =
  | { ok: true; answer: FlagAnswer; readAt: number }
  | { ok: false; error: unknown };

/** One key's cache state. A key is in exactly one of these states. */
type FlagCacheEntry =
  | { kind: 'fresh'; answer: FlagAnswer; readAt: number }
  | { kind: 'failed'; retryAfterMs: number; misses: number }
  | { kind: 'reading'; result: Promise<FlagReadSettled> };

/** Sentinel for the deadline race; a symbol cannot collide with a flag value. */
const READ_TIMED_OUT = Symbol('flag-read-timed-out');

const flagCache = new Map<string, FlagCacheEntry>();

/**
 * Epoch ms of the last reported failure per flag name, so one outage costs one
 * `console.error` and one `captureException` per flag name per window. A report
 * per cache key would multiply by the number of distinct ids: the survey and
 * data-export flags are keyed by user id and email, so `MAX_CACHED_FLAGS` keys
 * of one flag could otherwise produce that many exception events and forwarded
 * `console.error` logs in each window. The map is pruned of expired names before
 * it reaches `MAX_REPORTED_FLAGS`, which no real flag set approaches.
 */
const flagLastReportedAt = new Map<string, number>();

/** Whether this miss of `flagName` is the one to report, recording it if so. */
function shouldReportFailure(flagName: string, now: number): boolean {
  const lastReportedAt = flagLastReportedAt.get(flagName);
  if (lastReportedAt !== undefined && now - lastReportedAt < FLAG_FAILURE_BACKOFF_MS) {
    return false;
  }
  flagLastReportedAt.delete(flagName);
  if (flagLastReportedAt.size >= MAX_REPORTED_FLAGS) {
    // Pruning expired names first keeps the cap from dropping a name whose
    // window has not passed, so a busy flag set still reports each name once.
    for (const [candidate, reportedAt] of flagLastReportedAt) {
      if (now - reportedAt >= FLAG_FAILURE_BACKOFF_MS) {
        flagLastReportedAt.delete(candidate);
      }
    }
    if (flagLastReportedAt.size >= MAX_REPORTED_FLAGS) {
      const oldest = flagLastReportedAt.keys().next();
      if (!oldest.done) {
        flagLastReportedAt.delete(oldest.value);
      }
    }
  }
  flagLastReportedAt.set(flagName, now);
  return true;
}

type FlagRead = {
  flagName: string;
  distinctId: string;
  /** Whether this read wants the variant value or the flag's payload. */
  read: 'value' | 'payload';
  /** Span operation recorded around the PostHog read. */
  op: string;
  /** Sentry `source` tag applied to the reported failure. */
  source: string;
  /** Exact `console.error` text kept byte-identical per caller. */
  logMessage: string;
  /** Sentry `extra` payload for the reported failure. */
  extra: Record<string, unknown>;
  personProperties?: Record<string, string>;
};

/**
 * Canonical cache key. Person properties take part in targeting, so they take
 * part in the key; sorting the pairs makes their order irrelevant, and
 * `JSON.stringify` keeps the encoding injective so no two property sets can
 * share a key. An absent and an empty object are the same key.
 */
function cacheKey({ flagName, distinctId, personProperties, read }: FlagRead): string {
  const entries = Object.entries(personProperties ?? {}).sort(([left], [right]) =>
    left < right ? -1 : left > right ? 1 : 0
  );
  const properties = entries.length > 0 ? JSON.stringify(entries) : '';
  return `${flagName}\u0000${distinctId}\u0000${read}\u0000${properties}`;
}

/**
 * Shared L2 answer stored as JSON. `posthog-node` resolves `undefined` for both
 * a flag with no value and a swallowed transport or HTTP 5xx error, so an
 * undefined answer (`value: undefined` or `payload: undefined`, an unavailable
 * payload) is never stored in L2; an evaluated `false` and `payload: null` are.
 * The version and shape reject any entry this deployment did not write.
 */
const StoredFlagAnswerSchema = z.discriminatedUnion('read', [
  z.object({
    read: z.literal('value'),
    value: z.union([z.string(), z.boolean()]),
  }),
  z.object({
    read: z.literal('payload'),
    payload: z.json(),
  }),
]);

const StoredFlagSchema = z.object({
  v: z.literal(1),
  readAt: z.number().int().nonnegative(),
  answer: StoredFlagAnswerSchema,
});

/**
 * The key hashes the canonical cache key so no distinct id or person property
 * ever appears in Redis, even though the L1 map is keyed in memory.
 */
function flagRedisKey(key: string): string {
  return posthogFeatureFlagRedisKey(createHash('sha256').update(key).digest('hex'));
}

/**
 * Reads one fresh answer from the shared Redis L2 cache. Any miss, malformed
 * entry, expired timestamp or Redis failure returns undefined so the caller
 * reads PostHog; Redis errors are never reported. Without a configured Redis
 * URL this returns before reading any credential.
 */
async function readCachedFlag(
  key: string
): Promise<{ answer: FlagAnswer; readAt: number } | undefined> {
  if (!getEnvVariable('UPSTASH_REDIS_REST_URL') && !getEnvVariable('KV_REST_API_URL')) {
    return undefined;
  }

  const lookup = (async (): Promise<{ answer: FlagAnswer; readAt: number } | undefined> => {
    const redis = await getReplicaReadRedisClient();
    const raw = await redis.get<string>(flagRedisKey(key));
    if (typeof raw !== 'string') return undefined;

    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch {
      return undefined;
    }
    const parsed = StoredFlagSchema.safeParse(decoded);
    if (!parsed.success) return undefined;

    const { readAt, answer } = parsed.data;
    const now = Date.now();
    if (readAt > now || now - readAt >= FLAG_CACHE_TTL_MS) return undefined;
    return {
      readAt,
      answer:
        answer.read === 'value'
          ? { read: 'value', value: answer.value }
          : { read: 'payload', payload: answer.payload },
    };
  })().catch(() => undefined);

  const deadline = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => deadline.resolve(undefined), FLAG_L2_READ_TIMEOUT_MS);
  try {
    return await Promise.race([lookup, deadline.promise]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Whether one PostHog answer may enter the shared L2 cache. `undefined` is what
 * `posthog-node` returns when a read fails inside the SDK, so caching it would
 * broadcast one instance's transient failure to the fleet.
 */
function isCacheableInL2(answer: FlagAnswer): boolean {
  return answer.read === 'value' ? answer.value !== undefined : answer.payload !== undefined;
}

/**
 * Writes one successful PostHog answer to the shared Redis L2 cache after the
 * response. Only the deferred client is used, so a slow write never delays the
 * caller, and every failure is swallowed.
 */
function writeCachedFlag(key: string, answer: FlagAnswer, readAt: number): void {
  if (!getEnvVariable('UPSTASH_REDIS_REST_URL') && !getEnvVariable('KV_REST_API_URL')) {
    return;
  }
  const parsed = StoredFlagSchema.safeParse({ v: 1, readAt, answer });
  if (!parsed.success) return;
  try {
    const serialized = JSON.stringify(parsed.data);
    const ex = Math.ceil(FLAG_CACHE_TTL_MS / 1000);
    const write = getDeferredRedisClient()
      .then(redis => redis.set(flagRedisKey(key), serialized, { ex }))
      .catch(() => undefined);
    try {
      waitUntil(write);
    } catch {
      // `waitUntil` throws outside a Vercel request scope; the write still runs.
    }
  } catch {
    // Serialization or client setup failures never affect the flag read.
  }
}

/**
 * Resolves one miss through the shared Redis L2 cache before PostHog. Runs
 * inside the single-flight reading entry, so concurrent misses share one L2
 * read and at most one PostHog read. A successful PostHog read is written to
 * L2; a failure is never cached there.
 */
async function resolveFlagRead(meta: FlagRead, key: string): Promise<FlagReadSettled> {
  const startedAt = Date.now();
  const cached = await readCachedFlag(key);
  if (cached) {
    return { ok: true, answer: cached.answer, readAt: cached.readAt };
  }

  const remainingBudgetMs = Math.max(1, FLAG_READ_TIMEOUT_MS - (Date.now() - startedAt));
  const settled = await readFromPostHog(meta, remainingBudgetMs);
  if (!settled.ok) return settled;

  const readAt = Date.now();
  if (isCacheableInL2(settled.answer)) {
    writeCachedFlag(key, settled.answer, readAt);
  }
  return { ok: true, answer: settled.answer, readAt };
}

/** Store an entry as the most recently used key, keeping the map under its cap. */
function storeEntry(key: string, entry: FlagCacheEntry): void {
  flagCache.delete(key);
  flagCache.set(key, entry);
  while (flagCache.size > MAX_CACHED_FLAGS) {
    let victim: string | undefined;
    for (const [candidate, cached] of flagCache) {
      if (cached.kind !== 'reading') {
        victim = candidate;
        break;
      }
    }
    if (victim === undefined) {
      const oldest = flagCache.keys().next();
      if (oldest.done) break;
      victim = oldest.value;
    }
    flagCache.delete(victim);
  }
}

/**
 * One PostHog read, bounded by `timeoutMs` (the remainder of `FLAG_READ_TIMEOUT_MS`
 * after any L2 lookup). Never rejects: a deadline or a thrown error becomes
 * `{ ok: false }` so the entry can record it once.
 *
 * The SDK accepts no signal, so a read that outlives the deadline keeps running;
 * the shared client's `featureFlagsRequestTimeoutMs` releases its request one
 * second later, and its answer is dropped here.
 */
async function readFromPostHog(
  { flagName, distinctId, personProperties, read, op }: FlagRead,
  timeoutMs: number
): Promise<FlagReadResult> {
  const deadline = Promise.withResolvers<typeof READ_TIMED_OUT>();
  const timer = setTimeout(deadline.resolve, timeoutMs, READ_TIMED_OUT);

  try {
    const answer = await Promise.race([
      startSpan({ name: flagName, op }, async (): Promise<FlagAnswer> => {
        if (read === 'payload') {
          return {
            read: 'payload',
            payload: await posthogClient.getFeatureFlagPayload(flagName, distinctId),
          };
        }
        return {
          read: 'value',
          value: await posthogClient.getFeatureFlag(flagName, distinctId, { personProperties }),
        };
      }),
      deadline.promise,
    ]);
    if (answer === READ_TIMED_OUT) {
      return {
        ok: false,
        error: new Error(`PostHog flag read did not answer within ${timeoutMs}ms`),
      };
    }
    return { ok: true, answer };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Shared PostHog read-and-report wrapper. Reuses one resolved answer per flag,
 * distinct id and person properties for `FLAG_CACHE_TTL_MS`, shares one read
 * between concurrent callers, and bounds each read. On failure it logs and
 * reports with the initiating caller's tag and extra payload — at most once per
 * flag name per `FLAG_FAILURE_BACKOFF_MS`, so one outage cannot multiply the
 * report by the number of distinct ids — then returns `undefined` so each caller
 * applies its own failure default.
 */
async function readFlag(meta: FlagRead): Promise<FlagAnswer | undefined> {
  const key = cacheKey(meta);
  const entry = flagCache.get(key);
  const now = Date.now();
  // Consecutive misses this read continues: only a `failed` entry carries its
  // count forward. A success, an eviction or a fresh key starts at zero, so the
  // next miss is again the first and opens the shorter window.
  const previousMisses = entry?.kind === 'failed' ? entry.misses : 0;

  if (entry?.kind === 'fresh' && now - entry.readAt < FLAG_CACHE_TTL_MS) {
    storeEntry(key, entry);
    return entry.answer;
  }
  if (entry?.kind === 'failed' && now < entry.retryAfterMs) {
    storeEntry(key, entry);
    return undefined;
  }
  if (entry?.kind === 'reading') {
    storeEntry(key, entry);
    const result = await entry.result;
    return result.ok ? result.answer : undefined;
  }

  const result = resolveFlagRead(meta, key);
  storeEntry(key, { kind: 'reading', result });
  const settled = await result;

  if (settled.ok) {
    storeEntry(key, { kind: 'fresh', answer: settled.answer, readAt: settled.readAt });
    return settled.answer;
  }

  if (shouldReportFailure(meta.flagName, Date.now())) {
    console.error(meta.logMessage, meta.flagName, settled.error);
    captureException(settled.error, {
      tags: { source: meta.source },
      extra: meta.extra,
    });
  }
  const misses = previousMisses + 1;
  storeEntry(key, {
    kind: 'failed',
    misses,
    retryAfterMs:
      Date.now() + (misses >= 2 ? FLAG_FAILURE_BACKOFF_MS : FLAG_FIRST_FAILURE_BACKOFF_MS),
  });
  return undefined;
}

/**
 * Drops every cached flag read and every recorded failure report. Tests call
 * this between cases.
 */
export function resetFeatureFlagCache(): void {
  flagCache.clear();
  flagLastReportedAt.clear();
}

/** The variant value of one flag, or undefined on absence/failure. */
async function readValue(meta: Omit<FlagRead, 'read'>): Promise<FlagValue> {
  const answer = await readFlag({ ...meta, read: 'value' });
  return answer?.read === 'value' ? answer.value : undefined;
}

/**
 * Reads a flag's variant value. For a multivariate flag this is the variant key
 * (`off`, `internal`, `10`, ...); an unset or unreadable flag answers `undefined`.
 */
export async function readFeatureFlagValue(
  flagName: string,
  distinctId: string = 'server-config-fetch'
): Promise<FlagValue> {
  return readValue({
    flagName,
    distinctId,
    op: 'posthog-feature-flag-value',
    source: 'posthog_feature_flag_value',
    logMessage: "Error reading feature flag value '%s':",
    extra: { flagName },
  });
}

/** A successful read can have no payload; an unavailable read must not be treated as empty. */
export async function readFeatureFlagPayload(
  flagName: string,
  distinctId: string = 'server-config-fetch'
): Promise<{ status: 'ok'; payload: unknown } | { status: 'unavailable' }> {
  const answer = await readFlag({
    flagName,
    distinctId,
    read: 'payload',
    op: 'posthog-feature-flag-payload',
    source: 'posthog_feature_flag_payload',
    logMessage: "Error reading feature flag payload '%s':",
    extra: { flagName },
  });
  return answer?.read === 'payload' && answer.payload !== undefined
    ? { status: 'ok', payload: answer.payload }
    : { status: 'unavailable' };
}

/**
 * Server helper to check if a PostHog feature flag is enabled (boolean flags).
 * Call it from server components, route handlers, or other server modules.
 * @param flagName - The name of the PostHog feature flag to check
 * @param distinctId - Optional distinct ID for the feature flag request (defaults to 'server-config-fetch')
 * @returns Boolean indicating if the flag is enabled, or false if not found/error
 */
export async function isFeatureFlagEnabled(
  flagName: string,
  distinctId: string = 'server-config-fetch'
): Promise<boolean> {
  return Boolean(
    await readValue({
      flagName,
      distinctId,
      op: 'posthog-feature-flag',
      source: 'posthog_feature_flag_enabled',
      logMessage: "Error checking feature flag '%s':",
      extra: { flagName, distinctId },
    })
  );
}

export async function isFeatureFlagEnabledOrDevelopment(
  flagName: string,
  distinctId: string = 'server-config-fetch'
): Promise<boolean> {
  return (
    process.env.NODE_ENV === 'development' || (await isFeatureFlagEnabled(flagName, distinctId))
  );
}

/**
 * Strict boolean-only release toggle check.
 * Intended for authorization decisions where multivariate feature flag variants must not grant access.
 * @param flagName - The name of the PostHog feature flag to check
 * @param distinctId - Optional distinct ID for the feature flag request (defaults to 'server-config-fetch')
 * @returns true only when PostHog returns the boolean value true; false for all other values/errors
 */
export async function isReleaseToggleEnabled(
  flagName: string,
  distinctId: string = 'server-config-fetch',
  personProperties?: Record<string, string>
): Promise<boolean> {
  return (
    (await readValue({
      flagName,
      distinctId,
      op: 'posthog-feature-flag-boolean',
      source: 'posthog_feature_flag_boolean_enabled',
      logMessage: 'Error checking boolean feature flag:',
      extra: { flagName },
      personProperties,
    })) === true
  );
}
