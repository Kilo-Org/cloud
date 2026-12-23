import {
  BUNDLE_CACHE_SECONDS,
  BUNDLE_MAX_STALE_SECONDS,
  BUNDLE_REVALIDATE_AFTER_SECONDS,
  PendingIdentityDenialError,
  StsTransportError,
  type BundleRequest,
  type BundleResult,
  type OkBundle,
  type StsFailureCode,
} from '@kilocode/sts-contracts';
import { SecretUnavailableError } from './errors';
import type { Secrets, SecretsExecutionContext, SecretsValues } from './types';

/**
 * A transport answer: the result, and the HTTP status the transport observed. A binding answer
 * carries no status, because no HTTP response produced it.
 */
export type BundleAnswer = {
  result: BundleResult;
  httpStatus?: number;
  /** Identity generation captured before the HTTP try that produced this answer. */
  identityGeneration?: number;
};

/**
 * Sends one bundle request and returns the transport's validated answer; a transport error rejects.
 * A `PendingIdentityDenialError` keeps the bundle unservable for one backoff, then the client asks
 * again with whatever identity the source answers.
 */
export type BundleHooks = {
  /**
   * Suspends the held bundle and advances the identity generation when a verified
   * `identity_rejected` response lands. Passing the rejected try's captured generation makes
   * repeated notifications for the same try idempotent.
   */
  onIdentityRejected?: (rejectedGeneration?: number) => void;
  /**
   * Suspends the held bundle eagerly (for example on HTTP 403 before reading the body) without
   * advancing the identity generation, so a contract policy denial does not fence newer tries.
   */
  onSuspendBundle?: (generation?: number) => void;
  /**
   * Returns the client's current identity generation so the transport can capture it before
   * acquiring an identity token for each HTTP try and attach it to `BundleAnswer`.
   */
  getIdentityGeneration?: () => number;
};

export type BundleTransport = (
  request: BundleRequest,
  hooks?: BundleHooks
) => Promise<BundleResult | BundleAnswer>;

const CACHE_TTL_MS = BUNDLE_CACHE_SECONDS * 1000;
const REVALIDATE_AFTER_MS = BUNDLE_REVALIDATE_AFTER_SECONDS * 1000;
const MAX_STALE_MS = BUNDLE_MAX_STALE_SECONDS * 1000;
/**
 * An attempt that has not settled this long after it started counts as a failure, and the
 * next attempt waits out the backoff. The attempt keeps running while the request that started
 * it lives; a success it returns later still lands unless a newer attempt's success already did.
 */
export const ATTEMPT_TIMEOUT_MS = 5_000;
/**
 * The isolate's first-load window, from its first attempt. Readers with no bundle wait inside
 * it, across failed attempts and backoff; it covers STS filling an empty bundle object.
 */
export const FIRST_LOAD_DEADLINE_MS = 25_000;
/**
 * How long a non-Durable-Object invocation (fetch, queue, scheduled) is kept alive through
 * `waitUntil` for an unanswered call after its read returns: long enough for a slow STS answer to
 * still land, short enough to bound a hung call. In a Durable Object the pending call itself
 * holds the object in memory until STS answers, and STS bounds that with its answer deadline.
 */
export const KEEP_ALIVE_MS = 30_000;
const BACKOFF_BASE_MS = 5_000;
const BACKOFF_CAP_MS = 240_000;
/** How long a pending identity denial keeps the bundle unservable before a read tries again. */
export const PENDING_DENIAL_RETRY_MS = BACKOFF_BASE_MS;

/**
 * Delay before the attempt that follows the nth consecutive failure: 5 s doubling to 240 s,
 * minus up to 25 % jitter so instances that failed together spread their retries.
 */
function backoffMs(failures: number): number {
  const step = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
  return step - Math.random() * step * 0.25;
}

/** A classified transport failure keeps its code; any other rejection is an upstream failure. */
function codeOf(cause: unknown): StsFailureCode {
  return cause instanceof StsTransportError ? cause.code : 'upstream_unavailable';
}

