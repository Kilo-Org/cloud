import {
  UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED,
  UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED,
  type AuthorityHoldEffectKind,
} from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { accounts, subjectOperations } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import { verifiedFeedEntries } from '../revocation/store';
import type { beginAuthorityEffect } from './held-effects';
import { rejectAuthorityEffect, settleAuthorityEffect } from './held-effects';
import type { SyncRow } from './store';

export type SubjectOperation = (typeof subjectOperations.$inferSelect)['operation'];
type CredentialReplay = Exclude<SyncRow, { outcome: 'retry_later' }>;
const recoveryError = UTS_REFUSAL_CREDENTIAL_RECOVERY_REQUIRED;

/**
 * Drops stale blocked_account candidates from a replayed feed when the account is currently
 * active, so a replay after a later unblock does not re-block it.
 */
export async function replayFeedEntries(
  tx: UtsDb,
  subject: string,
  entries: FeedEntry[],
  status?: string
): Promise<FeedEntry[]> {
  if (!entries.some(entry => entry.kind === 'blocked_account')) return entries;
  status ??= (
    await tx.select({ status: accounts.status }).from(accounts).where(eq(accounts.id, subject))
  )[0]?.status;
  return status === 'active' ? entries.filter(entry => entry.kind !== 'blocked_account') : entries;
}

/**
 * A membership removal for an account UTS does not hold returns `no_subject` and leaves its
 * prepared hold effect unsettled. A held membership-removed receipt with no settled result can
 * only come from that delivery, so a replay keeps `no_subject` instead of mapping to
 * `already_applied` and settling the effect, even if the account now exists.
 */
function receiptReplayOutcome(
  effect: Awaited<ReturnType<typeof beginAuthorityEffect>>,
  effectKind: AuthorityHoldEffectKind
): 'already_applied' | 'no_subject' {
  return effect.kind === 'held' && effectKind === UTS_AUTHORITY_KIND_MEMBERSHIP_REMOVED
    ? 'no_subject'
    : 'already_applied';
}

/**
 * Replays a credential operation: answers an already-settled authority effect, validates the
 * repeated receipt's target/digest, filters stale blocked_account entries for an active account,
 * maps recovery-required receipts to a refusal, and settles held effects with that result.
 */
export async function replayCredentialOperation(
  tx: UtsDb,
  operationId: string,
  operation: SubjectOperation,
  target: string,
  sourceVersion: number,
  input: {
    effect: Awaited<ReturnType<typeof beginAuthorityEffect>>;
    effectKind: AuthorityHoldEffectKind;
    ref: Buffer;
    digest?: Buffer;
    status?: string;
    filterBlocked?: boolean;
    settle?: boolean;
    rejectRefusedReplay?: boolean;
  }
): Promise<CredentialReplay | null> {
  const { effect, effectKind, ref, digest, status, filterBlocked, settle, rejectRefusedReplay } =
    input;
  if (effect.kind === 'replay') {
    const feedEntries =
      filterBlocked === false
        ? effect.feedEntries
        : await replayFeedEntries(tx, target, effect.feedEntries, status);
    if (effect.outcome !== 'refused') return { outcome: effect.outcome, feedEntries };
    if (rejectRefusedReplay) rejectAuthorityEffect('22023');
    return { outcome: 'refused', error: recoveryError, feedEntries };
  }
  const entries = await repeatedOperation(tx, operationId, operation, target, sourceVersion);
  if (entries === null) return null;
  const [receipt] = await tx
    .select({
      ref: subjectOperations.credentialTargetRef,
      recovery: subjectOperations.credentialRecoveryRequired,
      ...(digest === undefined ? {} : { digest: subjectOperations.requestDigest }),
    })
    .from(subjectOperations)
    .where(eq(subjectOperations.operationId, operationId));
  // The column is named only when compared: the import role holds no grant on it.
  if (
    !receipt.ref?.equals(ref) ||
    (digest !== undefined && !('digest' in receipt && receipt.digest?.equals(digest)))
  )
    rejectAuthorityEffect('22023');
  const feedEntries =
    filterBlocked === false ? entries : await replayFeedEntries(tx, target, entries, status);
  if (receipt.recovery && rejectRefusedReplay) rejectAuthorityEffect('22023');
  const result: CredentialReplay = receipt.recovery
    ? { outcome: 'refused', error: recoveryError, feedEntries }
    : { outcome: receiptReplayOutcome(effect, effectKind), feedEntries };
  if (settle !== false && effect.kind === 'held')
    await settleAuthorityEffect(tx, {
      subject: target,
      operationId,
      effectKind,
      hold: effect,
      result,
    });
  return result;
}

export async function repeatedOperation(
  tx: UtsDb,
  operationId: string,
  operation: SubjectOperation,
  target: string,
  sourceVersion: number
): Promise<FeedEntry[] | null> {
  const [row] = await tx
    .select({
      operation: subjectOperations.operation,
      target: subjectOperations.target,
      sourceVersion: subjectOperations.sourceVersion,
      entries: subjectOperations.feedEntries,
    })
    .from(subjectOperations)
    .where(eq(subjectOperations.operationId, operationId));
  if (row === undefined) return null;
  if (
    row.operation !== operation ||
    row.target !== target ||
    row.sourceVersion !== String(sourceVersion)
  ) {
    throw new IdentityStoreError('permanent', {
      sqlState: '22023',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
  }
  // The receipt names candidates only; what republishes is re-read from live revocation rows.
  return verifiedFeedEntries(tx, StatementFeedEntriesSchema.parse(row.entries));
}

export async function recordOperation(
  tx: UtsDb,
  operationId: string,
  operation: SubjectOperation,
  target: string,
  sourceVersion: number,
  feedEntries: readonly FeedEntry[],
  credential?: { ref?: Buffer; recoveryRequired: boolean; requestDigest?: Buffer }
): Promise<void> {
  const storedEntries = feedEntries.map(entry => ({
    kind: entry.kind,
    id: entry.id,
    revoked_before: entry.revokedBefore,
    revoked_at: entry.revokedAt,
    expires_at: entry.expiresAt,
  }));
  // The column is named only when written: the import role holds no grant on it.
  const digest = credential?.requestDigest;
  await tx.execute(sql`
    INSERT INTO ${subjectOperations} (operation_id, operation, target, source_version, feed_entries,
      expires_at, credential_target_ref, credential_recovery_required${digest ? sql`, request_digest` : sql``})
    VALUES (${operationId}, ${operation}, ${target}, ${sourceVersion}, ${JSON.stringify(storedEntries)}::jsonb,
      now() + interval '7 days', ${credential?.ref ?? null}, ${credential?.recoveryRequired ?? false}${digest ? sql`, ${digest}` : sql``})
  `);
}
