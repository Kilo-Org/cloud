import 'server-only';
import type {
  AccountImportDelivery,
  AccountImportRequest,
  WebMirrorImportRequest,
} from '@kilocode/uts-contracts';
import { webAccountCopyEnabled, type UtsImportScope } from './account-import-config';
import {
  acquireUtsImportDrain,
  claimUtsImportBatch,
  oldestUtsImportSeconds,
  pauseUtsImportDrain,
  releaseUtsImportDrain,
  renewUtsImportDrain,
  settleUtsImport,
  settleUtsImportBatch,
  UTS_IMPORT_LEASE_MS,
  type UtsImportClaim,
  type UtsImportConflict,
  type UtsImportSettlement,
  type UtsImportStatus,
} from './account-import-outbox';
import {
  createUtsImportContinuityReader,
  type UtsImportContinuityReader,
} from './account-import-provider-registration';
import {
  loadUtsAccountSnapshot,
  loadWebAccountMirrors,
  type AccountSnapshotRefusal,
  type AccountSnapshotResult,
  type SourceRefusal,
  type WebMirrorSnapshotResult,
} from './account-snapshot';

/** Rows one tick may claim. The work-budget deadline normally ends a tick first. */
const MAX_BATCH = 60_000;
/**
 * Deliveries in flight together. UTS runs on Workers and serves small concurrent bursts; its
 * dedicated import store keeps this well under its PostgreSQL connection limit.
 */
export const UTS_IMPORT_BATCH_CONCURRENCY = 64;
/** Snapshot reads in flight together, so a wave keeps the Web primary pool shallow. */
const SNAPSHOT_CONCURRENCY = 2;
/**
 * Settlements in flight together. Each row keeps its own transaction and claim fence; four stays
 * well below the Web primary pool cap of ten beside the wave's read and claim.
 */
const SETTLE_CONCURRENCY = 4;
/**
 * Dispatch time of one wave. It stays strictly inside the drain lease, so a slow wave never lets
 * another tick dispatch UTS beside it; the rest of the lease covers the pause and the settlement.
 */
const DISPATCH_LEASE_BUDGET_MS = UTS_IMPORT_LEASE_MS - 15_000;
const MIN_RETRY_MS = 30_000;

type Refusal = SourceRefusal | UtsImportConflict | 'deleted';
export type SendUtsImport = (
  snapshot: AccountImportRequest | WebMirrorImportRequest,
  deadline: AbortSignal
) => Promise<AccountImportDelivery>;

type Decision = {
  settlement: UtsImportSettlement;
  refusal?: Refusal;
  senderFailure?: true;
  throttle?: true;
  invariantFailure?: true;
  pauseMs?: number;
  /** The tick's budget cancelled this row; no further wave may start. */
  budgetExhausted?: true;
  /** The request was already sent; keep the claim fenced instead of replaying it at once. */
  leaveClaim?: true;
};

/** A claim with its snapshot decision, or the snapshot that still needs a delivery. */
type PlannedImport =
  | { claim: UtsImportClaim; backoff: number; decision: Decision; snapshot?: undefined }
  | {
      claim: UtsImportClaim;
      backoff: number;
      decision: null;
      snapshot: AccountImportRequest | WebMirrorImportRequest;
    };

type Source = AccountSnapshotResult | WebMirrorSnapshotResult;
type SourceRead =
  | { kind: 'source'; source: Source }
  | { kind: 'aborted' }
  | { kind: 'failed'; error: unknown };

/** The first error of a wave, tagged so a rejection reason of `undefined` is not lost. */
type WaveFailure = { error: unknown };

/** Release a claim this tick cannot use, with no backoff and no receiver-failure count. */
const WORK_BUDGET: Decision = {
  settlement: { status: 'pending', reason: 'work_budget', retryMs: 0 },
};

