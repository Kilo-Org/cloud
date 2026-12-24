/**
 * The Session DO's producer-lease bookkeeping. A lease binds one verified runtime incarnation
 * `(allocationID, wrapperInstanceID)` to Session Sync's committed `producerEpoch`. Only the
 * Sandbox DO, which orders incarnations, may advance it; every other reader is read-only.
 *
 * The only writer tags its call with a strictly monotonic `incarnationSeq` taken from the
 * Sandbox DO. A resumed caller from an older incarnation carries an older sequence and is refused
 * without any Session Sync call, so a paused old wrapper can never fence the live one.
 */

import { logControlDiagnostic } from './sandbox-control/diagnostics.js';

/** The Session DO KV key holding this session's committed lease. */
export const SESSION_SYNC_LEASE_KEY = 'session_sync_hosted_lease';

/**
 * The Session DO KV key holding this session's terminal hosted creation refusal. Session Sync's
 * tenant admission answered a decision, not a dependency failure, so the pending-precreate recovery
 * stops and later uploads probe for a hosted row instead of re-running precreate.
 */
export const SESSION_SYNC_HOSTED_REFUSAL_KEY = 'session_sync_hosted_refusal';

type RefusalStorage = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
  delete(key: string): void;
};

/** The recorded refusal, or undefined while the session may still create a hosted row. */
export function readHostedRefusal(storage: RefusalStorage): string | undefined {
  const stored = storage.get<unknown>(SESSION_SYNC_HOSTED_REFUSAL_KEY);
  return typeof stored === 'string' && stored !== '' ? stored : undefined;
}

/**
 * Records the terminal refusal once. The first record writes the stable code and the session's one
 * structured warning; that line carries the code only, because a refusal log never names a session,
 * user or tenant. Returns whether this call recorded it, so a later record is a no-op for both the
 * warning and the state push.
 */
export function recordHostedRefusal(storage: RefusalStorage, code: string): boolean {
  if (readHostedRefusal(storage) !== undefined) return false;
  storage.put(SESSION_SYNC_HOSTED_REFUSAL_KEY, code);
  logControlDiagnostic('session_hosted_storage_limit', { reason: code }, 'warn');
  return true;
}

/**
 * Drops the record once Session Sync confirms a hosted row, so uploads attach its producer.
 * Returns whether a record existed, so the caller pushes the cleared state only on a change.
 */
export function clearHostedRefusal(storage: RefusalStorage): boolean {
  if (readHostedRefusal(storage) === undefined) return false;
  storage.delete(SESSION_SYNC_HOSTED_REFUSAL_KEY);
  return true;
}

export type HostedLeaseBinding = {
  allocationID: string;
  wrapperInstanceID: string;
  /**
   * Session Sync's committed epoch; null records a confirmed non-hosted (pre-cutover) session.
   * That record is only the monotonic incarnation watermark: every later bind for the same
   * incarnation retries, so a live adoption is picked up on the next upload.
   */
  producerEpoch: number | null;
  incarnationSeq: number;
};

export type HostedLeaseIncoming = {
  allocationID: string;
  wrapperInstanceID: string;
  incarnationSeq: number;
};

export type HostedLeaseRead =
  | { kind: 'bound'; producerEpoch: number }
  | { kind: 'not_hosted' }
  | { kind: 'stale' }
  | { kind: 'none' };

export type HostedLeaseDecision =
  | { kind: 'bound'; producerEpoch: number }
  | { kind: 'not_hosted' }
  | { kind: 'stale_incarnation' }
  | { kind: 'unavailable'; code: string };

export type HostedLeaseAdvanceOutcome =
  | { ok: true; producerEpoch: number }
  | { ok: false; kind: 'not_hosted' | 'unavailable'; code: string };

type Storage = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
};

function parseBinding(value: unknown): HostedLeaseBinding | null {
  if (value === null || typeof value !== 'object') return null;
  const binding = value as Partial<HostedLeaseBinding>;
  if (
    typeof binding.allocationID !== 'string' ||
    typeof binding.wrapperInstanceID !== 'string' ||
    typeof binding.incarnationSeq !== 'number' ||
    !Number.isSafeInteger(binding.incarnationSeq)
  ) {
    return null;
  }
  const producerEpoch = binding.producerEpoch;
  if (producerEpoch !== null && typeof producerEpoch !== 'number') return null;
  return {
    allocationID: binding.allocationID,
    wrapperInstanceID: binding.wrapperInstanceID,
    producerEpoch: producerEpoch ?? null,
    incarnationSeq: binding.incarnationSeq,
  };
}

