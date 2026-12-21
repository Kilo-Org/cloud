import {
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
  type AuthorityHoldEffectKind,
} from '@kilocode/uts-contracts';
import type { UtsDb } from '../db/client';
import type { FeedEntry } from '../revocation/entries';
import { lockSubject } from './authority-locks';
import { beginAuthorityEffect, settleAuthorityEffect } from './held-effects';
import { replayCredentialOperation, type SubjectOperation } from './operation-receipts';
import type { SyncRow } from './store';

type AuthorityEffect = Awaited<ReturnType<typeof beginAuthorityEffect>>;
type CredentialReplay = Exclude<SyncRow, { outcome: 'retry_later' }>;
type CredentialOutcome = 'applied' | 'already_applied' | 'no_subject';
type SettledOutcome = CredentialOutcome | 'refused';

/**
 * Locks the subject, begins its authority effect, and replays an existing credential operation
 * receipt when its effect was already settled or its receipt already recorded. Callers stop when
 * the returned replay is non-null.
 */
export async function beginCredentialOperation(
  tx: UtsDb,
  input: {
    subject: string;
    operationId: string;
    workload: string;
    kind: AuthorityHoldEffectKind;
    body: Record<string, unknown>;
    mirrorReconciliation?: boolean;
    operation: SubjectOperation;
    sourceVersion: number;
    ref: Buffer;
    digest?: Buffer;
    status?: string;
    filterBlocked?: boolean;
    rejectRefusedReplay?: boolean;
  }
): Promise<{ effect: AuthorityEffect; replay: CredentialReplay | null }> {
  await lockSubject(tx, input.subject);
  const effect = await beginAuthorityEffect(tx, {
    subject: input.subject,
    operationId: input.operationId,
    workload: input.workload,
    kind: input.kind,
    body: input.body,
    mirrorReconciliation: input.mirrorReconciliation,
  });
  const replay = await replayCredentialOperation(
    tx,
    input.operationId,
    input.operation,
    input.subject,
    input.sourceVersion,
    {
      effect,
      effectKind: input.kind,
      ref: input.ref,
      digest: input.digest,
      status: input.status,
      filterBlocked: input.filterBlocked,
      rejectRefusedReplay: input.rejectRefusedReplay,
    }
  );
  return { effect, replay };
}

/** Settles a held authority effect with the operation's result when the effect is held. */
export async function settleSyncResult<
  Result extends { outcome: SettledOutcome; feedEntries: FeedEntry[] },
>(
  tx: UtsDb,
  input: {
    subject: string;
    operationId: string;
    effectKind: AuthorityHoldEffectKind;
    effect: AuthorityEffect;
  },
  result: Result
): Promise<Result> {
  if (input.effect.kind === 'held')
    await settleAuthorityEffect(tx, {
      subject: input.subject,
      operationId: input.operationId,
      effectKind: input.effectKind,
      hold: input.effect,
      result,
    });
  return result;
}

/** Maps a recovery-required credential outcome to the shared refusal and settles the effect. */
export async function settleCredentialResult(
  tx: UtsDb,
  input: {
    subject: string;
    operationId: string;
    effectKind: AuthorityHoldEffectKind;
    effect: AuthorityEffect;
  },
  result: { recoveryRequired: boolean; outcome: CredentialOutcome; feedEntries: FeedEntry[] }
): Promise<CredentialReplay> {
  const settled: CredentialReplay = result.recoveryRequired
    ? {
        outcome: 'refused',
        error: UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
        feedEntries: result.feedEntries,
      }
    : { outcome: result.outcome, feedEntries: result.feedEntries };
  return settleSyncResult(tx, input, settled);
}
