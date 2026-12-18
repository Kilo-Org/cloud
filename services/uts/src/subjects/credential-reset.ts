import { and, eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  notices,
  passkeyCredentials,
  signInMethods,
  subjectOperations,
  subjectTombstones,
} from '../db/schema';
import { feedEntriesOfTransaction } from '../revocation/store';
import { lockSsoDomain, lockSubject } from './authority-locks';
import {
  containCredentialRecovery,
  identityRef,
  lockMailboxes,
  mailboxConflicts,
  mailboxDomain,
  remainingAuthorityUnavailable,
  type SsoRequirement,
} from './credential-authority';
import {
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import { recordOperation, repeatedOperation } from './operation-receipts';
import { revokeEverything } from './revoke-store';
import type { CredentialResetInput, SyncRow } from './store';

const operation = 'credential_reset_sync';
const effectKind = 'credential-reset';
const recoveryError = 'credential_recovery_required';
const a = accounts;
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
  await lockSubject(tx, subject);
  const effect = await beginAuthorityEffect(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    body: {
      operation_id: operationId,
      subject,
      actor,
      source_version: version,
      primary_email: mailbox,
    },
  });
  if (effect.kind === 'replay')
    return effect.outcome === 'refused'
      ? { outcome: 'refused', error: recoveryError, feedEntries: effect.feedEntries }
      : { outcome: effect.outcome, feedEntries: effect.feedEntries };
  const repeated = await repeatedOperation(tx, operationId, operation, subject, version);
  if (repeated !== null) {
    const ops = subjectOperations;
    const [receipt] = await tx
      .select({ ref: ops.credentialTargetRef, recovery: ops.credentialRecoveryRequired })
      .from(ops)
      .where(eq(ops.operationId, operationId));
    if (!receipt.ref?.equals(ref)) rejectAuthorityEffect('22023');
    const [current] = await tx.select({ status: a.status }).from(a).where(eq(a.id, subject));
    const feedEntries =
      current?.status === 'active'
        ? repeated.filter(entry => entry.kind !== 'blocked_account')
        : repeated;
    const result = receipt.recovery
      ? ({ outcome: 'refused', error: recoveryError, feedEntries } as const)
      : ({ outcome: 'already_applied', feedEntries } as const);
    if (effect.kind === 'held')
      await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
    return result;
  }

  const [seen] = await tx.select({ email: a.primaryEmail }).from(a).where(eq(a.id, subject));
  const addresses = seen === undefined ? [mailbox] : [mailbox, seen.email];
  for (const domain of [...new Set(addresses.map(mailboxDomain))].sort())
    await lockSsoDomain(tx, domain, 'shared');
  await lockMailboxes(tx, ...addresses);
  const [account] = await tx
    .select({
      primaryEmail: a.primaryEmail,
      importVersion: a.credentialImportVersion,
      importedAt: a.importedAt,
      recovery: a.credentialRecoveryRequired,
    })
    .from(a)
    .where(eq(a.id, subject))
    .for('update');
  // The mailbox locks cover the address read before them; a mailbox that moved since retries.
  if (account?.primaryEmail !== seen?.email) rejectAuthorityEffect('40001');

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
    const result = { outcome: 'no_subject' as const, feedEntries: [] };
    if (effect.kind === 'held')
      await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
    return result;
  }

  // Only a newer copy of the account's methods supersedes the reset. A block, unblock or mailbox
  // effect carries no methods, and Web sends an access block ahead of an older pending reset.
  const stale = account.importVersion !== null && BigInt(account.importVersion) > BigInt(version);
  const managed = account.importedAt !== null;
  const conflicts = await mailboxConflicts(tx, subject, mailbox);
  // The reset keeps or adds the mailbox method only for the account's own, unclaimed address;
  // otherwise it leaves the account no method at all, not even one for the mailbox Web named.
  const mailboxKept =
    managed &&
    account.primaryEmail === mailbox &&
    !conflicts.anyPending &&
    !conflicts.holder &&
    !conflicts.otherMethod;
  const settled = stale || account.recovery;
  if (!settled && mailboxKept && required === null) throw remainingAuthorityUnavailable();
  const quarantine = !settled && !(mailboxKept && required?.kind === 'not_required');
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);

  await revokeEverything(
    tx,
    subject,
    'account_recovery',
    70,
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
  const result = recoveryRequired
    ? ({ outcome: 'refused', error: recoveryError, feedEntries } as const)
    : ({ outcome: stale ? 'already_applied' : 'applied', feedEntries } as const);
  if (effect.kind === 'held')
    await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
  return result;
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