function retryAfterOf(cause: unknown): number | undefined {
  return cause instanceof StsTransportError ? cause.retryAfterSeconds : undefined;
}

type NotModifiedResult = Extract<BundleResult, { status: 'not_modified' }>;
type UnavailableResult = Extract<BundleResult, { status: 'unavailable' }>;

type Outcome =
  | { kind: 'ok'; result: OkBundle }
  | { kind: 'not_modified'; result: NotModifiedResult }
  | { kind: 'denied'; reason: Extract<BundleResult, { status: 'denied' }>['reason'] }
  | { kind: 'pending_denial'; error: SecretUnavailableError; retryAfterMs: number }
  | { kind: 'unavailable'; result: UnavailableResult; httpStatus?: number }
  | { kind: 'transport_error'; cause: unknown };

type CachedBundle = {
  etag: string;
  /** Local receipt time of the last response that confirmed these values; ages a fresh copy. */
  receivedAt: number;
  stale: boolean;
  fetchedAt: string;
  values: Record<string, string>;
  missing: ReadonlySet<string>;
  /** True when the bundle's freshness came from `not_modified` rather than a fresh `ok`. */
  confirmedByNotModified?: boolean;
};

/**
 * Plain data, shared by every request in the isolate. The promise of the call lives only in the
 * request that started the attempt (`Owned`), because workerd ties a promise to the request
 * that created it: once that request ends, its pending calls are cancelled and the
 * continuations of its promises are dropped, even ones another request registered.
 */
type Attempt = {
  id: number;
  startedAt: number;
  /** The bundle this attempt revalidates; null for a first load. */
  base: CachedBundle | null;
};

/**
 * An attempt this read started. Only this read awaits `settled` or hands it to `waitUntil`.
 * `wake` is set while the read sleeps in `waitFor`, so an answer wakes it at once; the one
 * continuation on the call is registered in `start`, never once per poll.
 */
type Owned = {
  attempt: Attempt;
  settled: Promise<void>;
  pending: boolean;
  wake: (() => void) | null;
};

/** The failures since the last success; `count` sets the backoff. */
type Failure = { error: SecretUnavailableError; count: number; retryAt: number };

/** `failure` is null for the first attempt since a success, which a reader past the cache lifetime waits for. */
type Running = { state: 'running'; attempt: Attempt; failure: Failure | null };
/**
 * `attempt` is the one whose failure set the delay. A late `unavailable` answer from it extends
 * `retryAt` with STS's `Retry-After`, without counting another failure.
 */
type BackingOff = { state: 'backing_off'; attempt: Attempt; failure: Failure };
type Fetch = { state: 'idle' } | Running | BackingOff;

type Cache =
  | { phase: 'empty' }
  | { phase: 'cold'; windowEndsAt: number; fetch: Fetch }
  | { phase: 'ready'; bundle: CachedBundle; fetch: Fetch }
  /** `retryAt`: a pending denial, unservable until then; absent: STS's final refusal. */
  | { phase: 'denied'; error: SecretUnavailableError; retryAt?: number; pendingAttempt?: Attempt };

/**
 * How often a read that waits for another request's attempt checks the shared cache. It cannot
 * await that request's promise (see `Attempt`), so it looks again on its own timer: first after
 * 25 ms, then doubling up to 250 ms, so a 25 s first-load wait wakes about 100 times, not 1,000.
 */
export const POLL_START_MS = 25;
const POLL_MAX_MS = 250;

export type SecretsOptions = {
  /**
   * Wakes every waiting read as soon as any attempt's answer lands, instead of leaving a read that
   * waits on another read's attempt to its next poll. Only for runtimes whose promises outlive the
   * request that created them (Node, Vercel): workerd drops a continuation registered by another
   * request, so a Worker client must leave it off and poll. The poll timers stay as the fallback.
   */
  notifyWaiters?: boolean;
};

