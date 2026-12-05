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
  releaseUtsImportDrain,
  settleUtsImport,
  type UtsImportClaim,
  type UtsImportConflict,
  type UtsImportSettlement,
} from './account-import-outbox';
import {
  createUtsImportContinuityReader,
  type UtsImportContinuityReader,
} from './account-import-provider-registration';
import type { SourceRefusal } from './account-import-source';
import {
  loadUtsAccountSnapshot,
  loadWebAccountMirror,
  type AccountSnapshotRefusal,
  type AccountSnapshotResult,
  type WebMirrorSnapshotResult,
} from './account-snapshot';

/** Rows one tick may claim. The 45 s deadline normally ends a tick first. */
const MAX_BATCH = 2_500;
/** Deliveries in flight together. UTS runs on Workers and serves small concurrent bursts. */
export const UTS_IMPORT_BATCH_CONCURRENCY = 8;
/** Snapshot reads in flight together, so a wave keeps the Web primary pool shallow. */
const SNAPSHOT_CONCURRENCY = 2;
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
    reason === 'mailbox_proof_correction_pending'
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

/** Read snapshots a few at a time so one wave never needs more than two primary connections. */
async function loadSources(
  claims: UtsImportClaim[],
  mirror: boolean,
  readContinuity: UtsImportContinuityReader
): Promise<Source[]> {
  const sources: Source[] = [];
  for (let index = 0; index < claims.length; index += SNAPSHOT_CONCURRENCY) {
    sources.push(
      ...(await Promise.all(
        claims
          .slice(index, index + SNAPSHOT_CONCURRENCY)
          .map(claim =>
            mirror
              ? loadWebAccountMirror(claim.userId, readContinuity)
              : loadUtsAccountSnapshot(claim.userId, 'bulk', readContinuity)
          )
      ))
    );
  }
  return sources;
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
  if (leaseId !== null) {
    try {
      while (!deadline.aborted && counts.claimed_count < MAX_BATCH) {
        const claims = await claimUtsImportBatch(
          leaseId,
          scope,
          Math.min(UTS_IMPORT_BATCH_CONCURRENCY, MAX_BATCH - counts.claimed_count)
        );
        if (claims.length === 0) break;
        counts.claimed_count += claims.length;
        const sources = await loadSources(claims, mirror, readContinuity);
        const planned = claims.map((claim, index): PlannedImport => {
          const backoff = MIN_RETRY_MS * 2 ** Math.min(claim.attempts - 1, 5);
          const source = sources[index];
          if (source.outcome !== 'snapshot')
            return { claim, backoff, decision: decideSnapshot(source, backoff) };
          if (deadline.aborted)
            return {
              claim,
              backoff,
              decision: {
                settlement: { status: 'pending', reason: 'work_budget', retryMs: 0 },
              },
            };
          if (claim.sourceVersion !== null && source.snapshot.source_version < claim.sourceVersion)
            return {
              claim,
              backoff,
              decision: { settlement: { status: 'pending', reason: 'stale', retryMs: backoff } },
            };
          return { claim, backoff, decision: null, snapshot: source.snapshot };
        });

        // Every delivery of the wave is in flight at once; UTS bounds the burst, not this loop.
        const sending = planned.filter(
          (row): row is Extract<PlannedImport, { decision: null }> => row.decision === null
        );
        const deliveries = await Promise.allSettled(
          sending.map(row => send(row.snapshot, deadline))
        );
        const delivered = new Map<string, AccountImportDelivery>();
        let failure: PromiseRejectedResult | undefined;
        for (const [index, result] of deliveries.entries()) {
          if (result.status === 'fulfilled')
            delivered.set(sending[index].claim.subjectKey, result.value);
          else failure ??= result;
        }

        // Settle every row of the wave before deciding whether another wave may start. A settlement
        // extends the drain cooldown by its row's pause, so a throttled or failed delivery stops the
        // tick with the longest cooldown recorded, after this wave's in-flight work is resolved.
        let pauseMs: number | undefined;
        for (const row of planned) {
          let decision: Decision;
          if (row.decision === null) {
            const delivery = delivered.get(row.claim.subjectKey);
            // A thrown delivery has an unknown outcome: leave its claim to expire and replay.
            if (delivery === undefined) continue;
            decision = decideDeliveredSnapshot(row.snapshot, delivery, row.backoff, mirror);
          } else {
            decision = row.decision;
          }
          if (decision.pauseMs !== undefined)
            pauseMs = Math.max(pauseMs ?? 0, decision.pauseMs);
          const status = await settleUtsImport(
            leaseId,
            row.claim,
            decision.settlement,
            decision.pauseMs ?? 0
          );
          if (status === null || decision.invariantFailure) counts.invariant_failure_count++;
          if (decision.senderFailure) counts.sender_failure_count++;
          if (decision.throttle) counts.throttled_count++;
          if (decision.refusal) refusals[decision.refusal] = (refusals[decision.refusal] ?? 0) + 1;
          if (status === 'completed') counts.completed_count++;
          if (status === 'conflict') counts.conflict_count++;
          if (status === 'pending') {
            if (decision.settlement.status === 'refused') counts.readmitted_count++;
            else if (decision.settlement.reason !== 'work_budget') counts.retry_count++;
          }
        }
        if (failure !== undefined) throw failure.reason;
        if (pauseMs !== undefined) break;
      }
    } finally {
      await releaseUtsImportDrain(leaseId);
    }
  }
  return { ...counts, oldest_pending_seconds: await oldestUtsImportSeconds(scope), refusals };
}