/**
 * One chat's lease bind waits at most this long. Both the `hello` path and a lazy upload
 * resolution stay bounded, so a slow Session Sync never blocks a sandbox start or an upload for
 * long; the next attempt retries.
 */
export const HOSTED_LEASE_BIND_MS = 3_000;

export type HostedLeaseBindOptions = {
  /** This caller's budget in milliseconds; defaults to HOSTED_LEASE_BIND_MS. */
  timeoutMs?: number;
  /** Cancels this caller's wait, settling it as an unavailable timeout. */
  signal?: AbortSignal;
};

type HostedLeaseWaiter = {
  batch: HostedLeaseBatch;
  resolve: (decision: HostedLeaseDecision) => void;
  reject: (error: unknown) => void;
  deadlineAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
  settled: boolean;
};

type HostedLeaseBatch = {
  incoming: HostedLeaseIncoming;
  waiters: Set<HostedLeaseWaiter>;
  controller: AbortController | null;
  attemptTimer: ReturnType<typeof setTimeout> | undefined;
  deadlineAt: number;
  completed: boolean;
  evicted: boolean;
};

type WaiterOutcome =
  | { kind: 'decision'; decision: HostedLeaseDecision }
  | { kind: 'error'; error: unknown };

const timeoutDecision = (): HostedLeaseDecision => ({ kind: 'unavailable', code: 'timeout' });
const staleDecision = (): HostedLeaseDecision => ({ kind: 'stale_incarnation' });

function copyDecision(decision: HostedLeaseDecision): HostedLeaseDecision {
  if (decision.kind === 'bound') {
    return { kind: 'bound', producerEpoch: decision.producerEpoch };
  }
  if (decision.kind === 'not_hosted') return { kind: 'not_hosted' };
  if (decision.kind === 'stale_incarnation') return { kind: 'stale_incarnation' };
  return { kind: 'unavailable', code: decision.code };
}

