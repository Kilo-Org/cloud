import { createHash } from 'node:crypto';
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
  type WorkosAnswer,
} from './credential-authority';
import {
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import { recordOperation, repeatedOperation } from './operation-receipts';
import { revokeEverything } from './revoke-store';
import type { SyncRow, WorkosRelinkInput } from './store';

const operation = 'workos_relink_sync';
const effectKind = 'workos-relink';
const recoveryError = 'credential_recovery_required';
const a = accounts;
const m = signInMethods;
const k = passkeyCredentials;

type RelinkAttributes = {
  removedMethods: number;
  removedPasskeys: number;
  deletePasskeys: boolean;
  workosKept: boolean;
  workosAdded: boolean;
  workosEmail: string;
  workosConnectionId: string | null;
  workosReplacedConnectionId: string | null;
  recoveryRequired: boolean;
};

/**
 * Applies Web's relink of an account to one verified WorkOS identity: every other sign-in method
 * goes, and every passkey when Web deleted them too. The WorkOS method stays or is added only where
 * its connection serves the domain of the address it verified, that address is the account's own
 * and no other account holds the identity; otherwise the account is quarantined. Sessions end only
 * when something was removed. `connection` is the live answer for the named connection the caller
 * read before its transaction; it is consulted only where it decides the outcome.
 */
export async function syncWorkosRelink(
  tx: UtsDb,
  input: WorkosRelinkInput,
  connection: WorkosAnswer
): Promise<SyncRow> {
  const { request, workload, environment } = input;
  const {
    subject,
    actor,
    provider_subject: providerSubject,
    verified_email: email,
    workos_connection_id: connectionId,
    delete_passkeys: deletePasskeys,
    source_version: version,
  } = request;
  if (workload !== 'web' || subject.startsWith('uts_')) rejectAuthorityEffect('22023');
  const operationId = request.operation_id.toLowerCase();
  const ref = identityRef('workos', providerSubject);
  // A replay must name the same relink, not only the same identity.
  const requestDigest = createHash('sha256')
    .update(JSON.stringify([providerSubject, email, connectionId, deletePasskeys]))
    .digest();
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
      provider_subject: providerSubject,
      verified_email: email,
      workos_connection_id: connectionId,
      delete_passkeys: deletePasskeys,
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
      .select({
        ref: ops.credentialTargetRef,
        digest: ops.requestDigest,
        recovery: ops.credentialRecoveryRequired,
      })
      .from(ops)
      .where(eq(ops.operationId, operationId));
    if (!receipt.ref?.equals(ref) || !receipt.digest?.equals(requestDigest))
      rejectAuthorityEffect('22023');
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
  const addresses = seen === undefined ? [email] : [email, seen.email];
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

  const attributes: RelinkAttributes = {
    removedMethods: 0,
    removedPasskeys: 0,
    deletePasskeys,
    workosKept: false,
    workosAdded: false,
    workosEmail: email,
    workosConnectionId: connectionId,
    workosReplacedConnectionId: null,
    recoveryRequired: false,
  };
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
        VALUES (${subject}, ${operation}, 'workos_relink', ${version}, ${operationId})
      `);
      await auditRelink(tx, input, operationId, attributes);
    }
    await recordOperation(tx, operationId, operation, subject, version, [], {
      ref,
      recoveryRequired: false,
      requestDigest,
    });
    const result = { outcome: 'no_subject' as const, feedEntries: [] };
    if (effect.kind === 'held')
      await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
    return result;
  }

  // Only a newer copy of the account's methods supersedes the relink. A block, unblock or mailbox
  // effect carries no methods, and Web sends an access block ahead of an older pending relink.
  const stale = account.importVersion !== null && BigInt(account.importVersion) > BigInt(version);
  const managed = account.importedAt !== null;
  const conflicts = await mailboxConflicts(tx, subject, email);
  const [holder] = await tx
    .select({ accountId: m.accountId, connectionId: m.workosConnectionId })
    .from(m)
    .where(and(eq(m.provider, 'workos'), eq(m.providerSubject, providerSubject)));
  const eligible =
    managed &&
    account.primaryEmail === email &&
    !conflicts.anyPending &&
    (holder === undefined || holder.accountId === subject);
  const settled = stale || account.recovery;
  if (!stale && connection.kind === 'retry') throw remainingAuthorityUnavailable();
  const workosKept =
    eligible && connection.kind === 'ok' && connection.verifiedDomains.has(mailboxDomain(email));
  const retainWorkos = workosKept && holder?.connectionId === connectionId;
  const quarantine = !settled && !workosKept;
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);

  if (managed && !stale) {
    if (deletePasskeys)
      attributes.removedPasskeys =
        (await tx.delete(k).where(eq(k.accountId, subject))).rowCount ?? 0;
    attributes.removedMethods =
      (
        await tx
          .delete(m)
          .where(
            and(
              eq(m.accountId, subject),
              retainWorkos
                ? sql`NOT (${m.provider} = 'workos' AND ${m.providerSubject} = ${providerSubject}
                  AND ${m.workosConnectionId} = ${connectionId})`
                : undefined
            )
          )
      ).rowCount ?? 0;
    attributes.workosAdded = workosKept && !retainWorkos;
    if (attributes.workosAdded)
      attributes.workosReplacedConnectionId = holder?.connectionId ?? null;
  }
  const removed = attributes.removedMethods + attributes.removedPasskeys !== 0;
  if (removed)
    await revokeEverything(
      tx,
      subject,
      'workos_relink',
      70,
      { environment, auditPats: true },
      'credential'
    );
  attributes.workosKept = workosKept;
  attributes.recoveryRequired = account.recovery || quarantine;
  // The audit comes before the added method: the insert policy reads it in this transaction.
  const eventId = await auditRelink(tx, input, operationId, attributes);
  if (attributes.workosAdded)
    await tx.execute(sql`
      INSERT INTO ${m} (account_id, provider, provider_subject, workos_connection_id, added_at)
      VALUES (${subject}, 'workos', ${providerSubject}, ${connectionId}, now())
    `);
  if (removed)
    await tx.execute(sql`
      INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
      VALUES (${subject}, 'sign_in_method_changed', ${JSON.stringify({ change: 'removed' })}::jsonb, ${eventId})
    `);
  if (quarantine) await containCredentialRecovery(tx, subject, 'credential_change', environment);
  const feedEntries = await feedEntriesOfTransaction(tx);
  await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
    ref,
    recoveryRequired: attributes.recoveryRequired,
    requestDigest,
  });
  const result = attributes.recoveryRequired
    ? ({ outcome: 'refused', error: recoveryError, feedEntries } as const)
    : ({ outcome: stale ? 'already_applied' : 'applied', feedEntries } as const);
  if (effect.kind === 'held')
    await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
  return result;
}

function auditRelink(
  tx: UtsDb,
  input: WorkosRelinkInput,
  operationId: string,
  attributes: RelinkAttributes
) {
  return writeAuditEvent(tx, {
    environment: input.environment,
    accountId: input.request.subject,
    type: 'ai.kilo.uts.workos_relink.synced',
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
