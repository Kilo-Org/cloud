/**
 * The Session DO's producer-lease bookkeeping. A lease binds one verified runtime incarnation
 * `(allocationID, wrapperInstanceID)` to Session Sync's committed `producerEpoch`. Only the
 * Sandbox DO, which orders incarnations, may advance it; every other reader is read-only.
 *
 * The only writer tags its call with a strictly monotonic `incarnationSeq` taken from the
 * Sandbox DO. A resumed caller from an older incarnation carries an older sequence and is refused
 * without any Session Sync call, so a paused old wrapper can never fence the live one.
 */

/** The Session DO KV key holding this session's committed lease. */
export const SESSION_SYNC_LEASE_KEY = 'session_sync_hosted_lease';

/**
 * The Session DO KV key holding this session's one terminal hosted refusal. Session Sync has no
 * row for the session, and its refusal is a decision, so retrying cannot host it.
 */
export const SESSION_SYNC_HOSTED_REFUSAL_KEY = 'session_sync_hosted_refusal';

type RefusalStorage = {
  get<T>(key: string): T | undefined;
  put(key: string, value: unknown): void;
};

/** The recorded refusal, or undefined while the session may still be hosted. */
export function readHostedRefusal(storage: RefusalStorage): string | undefined {
  const stored = storage.get<unknown>(SESSION_SYNC_HOSTED_REFUSAL_KEY);
  return typeof stored === 'string' && stored !== '' ? stored : undefined;
}

/** Records the refusal once; the value is a stable code, never a message with customer content. */
export function recordHostedRefusal(storage: RefusalStorage, code: string): void {
  storage.put(SESSION_SYNC_HOSTED_REFUSAL_KEY, code);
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
  | { kind: 'refused'; code: string }
  | { kind: 'stale' }
  | { kind: 'none' };

export type HostedLeaseDecision =
  | { kind: 'bound'; producerEpoch: number }
  | { kind: 'not_hosted' }
  | { kind: 'refused'; code: string }
  | { kind: 'stale_incarnation' }
  | { kind: 'unavailable'; code: string };

export type HostedLeaseAdvanceOutcome =
  | { ok: true; producerEpoch: number }
  | { ok: false; kind: 'not_hosted' | 'refused' | 'unavailable'; code: string };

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

export function createHostedLeaseCoordinator(input: {
  key: string;
  storage: Storage;
  transitionId: (allocationID: string, wrapperInstanceID: string) => Promise<string>;
  advance: (input: {
    allocationID: string;
    wrapperInstanceID: string;
    expectedEpoch: number | null;
    transitionId: string;
  }) => Promise<HostedLeaseAdvanceOutcome>;
}) {
  let tail: Promise<unknown> = Promise.resolve();
  /** One advance at a time, in call order, across every interleaved DO event. */
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  };
  const read = (): HostedLeaseBinding | null => parseBinding(input.storage.get<unknown>(input.key));
  const refused = (): string | undefined => readHostedRefusal(input.storage);

  const readVerified = (verified: {
    allocationID: string;
    wrapperInstanceID: string;
  }): HostedLeaseRead => {
    // A recorded refusal is the session's decision: no read or upload can change it by retrying.
    const refusal = refused();
    if (refusal !== undefined) return { kind: 'refused', code: refusal };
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

  const bind = (incoming: HostedLeaseIncoming): Promise<HostedLeaseDecision> =>
    serialize(async () => {
      const stored = read();
      if (stored !== null && incoming.incarnationSeq < stored.incarnationSeq) {
        return { kind: 'stale_incarnation' };
      }
      // A terminal refusal answers every later bind without another Session Sync call, so one
      // refused precreate never repeats for the session's next incarnation or upload.
      const refusal = refused();
      if (refusal !== undefined) return { kind: 'refused', code: refusal };
      if (stored !== null) {
        const samePair =
          stored.allocationID === incoming.allocationID &&
          stored.wrapperInstanceID === incoming.wrapperInstanceID;
        if (incoming.incarnationSeq === stored.incarnationSeq) {
          if (!samePair) return { kind: 'stale_incarnation' };
          // A committed epoch replays; a confirmed non-hosted record retries the advance now, so
          // a live backfill adoption is bound on the next upload without a wrapper restart.
          if (stored.producerEpoch !== null) {
            return { kind: 'bound', producerEpoch: stored.producerEpoch };
          }
        }
      }
      const transitionId = await input.transitionId(
        incoming.allocationID,
        incoming.wrapperInstanceID
      );
      const outcome = await input.advance({
        allocationID: incoming.allocationID,
        wrapperInstanceID: incoming.wrapperInstanceID,
        expectedEpoch: stored?.producerEpoch ?? null,
        transitionId,
      });
      if (!outcome.ok) {
        if (outcome.kind === 'not_hosted') {
          const next: HostedLeaseBinding = {
            allocationID: incoming.allocationID,
            wrapperInstanceID: incoming.wrapperInstanceID,
            producerEpoch: null,
            incarnationSeq: incoming.incarnationSeq,
          };
          input.storage.put(input.key, next);
          return { kind: 'not_hosted' };
        }
        if (outcome.kind === 'refused') {
          recordHostedRefusal(input.storage, outcome.code);
          return { kind: 'refused', code: outcome.code };
        }
        return { kind: 'unavailable', code: outcome.code };
      }
      const next: HostedLeaseBinding = {
        allocationID: incoming.allocationID,
        wrapperInstanceID: incoming.wrapperInstanceID,
        producerEpoch: outcome.producerEpoch,
        incarnationSeq: incoming.incarnationSeq,
      };
      input.storage.put(input.key, next);
      return { kind: 'bound', producerEpoch: outcome.producerEpoch };
    });

  /** Whether any lease was ever committed for this session (bound or confirmed non-hosted). */
  const hasCommittedLease = (): boolean => {
    const stored = read();
    return stored !== null && stored.producerEpoch !== null;
  };

  return { readVerified, bind, hasCommittedLease };
}

/**
 * One chat's lease bind waits at most this long. Both the `hello` path and a lazy upload
 * resolution stay bounded, so a slow Session Sync never blocks a sandbox start or an upload for
 * long; the next attempt retries.
 */
export const HOSTED_LEASE_BIND_MS = 3_000;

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
  // A confirmed non-hosted session, or a terminal hosted refusal such as an exhausted tenant
  // budget, uploads without a producer: Session Sync has no row to bind, and the upload's own
  // admission answers the same non-retryable limit instead of a retried 503.
  if (read.kind === 'not_hosted' || read.kind === 'refused') return { kind: 'omit' };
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
