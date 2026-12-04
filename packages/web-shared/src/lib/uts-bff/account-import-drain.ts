import 'server-only';
import { setTimeout as sleep } from 'node:timers/promises';
import type {
  AccountImportDelivery,
  AccountImportRequest,
  WebMirrorImportRequest,
} from '@kilocode/uts-contracts';
import { webAccountCopyEnabled, type UtsImportScope } from './account-import-config';
import {
  acquireUtsImportDrain,
  claimUtsImport,
  oldestUtsImportSeconds,
  releaseUtsImportDrain,
  settleUtsImport,
  UTS_IMPORT_SPACING_MS,
  type UtsImportConflict,
  type UtsImportSettlement,
} from './account-import-outbox';
import { createUtsImportContinuityReader } from './account-import-provider-registration';
import type { SourceRefusal } from './account-import-source';
import { loadUtsAccountSnapshot, loadWebAccountMirror } from './account-snapshot';

const MAX_BATCH = 300;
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
        const claim = await claimUtsImport(leaseId, scope);
        if (claim === null) break;
        counts.claimed_count++;
        const backoff = MIN_RETRY_MS * 2 ** Math.min(claim.attempts - 1, 5);
        const source = mirror
          ? await loadWebAccountMirror(claim.userId, readContinuity)
          : await loadUtsAccountSnapshot(claim.userId, 'bulk', readContinuity);
        let decision: Decision;
        if (source.outcome === 'temporarily_unavailable') {
          const retryMs = Math.max(backoff, source.retryAfterMs);
          decision = {
            settlement: { status: 'pending', reason: source.reason, retryMs },
            refusal: source.reason,
            senderFailure: true,
            pauseMs: retryMs,
          };
        } else if (source.outcome === 'no_available_account') {
          decision =
            source.reason === 'account_missing' || source.reason === 'account_deleted'
              ? { settlement: { status: 'deleted', reason: source.reason }, refusal: source.reason }
              : {
                  settlement: { status: 'pending', reason: source.reason, retryMs: backoff },
                  refusal: source.reason,
                };
        } else if (source.outcome !== 'snapshot') {
          decision =
            source.reason === 'sso_policy_misconfigured' ||
            source.reason === 'mailbox_proof_pending' ||
            source.reason === 'mailbox_proof_correction_pending'
              ? {
                  settlement: { status: 'pending', reason: source.reason, retryMs: backoff },
                  refusal: source.reason,
                }
              : {
                  settlement: { status: 'refused', reason: source.reason },
                  refusal: source.reason,
                };
        } else if (deadline.aborted) {
          decision = { settlement: { status: 'pending', reason: 'work_budget', retryMs: 0 } };
        } else if (
          claim.sourceVersion !== null &&
          source.snapshot.source_version < claim.sourceVersion
        ) {
          decision = { settlement: { status: 'pending', reason: 'stale', retryMs: backoff } };
        } else {
          const delivery = await send(source.snapshot, deadline);
          const { result } = delivery;
          if (
            mirror &&
            (result.outcome === 'imported' || result.outcome === 'already_imported') &&
            result.source_version !== source.snapshot.source_version
          ) {
            decision = {
              settlement: { status: 'pending', reason: 'unexpected_reply', retryMs: backoff },
              invariantFailure: true,
              pauseMs: backoff,
            };
          } else {
            decision = decideDelivery(delivery, backoff);
          }
          if (
            decision.settlement.status === 'completed' &&
            'mode' in source.snapshot &&
            source.snapshot.status === 'deleted'
          ) {
            decision = { settlement: { status: 'deleted', reason: 'account_deleted' } };
          }
        }

        const cooldownMs = decision.pauseMs ?? UTS_IMPORT_SPACING_MS;
        const status = await settleUtsImport(leaseId, claim, decision.settlement, cooldownMs);
        if (status === null || decision.invariantFailure) counts.invariant_failure_count++;
        if (decision.senderFailure) counts.sender_failure_count++;
        if (decision.throttle) counts.throttled_count++;
        if (status === null) break;
        if (decision.refusal) refusals[decision.refusal] = (refusals[decision.refusal] ?? 0) + 1;
        if (status === 'completed') counts.completed_count++;
        if (status === 'conflict') counts.conflict_count++;
        if (status === 'pending') {
          if (decision.settlement.status === 'refused') counts.readmitted_count++;
          else if (decision.settlement.reason !== 'work_budget') counts.retry_count++;
        }
        if (
          decision.pauseMs !== undefined ||
          deadline.aborted ||
          counts.claimed_count === MAX_BATCH
        )
          break;
        await sleep(UTS_IMPORT_SPACING_MS);
      }
    } finally {
      await releaseUtsImportDrain(leaseId);
    }
  }
  return { ...counts, oldest_pending_seconds: await oldestUtsImportSeconds(scope), refusals };
}
