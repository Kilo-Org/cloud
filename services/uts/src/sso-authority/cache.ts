import type {
  UtsOrgsListRequest,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';

const MAX_CACHE_ENTRIES = 1024;

/**
 * How long an in-flight read may run before a waiting request stops waiting on it: covers both
 * `WORKER_ATTEMPT_TIMEOUT_MS` (10 s) for cold STS token minting and `postWeb`'s 8 s HTTP timeout
 * so a slow-but-healthy cold call does not trigger false `retry` answers or duplicate Web reads.
 */
const INFLIGHT_TTL_MS = 18_000;
/**
 * Active owners stamp `aliveAt` this often, and a waiter treats an older stamp as a cancelled
 * owner so it can take over without waiting out the full TTL above.
 */
const OWNER_HEARTBEAT_MS = 250;
const OWNER_STALE_MS = 1_000;
/** Initial and maximum backoff for a Worker waiter re-reading its in-flight slot. */
const INFLIGHT_POLL_START_MS = 25;
const INFLIGHT_POLL_MAX_MS = 250;

/**
 * Whether another request's callback may wake a waiter. workerd drops a continuation or a
 * settlement registered by another request, so its path polls the plain-data slot; Node and
 * Vercel promises outlive the request that created them and can use callbacks. A Workers-only
 * global catches the runtime even if a compatibility layer or a test names another user agent,
 * and an unreadable user agent falls back to plain-data polling.
 */
function canNotifyWaiters(): boolean {
  if (typeof (globalThis as { WebSocketPair?: unknown }).WebSocketPair !== 'undefined') {
    return false;
  }
  try {
    const nav = (globalThis as { navigator?: { readonly userAgent?: unknown } | null }).navigator;
    if (nav === undefined) return true;
    const userAgent = nav?.userAgent;
    if (typeof userAgent !== 'string') return false;
    if (userAgent.includes('Cloudflare-Workers')) return false;
    return true;
  } catch {
    return false;
  }
}

/**
 * One in-flight read, as plain data. No upstream I/O promise is stored here: the owner publishes
 * its plain answer (or its failure) into the slot, and each waiter waits in its own request
 * context. Non-Worker runtimes wake waiters through pure-JS resolve callbacks; a Worker waiter
 * polls the slot with a bounded backing-off timer because cross-request settlements are dropped
 * there.
 */
type InflightSlot<Result> = {
  startedAt: number;
  aliveAt: number;
  done: boolean;
  abandoned: boolean;
  failed: boolean;
  result: Result | undefined;
  /** Callbacks of non-Worker waiters; null on the Worker path. */
  waiters: Set<() => void> | null;
  heartbeatRequested: boolean;
  requestHeartbeat: (() => void) | undefined;
};

function memoizedPort<Request, Response>(
  keyOf: (request: Request) => string | null,
  retentionOf: (response: Response) => number | 'clear' | 'skip',
  coalesceTimeout?: () => Response
) {
  const coalesce = coalesceTimeout !== undefined;
  const entries = new Map<string, { response: Response; expiresAt: number }>();
  const generations = new Map<string, number>();
  // This port's own in-flight reads: one slot per cache key, deleted as soon as its owner
  // settles or a waiter abandons it. A slot whose owner was cancelled never settles; waiters
  // detect its stale heartbeat and take over. Port-local so one port's reset never clears
  // another's slots.
  const inflightReads = new Map<string, InflightSlot<Response>>();
  let sequence = 0;

  const wakeWaiters = (slot: InflightSlot<Response>) => {
    if (slot.waiters === null) return;
    for (const wake of slot.waiters) wake();
    slot.waiters.clear();
  };

  const armSlot = (slot: InflightSlot<Response>) => {
    if (slot.waiters === null || slot.done || slot.abandoned || slot.heartbeatRequested) return;
    slot.heartbeatRequested = true;
    // A waiter that arrives after the owner has been running gives a healthy late owner a fresh
    // stale window, and asks the owner to start heartbeating in its own request context.
    slot.aliveAt = Date.now();
    slot.requestHeartbeat?.();
  };

  const abandonSlot = (key: string, slot: InflightSlot<Response>) => {
    if (inflightReads.get(key) === slot) inflightReads.delete(key);
    if (slot.done || slot.abandoned) return;
    slot.abandoned = true;
    wakeWaiters(slot);
  };

  const settleSlot = (
    key: string,
    slot: InflightSlot<Response>,
    failed: boolean,
    result: Response | undefined
  ) => {
    if (slot.done) return;
    if (slot.abandoned) {
      slot.done = true;
      return;
    }
    slot.failed = failed;
    slot.result = result;
    slot.done = true;
    if (inflightReads.get(key) === slot) inflightReads.delete(key);
    wakeWaiters(slot);
  };

  const trimInflight = (cap: number) => {
    while (inflightReads.size > cap) {
      const oldest = inflightReads.entries().next();
      if (oldest.done) return;
      abandonSlot(oldest.value[0], oldest.value[1]);
    }
  };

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
      for (const [key, slot] of inflightReads) abandonSlot(key, slot);
      inflightReads.clear();
    },
    memoize: (inner: (request: Request) => Promise<Response>) => {
      return async (request: Request): Promise<Response> => {
        const key = keyOf(request);
        if (key === null) return await inner(request);
        const now = Date.now();
        const entry = entries.get(key);
        if (entry !== undefined && now < entry.expiresAt) return entry.response;

        if (coalesce) {
          // One HTTP read per key at a time: a request that misses while another read of the
          // same key runs joins that read's slot instead of opening a second call. On non-Worker
          // runtimes waiters are woken through pure-JS callbacks in their own request context; on
          // Workers they poll the plain-data slot with bounded backoff, never settling a promise
          // from another request. If an abandoned slot is replaced by another waiter, subsequent
          // waiters join that single replacement rather than overwriting it and issuing duplicate
          // upstream HTTP reads.
          const callerDeadline = now + INFLIGHT_TTL_MS;
          let pollMs = INFLIGHT_POLL_START_MS;
          const waitSlot = async (
            target: InflightSlot<Response>,
            deadlineMs: number
          ): Promise<Response | undefined> => {
            const deadline = Math.min(target.startedAt + INFLIGHT_TTL_MS, deadlineMs);
            for (;;) {
              if (target.abandoned) return undefined;
              const cached = entries.get(key);
              if (cached !== undefined && Date.now() < cached.expiresAt) return cached.response;
              if (target.done) {
                if (!target.failed && target.result !== undefined) return target.result;
                return undefined;
              }
              armSlot(target);
              const waitNow = Date.now();
              if (waitNow >= deadline) return undefined;
              const staleAt = target.aliveAt + OWNER_STALE_MS;
              if (waitNow >= staleAt) return undefined;
              const wakeAt = Math.min(deadline, staleAt);
              const slept = Promise.withResolvers<void>();
              const waiters = target.waiters;
              if (waiters !== null) {
                const wake = () => slept.resolve();
                const timer = setTimeout(wake, Math.max(1, wakeAt - waitNow));
                waiters.add(wake);
                try {
                  await slept.promise;
                } finally {
                  clearTimeout(timer);
                  waiters.delete(wake);
                }
              } else {
                // Worker path: only this request's own timer touches this request's promise;
                // the slot stays plain data shared across requests.
                const timer = setTimeout(
                  slept.resolve,
                  Math.max(1, Math.min(pollMs, wakeAt - waitNow))
                );
                try {
                  await slept.promise;
                } finally {
                  clearTimeout(timer);
                }
                pollMs = Math.min(pollMs * 2, INFLIGHT_POLL_MAX_MS);
              }
            }
          };
          const slot = inflightReads.get(key);
          if (slot !== undefined) {
            if (!slot.abandoned && slot.done && !slot.failed && slot.result !== undefined) {
              return slot.result;
            }
            if (!slot.done && !slot.abandoned) armSlot(slot);
            const nowMs = Date.now();
            const waited =
              !slot.done &&
              !slot.abandoned &&
              nowMs - slot.startedAt < INFLIGHT_TTL_MS &&
              nowMs - slot.aliveAt < OWNER_STALE_MS;
            if (waited) {
              const answer = await waitSlot(slot, callerDeadline);
              if (answer !== undefined) return answer;
            }
            if (inflightReads.get(key) === slot) abandonSlot(key, slot);
            const replacement = inflightReads.get(key);
            if (replacement !== undefined) {
              if (Date.now() < callerDeadline) {
                const replacedAnswer = await waitSlot(replacement, callerDeadline);
                if (replacedAnswer !== undefined) return replacedAnswer;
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

        // Store only plain data; promises cannot cross requests. A read that finishes behind a
        // newer request must not overwrite that request's answer.
        const generation = ++sequence;
        generations.delete(key);
        generations.set(key, generation);
        trim(generations, MAX_CACHE_ENTRIES * 2);
        const startedAt = Date.now();
        const notifyWaiters = coalesce && canNotifyWaiters();
        const slot: InflightSlot<Response> | null = coalesce
          ? {
              startedAt,
              aliveAt: startedAt,
              done: false,
              abandoned: false,
              failed: false,
              result: undefined,
              waiters: notifyWaiters ? new Set() : null,
              heartbeatRequested: false,
              requestHeartbeat: undefined,
            }
          : null;
        let heartbeat: ReturnType<typeof setInterval> | undefined;
        let heartbeatStart: ReturnType<typeof setTimeout> | undefined;
        let response: Response;
        if (slot === null) {
          response = await inner(request);
        } else {
          inflightReads.set(key, slot);
          trimInflight(MAX_CACHE_ENTRIES * 2);
          const waiterSignal = notifyWaiters ? Promise.withResolvers<void>() : null;
          if (waiterSignal !== null) slot.requestHeartbeat = () => waiterSignal.resolve();
          const startHeartbeat = () => {
            if (heartbeat !== undefined || slot.done || slot.abandoned) return;
            slot.aliveAt = Date.now();
            const interval = setInterval(() => {
              const tickNow = Date.now();
              if (
                slot.done ||
                slot.abandoned ||
                inflightReads.get(key) !== slot ||
                tickNow >= startedAt + INFLIGHT_TTL_MS
              ) {
                clearInterval(interval);
                return;
              }
              slot.aliveAt = tickNow;
            }, OWNER_HEARTBEAT_MS);
            heartbeat = interval;
          };
          try {
            const innerPromise = inner(request);
            if (waiterSignal !== null) {
              const outcome = await Promise.race([
                innerPromise.then(value => ({ settled: true as const, value })),
                waiterSignal.promise.then(() => ({ settled: false as const })),
              ]);
              if (outcome.settled) {
                response = outcome.value;
              } else {
                startHeartbeat();
                response = await innerPromise;
              }
            } else {
              // No cross-request signal: a healthy owner stamps liveness on its own timer,
              // delayed so a fast uncontended read allocates no interval.
              heartbeatStart = setTimeout(startHeartbeat, OWNER_HEARTBEAT_MS);
              response = await innerPromise;
            }
          } catch (error) {
            settleSlot(key, slot, true, undefined);
            throw error;
          } finally {
            if (heartbeatStart !== undefined) clearTimeout(heartbeatStart);
            if (heartbeat !== undefined) clearInterval(heartbeat);
          }
          settleSlot(key, slot, false, response);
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
  UtsSsoResolveResponse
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