/** A row the tick's own budget cancelled; it also ends the tick after the wave settles. */
const BUDGET_EXHAUSTED: Decision = {
  settlement: { status: 'pending', reason: 'work_budget', retryMs: 0 },
  budgetExhausted: true,
};

/**
 * The wave ended while this row's request was already sent. Its outcome is unknown, so the claim
 * stays fenced until the claim window expires instead of being replayed at once.
 */
const HELD_IN_FLIGHT: Decision = {
  settlement: { status: 'pending', reason: 'work_budget', retryMs: 0 },
  budgetExhausted: true,
  leaveClaim: true,
};

function decideDelivery(
  { result, status, retryAfterMs }: AccountImportDelivery,
  backoff: number
): Decision {
  switch (result.outcome) {
    case 'imported':
    case 'already_imported':
      return {
        settlement: { status: 'completed', reason: result.outcome, version: result.source_version },
      };
    case 'retry_later':
      return {
        settlement: {
          status: 'pending',
          reason: result.error,
          retryMs: Math.max(backoff, retryAfterMs),
        },
      };
    case 'refused':
      if (result.error === 'stale') {
        return {
          settlement: {
            status: 'pending',
            reason: 'stale',
            retryMs: Math.max(backoff, retryAfterMs),
          },
        };
      }
      if (result.error === 'deleted') {
        return { settlement: { status: 'deleted', reason: 'deleted' }, refusal: 'deleted' };
      }
      return {
        settlement: { status: 'conflict', reason: result.error },
        refusal: result.error,
      };
    case 'unsupported_snapshot':
      return {
        settlement: { status: 'refused', reason: 'invalid_snapshot_contract' },
        refusal: 'invalid_snapshot_contract',
        invariantFailure: true,
      };
    case 'budget_exhausted':
      // The sender gave up on a call that may already be in flight at the receiver; keep the claim
      // fenced instead of replaying it beside a request UTS may still finish. The drain's own
      // pre-send cancellations never reach this case; they release as `never_started`.
      return HELD_IN_FLIGHT;
    case 'unavailable': {
      const retryMs = Math.max(backoff, retryAfterMs);
      const throttled = status === 429;
      const invariant = status !== null && !throttled && status < 500;
      return {
        settlement: {
          status: 'pending',
          reason: throttled ? 'throttled' : invariant ? 'unexpected_reply' : 'sender_unavailable',
          retryMs,
        },
        senderFailure: throttled ? undefined : true,
        throttle: throttled ? true : undefined,
        invariantFailure: invariant ? true : undefined,
        pauseMs: retryMs,
      };
    }
  }
}

/** Decide a row without a delivery, or return null when the snapshot still needs one. */
function decideSnapshot(source: AccountSnapshotRefusal, backoff: number): Decision {
  if (source.outcome === 'temporarily_unavailable') {
    const { reason, retryAfterMs } = source;
    const retryMs = Math.max(backoff, retryAfterMs);
    return {
      settlement: { status: 'pending', reason, retryMs },
      refusal: reason,
      senderFailure: true,
      pauseMs: retryMs,
    };
  }
  if (source.outcome === 'no_available_account') {
    const { reason } = source;
    return reason === 'account_missing' || reason === 'account_deleted'
      ? { settlement: { status: 'deleted', reason }, refusal: reason }
      : { settlement: { status: 'pending', reason, retryMs: backoff }, refusal: reason };
  }
  const { reason } = source;
  return reason === 'sso_policy_misconfigured' ||
    reason === 'mailbox_proof_pending' ||
    reason === 'mailbox_proof_correction_pending' ||
    reason === 'authority_effect_pending'
    ? { settlement: { status: 'pending', reason, retryMs: backoff }, refusal: reason }
    : { settlement: { status: 'refused', reason }, refusal: reason };
}