export function createHostedLeaseCoordinator(input: {
  key: string;
  storage: Storage;
  transitionId: (allocationID: string, wrapperInstanceID: string) => Promise<string>;
  advance: (input: {
    allocationID: string;
    wrapperInstanceID: string;
    expectedEpoch: number | null;
    transitionId: string;
    signal: AbortSignal;
    timeoutMs: number;
  }) => Promise<HostedLeaseAdvanceOutcome>;
}) {
  const read = (): HostedLeaseBinding | null => parseBinding(input.storage.get<unknown>(input.key));

  const readVerified = (verified: {
    allocationID: string;
    wrapperInstanceID: string;
  }): HostedLeaseRead => {
    const stored = read();
    if (stored === null) return { kind: 'none' };
    if (
      stored.allocationID !== verified.allocationID ||
      stored.wrapperInstanceID !== verified.wrapperInstanceID
    ) {
      return { kind: 'stale' };
    }
    // A confirmed non-hosted record is the incarnation watermark only; the upload resolution asks
    // the Sandbox DO to check for an adoption rather than trusting a negative cache.
    if (stored.producerEpoch === null) return { kind: 'none' };
    return { kind: 'bound', producerEpoch: stored.producerEpoch };
  };

  let active: HostedLeaseBatch | null = null;
  let pending: HostedLeaseBatch | null = null;

  const createBatch = (incoming: HostedLeaseIncoming, deadlineAt: number): HostedLeaseBatch => ({
    incoming,
    waiters: new Set(),
    controller: null,
    attemptTimer: undefined,
    deadlineAt,
    completed: false,
    evicted: false,
  });

  const samePair = (
    stored: { allocationID: string; wrapperInstanceID: string },
    incoming: { allocationID: string; wrapperInstanceID: string }
  ): boolean =>
    stored.allocationID === incoming.allocationID &&
    stored.wrapperInstanceID === incoming.wrapperInstanceID;

  const clearAttemptTimer = (batch: HostedLeaseBatch): void => {
    if (batch.attemptTimer === undefined) return;
    clearTimeout(batch.attemptTimer);
    batch.attemptTimer = undefined;
  };

  const removeWaiter = (
    batch: HostedLeaseBatch,
    waiter: HostedLeaseWaiter,
    outcome: WaiterOutcome
  ): boolean => {
    if (waiter.settled) return false;
    waiter.settled = true;
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener('abort', waiter.onAbort);
    }
    batch.waiters.delete(waiter);
    if (outcome.kind === 'error') waiter.reject(outcome.error);
    else waiter.resolve(copyDecision(outcome.decision));
    return true;
  };

  function maybePromotePending(): void {
    if (active !== null || pending === null) return;
    const batch = pending;
    pending = null;
    const now = Date.now();
    for (const waiter of [...batch.waiters]) {
      if (waiter.deadlineAt <= now) {
        removeWaiter(batch, waiter, { kind: 'decision', decision: timeoutDecision() });
      }
    }
    if (batch.waiters.size === 0) return;
    active = batch;
    startAttempt(batch);
  }

  /**
   * The attempt's budget is exhausted. Waiters whose own budget is already spent expire; a waiter
   * that joined later with a longer budget gets a fresh attempt rather than losing its remaining
   * time to the earlier attempt's deadline.
   */
  function expireAttempt(batch: HostedLeaseBatch): void {
    if (batch.completed || batch.evicted) return;
    clearAttemptTimer(batch);
    if (batch === pending) {
      pending = null;
      batch.evicted = true;
      for (const waiter of [...batch.waiters]) {
        removeWaiter(batch, waiter, { kind: 'decision', decision: timeoutDecision() });
      }
      return;
    }
    if (active !== batch) return;
    batch.controller?.abort();
    const now = Date.now();
    const longer: HostedLeaseWaiter[] = [];
    for (const waiter of [...batch.waiters]) {
      if (waiter.deadlineAt > batch.deadlineAt && !waiterExpired(waiter, now)) {
        longer.push(waiter);
      } else {
        removeWaiter(batch, waiter, { kind: 'decision', decision: timeoutDecision() });
      }
    }
    active = null;
    batch.evicted = true;
    if (longer.length > 0 && pending === null) {
      const next = createBatch(batch.incoming, 0);
      moveWaiters(batch, next, longer);
      active = next;
      startAttempt(next);
      return;
    }
    for (const waiter of [...batch.waiters]) {
      removeWaiter(batch, waiter, { kind: 'decision', decision: timeoutDecision() });
    }
    maybePromotePending();
  }

  function moveWaiters(
    from: HostedLeaseBatch,
    to: HostedLeaseBatch,
    waiters: readonly HostedLeaseWaiter[]
  ): void {
    let deadlineAt = 0;
    for (const waiter of waiters) {
      from.waiters.delete(waiter);
      waiter.batch = to;
      to.waiters.add(waiter);
      deadlineAt = Math.max(deadlineAt, waiter.deadlineAt);
    }
    to.deadlineAt = deadlineAt;
  }

  function restartForLongerWaiters(batch: HostedLeaseBatch): boolean {
    if (batch.completed || batch.evicted || active !== batch || pending !== null) return false;
    const now = Date.now();
    const longer: HostedLeaseWaiter[] = [];
    for (const waiter of [...batch.waiters]) {
      if (waiter.deadlineAt > batch.deadlineAt && !waiterExpired(waiter, now)) {
        longer.push(waiter);
      }
    }
    if (longer.length === 0) return false;
    clearAttemptTimer(batch);
    batch.controller?.abort();
    for (const waiter of [...batch.waiters]) {
      if (!longer.includes(waiter)) {
        removeWaiter(batch, waiter, { kind: 'decision', decision: timeoutDecision() });
      }
    }
    active = null;
    batch.evicted = true;
    const next = createBatch(batch.incoming, 0);
    moveWaiters(batch, next, longer);
    active = next;
    startAttempt(next);
    return true;
  }

  function onWaiterLeft(batch: HostedLeaseBatch): void {
    if (batch.waiters.size > 0 || batch.completed || batch.evicted) return;
    if (batch === pending) {
      pending = null;
      return;
    }
    if (batch !== active) return;
    active = null;
    batch.evicted = true;
    clearAttemptTimer(batch);
    batch.controller?.abort();
    maybePromotePending();
  }

  function pruneWaiters(batch: HostedLeaseBatch): void {
    const now = Date.now();
    let removed = false;
    for (const waiter of [...batch.waiters]) {
      if (waiter.deadlineAt <= now) {
        if (removeWaiter(batch, waiter, { kind: 'decision', decision: timeoutDecision() })) {
          removed = true;
        }
      }
    }
    if (removed && batch.waiters.size === 0) onWaiterLeft(batch);
  }

  function waiterExpired(waiter: HostedLeaseWaiter, now: number): boolean {
    return waiter.deadlineAt <= now || waiter.signal?.aborted === true;
  }

  function completeBatch(batch: HostedLeaseBatch, decision: HostedLeaseDecision): void {
    if (batch.completed) return;
    batch.completed = true;
    clearAttemptTimer(batch);
    if (active === batch) active = null;
    if (pending === batch) pending = null;
    const now = Date.now();
    for (const waiter of [...batch.waiters]) {
      removeWaiter(batch, waiter, {
        kind: 'decision',
        decision: waiterExpired(waiter, now) ? timeoutDecision() : decision,
      });
    }
    maybePromotePending();
  }

  function failBatch(batch: HostedLeaseBatch, error: unknown): void {
    if (batch.completed) return;
    batch.completed = true;
    clearAttemptTimer(batch);
    if (active === batch) active = null;
    if (pending === batch) pending = null;
    const now = Date.now();
    for (const waiter of [...batch.waiters]) {
      removeWaiter(
        batch,
        waiter,
        waiterExpired(waiter, now)
          ? { kind: 'decision', decision: timeoutDecision() }
          : { kind: 'error', error }
      );
    }
    maybePromotePending();
  }

  function storedDecision(
    stored: HostedLeaseBinding | null,
    incoming: HostedLeaseIncoming
  ): HostedLeaseDecision | null {
    if (stored === null) return null;
    if (incoming.incarnationSeq < stored.incarnationSeq) return staleDecision();
    if (incoming.incarnationSeq > stored.incarnationSeq) return null;
    if (!samePair(stored, incoming)) return staleDecision();
    // A committed epoch replays; a confirmed non-hosted record retries the advance now, so a live
    // backfill adoption is bound on the next upload without a wrapper restart.
    if (stored.producerEpoch === null) return null;
    return { kind: 'bound', producerEpoch: stored.producerEpoch };
  }

  function writeBinding(batch: HostedLeaseBatch, next: HostedLeaseBinding): HostedLeaseDecision {
    const incoming = batch.incoming;
    const stored = read();
    if (stored !== null) {
      if (incoming.incarnationSeq < stored.incarnationSeq) return staleDecision();
      if (incoming.incarnationSeq === stored.incarnationSeq) {
        if (!samePair(stored, incoming)) return staleDecision();
        if (stored.producerEpoch !== null) {
          // A late non-abortable backend must never erase or regress a newer committed binding.
          if (next.producerEpoch === null || next.producerEpoch < stored.producerEpoch) {
            return { kind: 'bound', producerEpoch: stored.producerEpoch };
          }
        }
      }
    }
    // Never write an older incarnation over a newer attempt that is already underway.
    const newerActive =
      active !== null &&
      active !== batch &&
      (active.incoming.incarnationSeq > incoming.incarnationSeq ||
        (active.incoming.incarnationSeq === incoming.incarnationSeq &&
          !samePair(active.incoming, incoming)));
    if (newerActive) return staleDecision();
    const newerPending =
      batch !== active &&
      pending !== null &&
      pending !== batch &&
      (pending.incoming.incarnationSeq > incoming.incarnationSeq ||
        (pending.incoming.incarnationSeq === incoming.incarnationSeq &&
          !samePair(pending.incoming, incoming)));
    if (newerPending) return staleDecision();
    input.storage.put(input.key, next);
    return next.producerEpoch === null
      ? { kind: 'not_hosted' }
      : { kind: 'bound', producerEpoch: next.producerEpoch };
  }

  async function runBatch(batch: HostedLeaseBatch, controller: AbortController): Promise<void> {
    const incoming = batch.incoming;
    try {
      const firstStored = read();
      const firstDecision = storedDecision(firstStored, incoming);
      if (firstDecision !== null) {
        completeBatch(batch, firstDecision);
        return;
      }
      pruneWaiters(batch);
      if (batch.evicted || batch.completed || controller.signal.aborted) return;
      if (batch.waiters.size === 0) return;
      const transitionId = await input.transitionId(
        incoming.allocationID,
        incoming.wrapperInstanceID
      );
      if (batch.evicted || batch.completed || controller.signal.aborted) return;
      pruneWaiters(batch);
      if (batch.evicted || batch.completed || controller.signal.aborted) return;
      if (batch.waiters.size === 0) return;
      const stored = read();
      const early = storedDecision(stored, incoming);
      if (early !== null) {
        completeBatch(batch, early);
        return;
      }
      const remaining = batch.deadlineAt - Date.now();
      if (remaining <= 0) {
        expireAttempt(batch);
        return;
      }
      const outcome = await input.advance({
        allocationID: incoming.allocationID,
        wrapperInstanceID: incoming.wrapperInstanceID,
        expectedEpoch: stored?.producerEpoch ?? null,
        transitionId,
        signal: controller.signal,
        timeoutMs: remaining,
      });
      if (!outcome.ok) {
        if (outcome.kind === 'not_hosted') {
          const next: HostedLeaseBinding = {
            allocationID: incoming.allocationID,
            wrapperInstanceID: incoming.wrapperInstanceID,
            producerEpoch: null,
            incarnationSeq: incoming.incarnationSeq,
          };
          completeBatch(batch, writeBinding(batch, next));
          return;
        }
        if (outcome.code === 'timeout' && restartForLongerWaiters(batch)) return;
        completeBatch(batch, { kind: 'unavailable', code: outcome.code });
        return;
      }
      const next: HostedLeaseBinding = {
        allocationID: incoming.allocationID,
        wrapperInstanceID: incoming.wrapperInstanceID,
        producerEpoch: outcome.producerEpoch,
        incarnationSeq: incoming.incarnationSeq,
      };
      completeBatch(batch, writeBinding(batch, next));
    } catch (error) {
      failBatch(batch, error);
    }
  }

  function startAttempt(batch: HostedLeaseBatch): void {
    const controller = new AbortController();
    batch.controller = controller;
    let deadlineAt = 0;
    for (const waiter of batch.waiters) {
      deadlineAt = Math.max(deadlineAt, waiter.deadlineAt);
    }
    batch.deadlineAt = deadlineAt;
    batch.attemptTimer = setTimeout(
      () => {
        batch.attemptTimer = undefined;
        expireAttempt(batch);
      },
      Math.max(0, deadlineAt - Date.now())
    );
    void runBatch(batch, controller);
  }

  const addWaiter = (
    batch: HostedLeaseBatch,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    deadlineAt: number
  ): Promise<HostedLeaseDecision> => {
    const deferred = Promise.withResolvers<HostedLeaseDecision>();
    const waiter: HostedLeaseWaiter = {
      batch,
      resolve: deferred.resolve,
      reject: deferred.reject,
      deadlineAt,
      timer: undefined,
      signal,
      onAbort: undefined,
      settled: false,
    };
    batch.waiters.add(waiter);
    waiter.timer = setTimeout(() => {
      const current = waiter.batch;
      if (removeWaiter(current, waiter, { kind: 'decision', decision: timeoutDecision() })) {
        onWaiterLeft(current);
      }
    }, timeoutMs);
    if (signal !== undefined) {
      waiter.onAbort = () => {
        const current = waiter.batch;
        if (removeWaiter(current, waiter, { kind: 'decision', decision: timeoutDecision() })) {
          onWaiterLeft(current);
        }
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    return deferred.promise;
  };

  const bind = (
    incoming: HostedLeaseIncoming,
    options?: HostedLeaseBindOptions
  ): Promise<HostedLeaseDecision> => {
    const requested = options?.timeoutMs;
    const timeoutMs =
      requested === undefined || !Number.isFinite(requested)
        ? HOSTED_LEASE_BIND_MS
        : Math.max(0, requested);
    if (timeoutMs <= 0 || options?.signal?.aborted === true) {
      return Promise.resolve(timeoutDecision());
    }
    const now = Date.now();
    const deadlineAt = now + timeoutMs;

    // Drop expired state before deciding whether a newer incarnation supersedes it.
    if (active !== null) pruneWaiters(active);
    if (active !== null && active.deadlineAt <= Date.now()) expireAttempt(active);
    if (pending !== null) pruneWaiters(pending);
    if (active === null && pending !== null) maybePromotePending();

    const stored = read();
    const immediate = storedDecision(stored, incoming);
    // A newer active or pending incarnation already fences this caller, even when storage still
    // holds an older committed binding for the same pair.
    if (
      active !== null &&
      (incoming.incarnationSeq < active.incoming.incarnationSeq ||
        (incoming.incarnationSeq === active.incoming.incarnationSeq &&
          !samePair(active.incoming, incoming)))
    ) {
      return Promise.resolve(staleDecision());
    }
    if (
      pending !== null &&
      (incoming.incarnationSeq < pending.incoming.incarnationSeq ||
        (incoming.incarnationSeq === pending.incoming.incarnationSeq &&
          !samePair(pending.incoming, incoming)))
    ) {
      return Promise.resolve(staleDecision());
    }
    if (immediate !== null) return Promise.resolve(immediate);

    if (
      pending !== null &&
      incoming.incarnationSeq === pending.incoming.incarnationSeq &&
      samePair(pending.incoming, incoming)
    ) {
      return addWaiter(pending, timeoutMs, options?.signal, deadlineAt);
    }
    if (
      active !== null &&
      incoming.incarnationSeq === active.incoming.incarnationSeq &&
      samePair(active.incoming, incoming)
    ) {
      return addWaiter(active, timeoutMs, options?.signal, deadlineAt);
    }

    const batch = createBatch(incoming, deadlineAt);
    const result = addWaiter(batch, timeoutMs, options?.signal, deadlineAt);
    if (active === null) {
      active = batch;
      startAttempt(batch);
    } else {
      if (pending !== null) {
        const superseded = pending;
        pending = null;
        superseded.evicted = true;
        for (const waiter of [...superseded.waiters]) {
          removeWaiter(superseded, waiter, {
            kind: 'decision',
            decision: staleDecision(),
          });
        }
      }
      pending = batch;
    }
    return result;
  };

  /** Whether any lease was ever committed for this session (bound or confirmed non-hosted). */
  const hasCommittedLease = (): boolean => {
    const stored = read();
    return stored !== null && stored.producerEpoch !== null;
  };

  return { readVerified, bind, hasCommittedLease };
}

export type UploadLeaseOwner =
  | { kind: 'self' }
  | { kind: 'sibling'; cloudAgentSessionId: string }
  | { kind: 'descendant' };

/**
 * Which session owns the lease of an uploaded kilo session. The handle's own chat is `self`; a
 * sibling root chat of the same workspace is `sibling`; a subagent child is `descendant` and stays
 * a native `idle_90d` session with no hosted lease.
 */
export function uploadLeaseOwner(input: {
  kiloSessionId: string | undefined;
  selfKiloSessionId: string;
  selfCloudAgentSessionId: string;
  memberRoots: readonly { kiloSessionId: string; cloudAgentSessionId: string }[];
}): UploadLeaseOwner {
  if (input.kiloSessionId === undefined || input.kiloSessionId === input.selfKiloSessionId) {
    return { kind: 'self' };
  }
  const member = input.memberRoots.find(entry => entry.kiloSessionId === input.kiloSessionId);
  if (member === undefined) return { kind: 'descendant' };
  if (member.cloudAgentSessionId === input.selfCloudAgentSessionId) return { kind: 'self' };
  return { kind: 'sibling', cloudAgentSessionId: member.cloudAgentSessionId };
}

/** Classifies a verified read for an upload: attach, omit for a non-hosted session, or resolve. */
export type UploadLeaseAction =
  | { kind: 'attach'; producerEpoch: number }
  | { kind: 'omit' }
  | { kind: 'ensure' };

export function uploadLeaseAction(read: HostedLeaseRead): UploadLeaseAction {
  if (read.kind === 'bound') return { kind: 'attach', producerEpoch: read.producerEpoch };
  if (read.kind === 'not_hosted') return { kind: 'omit' };
  // A cached pair from another incarnation is not a decision: the restart bind may have been
  // skipped or failed. The Sandbox DO resolves its current incarnation, and only a matching
  // answer attaches; an answer for a different pair denies the stale caller there.
  return { kind: 'ensure' };
}

/**
 * A hosted write authorization could not obtain a lease from the Sandbox DO. It is retryable: the
 * caller answers a 503 and the runtime keeps its batch. It is never a denial.
 */
export class HostedLeaseUnavailableError extends Error {
  constructor(readonly reason: string) {
    super('Session Sync lease unavailable');
    this.name = 'HostedLeaseUnavailableError';
  }
}

/**
 * The Sandbox DO's answer to a bind request from an upload authorization. It always names the
 * Sandbox DO's own current active incarnation when one exists, so the caller can prove the answer
 * is for the runtime incarnation that verified the presented handle.
 */
export type SessionSyncLeaseBindResult =
  | { kind: 'bound'; allocationID: string; wrapperInstanceID: string; producerEpoch: number }
  | { kind: 'not_hosted'; allocationID: string; wrapperInstanceID: string }
  | { kind: 'stale_incarnation' }
  | { kind: 'unavailable' };

export type UploadLeaseBindAction =
  | { kind: 'attach'; producerEpoch: number }
  | { kind: 'omit' }
  | { kind: 'deny' }
  | { kind: 'retry' };

/**
 * Maps one bind answer to the upload decision. The caller's verified pair is authoritative: an
 * answer for another incarnation is a stale paused caller and is denied. A matching `not_hosted`
 * means a pre-adoption `idle_90d` session uploads cleanly without a producer, and a matching
 * `bound` attaches the epoch that was just committed. An unavailable bind is retried when the
 * deployment is configured and omitted only when it has no Session Sync or STS binding.
 */
export function uploadLeaseFromBind(input: {
  verified: { allocationID: string; wrapperInstanceID: string };
  result: SessionSyncLeaseBindResult;
  leaseConfigured: boolean;
}): UploadLeaseBindAction {
  if (input.result.kind === 'stale_incarnation') return { kind: 'deny' };
  if (input.result.kind === 'unavailable') {
    return input.leaseConfigured ? { kind: 'retry' } : { kind: 'omit' };
  }
  const sameIncarnation =
    input.result.allocationID === input.verified.allocationID &&
    input.result.wrapperInstanceID === input.verified.wrapperInstanceID;
  if (!sameIncarnation) return { kind: 'deny' };
  return input.result.kind === 'bound'
    ? { kind: 'attach', producerEpoch: input.result.producerEpoch }
    : { kind: 'omit' };
}

/** How many chats one sandbox hello binds at once. */
export const SESSION_SYNC_LEASE_BIND_CONCURRENCY = 4;

/**
 * Runs `bind` for as many items as one shared deadline allows, at most `concurrency` at a time,
 * giving each call the remaining budget. Items not started before the deadline are skipped and
 * stay unbound; their next upload retries them lazily. A failed bind is the caller's to log and
 * never rejects this loop, so a slow or failing Session Sync cannot block or fail sandbox
 * readiness for more than one deadline.
 */
export async function bindWithinDeadline<T>(input: {
  items: readonly T[];
  deadlineAt: number;
  concurrency?: number;
  bind: (item: T, timeoutMs: number) => Promise<unknown>;
  now?: () => number;
}): Promise<{ started: number; skipped: number }> {
  const now = input.now ?? Date.now;
  const concurrency = Math.max(1, input.concurrency ?? SESSION_SYNC_LEASE_BIND_CONCURRENCY);
  let next = 0;
  let started = 0;
  let skipped = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      const item = input.items[index];
      if (item === undefined) return;
      const remaining = Math.max(0, input.deadlineAt - now());
      if (remaining <= 0) {
        skipped += 1;
        continue;
      }
      started += 1;
      try {
        await input.bind(item, remaining);
      } catch {
        // The bind logs its own failure; one chat must not reject the shared loop.
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, input.items.length) }, () => worker())
  );
  return { started, skipped };
}
