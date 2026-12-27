import { randomUUID } from 'node:crypto';
import {
  UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL,
  providerSubjectKeys,
} from '@kilocode/uts-contracts';
import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { writeAuditEvent, writeAuditEvents } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  credentialRemovalFences,
  notices,
  passkeyCredentials,
  signInMethods,
  subjectOperations,
  subjectTombstones,
} from '../db/schema';
import type { FeedMode } from '../grants/end';
import { feedEntriesOfTransaction } from '../revocation/store';
import {
  containCredentialRecovery,
  identityRef,
  importBytes,
  lockCredentialMailbox,
  mailboxDomain,
  passkeyRef,
  remainingAuthorityUnavailable,
  remainingMethods,
  type SsoRequirement,
  type UnmirroredWorkos,
} from './credential-authority';
import { rejectAuthorityEffect, restoreHeldAccount } from './held-effects';
import { recordOperation } from './operation-receipts';
import { beginCredentialOperation, settleCredentialResult } from './sync-operation';
import { SUBJECT_REVOCATION_KEEP_MINUTES } from './revocation-cutoff';
import { revokeEverything } from './revoke-store';
import type { CredentialRemovalInput, SyncRow } from './store';

const operation = 'credential_removal_sync';
const effectKind = UTS_AUTHORITY_KIND_CREDENTIAL_REMOVAL;

/**
 * `required` is the live policy of the account's mailbox domain the caller resolved before its
 * transaction (null: that read failed). `checkedEmail` is the address it was resolved for (null:
 * the pre-read found no account); the decision retries when the locked account's domain differs.
 * A caller that resolved the policy inside this transaction from its own snapshot omits it.
 */