export function createSecrets(transport: BundleTransport, options: SecretsOptions = {}): Secrets {
  const notifyWaiters = options.notifyWaiters === true;
  /** Wake callbacks of the reads now sleeping in `waitFor`; used only with `notifyWaiters`. */
  const waiters = new Set<() => void>();
  let nextAttemptId = 1;
  /**
   * Id of the attempt whose answer the cache holds, a denial included. An older answer never
   * replaces it; a newer answer, even a success after an older attempt's denial, does.
   */
  let authoritativeAttemptId = 0;
  /** Generation of the authoritative answer currently held in `cache`. */
  let authoritativeGeneration = 0;
  /**
   * Monotonic counter incremented on every verified identity rejection. Each HTTP try captures
   * this generation before acquiring its identity token; any `ok` or `not_modified` answer from
   * an older generation is dropped, including higher-id overlapping attempts started before the
   * rejection. Only a post-invalidation retry or new attempt started under the current generation
   * may restore the cache.
   */
  let identityGeneration = 0;
  /**
   * Highest `(generation, attempt.id)` whose eager 403 suspended the cache. Strictly older
   * attempts cannot restore `ready` over it, while the suspending attempt itself and newer
   * attempts still settle normally.
   */
  let suspendedGeneration = 0;
  let suspendedAttemptId = 0;
  let cache: Cache = { phase: 'empty' };
  /**
   * Attempts still awaiting an answer, including timed-out ones whose success can still land.
   * An attempt whose request was cancelled never counts down; a cold read then waits out the
   * first-load window instead of failing early, which stays bounded.
   */
  let inFlight = 0;

  function isOlderThanAuthoritative(attempt: Attempt, generation: number): boolean {
    return (
      generation < authoritativeGeneration ||
      (generation === authoritativeGeneration && attempt.id <= authoritativeAttemptId)
    );
  }

  function releaseRunningSlot(attempt: Attempt): void {
    if (
      (cache.phase === 'cold' || cache.phase === 'ready') &&
      cache.fetch.state === 'running' &&
      cache.fetch.attempt === attempt
    ) {
      cache = { ...cache, fetch: { state: 'idle' } };
    }
  }

  function succeed(attempt: Attempt, bundle: CachedBundle, generation: number): void {
    if (generation < identityGeneration) {
      releaseRunningSlot(attempt);
      return;
    }
    const olderThanSuspended =
      generation < suspendedGeneration ||
      (generation === suspendedGeneration && attempt.id < suspendedAttemptId);
    if (olderThanSuspended || isOlderThanAuthoritative(attempt, generation)) {
      releaseRunningSlot(attempt);
      // An older overlapping attempt landed after a newer one confirmed a different ETag
      // (for example `not_modified` for the pre-rotation bundle). The newer answer is stale:
      // dispute the held copy so the next read revalidates instead of serving it fresh.
      if (
        cache.phase === 'ready' &&
        cache.bundle.confirmedByNotModified === true &&
        cache.bundle.etag !== bundle.etag
      ) {
        cache = {
          phase: 'ready',
          bundle: { ...cache.bundle, receivedAt: Date.now() - CACHE_TTL_MS },
          fetch: { state: 'idle' },
        };
      }
      return;
    }
    authoritativeAttemptId = attempt.id;
    authoritativeGeneration = generation;
    cache = { phase: 'ready', bundle, fetch: { state: 'idle' } };
  }

  /**
   * Suspends the held bundle without advancing `identityGeneration` (eager HTTP 403), and records
   * a suspension watermark so older overlapping attempts cannot restore a bundle over it.
   */
  function suspendBundle(attempt: Attempt, generation: number): void {
    if (
      generation < identityGeneration ||
      generation < authoritativeGeneration ||
      (generation === authoritativeGeneration && attempt.id < authoritativeAttemptId)
    ) {
      return;
    }
    if (
      generation > suspendedGeneration ||
      (generation === suspendedGeneration && attempt.id > suspendedAttemptId)
    ) {
      suspendedGeneration = generation;
      suspendedAttemptId = attempt.id;
    }
    if (cache.phase !== 'ready') return;
    cache = {
      phase: 'denied',
      error: new SecretUnavailableError('unavailable', {
        code: 'upstream_unavailable',
        cause: new PendingIdentityDenialError(),
      }),
      retryAt: Date.now() + PENDING_DENIAL_RETRY_MS,
      pendingAttempt: attempt,
    };
    for (const wake of waiters) wake();
  }

  /**
   * Advances the identity generation (idempotently for `rejectedGeneration`) and suspends the
   * held bundle the moment a verified identity refusal lands for `attempt`. Returns `true` only
   * when this refusal actually advanced `identityGeneration` (not stale or already superseded).
   */
  function suspendForIdentityRejection(attempt: Attempt, rejectedGeneration: number): boolean {
    if (
      rejectedGeneration < identityGeneration ||
      rejectedGeneration < authoritativeGeneration ||
      (rejectedGeneration === authoritativeGeneration && attempt.id < authoritativeAttemptId)
    ) {
      return false;
    }
    identityGeneration = rejectedGeneration + 1;
    if (cache.phase !== 'ready') return true;
    cache = {
      phase: 'denied',
      error: new SecretUnavailableError('unavailable', {
        code: 'upstream_unavailable',
        cause: new PendingIdentityDenialError(),
      }),
      retryAt: Date.now() + PENDING_DENIAL_RETRY_MS,
      pendingAttempt: attempt,
    };
    for (const wake of waiters) wake();
    return true;
  }

  function fail(
    attempt: Attempt,
    error: SecretUnavailableError,
    at: number,
    retryAfterMs: number
  ): void {
    if (cache.phase !== 'cold' && cache.phase !== 'ready') return;
    const fetch = cache.fetch;
    if (fetch.state === 'running') {
      if (fetch.attempt !== attempt) return;
      const count = (fetch.failure?.count ?? 0) + 1;
      const failure = { error, count, retryAt: at + Math.max(backoffMs(count), retryAfterMs) };
      const backingOff: BackingOff = { state: 'backing_off', attempt, failure };
      if (cache.phase === 'cold') {
        cache = { phase: 'cold', windowEndsAt: cache.windowEndsAt, fetch: backingOff };
      } else {
        cache = { phase: 'ready', bundle: cache.bundle, fetch: backingOff };
      }
      return;
    }
    if (fetch.state !== 'backing_off' || fetch.attempt !== attempt) return;
    // A late answer from the attempt whose failure set the delay: STS's Retry-After can push the
    // next attempt out, but it is not a new failure and a newer attempt stays untouched.
    const retryAt = Math.max(fetch.failure.retryAt, at + retryAfterMs);
    if (retryAt === fetch.failure.retryAt) return;
    const extended: BackingOff = { ...fetch, failure: { ...fetch.failure, retryAt } };
    if (cache.phase === 'cold') {
      cache = { phase: 'cold', windowEndsAt: cache.windowEndsAt, fetch: extended };
    } else {
      cache = { phase: 'ready', bundle: cache.bundle, fetch: extended };
    }
  }

  function timeOut(current: Running): void {
    fail(
      current.attempt,
      new SecretUnavailableError('unavailable', {
        code: 'timeout',
        cause: new StsTransportError(
          'timeout',
          `STS did not answer within ${ATTEMPT_TIMEOUT_MS} ms`
        ),
      }),
      current.attempt.startedAt + ATTEMPT_TIMEOUT_MS,
      0
    );
  }

  function apply(attempt: Attempt, outcome: Outcome, generation: number): void {
    const at = Date.now();
    switch (outcome.kind) {
      case 'ok':
        succeed(attempt, toCachedBundle(outcome.result, at), generation);
        return;
      case 'not_modified': {
        const base = attempt.base;
        if (base === null || outcome.result.etag !== base.etag) {
          fail(
            attempt,
            new SecretUnavailableError('unavailable', {
              code: 'malformed_response',
              cause: new StsTransportError(
                'malformed_response',
                'STS answered not_modified for an ETag this client did not send'
              ),
            }),
            at,
            0
          );
          return;
        }
        if (cache.phase === 'ready' && cache.bundle.etag !== base.etag) return;
        succeed(
          attempt,
          {
            ...base,
            receivedAt: at,
            stale: outcome.result.stale,
            fetchedAt: outcome.result.fetchedAt,
            confirmedByNotModified: true,
          },
          generation
        );
        return;
      }
      case 'denied':
        // A denial newer than every answer the cache holds wins even when an older attempt's
        // late success already landed; a denial older than the held answer is dropped. A success
        // newer than this denial still replaces it (for identity_rejected, only from a newer
        // identity generation).
        if (isOlderThanAuthoritative(attempt, generation)) {
          releaseRunningSlot(attempt);
          return;
        }
        if (outcome.reason === 'identity_rejected' && generation >= identityGeneration) {
          identityGeneration = generation + 1;
        }
        authoritativeAttemptId = attempt.id;
        authoritativeGeneration = generation;
        cache =
          outcome.reason === 'identity_rejected'
            ? {
                phase: 'denied',
                error: new SecretUnavailableError('denied', {
                  cause: new PendingIdentityDenialError(),
                }),
                // Bounded recovery: the refusal may lift when its source drops the token, so a
                // warm isolate must retry instead of latching offline until restart.
                retryAt: at + PENDING_DENIAL_RETRY_MS,
              }
            : { phase: 'denied', error: new SecretUnavailableError('denied') };
        return;
      case 'pending_denial':
        // The identity source never confirmed the refused token was dropped, so the refusal may
        // lift. Keep the bundle unservable for one backoff, then try again with a fresh identity.
        if (isOlderThanAuthoritative(attempt, generation)) {
          releaseRunningSlot(attempt);
          return;
        }
        if (generation >= identityGeneration) identityGeneration = generation + 1;
        authoritativeAttemptId = attempt.id;
        authoritativeGeneration = generation;
        cache = {
          phase: 'denied',
          error: outcome.error,
          retryAt: at + Math.max(PENDING_DENIAL_RETRY_MS, outcome.retryAfterMs),
        };
        return;
      case 'unavailable': {
        const retryAfterSeconds = outcome.result.retryAfterSeconds;
        fail(
          attempt,
          new SecretUnavailableError('unavailable', {
            code: 'upstream_unavailable',
            retryAfterSeconds,
            cause: new StsTransportError('upstream_unavailable', 'STS answered unavailable', {
              status: outcome.httpStatus,
              retryAfterSeconds,
            }),
          }),
          at,
          retryAfterSeconds * 1000
        );
        return;
      }
      case 'transport_error': {
        const cause = outcome.cause;
        const retryAfterSeconds = retryAfterOf(cause);
        // A transport's validated `Retry-After` delays the next attempt like STS's own answer.
        fail(
          attempt,
          new SecretUnavailableError('unavailable', {
            code: codeOf(cause),
            retryAfterSeconds,
            cause,
          }),
          at,
          (retryAfterSeconds ?? 0) * 1000
        );
        return;
      }
    }
  }

  /** Starts an attempt that the calling read owns and records it in `owned`. */
  function start(at: number, owned: Owned[]): Attempt {
    const attempt: Attempt = {
      id: nextAttemptId++,
      startedAt: at,
      base: cache.phase === 'ready' ? cache.bundle : null,
    };
    const initialGeneration = identityGeneration;
    let lastCapturedGeneration = initialGeneration;
    let rejectedGeneration: number | null = null;
    let retryGeneration: number | null = null;
    const hooks: BundleHooks = {
      getIdentityGeneration: () => {
        lastCapturedGeneration = identityGeneration;
        return lastCapturedGeneration;
      },
      onSuspendBundle: explicitGeneration => {
        suspendBundle(attempt, explicitGeneration ?? lastCapturedGeneration);
      },
      onIdentityRejected: explicitGeneration => {
        const gen = explicitGeneration ?? lastCapturedGeneration;
        if (suspendForIdentityRejection(attempt, gen)) {
          rejectedGeneration = gen;
          retryGeneration = identityGeneration;
        }
      },
    };
    const fallbackGeneration = (kind: 'success' | 'rejection'): number =>
      kind === 'success'
        ? (retryGeneration ?? initialGeneration)
        : (rejectedGeneration ?? initialGeneration);
    inFlight++;
    const own: Owned = {
      attempt,
      settled: requestBundle(transport, attempt.base?.etag, hooks, fallbackGeneration).then(
        ({ outcome, generation }) => {
          inFlight--;
          own.pending = false;
          apply(attempt, outcome, generation);
          own.wake?.();
          // Every waiting read looks at the cache again: the answer may serve it, or `inFlight`
          // reaching 0 may end its wait for a first load.
          for (const wake of waiters) wake();
        }
      ),
      pending: true,
      wake: null,
    };
    owned.push(own);
    return attempt;
  }

  /**
   * Sleeps `pollMs`, or less when `deadline` comes first, so the caller looks at the shared cache
   * again; an answer to one of this read's own attempts wakes it sooner, and with `notifyWaiters`
   * so does an answer to any attempt. Without it, it never waits on another request's promise.
   * Its timer is cleared or has fired before it returns, so none outlives the read.
   */
  async function waitFor(owned: Owned[], deadline: number, pollMs: number): Promise<void> {
    const timer = Promise.withResolvers<void>();
    const wake = timer.resolve;
    const handle = setTimeout(wake, Math.max(0, Math.min(pollMs, deadline - Date.now())));
    for (const own of owned) own.wake = wake;
    if (notifyWaiters) waiters.add(wake);
    try {
      await timer.promise;
    } finally {
      clearTimeout(handle);
      for (const own of owned) own.wake = null;
      waiters.delete(wake);
    }
  }

  /**
   * A stale bundle is aged from `fetchedAt`, which a `not_modified` confirmation does not reset;
   * a fresh one is aged from when this client received it.
   */
  function pastStaleLimit(bundle: CachedBundle, at: number): boolean {
    const since = bundle.stale ? Date.parse(bundle.fetchedAt) : bundle.receivedAt;
    return at - since >= MAX_STALE_MS;
  }

  /** A bundle past the 24 hour limit never serves; a read must refresh it first. */
  function usable(bundle: CachedBundle, at: number): CachedBundle {
    if (pastStaleLimit(bundle, at)) {
      throw new SecretUnavailableError('unavailable', {
        code: 'upstream_unavailable',
        cause: new StsTransportError(
          'upstream_unavailable',
          'the held bundle is past the 24 hour stale limit'
        ),
      });
    }
    return bundle;
  }

  /**
   * Every exit, return or throw, hands this read's unanswered attempts to its own `waitUntil`,
   * each for at most `KEEP_ALIVE_MS`: a call whose request ends is cancelled, and STS may already
   * have written the delivery it answers. Another request's attempt is never handed over. Every
   * return goes through `usable`, so no stale bundle outlives the 24 hour limit.
   */
  async function currentBundle(ctx?: SecretsExecutionContext): Promise<CachedBundle> {
    const owned: Owned[] = [];
    try {
      return usable(await readBundle(owned), Date.now());
    } finally {
      if (ctx !== undefined) {
        for (const own of owned) if (own.pending) ctx.waitUntil(withinKeepAlive(own.settled));
      }
    }
  }

  /** Settles with the call, or after `KEEP_ALIVE_MS` if it has not answered by then. */
  function withinKeepAlive(settled: Promise<void>): Promise<void> {
    const bound = Promise.withResolvers<void>();
    const handle = setTimeout(bound.resolve, KEEP_ALIVE_MS);
    return Promise.race([settled, bound.promise]).finally(() => clearTimeout(handle));
  }

  async function readBundle(owned: Owned[]): Promise<CachedBundle> {
    const arrivedAt = Date.now();
    let pollMs = POLL_START_MS;
    for (;;) {
      const at = Date.now();
      switch (cache.phase) {
        case 'denied': {
          const pending = cache.pendingAttempt;
          if (pending !== undefined) {
            const own = owned.find(entry => entry.attempt === pending && entry.pending);
            if (own !== undefined) {
              const timesOutAt = pending.startedAt + ATTEMPT_TIMEOUT_MS;
              if (at < timesOutAt) {
                await waitFor(owned, timesOutAt, pollMs);
                pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
                continue;
              }
            }
          }
          if (cache.retryAt !== undefined && at >= cache.retryAt) {
            // The backoff ended: the source may have dropped the refused token meanwhile. The
            // bundle was dropped with the denial, so this is a first load with a fresh identity.
            cache = {
              phase: 'cold',
              windowEndsAt: at + FIRST_LOAD_DEADLINE_MS,
              fetch: { state: 'running', attempt: start(at, owned), failure: null },
            };
            continue;
          }
          throw cache.error;
        }
        case 'empty':
          cache = {
            phase: 'cold',
            windowEndsAt: at + FIRST_LOAD_DEADLINE_MS,
            fetch: { state: 'running', attempt: start(at, owned), failure: null },
          };
          continue;
        case 'cold': {
          // A reader waits at most until the first-load window ends, or 5 s for an attempt it
          // finds running after that; outside the window a backoff makes it fail at once.
          const giveUpAt = Math.max(cache.windowEndsAt, arrivedAt + ATTEMPT_TIMEOUT_MS);
          const fetch = cache.fetch;
          if (fetch.state === 'idle') {
            if (at >= giveUpAt) {
              throw new SecretUnavailableError('unavailable', {
                code: 'timeout',
                cause: new StsTransportError(
                  'timeout',
                  'STS sent no bundle before this read gave up'
                ),
              });
            }
            cache = {
              ...cache,
              fetch: { state: 'running', attempt: start(at, owned), failure: null },
            };
            continue;
          }
          if (fetch.state === 'running') {
            const timesOutAt = fetch.attempt.startedAt + ATTEMPT_TIMEOUT_MS;
            if (at >= timesOutAt) {
              timeOut(fetch);
              continue;
            }
            if (at >= giveUpAt) {
              throw new SecretUnavailableError('unavailable', {
                code: 'timeout',
                cause: new StsTransportError(
                  'timeout',
                  'STS sent no bundle before this read gave up'
                ),
              });
            }
            await waitFor(owned, Math.min(timesOutAt, giveUpAt), pollMs);
            pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
            continue;
          }
          const { failure } = fetch;
          if (at < failure.retryAt) {
            if (at >= cache.windowEndsAt) throw failure.error;
            if (failure.retryAt < cache.windowEndsAt) {
              await waitFor(owned, failure.retryAt, pollMs);
              pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
              continue;
            }
            if (inFlight === 0) throw failure.error;
            await waitFor(owned, cache.windowEndsAt, pollMs);
            pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
            continue;
          }
          if (at >= giveUpAt) throw failure.error;
          cache = { ...cache, fetch: { state: 'running', attempt: start(at, owned), failure } };
          continue;
        }
        case 'ready': {
          const bundle = cache.bundle;
          const age = at - bundle.receivedAt;
          // A bundle that has just crossed the 24-hour limit refreshes once now: fast-pathing to
          // `usable()` would refuse it until the next revalidation age came round. Once STS has
          // answered a still-expired stale copy, its receipt is newer than the limit, so `crossed`
          // stays false and later reads fail fast until the normal 240 s cadence.
          const pastLimit = pastStaleLimit(bundle, at);
          const crossed =
            pastLimit &&
            (!bundle.stale || bundle.receivedAt - Date.parse(bundle.fetchedAt) < MAX_STALE_MS);
          if (!crossed && age < REVALIDATE_AFTER_MS) return bundle;
          const fetch = cache.fetch;
          switch (fetch.state) {
            case 'idle': {
              const attempt = start(at, owned);
              if (cache.phase === 'ready') {
                cache = { ...cache, fetch: { state: 'running', attempt, failure: null } };
              } else if (!pastLimit && age < CACHE_TTL_MS) {
                return bundle;
              }
              continue;
            }
            case 'backing_off': {
              if (at < fetch.failure.retryAt) return bundle;
              const attempt = start(at, owned);
              if (cache.phase === 'ready') {
                cache = { ...cache, fetch: { state: 'running', attempt, failure: fetch.failure } };
              } else if (!pastLimit && age < CACHE_TTL_MS) {
                return bundle;
              }
              continue;
            }
            case 'running': {
              const timesOutAt = fetch.attempt.startedAt + ATTEMPT_TIMEOUT_MS;
              if (at >= timesOutAt) {
                timeOut(fetch);
                continue;
              }
              if (pastLimit || (fetch.failure === null && age >= CACHE_TTL_MS)) {
                await waitFor(owned, timesOutAt, pollMs);
                pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
                continue;
              }
              return bundle;
            }
          }
        }
      }
    }
  }

  function value(bundle: CachedBundle, name: string): string {
    if (Object.hasOwn(bundle.values, name)) return bundle.values[name];
    throw new SecretUnavailableError(bundle.missing.has(name) ? 'missing' : 'not_granted', {
      secretName: name,
    });
  }

  return {
    async get(name, ctx) {
      const bundle = await currentBundle(ctx);
      return value(bundle, name);
    },
    async getMany(names, ctx): Promise<SecretsValues> {
      const bundle = await currentBundle(ctx);
      const values: Record<string, string> = {};
      const missing = new Set<string>();
      for (const name of new Set(names)) {
        if (Object.hasOwn(bundle.values, name)) values[name] = bundle.values[name];
        else if (bundle.missing.has(name)) missing.add(name);
      }
      return {
        etag: bundle.etag,
        fetchedAt: bundle.fetchedAt,
        stale: bundle.stale || Date.now() - bundle.receivedAt >= CACHE_TTL_MS,
        values,
        missing,
      };
    },
  };
}