function decideDeliveredSnapshot(
  snapshot: AccountImportRequest | WebMirrorImportRequest,
  delivery: AccountImportDelivery,
  backoff: number,
  mirror: boolean
): Decision {
  const { result } = delivery;
  if (
    mirror &&
    (result.outcome === 'imported' || result.outcome === 'already_imported') &&
    result.source_version !== snapshot.source_version
  ) {
    return {
      settlement: { status: 'pending', reason: 'unexpected_reply', retryMs: backoff },
      invariantFailure: true,
      pauseMs: backoff,
    };
  }
  const decision = decideDelivery(delivery, backoff);
  if (
    decision.settlement.status === 'completed' &&
    'mode' in snapshot &&
    snapshot.status === 'deleted'
  ) {
    return { settlement: { status: 'deleted', reason: 'account_deleted' } };
  }
  return decision;
}

/**
 * What a wave's delivery attempt left behind: an answer, or how the wave ended the attempt.
 * `never_started` rows never reached the sender; `in_flight` rows had their request sent, so their
 * outcome is unknown and their claim must stay fenced.
 */
type DeliveryAttempt =
  | { kind: 'answered'; delivery: AccountImportDelivery }
  | { kind: 'never_started' }
  | { kind: 'in_flight' };

/**
 * Deliver inside the wave deadline. A sender that ignores its signal, such as a stalled token mint,
 * must not hold the wave; the attempt reports whether its request had already started so the caller
 * can fence that claim instead of replaying it beside a still-running import.
 */
function deliverWithinDeadline(
  send: SendUtsImport,
  snapshot: AccountImportRequest | WebMirrorImportRequest,
  deadline: AbortSignal
): Promise<DeliveryAttempt> {
  if (deadline.aborted) return Promise.resolve({ kind: 'never_started' });
  const { promise: cancelled, resolve } = Promise.withResolvers<void>();
  // One macrotask of grace lets a delivery that is already settling win; a stalled sender then
  // ends the wave instead of holding it.
  const cancel = () => void setTimeout(resolve, 0);
  // The listener is installed before the call, so a sender that aborts the controller while
  // starting (or synchronously) still settles this row at once instead of stalling the wave.
  deadline.addEventListener('abort', cancel, { once: true });
  let delivery: Promise<AccountImportDelivery>;
  try {
    delivery = send(snapshot, deadline);
  } catch (error) {
    deadline.removeEventListener('abort', cancel);
    return Promise.reject(error);
  }
  delivery.catch(() => {});
  if (deadline.aborted) cancel();
  return Promise.race([
    delivery.then(delivery => ({ kind: 'answered' as const, delivery })),
    cancelled.then(() => ({ kind: 'in_flight' as const })),
  ]).finally(() => deadline.removeEventListener('abort', cancel));
}

/**
 * Deliver one wave inside the drain lease. The caller measures the remaining window before it
 * renews the lease, so a renewal that returns late leaves this wave cancelled at its boundary: a
 * delivery cancelled there is a stalled sender, not a receiver failure, and no other tick can
 * dispatch UTS beside this wave.
 */
async function deliverWaveInsideLease(
  send: SendUtsImport,
  sending: Extract<PlannedImport, { decision: null }>[],
  deadline: AbortSignal,
  budgetMs: number
): Promise<PromiseSettledResult<DeliveryAttempt>[]> {
  const wave = new AbortController();
  const forward = () => wave.abort();
  deadline.addEventListener('abort', forward, { once: true });
  if (deadline.aborted) wave.abort();
  const timer = setTimeout(() => wave.abort(), budgetMs);
  try {
    return await Promise.allSettled(
      sending.map(row => deliverWithinDeadline(send, row.snapshot, wave.signal))
    );
  } finally {
    clearTimeout(timer);
    deadline.removeEventListener('abort', forward);
  }
}

