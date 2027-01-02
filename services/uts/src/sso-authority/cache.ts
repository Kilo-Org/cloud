import type {
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { AUTHORITY_CALL_DEADLINE_MS, type SsoAuthorityOptions } from './ports';

const MAX_CACHE_ENTRIES = 1024;

/**
 * How long an in-flight read may run before a waiting request stops polling it: covers both the
 * STS attempt timeout for cold token minting and `postWeb`'s HTTP timeout so a slow-but-healthy
 * cold call does not trigger false `retry` answers or duplicate Web reads.
 */
const INFLIGHT_TTL_MS = AUTHORITY_CALL_DEADLINE_MS;
/** Initial backoff between polls of an in-flight slot by a coalesced waiter. */
const INFLIGHT_POLL_MS = 5;
/** Maximum backoff between polls of an in-flight slot by a coalesced waiter. */
const INFLIGHT_POLL_MAX_MS = 250;
/** How often the owner of an in-flight slot refreshes its plain-data liveness timestamp. */
const INFLIGHT_HEARTBEAT_MS = 200;
/**
 * How long an in-flight slot may go without an owner heartbeat before a waiter treats the owner
 * as abandoned. Workers may cancel a disconnected request's timers without running its `finally`,
 * so a slot whose owner died stops refreshing `aliveAt`; waiters then recover promptly instead
 * of spinning until the full TTL above.
 */
const INFLIGHT_ABANDONED_MS = 1_000;

/**
 * One in-flight read, as plain data. Workers promises do not cross requests, so no promise is
 * ever stored here: the request that owns the read publishes its plain answer (or its failure)
 * into the slot, and every other request polls the slot or gives up at the deadline above. The
 * owner keeps `aliveAt` fresh with a request-local heartbeat so waiters can detect a cancelled
 * owner without sharing any handle or promise across requests.
 */
type InflightSlot<Result> = {
  startedAt: number;
  aliveAt: number;
  done: boolean;
  failed: boolean;
  timedOut: boolean;
  ttlMs: number;
  result: Result | undefined;
};

const POLL_ABORTED = Symbol('poll-aborted');

function coalescedTimeoutError(): Error {
  const error = new Error('Coalesced SSO authority read timed out');
  error.name = 'TimeoutError';
  return error;
}

function sleepUnlessAborted(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  if (signal === undefined) {
    return new Promise(resolve => {
      setTimeout(() => resolve(true), ms);
    });
  }
  if (signal.aborted) return Promise.resolve(false);
  const abortSignal = signal;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      abortSignal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      abortSignal.removeEventListener('abort', onAbort);
      resolve(false);
    }
    abortSignal.addEventListener('abort', onAbort, { once: true });
  });
}

