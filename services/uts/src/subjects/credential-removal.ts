import { randomUUID } from 'node:crypto';
import { providerSubjectKeys } from '@kilocode/uts-contracts';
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
import type { FeedEntry } from '../revocation/entries';
import { feedEntriesOfTransaction } from '../revocation/store';
import { lockSubject } from './authority-locks';
import {
  containCredentialRecovery,
  identityRef,
  importBytes,
  lockCredentialMailbox,
  mailboxDomain,
  passkeyRef,
  remainingAuthorityUnavailable,
  remainingMethodOutcome,
  remainingMethods,
  workosMethodEffect,
  type SsoRequirement,
  type UnmirroredWorkos,
} from './credential-authority';
import {
  beginAuthorityEffect,
  rejectAuthorityEffect,
  restoreHeldAccount,
  settleAuthorityEffect,
} from './held-effects';
import {
  recordCredentialRemovalOperations,
  recordOperation,
  repeatedOperation,
} from './operation-receipts';
import { revokeEverything } from './revoke-store';
import type { CredentialRemovalInput, SyncRow } from './store';

const operation = 'credential_removal_sync';
const effectKind = 'credential-removal';
const recoveryError = 'credential_recovery_required';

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
  await lockSubject(tx, subject);
  const effect = await beginAuthorityEffect(tx, {
    subject,
    operationId,
    workload,
    kind: effectKind,
    mirrorReconciliation: input.mirrorReconciliation,
    body: {
      operation_id: operationId,
      subject,
      actor,
      credential,
      source_version: version,
      assurance: request.assurance,
    },
  });
  if (effect.kind === 'replay')
    return effect.outcome === 'refused'
      ? { outcome: 'refused', error: recoveryError, feedEntries: effect.feedEntries }
      : { outcome: effect.outcome, feedEntries: effect.feedEntries };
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
  const ops = subjectOperations;
  const repeated = await repeatedOperation(tx, operationId, operation, subject, version);
  if (repeated !== null) {
    const [receipt] = await tx
      .select({
        ref: ops.credentialTargetRef,
        recovery: ops.credentialRecoveryRequired,
      })
      .from(ops)
      .where(eq(ops.operationId, operationId));
    if (!receipt.ref?.equals(ref)) rejectAuthorityEffect('22023');
    const feedEntries =
      account?.status === 'active'
        ? repeated.filter(entry => entry.kind !== 'blocked_account')
        : repeated;
    const result = receipt.recovery
      ? ({ outcome: 'refused', error: recoveryError, feedEntries } as const)
      : ({ outcome: 'already_applied', feedEntries } as const);
    if (effect.kind === 'held')
      await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
    return result;
  }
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
      70,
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
  const result = recoveryRequired
    ? ({ outcome: 'refused', error: recoveryError, feedEntries } as const)
    : ({
        outcome: account ? (removed ? 'applied' : 'already_applied') : 'no_subject',
        feedEntries,
      } as const);
  if (effect.kind === 'held')
    await settleAuthorityEffect(tx, { subject, operationId, effectKind, hold: effect, result });
  return result;
}

export type MirrorRemovalMethod = {
  provider: typeof signInMethods.$inferSelect.provider;
  providerSubject: string;
  legacyCredentialRef: Buffer;
};

export type MirrorCredentialRemovalInput = {
  environment: string;
  actor: string;
  subject: string;
  sourceVersion: number;
  account: { email: string; imported: boolean; recovery: boolean } | null;
  requirement: SsoRequirement | null;
  unmirrored: UnmirroredWorkos;
  feedMode: FeedMode;
  methods: readonly MirrorRemovalMethod[];
  passkeys: readonly { credentialId: Buffer }[];
  /** Leave the feed read and receipt insert to a caller that still has an operation to apply. */
  deferReceipts?: boolean;
};

export type MirrorCredentialRemovalReceipt = {
  operationId: string;
  ref: Buffer;
  recoveryRequired?: boolean;
};

export type MirrorCredentialRemovalResult = {
  recovery: boolean;
  feedEntries: FeedEntry[] | undefined;
  receipts: readonly MirrorCredentialRemovalReceipt[] | undefined;
};

type MirrorRemainingState = {
  passkey: number;
  method: number;
  workos: { id: string; connectionId: string | null; verifiedEmail: string | null }[];
};