/** Read snapshots so one wave never needs more than two primary connections. */
async function loadSources(
  claims: UtsImportClaim[],
  mirror: boolean,
  readContinuity: UtsImportContinuityReader,
  deadline: AbortSignal
): Promise<SourceRead[]> {
  if (mirror) {
    if (deadline.aborted) {
      // Do not start reads the tick cannot use; release their rows as work budget.
      return claims.map((): SourceRead => ({ kind: 'aborted' }));
    }
    try {
      const sources = await loadWebAccountMirrors(
        claims.map(claim => claim.userId),
        readContinuity
      );
      return sources.map(source =>
        source.outcome === 'read_failed'
          ? ({ kind: 'failed', error: source.error } as const)
          : ({ kind: 'source', source } as const)
      );
    } catch (error) {
      return claims.map((): SourceRead => ({ kind: 'failed', error }));
    }
  }
  const reads: SourceRead[] = [];
  for (let index = 0; index < claims.length; index += SNAPSHOT_CONCURRENCY) {
    if (deadline.aborted) {
      // Do not start reads the tick cannot use; release their rows as work budget.
      while (reads.length < claims.length) reads.push({ kind: 'aborted' });
      break;
    }
    const results = await Promise.allSettled(
      claims
        .slice(index, index + SNAPSHOT_CONCURRENCY)
        .map(claim => loadUtsAccountSnapshot(claim.userId, 'bulk', readContinuity))
    );
    for (const result of results)
      reads.push(
        result.status === 'fulfilled'
          ? { kind: 'source', source: result.value }
          : { kind: 'failed', error: result.reason }
      );
  }
  return reads;
}