function memoizedPort<Request, Response, Options extends SsoAuthorityOptions = SsoAuthorityOptions>(
  keyOf: (request: Request) => string | null,
  retentionOf: (response: Response) => number | 'clear' | 'skip',
  coalesceTimeout?: () => Response
) {
  const coalesce = coalesceTimeout !== undefined;
  const entries = new Map<string, { response: Response; expiresAt: number }>();
  const generations = new Map<string, number>();
  // This port's own in-flight reads: one slot per cache key, deleted as soon as its owner
  // settles or a waiter abandons it. A slot whose owner was cancelled never settles; the TTL
  // above is what frees its key. Port-local so one port's reset never clears another's slots.
  const inflightReads = new Map<string, InflightSlot<Response>>();
  // Signal- or timeout-scoped callers coalesce in their own lane so a short-budget probe can
  // never starve, cancel, or be cancelled by a full-budget caller. Plain data only, bounded and
  // cleared with the full-budget lane.
  const restrictedInflightReads = new Map<string, InflightSlot<Response>>();
  let sequence = 0;

  const trim = (map: Map<string, unknown>, cap: number) => {
    while (map.size > cap) {
      const oldest = map.keys().next();
      if (oldest.done) return;
      map.delete(oldest.value);
    }
  };

  return {
    reset: () => {
      entries.clear();
      generations.clear();
      inflightReads.clear();
      restrictedInflightReads.clear();
    },
    memoize: (inner: (request: Request, options?: Options) => Promise<Response>) => {
      return async (request: Request, options?: Options): Promise<Response> => {
        const invokeWith = (callOptions: Options | undefined) =>
          callOptions === undefined ? inner(request) : inner(request, callOptions);
        const signal = options?.signal;
        const isAborted = () => signal?.aborted === true;
        const restricted = signal !== undefined || options?.timeoutMs !== undefined;
        const key = keyOf(request);
        if (key === null) return await invokeWith(options);
        if (isAborted()) {
          return coalesceTimeout !== undefined ? coalesceTimeout() : await invokeWith(options);
        }
        const now = Date.now();
        const entry = entries.get(key);
        if (entry !== undefined && now < entry.expiresAt) return entry.response;
        const callerBudgetMs = restricted
          ? options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
            ? Math.max(0, options.timeoutMs)
            : INFLIGHT_TTL_MS
          : INFLIGHT_TTL_MS;
        const callerDeadline = now + callerBudgetMs;
        let waitedForSlot = false;

        if (coalesce) {
          // One HTTP read per key at a time: a request that misses while another read of the
          // same key runs polls that read's plain-data slot instead of opening a second call.
          // The poll is bounded by the slot's own deadline and this caller's deadline. If an
          // abandoned slot is replaced by another waiter, subsequent waiters join that single
          // replacement rather than overwriting it and issuing duplicate upstream HTTP reads.
          const pollSlot = async (
            target: InflightSlot<Response>
          ): Promise<Response | undefined | typeof POLL_ABORTED> => {
            if (target.done && !target.failed && target.result !== undefined) return target.result;
            const targetDeadline = target.startedAt + target.ttlMs;
            if (!target.done && Date.now() < targetDeadline) {
              const deadline = Math.min(targetDeadline, callerDeadline);
              let delay = INFLIGHT_POLL_MS;
              while (!target.done && Date.now() < deadline) {
                if (isAborted()) return POLL_ABORTED;
                if (Date.now() - target.aliveAt >= INFLIGHT_ABANDONED_MS) break;
                const wait = Math.min(delay, deadline - Date.now());
                const slept = await sleepUnlessAborted(wait, signal);
                if (!slept) return POLL_ABORTED;
                delay = Math.min(delay * 2, INFLIGHT_POLL_MAX_MS);
              }
              const cached = entries.get(key);
              if (cached !== undefined && Date.now() < cached.expiresAt) return cached.response;
              if (target.done && !target.failed && target.result !== undefined) {
                return target.result;
              }
            }
            return undefined;
          };
          const slot = inflightReads.get(key);
          if (slot !== undefined) {
            if (slot.done && !slot.failed && slot.result !== undefined) return slot.result;
            const waited = !slot.done && Date.now() - slot.startedAt < slot.ttlMs;
            if (waited) {
              waitedForSlot = true;
              const answer = await pollSlot(slot);
              if (answer === POLL_ABORTED) return coalesceTimeout();
              if (answer !== undefined) return answer;
              if (isAborted()) return coalesceTimeout();
            }
            if (!restricted) {
              if (inflightReads.get(key) === slot) inflightReads.delete(key);
              const replacement = inflightReads.get(key);
              if (replacement !== undefined) {
                if (Date.now() < callerDeadline) {
                  waitedForSlot = true;
                  const replacedAnswer = await pollSlot(replacement);
                  if (replacedAnswer === POLL_ABORTED) return coalesceTimeout();
                  if (replacedAnswer !== undefined) return replacedAnswer;
                  if (isAborted()) return coalesceTimeout();
                }
                // Another waiter already owns a live replacement read: return retryable instead
                // of overwriting that slot and issuing duplicate upstream HTTP reads.
                return coalesceTimeout();
              }
              if (waited && Date.now() >= callerDeadline) {
                return coalesceTimeout();
              }
            }
          }
          if (restricted) {
            // Restricted callers never publish into the full-budget lane. They coalesce onto
            // their own lane, polling a full-budget slot above only within their own budget and
            // without deleting or replacing it.
            while (true) {
              if (isAborted()) return coalesceTimeout();
              const nowMs = Date.now();
              const existing = restrictedInflightReads.get(key);
              if (existing !== undefined) {
                if (existing.done && !existing.failed && existing.result !== undefined) {
                  return existing.result;
                }
                if (existing.done && existing.failed && existing.timedOut) {
                  if (restrictedInflightReads.get(key) === existing) {
                    restrictedInflightReads.delete(key);
                  }
                  throw coalescedTimeoutError();
                }
              }
              if (nowMs >= callerDeadline) return coalesceTimeout();
              if (existing === undefined) break;
              const agedOut = nowMs - existing.startedAt >= INFLIGHT_TTL_MS;
              const abandoned = !existing.done && nowMs - existing.aliveAt >= INFLIGHT_ABANDONED_MS;
              if (agedOut || abandoned) {
                // Recover a stalled or abandoned slot instead of poisoning the key until the
                // maximum in-flight lifetime: take over below.
                if (restrictedInflightReads.get(key) === existing) {
                  restrictedInflightReads.delete(key);
                }
                continue;
              }
              const live = !existing.done && nowMs - existing.startedAt < existing.ttlMs;
              if (live) {
                waitedForSlot = true;
                const answer = await pollSlot(existing);
                if (answer === POLL_ABORTED) return coalesceTimeout();
                if (answer !== undefined) return answer;
                if (isAborted()) return coalesceTimeout();
                if (existing.done && existing.failed && existing.timedOut) {
                  if (restrictedInflightReads.get(key) === existing) {
                    restrictedInflightReads.delete(key);
                  }
                  throw coalescedTimeoutError();
                }
                const afterPoll = Date.now();
                if (afterPoll >= callerDeadline) return coalesceTimeout();
                const stillLive =
                  !existing.done && afterPoll - existing.aliveAt < INFLIGHT_ABANDONED_MS;
                if (stillLive && afterPoll - existing.startedAt < INFLIGHT_TTL_MS) {
                  // The owner's own budget elapsed while its upstream call is still unsettled
                  // and heartbeating; only recover after it has failed or been abandoned, or
                  // aged out.
                  return coalesceTimeout();
                }
                if (restrictedInflightReads.get(key) === existing) {
                  restrictedInflightReads.delete(key);
                }
                continue;
              }
              if (!existing.done && nowMs >= existing.startedAt + existing.ttlMs) {
                // The owner's own budget elapsed while its heartbeat is still fresh.
                return coalesceTimeout();
              }
              if (restrictedInflightReads.get(key) === existing) {
                restrictedInflightReads.delete(key);
              }
              if (Date.now() >= callerDeadline) return coalesceTimeout();
            }
            const startedAt = Date.now();
            const remainingMs = callerDeadline - startedAt;
            if (remainingMs <= 0) return coalesceTimeout();
            const elapsed = waitedForSlot ? startedAt - now : 0;
            const invokeOptions: Options | undefined =
              options === undefined
                ? undefined
                : elapsed > 0 &&
                    options.timeoutMs !== undefined &&
                    Number.isFinite(options.timeoutMs)
                  ? { ...options, timeoutMs: Math.min(options.timeoutMs, remainingMs) }
                  : options;
            const timeoutForSlot = invokeOptions?.timeoutMs;
            const ttlMs = Math.min(
              INFLIGHT_TTL_MS,
              timeoutForSlot !== undefined && Number.isFinite(timeoutForSlot)
                ? timeoutForSlot
                : INFLIGHT_TTL_MS
            );
            const restrictedSlot: InflightSlot<Response> = {
              startedAt,
              aliveAt: startedAt,
              done: false,
              failed: false,
              timedOut: false,
              ttlMs: Math.max(0, ttlMs),
              result: undefined,
            };
            restrictedInflightReads.set(key, restrictedSlot);
            trim(restrictedInflightReads, MAX_CACHE_ENTRIES * 2);
            const heartbeat = setInterval(() => {
              if (
                restrictedSlot.done ||
                Date.now() - restrictedSlot.startedAt >= restrictedSlot.ttlMs ||
                restrictedInflightReads.get(key) !== restrictedSlot
              ) {
                clearInterval(heartbeat);
                return;
              }
              restrictedSlot.aliveAt = Date.now();
            }, INFLIGHT_HEARTBEAT_MS);
            const onAbort = () => {
              const reason: unknown = signal?.reason;
              restrictedSlot.failed = true;
              restrictedSlot.timedOut =
                (reason instanceof Error || reason instanceof DOMException) &&
                reason.name === 'TimeoutError';
              restrictedSlot.done = true;
              clearInterval(heartbeat);
              if (restrictedInflightReads.get(key) === restrictedSlot) {
                restrictedInflightReads.delete(key);
              }
            };
            if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true });
            try {
              const response = await invokeWith(invokeOptions);
              if (!restrictedSlot.failed) {
                restrictedSlot.result = response;
                restrictedSlot.done = true;
              }
              if (restrictedInflightReads.get(key) === restrictedSlot) {
                restrictedInflightReads.delete(key);
              }
              return response;
            } catch (error) {
              if (
                !restrictedSlot.done &&
                (error instanceof Error || error instanceof DOMException) &&
                error.name === 'TimeoutError'
              ) {
                restrictedSlot.timedOut = true;
              }
              restrictedSlot.failed = true;
              restrictedSlot.done = true;
              if (restrictedInflightReads.get(key) === restrictedSlot) {
                restrictedInflightReads.delete(key);
              }
              throw error;
            } finally {
              if (signal !== undefined) signal.removeEventListener('abort', onAbort);
              clearInterval(heartbeat);
            }
          }
        }
        if (restricted) return await invokeWith(options);

        // Store only plain data; promises cannot cross requests. A read that finishes behind a
        // newer request must not overwrite that request's answer.
        const generation = ++sequence;
        generations.delete(key);
        generations.set(key, generation);
        trim(generations, MAX_CACHE_ENTRIES * 2);
        const startedAt = Date.now();
        const slot: InflightSlot<Response> | null = coalesce
          ? {
              startedAt,
              aliveAt: startedAt,
              done: false,
              failed: false,
              timedOut: false,
              ttlMs: INFLIGHT_TTL_MS,
              result: undefined,
            }
          : null;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        if (slot !== null) {
          inflightReads.set(key, slot);
          trim(inflightReads, MAX_CACHE_ENTRIES * 2);
          heartbeat = setInterval(() => {
            if (
              slot.done ||
              Date.now() - slot.startedAt >= slot.ttlMs ||
              inflightReads.get(key) !== slot
            ) {
              if (heartbeat !== undefined) clearInterval(heartbeat);
              return;
            }
            slot.aliveAt = Date.now();
          }, INFLIGHT_HEARTBEAT_MS);
        }
        let response: Response;
        try {
          response = await invokeWith(options);
          if (slot !== null) {
            slot.result = response;
            slot.done = true;
            if (inflightReads.get(key) === slot) inflightReads.delete(key);
          }
        } catch (error) {
          if (slot !== null) {
            slot.failed = true;
            slot.done = true;
            if (inflightReads.get(key) === slot) inflightReads.delete(key);
          }
          throw error;
        } finally {
          if (heartbeat !== undefined) clearInterval(heartbeat);
        }
        if (generations.get(key) !== generation) return response;
        const retention = retentionOf(response);
        if (retention !== 'skip') entries.delete(key);
        if (typeof retention === 'number') {
          // Count the TTL from the request's start so a slow answer cannot extend it.
          entries.set(key, { response, expiresAt: now + retention });
          const finished = Date.now();
          for (const [cachedKey, cached] of entries) {
            if (finished >= cached.expiresAt) entries.delete(cachedKey);
          }
          trim(entries, MAX_CACHE_ENTRIES);
        }
        return response;
      };
    },
  };
}

