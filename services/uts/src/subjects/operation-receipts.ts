import { eq, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { accounts, subjectOperations } from '../db/schema';
import { StatementFeedEntriesSchema, type FeedEntry } from '../revocation/entries';
import { verifiedFeedEntries } from '../revocation/store';
import { type AuthorityEffect, rejectAuthorityEffect, settleAuthorityEffect } from './held-effects';
import type { SyncRow } from './store';

type Operation = (typeof subjectOperations.$inferSelect)['operation'];

export async function repeatedOperation(
  tx: UtsDb,
  operationId: string,
  operation: Operation,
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
  operation: Operation,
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

/** Maps an operation's terminal outcome to its sync response. */
export function authoritySyncResult(
  outcome: 'applied' | 'already_applied' | 'no_subject' | 'refused',
  recoveryRequired: boolean,
  feedEntries: FeedEntry[]
): Exclude<SyncRow, { outcome: 'retry_later' }> {
  if (recoveryRequired || outcome === 'refused')
    return { outcome: 'refused', error: 'credential_recovery_required', feedEntries };
  return { outcome, feedEntries };
}

/**
 * Validates and republishes an already-recorded operation, then settles its held effect.
 * A stale blocked-account feed entry is dropped when the account is active again.
 */
export async function replayOperation(
  tx: UtsDb,
  input: {
    operationId: string;
    operation: Operation;
    subject: string;
    sourceVersion: number;
    effectKind: string;
    effect: AuthorityEffect;
    credential?: { ref?: Buffer; requestDigest?: Buffer };
    /** Reject a repeated receipt instead of replaying it (unconfirmed mailbox moves). */
    rejectReplayed?: boolean;
  }
): Promise<Exclude<SyncRow, { outcome: 'retry_later' }> | null> {
  const repeated = await repeatedOperation(
    tx,
    input.operationId,
    input.operation,
    input.subject,
    input.sourceVersion
  );
  if (repeated === null) return null;
  if (input.rejectReplayed) rejectAuthorityEffect('22023');
  const ops = subjectOperations;
  const { ref, requestDigest } = input.credential ?? {};
  // The column is read only when compared: the import role holds no grant on it.
  const [receipt] = await tx
    .select({
      ref: ops.credentialTargetRef,
      recovery: ops.credentialRecoveryRequired,
      digest: requestDigest === undefined ? sql<Buffer | null>`NULL` : ops.requestDigest,
    })
    .from(ops)
    .where(eq(ops.operationId, input.operationId));
  if (ref !== undefined && !receipt.ref?.equals(ref)) rejectAuthorityEffect('22023');
  if (requestDigest !== undefined && !receipt.digest?.equals(requestDigest))
    rejectAuthorityEffect('22023');
  const feedEntries = await activeFeedEntries(tx, input.subject, repeated);
  return settleAuthorityEffect(tx, {
    subject: input.subject,
    operationId: input.operationId,
    effectKind: input.effectKind,
    effect: input.effect,
    result: authoritySyncResult('already_applied', receipt.recovery, feedEntries),
  });
}

export async function activeFeedEntries(tx: UtsDb, subject: string, entries: FeedEntry[]) {
  if (!entries.some(entry => entry.kind === 'blocked_account')) return entries;
  const [current] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, subject));
  return current?.status === 'active'
    ? entries.filter(entry => entry.kind !== 'blocked_account')
    : entries;
}