export async function drainUtsAccounts(
  scope: UtsImportScope,
  send: SendUtsImport,
  deadline: AbortSignal
) {
  const readContinuity = createUtsImportContinuityReader(deadline);
  const mirror = webAccountCopyEnabled();
  const counts = {
    claimed_count: 0,
    completed_count: 0,
    retry_count: 0,
    throttled_count: 0,
    sender_failure_count: 0,
    invariant_failure_count: 0,
    conflict_count: 0,
    readmitted_count: 0,
  };
  const refusals: Partial<Record<Refusal, number>> = {};
  const leaseId = deadline.aborted ? null : await acquireUtsImportDrain();
  let oldestPendingSeconds: number | undefined;
  if (leaseId !== null) {
    try {
      let wave = 0;
      while (!deadline.aborted && counts.claimed_count < MAX_BATCH) {
        // Iteration 0 just acquired a fresh lease; renew on subsequent waves so a tick that
        // outlives one lease window keeps its own rows and stops if replaced.
        if (wave > 0 && !(await renewUtsImportDrain(leaseId))) break;
        wave += 1;
        // The tick may have ended while the renewal was in flight; do not spend attempts on a claim.
        if (deadline.aborted) break;
        const claims = await claimUtsImportBatch(
          leaseId,
          scope,
          Math.min(UTS_IMPORT_BATCH_CONCURRENCY, MAX_BATCH - counts.claimed_count)
        );
        if (claims.length === 0) break;
        counts.claimed_count += claims.length;

        const reads = await loadSources(claims, mirror, readContinuity, deadline);
        const failed: { first?: WaveFailure } = {};
        const recordFailure = (error: unknown) => {
          failed.first ??= { error };
        };
        for (const read of reads) if (read.kind === 'failed') recordFailure(read.error);
        // One receiver pause from a snapshot read means the receiver is unavailable. No delivery
        // starts for the rest of the wave; those rows release without a receiver-failure count.
        const receiverPaused = reads.some(
          read => read.kind === 'source' && read.source.outcome === 'temporarily_unavailable'
        );
        const planned = claims.map((claim, index): PlannedImport => {
          const backoff = MIN_RETRY_MS * 2 ** Math.min(claim.attempts - 1, 5);
          const read = reads[index];
          if (read.kind !== 'source') return { claim, backoff, decision: WORK_BUDGET };
          const source = read.source;
          if (source.outcome === 'budget_exhausted')
            return { claim, backoff, decision: BUDGET_EXHAUSTED };
          if (source.outcome !== 'snapshot')
            return { claim, backoff, decision: decideSnapshot(source, backoff) };
          if (deadline.aborted) return { claim, backoff, decision: WORK_BUDGET };
          if (claim.sourceVersion !== null && source.snapshot.source_version < claim.sourceVersion)
            return {
              claim,
              backoff,
              decision: { settlement: { status: 'pending', reason: 'stale', retryMs: backoff } },
            };
          if (receiverPaused) return { claim, backoff, decision: WORK_BUDGET };
          return { claim, backoff, decision: null, snapshot: source.snapshot };
        });

        // Every delivery of the wave is in flight at once; UTS bounds the burst, not this loop.
        const sending = planned.filter(
          (row): row is Extract<PlannedImport, { decision: null }> => row.decision === null
        );
        // Measure the dispatch window with the monotonic clock before renewing: the renewal itself
        // consumes lease time, so a late renewal must not extend this wave past the lease, and a
        // wall-clock jump must not widen it. The renewal also honors a receiver cooldown another
        // tick recorded while this wave was loading snapshots.
        const dispatchStart = performance.now();
        const leaseHeld =
          sending.length === 0 || (await renewUtsImportDrain(leaseId, { honorCooldown: true }));
        const dispatchMs = DISPATCH_LEASE_BUDGET_MS - (performance.now() - dispatchStart);
        const mayDispatch = sending.length === 0 || (leaseHeld && dispatchMs > 0);
        const deliveries: PromiseSettledResult<DeliveryAttempt>[] =
          sending.length > 0 && mayDispatch
            ? await deliverWaveInsideLease(send, sending, deadline, dispatchMs)
            : [];
        const delivered = new Map<string, DeliveryAttempt>();
        for (const [index, result] of deliveries.entries()) {
          if (result.status === 'fulfilled')
            delivered.set(sending[index].claim.subjectKey, result.value);
          else recordFailure(result.reason);
        }

        // Resolve the whole wave before any row settles, so the longest receiver cooldown is
        // persisted first and a later settlement failure cannot drop it.
        const decisions = planned.map((row): Decision | null => {
          if (row.decision !== null) return row.decision;
          // A delivery that never started inside this lease and window releases as work budget.
          if (!mayDispatch) return WORK_BUDGET;
          const attempt = delivered.get(row.claim.subjectKey);
          // A thrown delivery has an unknown outcome: leave its claim to expire and replay.
          if (attempt === undefined) return null;
          // A delivery that never started releases at once; one already sent stays fenced.
          if (attempt.kind === 'never_started') return BUDGET_EXHAUSTED;
          if (attempt.kind === 'in_flight') return HELD_IN_FLIGHT;
          return decideDeliveredSnapshot(row.snapshot, attempt.delivery, row.backoff, mirror);
        });
        let pauseMs: number | undefined;
        for (const decision of decisions) {
          if (decision?.pauseMs !== undefined) pauseMs = Math.max(pauseMs ?? 0, decision.pauseMs);
        }
        let pauseCommitted = false;
        if (pauseMs !== undefined) {
          try {
            // A receiver pause is a fact the whole drain must honor, so it is recorded even when
            // another tick has taken the lease; the write never touches the lease fields.
            pauseCommitted = await pauseUtsImportDrain(pauseMs);
          } catch (error) {
            // The cooldown write failed; the rows below still settle under their own fences.
            recordFailure(error);
          }
          // An unrecorded pause lets another tick dispatch into the receiver's Retry-After window,
          // so the run reports it instead of dropping the cooldown silently.
          if (!pauseCommitted) counts.invariant_failure_count++;
        }

        const recordSettled = (decision: Decision, status: UtsImportStatus | null) => {
          if (status === null || decision.invariantFailure) counts.invariant_failure_count++;
          if (decision.senderFailure) counts.sender_failure_count++;
          if (decision.throttle) counts.throttled_count++;
          if (status !== null && decision.refusal)
            refusals[decision.refusal] = (refusals[decision.refusal] ?? 0) + 1;
          if (status === 'completed') counts.completed_count++;
          if (status === 'conflict') counts.conflict_count++;
          if (status === 'pending') {
            if (decision.settlement.status === 'refused') counts.readmitted_count++;
            else if (decision.settlement.reason !== 'work_budget') counts.retry_count++;
          }
        };

        const batchable: { row: PlannedImport; decision: Decision }[] = [];
        const withCooldown: { row: PlannedImport; decision: Decision; cooldownMs: number }[] = [];
        for (let i = 0; i < decisions.length; i += 1) {
          const decision = decisions[i];
          if (decision === null || decision.leaveClaim) continue;
          const cooldownMs = pauseCommitted ? 0 : (decision.pauseMs ?? 0);
          if (cooldownMs > 0) withCooldown.push({ row: planned[i], decision, cooldownMs });
          else batchable.push({ row: planned[i], decision });
        }

        // Settle all cooldown-free rows in one atomic bulk UPDATE; if it fails, record the error
        // and settle peer rows independently so a transient failure never silently hides a bug or
        // strands already-delivered rows.
        if (batchable.length > 0) {
          let batchStatuses: Map<string, UtsImportStatus> | null = null;
          try {
            batchStatuses = await settleUtsImportBatch(
              batchable.map(({ row, decision }) => ({
                claim: row.claim,
                settlement: decision.settlement,
              }))
            );
          } catch (error) {
            recordFailure(error);
            batchStatuses = null;
          }
          if (batchStatuses !== null) {
            for (const { row, decision } of batchable) {
              recordSettled(decision, batchStatuses.get(row.claim.subjectKey) ?? null);
            }
          } else {
            for (let start = 0; start < batchable.length; start += SETTLE_CONCURRENCY) {
              await Promise.allSettled(
                batchable
                  .slice(start, start + SETTLE_CONCURRENCY)
                  .map(async ({ row, decision }) => {
                    try {
                      const status = await settleUtsImport(
                        leaseId,
                        row.claim,
                        decision.settlement,
                        0
                      );
                      recordSettled(decision, status);
                    } catch (error) {
                      recordFailure(error);
                    }
                  })
              );
            }
          }
        }
        for (let start = 0; start < withCooldown.length; start += SETTLE_CONCURRENCY) {
          await Promise.allSettled(
            withCooldown
              .slice(start, start + SETTLE_CONCURRENCY)
              .map(async ({ row, decision, cooldownMs }) => {
                try {
                  const status = await settleUtsImport(
                    leaseId,
                    row.claim,
                    decision.settlement,
                    cooldownMs
                  );
                  recordSettled(decision, status);
                } catch (error) {
                  recordFailure(error);
                }
              })
          );
        }
        const budgetExhausted = decisions.some(decision => decision?.budgetExhausted === true);
        if (failed.first !== undefined) throw failed.first.error;
        if (!mayDispatch || pauseMs !== undefined || budgetExhausted) break;
      }
    } catch (error) {
      await releaseUtsImportDrain(leaseId);
      throw error;
    }
    // Release touches only the drain-state row; the oldest-pending read touches only the
    // outbox, so the tick's two exit writes/reads run together. `allSettled` guarantees the
    // lease release always finishes even if the oldest-pending read rejects.
    const [released, oldest] = await Promise.allSettled([
      releaseUtsImportDrain(leaseId),
      oldestUtsImportSeconds(scope),
    ]);
    if (released.status === 'rejected') throw released.reason;
    if (oldest.status === 'rejected') throw oldest.reason;
    oldestPendingSeconds = oldest.value;
  }
  return {
    ...counts,
    oldest_pending_seconds: oldestPendingSeconds ?? (await oldestUtsImportSeconds(scope)),
    refusals,
  };
}