/**
 * No answer is retained across requests: every sequential authorization or issuance read is
 * live, so a member removed, demoted, blocked, or placed under SSO enforcement after an
 * earlier answer can never keep minting on it. Concurrent reads of one key still coalesce
 * onto the single in-flight read (single-flight only, never a positive cache).
 */
export const { memoize: memoizeSsoAuthority, reset: resetSsoAuthorityCache } = memoizedPort<
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
  SsoAuthorityOptions
>(
  request => {
    switch (request.kind) {
      case 'domain':
        return `domain:${request.domain.toLowerCase()}`;
      case 'connection':
        return `connection:${request.workosConnectionId}`;
      case 'organization':
        return `organization:${request.appOrganizationId.toLowerCase()}`;
    }
  },
  () => 'skip',
  () => ({ outcome: 'retry' })
);

/** Single-organization membership reads are never retained across requests (see above). */
export const { memoize: memoizeOrgsDirectory, reset: resetOrgsDirectoryCache } = memoizedPort<
  UtsOrgsListRequest,
  UtsOrgsListResponse
>(
  request =>
    request.appOrganizationId === undefined
      ? null
      : `${request.appUserId}:${request.appOrganizationId.toLowerCase()}`,
  () => 'skip',
  () => ({ outcome: 'retry' })
);