export async function syncCredentialRemoval(
  tx: UtsDb,
  input: CredentialRemovalInput,
  mirroredLegacyRef: Buffer | undefined,
  required: SsoRequirement | null,
  unmirrored: UnmirroredWorkos = new Map(),
  feedMode: FeedMode = 'credential',
  checkedEmail?: string | null
): Promise<SyncRow> {
  const { request, workload, environment } = input;
  const { subject, actor, credential, source_version: version } = request;
  if (workload !== 'web' || subject.startsWith('uts_')) rejectAuthorityEffect('22023');
  const operationId = request.operation_id.toLowerCase();
  let passkey: Buffer | null = null;
  let ref: Buffer;
  if (credential.kind === 'passkey') {
    passkey = importBytes(credential.credential_id);
    if (passkey.length < 16 || passkey.length > 1023) rejectAuthorityEffect('22023');
    ref = passkeyRef(passkey);
  } else {
    ref = mirroredLegacyRef ?? identityRef(credential.provider, credential.provider_subject);
  }
  const method = credential.kind === 'identity' ? credential.provider : 'passkey';
  const { effect, replay } = await beginCredentialOperation(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    mirrorReconciliation: input.mirrorReconciliation,
    operation,
    sourceVersion: version,
    ref,
    body: {
      operation_id: operationId,
      subject,
      actor,
      credential,
      source_version: version,
      assurance: request.assurance,
    },
  });
  if (replay !== null) return replay;
  const a = accounts;
  const [account] = await tx
    .select({
      status: a.status,
      email: a.primaryEmail,
      imported: a.importedAt,
      version: a.credentialImportVersion,
      recovery: a.credentialRecoveryRequired,
    })
    .from(a)
    .where(eq(a.id, subject));
  if (account) {
    await lockCredentialMailbox(tx, account.email);
    // The pre-lock read may predate a concurrent settle, so the quarantine decision reads the
    // recovery flag from the locked row itself.
    const [locked] = await tx
      .select({ recovery: a.credentialRecoveryRequired })
      .from(a)
      .where(eq(a.id, subject))
      .for('update');
    account.recovery = locked?.recovery ?? account.recovery;
  }
  if (effect.kind === 'held') await restoreHeldAccount(tx, subject, effect.intentId);
  const t = subjectTombstones;
  const [deleted] = account
    ? []
    : await tx
        .select({ subject: t.subject })
        .from(t)
        .where(and(eq(t.subject, subject), eq(t.reason, 'account_deleted')))
        .limit(1);
  let removed = false;
  let effectiveRef: Buffer | null = null;
  let quarantine = account?.imported != null && account.version === null && !account.recovery;
  let strongestClassLost: 'sso' | null = null;
  if (account?.imported != null) {
    if (account.version === null || BigInt(account.version) <= BigInt(version)) {
      if (credential.kind === 'passkey' && passkey !== null) {
        const k = passkeyCredentials;
        removed =
          (await tx.delete(k).where(and(eq(k.accountId, subject), eq(k.credentialId, passkey))))
            .rowCount !== 0;
      } else if (credential.kind === 'identity') {
        const m = signInMethods;
        const identities = await tx
          .delete(m)
          .where(
            and(
              eq(m.accountId, subject),
              or(
                and(
                  isNull(m.legacyCredentialRef),
                  eq(m.provider, credential.provider),
                  inArray(
                    m.providerSubject,
                    providerSubjectKeys(credential.provider, credential.provider_subject)
                  )
                ),
                eq(m.legacyCredentialRef, ref)
              )
            )
          )
          .returning({ provider: m.provider, subject: m.providerSubject });
        for (const identity of identities) {
          const removedRef = identityRef(identity.provider, identity.subject);
          if (effectiveRef === null || !removedRef.equals(ref)) effectiveRef = removedRef;
          removed = true;
        }
      }
    }
    // An account already in credential recovery, or already quarantined by an unproven
    // import, has its terminal outcome decided: never consult the live SSO authority for
    // it, so a WorkOS outage cannot roll the removal back with a retryable failure and
    // stall the very recovery flow that must clear it.
    if (!account.recovery && !quarantine) {
      if (required === null) throw remainingAuthorityUnavailable();
      // The policy was read for the address the caller saw before the lock: a mailbox that moved
      // since then names another domain, whose policy that answer never covered.
      if (
        checkedEmail !== undefined &&
        (checkedEmail === null || mailboxDomain(checkedEmail) !== mailboxDomain(account.email))
      )
        throw remainingAuthorityUnavailable();
      const methods = await remainingMethods(tx, subject, account.email, required, unmirrored);
      // Only a domain that requires SSO makes SSO a strength the account can lose; any other
      // removal, in any order, needs recovery only when no usable sign-in method remains.
      if (method === 'workos' && methods.ssoRequired && !methods.sso) strongestClassLost = 'sso';
      quarantine = !methods.usable;
    }
  }
  if (!deleted) {
    const f = credentialRemovalFences;
    const legacyClass = account
      ? null
      : method === 'passkey'
        ? 'passkey'
        : method === 'workos'
          ? 'sso'
          : null;
    await tx.execute(sql`
      INSERT INTO ${f} (subject, target_ref, effective_ref, source_version, legacy_class)
      VALUES (${subject}, ${ref}, ${effectiveRef}, ${version}, ${legacyClass})
      ON CONFLICT (subject, target_ref) DO UPDATE SET
        source_version = greatest(${f.sourceVersion}, excluded.source_version),
        effective_ref = coalesce(${f.effectiveRef}, excluded.effective_ref),
        legacy_class = coalesce(${f.legacyClass}, excluded.legacy_class)
    `);
  }
  if (quarantine)
    await containCredentialRecovery(tx, subject, 'credential_change', environment, feedMode);
  else if (removed)
    await revokeEverything(
      tx,
      subject,
      'credential_change',
      SUBJECT_REVOCATION_KEEP_MINUTES,
      { environment, auditPats: true },
      feedMode
    );
  if (!deleted && (removed || quarantine || !account)) {
    const eventId = await writeAuditEvent(tx, {
      environment,
      accountId: subject,
      type: 'ai.kilo.uts.credential_removal.synced',
      actor: { kind: 'workload', id: workload },
      outcome: 'success',
      classUid: 3001,
      activityId: 99,
      attributes: {
        operationId,
        requestedBy: actor,
        sourceVersion: version,
        method,
        removed,
        recoveryRequired: quarantine,
        strongestClassLost,
        downgradeAssurance: 'not_attested',
      },
    });
    if (removed)
      await tx.execute(sql`
      INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
      VALUES (${subject}, 'sign_in_method_changed', ${JSON.stringify({ method, change: 'removed' })}::jsonb, ${eventId})
    `);
  }
  const recoveryRequired = account?.recovery === true || quarantine;
  const feedEntries = await feedEntriesOfTransaction(tx);
  await recordOperation(tx, operationId, operation, subject, version, feedEntries, {
    ref,
    recoveryRequired,
  });
  return settleCredentialResult(
    tx,
    { subject, operationId, effectKind, effect },
    {
      recoveryRequired,
      outcome: account ? (removed ? 'applied' : 'already_applied') : 'no_subject',
      feedEntries,
    }
  );
}