function toCachedBundle(result: OkBundle, receivedAt: number): CachedBundle {
  return {
    etag: result.etag,
    receivedAt,
    stale: result.stale,
    fetchedAt: result.fetchedAt,
    values: Object.fromEntries(
      Object.entries(result.secrets).map(([name, secret]) => [name, secret.value])
    ),
    missing: new Set(result.missing),
  };
}

async function requestBundle(
  transport: BundleTransport,
  ifNoneMatch: string | undefined,
  hooks: BundleHooks,
  fallbackGeneration: (kind: 'success' | 'rejection') => number
): Promise<{ outcome: Outcome; generation: number }> {
  const request: BundleRequest = ifNoneMatch === undefined ? {} : { ifNoneMatch };
  let raw: BundleResult | BundleAnswer;
  try {
    raw = await transport(request, hooks);
  } catch (cause) {
    const generation = fallbackGeneration('rejection');
    if (cause instanceof PendingIdentityDenialError) {
      return {
        outcome: {
          kind: 'pending_denial',
          // STS refused an identity its source has not settled: the client asks again after a
          // backoff, so this is transient and never the terminal `denied` code.
          error: new SecretUnavailableError('unavailable', {
            code: 'upstream_unavailable',
            retryAfterSeconds: cause.retryAfterSeconds,
            cause,
          }),
          retryAfterMs: (cause.retryAfterSeconds ?? 0) * 1000,
        },
        generation,
      };
    }
    return { outcome: { kind: 'transport_error', cause }, generation };
  }
  const answer = 'result' in raw ? raw : { result: raw };
  // Transports validate their answer at their own boundary (the HTTP body and status, or the
  // RPC reply), so the client consumes the validated result without parsing it a second time.
  const result = answer.result;
  const generation =
    answer.identityGeneration ??
    fallbackGeneration(
      result.status === 'ok' || result.status === 'not_modified' ? 'success' : 'rejection'
    );
  switch (result.status) {
    case 'ok':
      return { outcome: { kind: 'ok', result }, generation };
    case 'not_modified':
      return { outcome: { kind: 'not_modified', result }, generation };
    case 'denied':
      return { outcome: { kind: 'denied', reason: result.reason }, generation };
    case 'unavailable':
      return {
        outcome: { kind: 'unavailable', result, httpStatus: answer.httpStatus },
        generation,
      };
  }
}