/**
 * Mirror reconciliation already holds the subject lock, SSO domain lock, mailbox lock, prepared
 * authority-hold fence and locked account row. This batches every credential removal into the same
 * set-based statements as a standalone removal, without repeating those guards per credential.
 */
export async function syncMirrorCredentialRemovals(
  tx: UtsDb,
  input: MirrorCredentialRemovalInput
): Promise<MirrorCredentialRemovalResult> {
  const { subject } = input;
  if (subject.startsWith('uts_')) rejectAuthorityEffect('22023');
  for (const passkey of input.passkeys) {
    if (passkey.credentialId.length < 16 || passkey.credentialId.length > 1023)
      rejectAuthorityEffect('22023');
  }
  const accountRecovery = input.account?.recovery === true;
  if (input.methods.length === 0 && input.passkeys.length === 0)
    return { recovery: accountRecovery, feedEntries: undefined, receipts: undefined };

  const m = signInMethods;
  const k = passkeyCredentials;
  // One snapshot of the remaining methods before the batch delete, stepped forward removal by
  // removal below so every audit keeps the sequential attribution rules without per-row queries.
  let remainingState: MirrorRemainingState | undefined;
  if (input.account?.imported && !accountRecovery) {
    if (input.requirement === null) throw remainingAuthorityUnavailable();
    const {
      rows: [row],
    } = await tx.execute<MirrorRemainingState>(sql`
      SELECT
        (SELECT count(*)::int FROM ${k} WHERE ${k.accountId} = ${subject}) AS passkey,
        (SELECT count(*)::int FROM ${m}
          WHERE ${m.accountId} = ${subject} AND ${m.provider} <> 'workos') AS method,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', ${m.id},
            'connectionId', ${m.workosConnectionId},
            'verifiedEmail', ${m.verifiedEmail}
          ))
          FROM ${m}
          WHERE ${m.accountId} = ${subject}
            AND ${m.provider} = 'workos'
            AND ${m.workosConnectionId} IS NOT NULL
        ), '[]'::jsonb) AS workos
    `);
    remainingState = row;
  }
  let deletedMethods: {
    id: typeof m.$inferSelect.id;
    provider: typeof m.$inferSelect.provider;
    providerSubject: string;
    legacyCredentialRef: Buffer | null;
  }[] = [];
  let deletedPasskeys = new Set<string>();
  if (input.account?.imported) {
    if (input.methods.length !== 0) {
      const matches = input.methods.map(row =>
        or(
          and(
            isNull(m.legacyCredentialRef),
            eq(m.provider, row.provider),
            inArray(m.providerSubject, providerSubjectKeys(row.provider, row.providerSubject))
          ),
          eq(m.legacyCredentialRef, row.legacyCredentialRef)
        )
      );
      deletedMethods = await tx
        .delete(m)
        .where(and(eq(m.accountId, subject), or(...matches)))
        .returning({
          id: m.id,
          provider: m.provider,
          providerSubject: m.providerSubject,
          legacyCredentialRef: m.legacyCredentialRef,
        });
    }
    if (input.passkeys.length !== 0) {
      const removed = await tx
        .delete(k)
        .where(
          and(
            eq(k.accountId, subject),
            inArray(
              k.credentialId,
              input.passkeys.map(row => row.credentialId)
            )
          )
        )
        .returning({ credentialId: k.credentialId });
      deletedPasskeys = new Set(removed.map(row => row.credentialId.toString('hex')));
    }
  }

  // Attribute each deleted row once to the first sequential removal whose predicate matched it, so
  // overlapping legacy aliases keep their original effective_ref attribution in RETURNING order.
  const methodDeletes = input.methods.map(() => [] as typeof deletedMethods);
  const refOwners = new Map<string, number>();
  const aliasOwners = new Map<string, number>();
  for (const [index, row] of input.methods.entries()) {
    const refKey = row.legacyCredentialRef.toString('hex');
    if (!refOwners.has(refKey)) refOwners.set(refKey, index);
    for (const alias of providerSubjectKeys(row.provider, row.providerSubject)) {
      const aliasKey = `${row.provider}\0${alias}`;
      if (!aliasOwners.has(aliasKey)) aliasOwners.set(aliasKey, index);
    }
  }
  for (const candidate of deletedMethods) {
    const owner =
      candidate.legacyCredentialRef !== null
        ? refOwners.get(candidate.legacyCredentialRef.toString('hex'))
        : aliasOwners.get(`${candidate.provider}\0${candidate.providerSubject}`);
    if (owner !== undefined) methodDeletes[owner]?.push(candidate);
  }
  const passkeyDeletes: boolean[] = [];
  for (const passkey of input.passkeys) {
    passkeyDeletes.push(deletedPasskeys.delete(passkey.credentialId.toString('hex')));
  }

  const removals: {
    operationId: string;
    method: string;
    ref: Buffer;
    effectiveRef: Buffer | null;
    legacyClass: string | null;
    removed: boolean;
    recoveryRequired: boolean;
  }[] = [];
  for (const [index, row] of input.methods.entries()) {
    let effectiveRef: Buffer | null = null;
    let removed = false;
    for (const identity of methodDeletes[index] ?? []) {
      const removedRef = identityRef(identity.provider, identity.providerSubject);
      if (effectiveRef === null || !removedRef.equals(row.legacyCredentialRef))
        effectiveRef = removedRef;
      removed = true;
    }
    removals.push({
      operationId: randomUUID(),
      method: row.provider,
      ref: row.legacyCredentialRef,
      effectiveRef,
      legacyClass: input.account ? null : row.provider === 'workos' ? 'sso' : null,
      removed,
      recoveryRequired: false,
    });
  }
  for (const [index, passkey] of input.passkeys.entries()) {
    removals.push({
      operationId: randomUUID(),
      method: 'passkey',
      ref: passkeyRef(passkey.credentialId),
      effectiveRef: null,
      legacyClass: input.account ? null : 'passkey',
      removed: passkeyDeletes[index] ?? false,
      recoveryRequired: false,
    });
  }

  const fences = new Map<
    string,
    { targetRef: Buffer; effectiveRef: Buffer | null; legacyClass: string | null }
  >();
  for (const removal of removals) {
    const key = removal.ref.toString('hex');
    const existing = fences.get(key);
    if (existing === undefined) {
      fences.set(key, {
        targetRef: removal.ref,
        effectiveRef: removal.effectiveRef,
        legacyClass: removal.legacyClass,
      });
    } else {
      if (existing.effectiveRef === null && removal.effectiveRef !== null)
        existing.effectiveRef = removal.effectiveRef;
      if (existing.legacyClass === null && removal.legacyClass !== null)
        existing.legacyClass = removal.legacyClass;
    }
  }
  if (fences.size !== 0) {
    const f = credentialRemovalFences;
    await tx.execute(sql`
      INSERT INTO ${f} (subject, target_ref, effective_ref, source_version, legacy_class)
      VALUES ${sql.join(
        [...fences.values()].map(
          fence =>
            sql`(${subject}, ${fence.targetRef}, ${fence.effectiveRef}, ${input.sourceVersion}, ${fence.legacyClass})`
        ),
        sql`, `
      )}
      ON CONFLICT (subject, target_ref) DO UPDATE SET
        source_version = greatest(${f.sourceVersion}, excluded.source_version),
        effective_ref = coalesce(${f.effectiveRef}, excluded.effective_ref),
        legacy_class = coalesce(${f.legacyClass}, excluded.legacy_class)
    `);
  }

  let passkeyRemaining = remainingState?.passkey ?? 0;
  let methodRemaining = remainingState?.method ?? 0;
  let ssoRemaining = 0;
  let retryRemaining = 0;
  const workosEffects = new Map<string, 'sso' | 'retry' | 'none'>();
  if (remainingState !== undefined && input.account && input.requirement !== null) {
    for (const row of remainingState.workos) {
      const effect = workosMethodEffect(
        row,
        input.account.email,
        input.requirement,
        input.unmirrored
      );
      workosEffects.set(row.id, effect);
      if (effect === 'sso') ssoRemaining += 1;
      else if (effect === 'retry') retryRemaining += 1;
    }
  }
  let recoveryReached = accountRecovery;
  let anyQuarantine = false;
  const auditEntries: {
    removal: (typeof removals)[number];
    quarantine: boolean;
    strongestClassLost: 'sso' | null;
  }[] = [];
  for (const [index, removal] of removals.entries()) {
    if (remainingState !== undefined) {
      if (index < input.methods.length) {
        for (const identity of methodDeletes[index] ?? []) {
          if (identity.provider === 'workos') {
            const effect = workosEffects.get(identity.id);
            if (effect === 'sso') ssoRemaining -= 1;
            else if (effect === 'retry') retryRemaining -= 1;
          } else {
            methodRemaining -= 1;
          }
        }
      } else if (passkeyDeletes[index - input.methods.length]) {
        passkeyRemaining -= 1;
      }
    }
    let localQuarantine = false;
    let strongestClassLost: 'sso' | null = null;
    if (remainingState !== undefined && !recoveryReached && input.requirement !== null) {
      const outcome = remainingMethodOutcome(
        { passkey: passkeyRemaining > 0, method: methodRemaining > 0 },
        { sso: ssoRemaining > 0, sawRetry: retryRemaining > 0 },
        input.requirement
      );
      localQuarantine = !outcome.usable;
      if (removal.method === 'workos' && outcome.ssoRequired && !outcome.sso)
        strongestClassLost = 'sso';
      if (localQuarantine) {
        anyQuarantine = true;
        recoveryReached = true;
      }
    }
    removal.recoveryRequired = recoveryReached;
    if (!removal.removed && !localQuarantine && input.account) continue;
    auditEntries.push({ removal, quarantine: localQuarantine, strongestClassLost });
  }
  const anyRemoved = removals.some(removal => removal.removed);
  if (anyQuarantine)
    await containCredentialRecovery(
      tx,
      subject,
      'credential_change',
      input.environment,
      input.feedMode
    );
  else if (anyRemoved)
    await revokeEverything(
      tx,
      subject,
      'credential_change',
      70,
      { environment: input.environment, auditPats: true },
      input.feedMode
    );

  const audits: Parameters<typeof writeAuditEvents>[1][number][] = auditEntries.map(
    ({ removal, quarantine, strongestClassLost }) => ({
      environment: input.environment,
      accountId: subject,
      type: 'ai.kilo.uts.credential_removal.synced',
      actor: { kind: 'workload', id: 'web' },
      outcome: 'success',
      classUid: 3001,
      activityId: 99,
      attributes: {
        operationId: removal.operationId,
        requestedBy: input.actor,
        sourceVersion: input.sourceVersion,
        method: removal.method,
        removed: removal.removed,
        recoveryRequired: quarantine,
        strongestClassLost,
        downgradeAssurance: 'not_attested',
      },
    })
  );
  if (audits.length !== 0) {
    const eventIds = await writeAuditEvents(tx, audits);
    const noticesToWrite = auditEntries.flatMap(({ removal }, index) => {
      const eventId = eventIds[index];
      return removal.removed && eventId !== undefined ? [{ removal, eventId }] : [];
    });
    if (noticesToWrite.length !== 0)
      await tx.execute(sql`
        INSERT INTO ${notices} (account_id, kind, details, audit_event_id)
        VALUES ${sql.join(
          noticesToWrite.map(
            ({ removal, eventId }) =>
              sql`(${subject}, 'sign_in_method_changed', ${JSON.stringify({ method: removal.method, change: 'removed' })}::jsonb, ${eventId})`
          ),
          sql`, `
        )}
      `);
  }

  const recoveryRequired = accountRecovery || anyQuarantine;
  if (input.deferReceipts) {
    return {
      recovery: recoveryRequired,
      feedEntries: undefined,
      receipts: removals.map(({ operationId, ref, recoveryRequired }) => ({
        operationId,
        ref,
        recoveryRequired,
      })),
    };
  }
  const feedEntries = await feedEntriesOfTransaction(tx);
  await recordCredentialRemovalOperations(tx, {
    operation,
    target: subject,
    sourceVersion: input.sourceVersion,
    feedEntries,
    recoveryRequired,
    removals,
  });
  return { recovery: recoveryRequired, feedEntries, receipts: undefined };
}

/** Records receipts deferred by `syncMirrorCredentialRemovals` with the reconciliation's feed read. */
export async function recordMirrorCredentialRemovalReceipts(
  tx: UtsDb,
  input: {
    subject: string;
    sourceVersion: number;
    feedEntries: readonly FeedEntry[];
    recovery: boolean;
    receipts: readonly MirrorCredentialRemovalReceipt[];
  }
): Promise<void> {
  await recordCredentialRemovalOperations(tx, {
    operation,
    target: input.subject,
    sourceVersion: input.sourceVersion,
    feedEntries: input.feedEntries,
    recoveryRequired: input.recovery,
    removals: input.receipts,
  });
}