/**
 * Applies every credential removal a mirror snapshot implies in one batched pass. The caller
 * (`reconcileWebAccount`) already holds the subject, domain, mailbox and account locks and has
 * advanced the account's credential import version, so the shared reads, sweeps and receipts
 * are performed once for the whole removal set rather than once per credential.
 * Returns whether the account now requires credential recovery.
 */
export async function removeMirroredCredentials(
  tx: UtsDb,
  input: {
    environment: string;
    subject: string;
    actor: string;
    email: string;
    sourceVersion: number;
    required: SsoRequirement;
    unmirrored: UnmirroredWorkos;
    feedMode: FeedMode;
    methods: readonly {
      provider: typeof signInMethods.$inferSelect.provider;
      providerSubject: string;
      legacyCredentialRef: Buffer;
    }[];
    keys: readonly { credentialId: Buffer }[];
  }
): Promise<boolean> {
  const { environment, subject, actor, email, sourceVersion, required, unmirrored, feedMode } =
    input;
  if (input.methods.length === 0 && input.keys.length === 0) return false;
  const m = signInMethods;
  const k = passkeyCredentials;

  type DeletedMethod = {
    provider: string;
    providerSubject: string;
    legacyRef: Buffer | null;
    workosConnectionId: string | null;
    verifiedEmail: string | null;
  };
  let deletedMethods: DeletedMethod[] = [];
  if (input.methods.length !== 0) {
    const refs = input.methods.map(method => method.legacyCredentialRef);
    const aliases = input.methods.flatMap(method =>
      providerSubjectKeys(method.provider, method.providerSubject).map(subject_ => ({
        provider: method.provider as string,
        providerSubject: subject_,
      }))
    );
    const providers = aliases.map(alias => alias.provider);
    const subjects = aliases.map(alias => alias.providerSubject);
    const { rows } = await tx.execute<DeletedMethod>(sql`
      DELETE FROM ${m} AS method
      WHERE method.account_id = ${subject}
        AND (
          method.legacy_credential_ref = ANY(${sql.param(refs)}::bytea[])
          OR (
            method.legacy_credential_ref IS NULL
            AND EXISTS (
              SELECT 1
              FROM unnest(
                ${sql.param(providers)}::text[],
                ${sql.param(subjects)}::text[]
              ) AS alias(provider, provider_subject)
              WHERE method.provider::text = alias.provider
                AND method.provider_subject = alias.provider_subject
            )
          )
        )
      RETURNING method.provider::text AS provider,
        method.provider_subject AS "providerSubject",
        method.legacy_credential_ref::bytea AS "legacyRef",
        method.workos_connection_id AS "workosConnectionId",
        method.verified_email::text AS "verifiedEmail"
    `);
    deletedMethods = rows;
  }

  let deletedPasskeyIds = new Set<string>();
  if (input.keys.length !== 0) {
    const keyIds = input.keys.map(key => key.credentialId);
    const { rows } = await tx.execute<{ credentialId: Buffer }>(sql`
      DELETE FROM ${k} AS key
      WHERE key.account_id = ${subject}
        AND key.credential_id = ANY(${sql.param(keyIds)}::bytea[])
      RETURNING key.credential_id::bytea AS "credentialId"
    `);
    deletedPasskeyIds = new Set(rows.map(row => Buffer.from(row.credentialId).toString('hex')));
  }

  // Recompute each removed identity's effective alias from the deleted rows in the same order
  // and with the same assignment rule as syncCredentialRemoval, without a statement per key.
  const unclaimed = deletedMethods.map(row => ({ ...row, claimed: false }));
  const identityRemovals = input.methods.map(method => {
    const aliases = new Set(providerSubjectKeys(method.provider, method.providerSubject));
    let removed = false;
    let effectiveRef: Buffer | null = null;
    const matched: DeletedMethod[] = [];
    for (const row of unclaimed) {
      if (row.claimed) continue;
      const matches =
        row.legacyRef !== null
          ? row.legacyRef.equals(method.legacyCredentialRef)
          : row.provider === method.provider && aliases.has(row.providerSubject);
      if (!matches) continue;
      row.claimed = true;
      removed = true;
      matched.push(row);
      const removedRef = identityRef(row.provider, row.providerSubject);
      if (effectiveRef === null || !removedRef.equals(method.legacyCredentialRef)) {
        effectiveRef = removedRef;
      }
    }
    return {
      kind: 'identity' as const,
      provider: method.provider,
      method: method.provider as string,
      providerSubject: method.providerSubject,
      ref: method.legacyCredentialRef,
      effectiveRef,
      removed,
      matched,
    };
  });
  const claimedPasskeys = new Set<string>();
  const passkeyRemovals = input.keys.map(key => {
    const id = key.credentialId.toString('hex');
    const removed = deletedPasskeyIds.has(id) && !claimedPasskeys.has(id);
    if (removed) claimedPasskeys.add(id);
    return {
      kind: 'passkey' as const,
      provider: null,
      method: 'passkey',
      providerSubject: null,
      ref: passkeyRef(key.credentialId),
      effectiveRef: null as Buffer | null,
      removed,
      matched: [] as DeletedMethod[],
    };
  });
  const removals = [...identityRemovals, ...passkeyRemovals];
  const remaining = await remainingMethods(tx, subject, email, required, unmirrored);
  const recoveryRequired = !remaining.usable;

  // Fences are deduplicated by target ref; a later duplicate may fill an unresolved effective ref
  // but never replaces one already recorded, matching the per-row upsert.
  const fenceByRef = new Map<
    string,
    { ref: Buffer; effectiveRef: Buffer | null; legacyClass: string | null }
  >();
  for (const removal of removals) {
    const key = removal.ref.toString('hex');
    const existing = fenceByRef.get(key);
    if (existing === undefined) {
      fenceByRef.set(key, {
        ref: removal.ref,
        effectiveRef: removal.effectiveRef,
        legacyClass: null,
      });
    } else if (existing.effectiveRef === null && removal.effectiveRef !== null) {
      existing.effectiveRef = removal.effectiveRef;
    }
  }
  if (fenceByRef.size !== 0) {
    const f = credentialRemovalFences;
    const version = sourceVersion;
    await tx.execute(sql`
      INSERT INTO ${f} (subject, target_ref, effective_ref, source_version, legacy_class)
      VALUES ${sql.join(
        [...fenceByRef.values()].map(
          row => sql`(${subject}, ${row.ref}, ${row.effectiveRef}, ${version}, ${row.legacyClass})`
        ),
        sql`, `
      )}
      ON CONFLICT (subject, target_ref) DO UPDATE SET
        source_version = greatest(${f.sourceVersion}, excluded.source_version),
        effective_ref = coalesce(${f.effectiveRef}, excluded.effective_ref),
        legacy_class = coalesce(${f.legacyClass}, excluded.legacy_class)
    `);
  }

  const anyRemoved = removals.some(removal => removal.removed);
  if (recoveryRequired)
    await containCredentialRecovery(tx, subject, 'credential_change', environment, feedMode);
  else if (anyRemoved)
    await revokeEverything(
      tx,
      subject,
      'credential_change',
      SUBJECT_REVOCATION_KEEP_MINUTES,
      { environment, auditPats: true },
      feedMode
    );

  // The per-removal audit and receipt state the replaced syncCredentialRemoval loop recorded is
  // reconstructed from the post-batch snapshot plus the rows each removal deleted: sources still
  // present after a removal are the post-batch rows plus those a later removal will delete.
  const workosSso = (row: DeletedMethod) => {
    if (row.provider !== 'workos' || row.workosConnectionId === null) return false;
    const domain = mailboxDomain(row.verifiedEmail ?? email);
    const authority = unmirrored.get(row.workosConnectionId);
    return (
      authority?.kind === 'ok' &&
      domain !== '' &&
      authority.verifiedDomains.has(domain) &&
      (required.kind !== 'required' || authority.appOrganizationId === required.orgId)
    );
  };
  const remainingAfter = (counts: readonly number[]) => {
    const after = new Array<number>(counts.length).fill(0);
    let running = 0;
    for (let index = counts.length - 1; index >= 0; index -= 1) {
      after[index] = running;
      running += counts[index] ?? 0;
    }
    return after;
  };
  const passkeysAfter = remainingAfter(
    removals.map(removal => (removal.kind === 'passkey' && removal.removed ? 1 : 0))
  );
  const localMethodsAfter = remainingAfter(
    removals.map(removal => removal.matched.filter(row => row.provider !== 'workos').length)
  );
  const ssoMethodsAfter = remainingAfter(
    removals.map(removal => removal.matched.filter(workosSso).length)
  );
  let recoveryStarted = false;
  const operations = removals.map((removal, index) => {
    const passkeyAfter = remaining.passkey || (passkeysAfter[index] ?? 0) > 0;
    const localMethodAfter = remaining.method || (localMethodsAfter[index] ?? 0) > 0;
    const ssoAfter = remaining.sso || (ssoMethodsAfter[index] ?? 0) > 0;
    const usableAfter = ssoAfter || (!remaining.ssoRequired && (passkeyAfter || localMethodAfter));
    const recoveryBefore = recoveryStarted;
    const quarantined = !recoveryBefore && !usableAfter;
    const strongestClassLost =
      !recoveryBefore &&
      removal.kind === 'identity' &&
      removal.provider === 'workos' &&
      remaining.ssoRequired &&
      !ssoAfter
        ? 'sso'
        : null;
    if (quarantined) recoveryStarted = true;
    return {
      removal,
      operationId: randomUUID(),
      quarantined,
      recoveryRequired: recoveryStarted,
      strongestClassLost,
    };
  });
  const audited = operations.flatMap(entry =>
    entry.removal.removed || entry.quarantined ? [entry] : []
  );
  const eventIds = await writeAuditEvents(
    tx,
    audited.map(({ removal, operationId, quarantined, strongestClassLost }) => ({
      environment,
      accountId: subject,
      type: 'ai.kilo.uts.credential_removal.synced',
      actor: { kind: 'workload', id: 'web' },
      outcome: 'success',
      classUid: 3001,
      activityId: 99,
      attributes: {
        operationId,
        requestedBy: actor,
        sourceVersion,
        method: removal.method,
        removed: removal.removed,
        recoveryRequired: quarantined,
        strongestClassLost,
        downgradeAssurance: 'not_attested',
      },
    }))
  );
  const removedNotices = audited.flatMap(({ removal }, index) => {
    const auditEventId = eventIds[index];
    return removal.removed && auditEventId !== undefined
      ? [
          {
            details: JSON.stringify({ method: removal.method, change: 'removed' }),
            auditEventId,
          },
        ]
      : [];
  });
  if (removedNotices.length !== 0) {
    await tx.execute(sql`
      INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
      VALUES ${sql.join(
        removedNotices.map(
          notice =>
            sql`(${subject}, 'sign_in_method_changed', ${notice.details}::jsonb, ${notice.auditEventId})`
        ),
        sql`, `
      )}
    `);
  }

  const feedEntries = await feedEntriesOfTransaction(tx);
  const storedEntries = feedEntries.map(entry => ({
    kind: entry.kind,
    id: entry.id,
    revoked_before: entry.revokedBefore,
    revoked_at: entry.revokedAt,
    expires_at: entry.expiresAt,
  }));
  const version = sourceVersion;
  await tx.execute(sql`
    INSERT INTO ${subjectOperations} (operation_id, operation, target, source_version, feed_entries,
      expires_at, credential_target_ref, credential_recovery_required)
    VALUES ${sql.join(
      operations.map(
        ({ removal, operationId, recoveryRequired: operationRecoveryRequired }) =>
          sql`(${operationId}, 'credential_removal_sync', ${subject}, ${version},
          ${JSON.stringify(storedEntries)}::jsonb, now() + interval '7 days',
          ${removal.ref}, ${operationRecoveryRequired})`
      ),
      sql`, `
    )}
  `);
  return recoveryRequired;
}
