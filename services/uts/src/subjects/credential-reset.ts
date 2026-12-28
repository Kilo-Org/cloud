import { UTS_AUTHORITY_KIND_CREDENTIAL_RESET } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import { notices, passkeyCredentials, signInMethods, subjectTombstones } from '../db/schema';
import { feedEntriesOfTransaction } from '../revocation/store';
import {
  containCredentialRecovery,
  identityRef,
  lockSubjectMailbox,
  mailboxConflicts,
  remainingAuthorityUnavailable,
  type SsoRequirement,
} from './credential-authority';
import { rejectAuthorityEffect, restoreHeldAccount } from './held-effects';
import { recordOperation } from './operation-receipts';
import { SUBJECT_REVOCATION_RETENTION_MINUTES } from './revocation-cutoff';
import {
  beginCredentialOperation,
  settleCredentialResult,
  settleSyncResult,
} from './sync-operation';
import { revokeEverything } from './revoke-store';
import type { CredentialResetInput, SyncRow } from './store';

const operation = 'credential_reset_sync';
const effectKind = UTS_AUTHORITY_KIND_CREDENTIAL_RESET;
const m = signInMethods;
const k = passkeyCredentials;

/**
 * Applies Web's reset of an account to sign-in by its mailbox alone: every session and credential
 * ends, every passkey and every sign-in method but the mailbox's `email` method goes, and that
 * method is added where the account may hold it. Where the mailbox cannot bring the account back,
 * it is quarantined. `required` is the live policy of the mailbox's domain the caller read before
 * its transaction (null: that read failed); it is consulted only where it decides the outcome.
 */
export async function syncCredentialReset(
  tx: UtsDb,
  input: CredentialResetInput,
  required: SsoRequirement | null
): Promise<SyncRow> {
  const { request, workload, environment } = input;
  const { subject, actor, primary_email: mailbox, source_version: version } = request;
  if (workload !== 'web' || subject.startsWith('uts_')) rejectAuthorityEffect('22023');
  const operationId = request.operation_id.toLowerCase();
  const ref = identityRef('email', mailbox);
  const { effect, replay } = await beginCredentialOperation(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    operation,
    sourceVersion: version,
    ref,
    body: {
      operation_id: operationId,
      subject,
      actor,
      source_version: version,
      primary_email: mailbox,
    },
  });
  if (replay !== null) return replay;

  const account = await lockSubjectMailbox(tx, subject, mailbox);

  if (!account) {
    const t = subjectTombstones;
    const [deleted] = await tx
      .select({ subject: t.subject })
      .from(t)
      .where(and(eq(t.subject, subject), eq(t.reason, 'account_deleted')))
      .limit(1);
    if (!deleted) {
      await tx.execute(sql`
        INSERT INTO ${t} (subject, operation, reason, source_version, operation_id)
        VALUES (${subject}, ${operation}, 'account_recovery', ${version}, ${operationId})
      `);
      await auditReset(tx, input, operationId, {
        removedMethods: 0,
        removedPasskeys: 0,
        mailboxKept: false,
        mailboxAdded: false,
        recoveryRequired: false,
      });
    }
    await recordOperation(tx, operationId, operation, subject, version, [], {
      ref,
      recoveryRequired: false,
    });
    return settleSyncResult(
      tx,
      { subject, operationId, effectKind, effect },
      { outcome: 'no_subject', feedEntries: [] }
    );
  }

  // Only a newer copy of the account's methods supersedes the reset. A block, unblock or mailbox
  // effect carries no methods, and Web sends an access block ahead of an older pending reset.
  const stale = account.importVersion !== null && BigInt(account.importVersion) > BigInt(version);
  const managed = account.importedAt !== null;
  const conflicts = await mailboxConflicts(tx, subject, mailbox);
  // The reset keeps or adds the mailbox method only for the account's own, unclaimed address on a
  // domain whose live policy does not require SSO; otherwise it leaves the account no method at
  // all, not even one for the mailbox Web named.
  const mailboxEligible =
    managed &&
    account.primaryEmail === mailbox &&
    !conflicts.anyPending &&
    !conflicts.holder &&
    !conflicts.otherMethod;
  // A failed policy read fails closed before any write whenever the mailbox could still be kept,
  // including for an account already in recovery.
  if (!stale && mailboxEligible && required === null) throw remainingAuthorityUnavailable();
  const mailboxKept = mailboxEligible && required?.kind === 'not_required';
  const settled = stale || account.recovery;
  const quarantine = !settled && !mailboxKept;
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);

  await revokeEverything(
    tx,
    subject,
    'account_recovery',
    SUBJECT_REVOCATION_RETENTION_MINUTES,
    { environment, auditPats: true },
    'credential'
  );
  let removedMethods = 0;
  let removedPasskeys = 0;
  let mailboxAdded = false;
  if (managed && !stale) {
    removedPasskeys = (await tx.delete(k).where(eq(k.accountId, subject))).rowCount ?? 0;
    removedMethods =
      (
        await tx
          .delete(m)
          .where(
            and(
              eq(m.accountId, subject),
              mailboxKept
                ? sql`NOT (${m.provider} = 'email' AND ${m.providerSubject} = ${mailbox})`
                : undefined
            )
          )
      ).rowCount ?? 0;
    if (mailboxKept) {
      const [present] = await tx
        .select({ id: m.id })
        .from(m)
        .where(
          and(eq(m.accountId, subject), eq(m.provider, 'email'), eq(m.providerSubject, mailbox))
        );
      mailboxAdded = present === undefined;
    }
  }
  const recoveryRequired = account.recovery || quarantine;
  // The audit comes before the added method: the insert policy reads it in this transaction.
  const eventId = await auditReset(tx, input, operationId, {
    removedMethods,
    removedPasskeys,
    mailboxKept,
    mailboxAdded,
    recoveryRequired,
  });
  if (mailboxAdded)
    await tx.execute(sql`
      INSERT INTO ${m} (account_id, provider, provider_subject, verified_email, added_at)
      VALUES (${subject}, 'email', ${mailbox}, ${mailbox}, now())
    `);
  if (removedMethods + removedPasskeys !== 0)
    await tx.execute(sql`
      INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
      VALUES (${subject}, 'sign_in_method_changed', ${JSON.stringify({ change: 'removed' })}::jsonb, ${eventId})
    `);
  if (quarantine) await containCredentialRecovery(tx, subject, 'credential_change', environment);
  const feedEntries = await feedEntriesOfTransaction(tx);
  await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
    ref,
    recoveryRequired,
  });
  return settleCredentialResult(
    tx,
    { subject, operationId, effectKind, effect },
    { recoveryRequired, outcome: stale ? 'already_applied' : 'applied', feedEntries }
  );
}

function auditReset(
  tx: UtsDb,
  input: CredentialResetInput,
  operationId: string,
  attributes: {
    removedMethods: number;
    removedPasskeys: number;
    mailboxKept: boolean;
    mailboxAdded: boolean;
    recoveryRequired: boolean;
  }
) {
  return writeAuditEvent(tx, {
    environment: input.environment,
    accountId: input.request.subject,
    type: 'ai.kilo.uts.credential_reset.synced',
    actor: { kind: 'workload', id: input.workload },
    outcome: 'success',
    classUid: 3001,
    activityId: 99,
    attributes: {
      operationId,
      requestedBy: input.request.actor,
      sourceVersion: input.request.source_version,
      ...attributes,
    },
  });
}
