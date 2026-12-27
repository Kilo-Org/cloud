import { createHash } from 'node:crypto';
import { UTS_AUTHORITY_KIND_WORKOS_RELINK } from '@kilocode/uts-contracts';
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
  mailboxDomain,
  remainingAuthorityUnavailable,
  type SsoRequirement,
  type WorkosAnswer,
} from './credential-authority';
import { rejectAuthorityEffect, restoreHeldAccount } from './held-effects';
import { recordOperation } from './operation-receipts';
import {
  beginCredentialOperation,
  settleCredentialResult,
  settleSyncResult,
} from './sync-operation';
import { SUBJECT_REVOCATION_KEEP_MINUTES } from './revocation-cutoff';
import { revokeEverything } from './revoke-store';
import type { SyncRow, WorkosRelinkInput } from './store';

const operation = 'workos_relink_sync';
const effectKind = UTS_AUTHORITY_KIND_WORKOS_RELINK;
const m = signInMethods;
const k = passkeyCredentials;

type RelinkAttributes = {
  removedMethods: number;
  removedPasskeys: number;
  deletePasskeys: boolean;
  workosKept: boolean;
  workosAdded: boolean;
  workosEmailSha256: string;
  workosConnectionId: string | null;
  workosReplacedConnectionId: string | null;
  recoveryRequired: boolean;
};

/**
 * Applies Web's relink of an account to one verified WorkOS identity: every other sign-in method
 * goes, and every passkey when Web deleted them too. The WorkOS method stays or is added only where
 * its connection serves the domain of the address it verified, that address is the account's own
 * and no other account holds the identity, and the domain's required SSO policy, when any, names
 * the connection's organization; otherwise the account is quarantined. Sessions end only when
 * something was removed. `connection` is the live answer for the named connection the caller read
 * before its transaction; `required` is the live policy of the verified address's domain (null:
 * that read failed). Both are consulted only where they decide the outcome.
 */
export async function syncWorkosRelink(
  tx: UtsDb,
  input: WorkosRelinkInput,
  connection: WorkosAnswer,
  required: SsoRequirement | null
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
  const { effect, replay } = await beginCredentialOperation(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    operation,
    sourceVersion: version,
    ref,
    digest: requestDigest,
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
  if (replay !== null) return replay;

  const account = await lockSubjectMailbox(tx, subject, email);

  const attributes: RelinkAttributes = {
    removedMethods: 0,
    removedPasskeys: 0,
    deletePasskeys,
    workosKept: false,
    workosAdded: false,
    workosEmailSha256: createHash('sha256').update(email, 'utf8').digest('hex'),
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
    return settleSyncResult(
      tx,
      { subject, operationId, effectKind, effect },
      { outcome: 'no_subject', feedEntries: [] }
    );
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
  const connectionServesEmail =
    eligible && connection.kind === 'ok' && connection.verifiedDomains.has(mailboxDomain(email));
  if (!stale && connectionServesEmail && required === null) throw remainingAuthorityUnavailable();
  const workosKept =
    connectionServesEmail &&
    connection.kind === 'ok' &&
    required !== null &&
    (required.kind !== 'required' || connection.appOrganizationId === required.orgId);
  const retainWorkos = workosKept && holder?.connectionId === connectionId;
  const quarantine = !settled && !workosKept;
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);

  if (managed && !stale) {
    if (deletePasskeys)
      attributes.removedPasskeys =
        (await tx.delete(k).where(eq(k.accountId, subject))).rowCount ?? 0;
    attributes.removedMethods =
      (
        await tx.delete(m).where(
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
      SUBJECT_REVOCATION_KEEP_MINUTES,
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
  return settleCredentialResult(
    tx,
    { subject, operationId, effectKind, effect },
    {
      recoveryRequired: attributes.recoveryRequired,
      outcome: stale ? 'already_applied' : 'applied',
      feedEntries,
    }
  );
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
