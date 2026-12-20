import { createHash, randomUUID } from 'node:crypto';
import {
  OrgRoleSchema,
  type AccountImportAnswer,
  type UtsEnvironment,
  type WebMirrorImportRequest,
} from '@kilocode/uts-contracts';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
  credentialRemovalFences,
  passkeyCredentials,
  signInMethods,
  subjectTombstones,
  webAccountMirrors,
  webInvalidationFloors,
} from '../db/schema';
import {
  FeedEntriesSchema,
  StatementFeedEntriesSchema,
  type FeedEntry,
} from '../revocation/entries';
import { feedEntriesOfTransaction, verifiedFeedEntries } from '../revocation/store';
import {
  absentAccountLacksReplacement,
  absentAccountSsoReplacementNeeded,
  tombstoneRevocationCutoff,
} from './account-import';
import { recordImportReceipts } from './account-import-receipts';
import { lockSsoDomain, lockSubject } from './authority-locks';
import type { OrgAuthority } from '../sso-authority/ports';
import {
  identityRef,
  importBytes,
  lockMailboxes,
  mailboxConflicts,
  mailboxDomain,
  passkeyRef,
  type RequiredSso,
  type SsoRequirement,
  type UnmirroredWorkos,
} from './credential-authority';
import {
  recordMirrorCredentialRemovalReceipts,
  syncMirrorCredentialRemovals,
} from './credential-removal';
import { rejectAuthorityEffect } from './held-effects';
import { applySubjectOperation, revokeForMirrorNarrowing } from './revoke-store';

export type MirrorImportRow =
  | { outcome: 'imported' | 'already_imported'; feedEntries: FeedEntry[] }
  | (Extract<AccountImportAnswer, { outcome: 'refused' }> & { feedEntries?: FeedEntry[] })
  | Extract<AccountImportAnswer, { outcome: 'retry_later' }>
  | { outcome: 'unavailable' }
  | { outcome: 'not_ready' };

// Mirror requests use the restricted account-import binding, not the app DB role.
const mirrorFeedMode = 'conservative';

type LiveSnapshot = Exclude<WebMirrorImportRequest, { status: 'deleted' }>;
const a = accounts;
const m = signInMethods;
const k = passkeyCredentials;
const t = subjectTombstones;
const w = webAccountMirrors;
const now = sql<string>`now()`;
const refuse = (error: Extract<AccountImportAnswer, { outcome: 'refused' }>['error']) =>
  ({ outcome: 'refused', error }) as const;
const ssoMismatch = refuse('sso_authority_mismatch');
const conflict = refuse('mirror_conflict');
const stale = refuse('stale');
const deleted = refuse('deleted');

/** One combined snapshot row: floor, previous mirror receipt and tombstones from one statement. */
const mirrorSnapshotRow = z.object({
  floorVersion: z.string(),
  previousVersion: z.string().nullable(),
  previousHashHex: z.string().nullable(),
  previousDeleted: z.boolean().nullable(),
  previousFeedEntries: z.unknown(),
  tombstones: z.array(
    z.object({
      operation: z.string(),
      reason: z.string().nullable(),
      sourceVersion: z.string(),
      createdAt: z.string(),
    })
  ),
});

function methodKey(provider: string, subject: string) {
  return `${provider}\0${subject}`;
}

function snapshotHash(request: WebMirrorImportRequest, previousHash?: Buffer): Buffer | undefined {
  const digest = (state: unknown[]) => createHash('sha256').update(JSON.stringify(state)).digest();
  const matches = (hash: Buffer) => previousHash === undefined || previousHash.equals(hash);
  if (request.status === 'deleted') {
    const hash = digest([request.status]);
    return matches(hash) ? hash : undefined;
  }
  // Assertion state and display names change outside the Web credential revision.
  const identities = request.verified_identities
    .map(({ continuity: _proof, ...identity }) => JSON.stringify(identity))
    .sort();
  const passkeys = request.passkeys
    .map(({ sign_count: _counter, backed_up: _backup, name: _name, ...key }) => JSON.stringify(key))
    .sort();
  const hashOf = (sso: LiveSnapshot['sso_authority']) =>
    digest([
      request.status,
      request.primary_email,
      passkeys.length === 0 ? null : request.rp_id,
      sso,
      identities,
      passkeys,
    ]);
  if (request.sso_authority === null) {
    const hash = hashOf(null);
    return matches(hash) ? hash : undefined;
  }
  const { app_organization_id, workos_organization_id, workos_connection_id, role } =
    request.sso_authority;
  // Preserve the historical wire key order and keep a matching receipt byte-for-byte, so a replay
  // cannot rewrite a legacy receipt into one a legacy reader rejects after rollback.
  const ids = { app_organization_id, workos_organization_id, workos_connection_id };
  if (role !== undefined) {
    const legacy = hashOf({ ...ids, role });
    if (matches(legacy)) return legacy;
  }
  const roleFree = hashOf(ids);
  if (matches(roleFree)) return roleFree;
  // A role change does not advance the credential revision. Only the role can differ from the
  // historical receipt, regardless of which wire format the retry uses.
  if (
    previousHash !== undefined &&
    OrgRoleSchema.options.some(
      candidate => candidate !== role && previousHash.equals(hashOf({ ...ids, role: candidate }))
    )
  )
    return previousHash;
  return undefined;
}

/**
 * The live answers a mirror statement needs, read before its transaction: the domain's SSO policy,
 * where the snapshot names a connection that connection's live authority, and every WorkOS
 * connection the account's methods or the snapshot name, so a settlement never asks Web.
 */
export type MirrorAuthority = {
  required: RequiredSso;
  connection: OrgAuthority | null;
  unmirrored: UnmirroredWorkos;
};

/**
 * Carries the WebAuthn counters of retained passkeys forward without ever lowering one: the
 * replay path and the new-snapshot path share this update, and only this update.
 */
async function advancePasskeyCounters(
  tx: UtsDb,
  subject: string,
  rpId: string,
  rows: readonly { id: string; name: string; signCount: string }[]
): Promise<void> {
  if (rows.length === 0) return;
  await tx.execute(sql`
    UPDATE ${k} AS passkey
    SET name = incoming.name,
      sign_count = greatest(passkey.sign_count, incoming.sign_count)
    FROM unnest(${sql.param(rows.map(row => row.id))}::uuid[],
      ${sql.param(rows.map(row => row.name))}::text[],
      ${sql.param(rows.map(row => row.signCount))}::bigint[])
      AS incoming (id, name, sign_count)
    WHERE passkey.id = incoming.id
      AND passkey.account_id = ${subject}
      AND passkey.rp_id = ${rpId}
  `);
}

async function lockMirrorAuthority(tx: UtsDb, subject: string, request: LiveSnapshot) {
  const domain = mailboxDomain(request.primary_email);
  await lockSsoDomain(tx, domain, 'shared');
  const h = authorityHolds;
  const [held] = await tx
    .select({ id: h.intentId })
    .from(h)
    .where(and(eq(h.subject, subject), eq(h.state, 'prepared')))
    .limit(1);
  if (held) rejectAuthorityEffect('40001');
  await lockMailboxes(tx, request.primary_email);
}

export async function reconcileWebAccount(
  tx: UtsDb,
  request: WebMirrorImportRequest,
  environment: UtsEnvironment,
  rpId: string,
  authority: MirrorAuthority
): Promise<MirrorImportRow> {
  const { app_user_id: subject, source_version: sourceVersion } = request;
  const version = String(sourceVersion);
  await lockSubject(tx, subject);
  // One statement reads the invalidation floor, the previous mirror receipt and every
  // tombstone on the same snapshot, after the subject lock and before any other lock.
  // Versions stay text (bigint ::text), the snapshot hash stays exact bytes (hex encoded
  // here, decoded below), and tombstone order is source_version DESC, id DESC as before.
  const {
    rows: [snapshotRow],
  } = await tx.execute(sql`
    WITH prev AS (
      SELECT source_version, snapshot_hash, deleted, feed_entries
      FROM ${w}
      WHERE subject = ${subject}
    ),
    tombs AS (
      SELECT COALESCE(
        jsonb_agg(
          jsonb_build_object(
            'operation', ordered.operation,
            'reason', ordered.reason,
            'sourceVersion', ordered.source_version_text,
            'createdAt', ordered.created_at_text
          )
          ORDER BY ordered.source_version DESC, ordered.id DESC
        ),
        '[]'::jsonb
      ) AS rows
      FROM (
        SELECT operation::text AS operation, reason, source_version, id,
          source_version::text AS source_version_text, created_at::text AS created_at_text
        FROM ${t}
        WHERE subject = ${subject}
      ) AS ordered
    )
    SELECT
      COALESCE(
        (SELECT source_version::text FROM ${webInvalidationFloors} WHERE subject = ${subject}),
        '0'
      ) AS "floorVersion",
      prev.source_version::text AS "previousVersion",
      encode(prev.snapshot_hash, 'hex') AS "previousHashHex",
      prev.deleted AS "previousDeleted",
      prev.feed_entries AS "previousFeedEntries",
      tombs.rows AS tombstones
    FROM (SELECT 1 AS one) AS present
    LEFT JOIN prev ON true
    CROSS JOIN tombs
  `);
  const snapshot = mirrorSnapshotRow.parse(snapshotRow);
  if (BigInt(snapshot.floorVersion) > BigInt(version)) return stale;
  const previous =
    snapshot.previousVersion === null
      ? undefined
      : {
          sourceVersion: snapshot.previousVersion,
          snapshotHash: Buffer.from(snapshot.previousHashHex ?? '', 'hex'),
          deleted: snapshot.previousDeleted ?? false,
          feedEntries: snapshot.previousFeedEntries,
        };
  if (previous && BigInt(previous.sourceVersion) > BigInt(version)) return stale;
  const replay = previous?.sourceVersion === version ? previous : undefined;
  const hash = snapshotHash(request, replay?.snapshotHash);
  if (hash === undefined) return conflict;
  if (previous?.deleted && request.status !== 'deleted') return deleted;

  const tombstones = snapshot.tombstones;
  const absentPermanently = tombstones.some(row => row.reason === 'account_deleted');
  if (absentPermanently && request.status !== 'deleted') return deleted;
  if (tombstones[0] && BigInt(tombstones[0].sourceVersion) > BigInt(version)) return stale;
  // A replay republishes only entries re-read from live revocation rows, never receipt JSON.
  // Stored candidates are untrusted JSON: parse either stored shape, and a malformed receipt
  // republishes nothing (the feed backfill reads the live rows itself). Computed only after
  // the deleted/stale returns above, so those answers never depend on stored candidates.
  const replayCandidates = replay
    ? (StatementFeedEntriesSchema.safeParse(replay.feedEntries).data ??
      FeedEntriesSchema.safeParse(replay.feedEntries).data ??
      [])
    : [];
  const replayFeedEntries = replay ? await verifiedFeedEntries(tx, replayCandidates) : [];
  if (request.status !== 'deleted') await lockMirrorAuthority(tx, subject, request);
  const [account] = await tx
    .select({
      status: a.status,
      primaryEmail: a.primaryEmail,
      statusVersion: a.statusVersion,
      emailVersion: a.emailVersion,
      credentialImportVersion: a.credentialImportVersion,
      blockedAt: a.blockedAt,
      credentialRecoveryRequired: a.credentialRecoveryRequired,
      importedAt: a.importedAt,
    })
    .from(a)
    .where(eq(a.id, subject))
    .for('update');
  if (
    account &&
    (BigInt(account.statusVersion) > BigInt(version) ||
      BigInt(account.emailVersion) > BigInt(version) ||
      BigInt(account.credentialImportVersion ?? 0) > BigInt(version))
  )
    return stale;

  const operation = {
    environment,
    workload: 'web',
    operationId: randomUUID(),
    subject,
    actor: 'system:web',
    sourceVersion,
    mirrorReconciliation: true,
  };
  // `mark` writes every column of web_account_mirrors (subject, sourceVersion,
  // snapshotHash, deleted, feedEntries) from these closures, and nothing else in this
  // transaction writes that table. Once the early mark([]) below has run, a final
  // mark([]) in the same transaction would upsert the identical row, so it is skipped
  // only when the reconciled feed entries are still empty. The deleted path never runs
  // the early mark, so its save() always marks.
  let mirrorMarkedEmpty = false;
  const mark = async (feedEntries: FeedEntry[]) => {
    const values = {
      sourceVersion: version,
      snapshotHash: hash,
      deleted: request.status === 'deleted',
      feedEntries,
    };
    await tx
      .insert(w)
      .values({ subject, ...values })
      .onConflictDoUpdate({ target: w.subject, set: values });
  };
  let removalFeedEntries: FeedEntry[] | undefined;
  const save = async (): Promise<MirrorImportRow> => {
    const feedEntries = removalFeedEntries ?? (await feedEntriesOfTransaction(tx));
    if (!(mirrorMarkedEmpty && feedEntries.length === 0)) await mark(feedEntries);
    return { outcome: 'imported', feedEntries };
  };
  if (request.status === 'deleted') {
    if (replay && !account) return { outcome: 'already_imported', feedEntries: replayFeedEntries };
    const result = await applySubjectOperation(
      tx,
      { ...operation, operation: 'revoke', reason: 'account_deleted' },
      mirrorFeedMode
    );
    if (result.outcome === 'retry_later') return { outcome: 'unavailable' };
    if (result.outcome === 'refused') return conflict;
    return save();
  }
  if (account?.credentialRecoveryRequired)
    return {
      ...refuse('credential_recovery_required'),
      ...(replay ? { feedEntries: replayFeedEntries } : {}),
    };
  if (account && account.importedAt === null) return conflict;
  if (request.passkeys.length !== 0 && request.rp_id !== rpId) return conflict;

  const {
    primary_email: email,
    sso_authority: sso,
    verified_identities: identities,
    passkeys,
  } = request;
  const domain = mailboxDomain(email);
  // Read strictly after lockMirrorAuthority acquired the mailbox lock above. Refusal precedence:
  // other-subject pending, then any pending, then holder.
  const mailbox = await mailboxConflicts(tx, subject, email);
  if (mailbox.otherPending) return refuse('email_taken');
  if (mailbox.anyPending) return refuse('credential_recovery_required');
  if (mailbox.holder) return refuse('email_taken');

  const required = authority.required.kind === 'required' ? authority.required.orgId : undefined;
  const ssoRequired = required !== undefined;
  const requirement: SsoRequirement =
    authority.required.kind === 'required' ? authority.required : { kind: 'not_required' };
  const orgId = sso?.app_organization_id.toLowerCase();
  const workos = identities.filter(identity => identity.provider === 'workos');
  if (
    (required !== undefined && required !== orgId) ||
    (sso === null) !== (workos.length === 0) ||
    workos.some(identity => identity.workos_connection_id !== sso?.workos_connection_id)
  )
    return ssoMismatch;
  if (sso !== null) {
    const connection = authority.connection;
    if (connection === null) return { outcome: 'retry_later', error: 'sso_connection_unknown' };
    if (connection.kind === 'unavailable')
      return { outcome: 'retry_later', error: 'sso_connection_unknown' };
    if (
      connection.kind !== 'ok' ||
      connection.appOrganizationId !== orgId ||
      connection.workosOrganizationId !== sso.workos_organization_id ||
      !connection.workosConnectionIds.includes(sso.workos_connection_id) ||
      !connection.verifiedDomains.includes(domain)
    )
      return ssoMismatch;
  }
  if (
    identities.some(
      identity =>
        identity.provider === 'email' &&
        (identity.provider_subject !== email || identity.verified_email !== email)
    ) ||
    (request.status === 'active' &&
      sso === null &&
      !identities.some(identity => identity.verified_email === email))
  )
    return refuse('unverified_primary_email');

  const wantedMethods = new Map(
    identities.map(identity => [
      methodKey(identity.provider, identity.provider_subject),
      {
        accountId: subject,
        provider: identity.provider,
        providerSubject: identity.provider_subject,
        verifiedEmail: identity.verified_email,
        workosConnectionId: identity.provider === 'workos' ? identity.workos_connection_id : null,
        legacyCredentialRef: identityRef(
          identity.provider,
          identity.legacy_provider_subject ?? identity.provider_subject
        ),
        addedAt: sql`least(${identity.linked_at}::timestamptz, now())`,
      },
    ])
  );
  const wantedKeys = new Map(
    passkeys.map(key => {
      const credentialId = importBytes(key.credential_id);
      return [
        credentialId.toString('hex'),
        {
          accountId: subject,
          credentialId,
          publicKey: importBytes(key.public_key),
          signCount: String(key.sign_count),
          aaguid: key.aaguid,
          transports: key.transports,
          backupEligible: key.backup_eligible,
          backedUp: key.backed_up,
          rpId,
          name: key.name,
          addedAt: sql`least(${key.created_at}::timestamptz, now())`,
          userHandle: importBytes(key.user_handle),
          importedAt: now,
        },
      ];
    })
  );
  if (wantedKeys.size !== passkeys.length) return conflict;
  const refs = [...wantedMethods.values()].map(row => row.legacyCredentialRef);
  for (const row of wantedKeys.values()) refs.push(passkeyRef(row.credentialId));
  const f = credentialRemovalFences;
  const fences = await tx
    .select({
      version: f.sourceVersion,
      ref: f.targetRef,
      effectiveRef: f.effectiveRef,
      legacyClass: f.legacyClass,
    })
    .from(f)
    .where(eq(f.subject, subject));
  if (
    fences.some(
      fence =>
        BigInt(fence.version) > BigInt(version) ||
        // A removal recorded under a legacy alias fences the canonical row it actually deleted
        // too: a same-version snapshot presenting the canonical subject without the alias must
        // not re-insert the removed method.
        (fence.version === version &&
          refs.some(
            ref =>
              ref.equals(fence.ref) ||
              (fence.effectiveRef !== null && ref.equals(fence.effectiveRef))
          ))
    )
  )
    return stale;
  if (!account) {
    // An absent account has no state to compare a fence with, so the snapshot must still carry the
    // strength a removed credential proved: the same absent-account check as the import statement.
    if (absentAccountLacksReplacement(fences.length, identities.length, passkeys.length))
      return refuse('credential_recovery_required');
    if (absentAccountSsoReplacementNeeded(fences, ssoRequired)) {
      // Earlier SSO validation already guaranteed every WorkOS identity matches
      // `sso.workos_connection_id` and `authority.connection.kind === 'ok'`.
      const qualified = identities.filter(identity => {
        if (identity.provider !== 'workos' || sso === null || authority.connection?.kind !== 'ok') {
          return false;
        }
        return authority.connection.verifiedDomains.includes(
          mailboxDomain(identity.verified_email ?? email)
        );
      });
      if (qualified.length === 0) return refuse('credential_recovery_required');
    }
  }

  const methods = await tx
    .select({
      id: m.id,
      accountId: m.accountId,
      provider: m.provider,
      providerSubject: m.providerSubject,
      legacyCredentialRef: m.legacyCredentialRef,
      verifiedEmail: m.verifiedEmail,
      workosConnectionId: m.workosConnectionId,
    })
    .from(m)
    .where(
      or(
        eq(m.accountId, subject),
        ...identities.map(identity =>
          and(eq(m.provider, identity.provider), eq(m.providerSubject, identity.provider_subject))
        )
      )
    );
  const keys = await tx
    .select({
      id: k.id,
      accountId: k.accountId,
      credentialId: k.credentialId,
      publicKey: k.publicKey,
      userHandle: k.userHandle,
      rpId: k.rpId,
      importedAt: k.importedAt,
    })
    .from(k)
    .where(
      or(
        eq(k.accountId, subject),
        wantedKeys.size === 0
          ? undefined
          : inArray(
              k.credentialId,
              [...wantedKeys.values()].map(row => row.credentialId)
            )
      )
    );
  if (methods.some(row => row.accountId !== subject)) return refuse('identity_taken');
  if (keys.some(row => row.accountId !== subject)) return refuse('passkey_taken');
  const removeMethods: typeof methods = [];
  const removeKeys: typeof keys = [];
  let mirroredMethods = 0;
  let mirroredKeys = 0;
  const adoptions: Array<{
    id: string;
    provider: typeof m.$inferSelect.provider;
    providerSubject: string;
    ref: Buffer;
    email: string | null;
    narrowed: boolean;
  }> = [];
  const adoptMethods = async () => {
    if (adoptions.length !== 0) {
      await tx.execute(sql`
        UPDATE ${m} AS method
        SET legacy_credential_ref = decode(incoming.legacy_credential_ref, 'hex'),
          verified_email = incoming.verified_email
        FROM unnest(
          ${sql.param(adoptions.map(row => row.id))}::uuid[],
          ${sql.param(adoptions.map(row => row.ref.toString('hex')))}::text[],
          ${sql.param(adoptions.map(row => row.email))}::text[]
        ) AS incoming (id, legacy_credential_ref, verified_email)
        WHERE method.id = incoming.id
          AND method.account_id = ${subject}
      `);
    }
    await recordImportReceipts(tx, subject, adoptions);
  };
  for (const row of methods) {
    const key = methodKey(row.provider, row.providerSubject);
    const desired = wantedMethods.get(key);
    if (row.legacyCredentialRef === null) {
      if (desired) {
        if (row.workosConnectionId !== desired.workosConnectionId) return conflict;
        const narrowed = row.verifiedEmail !== null && row.verifiedEmail !== desired.verifiedEmail;
        if (replay && narrowed) return conflict;
        adoptions.push({
          id: row.id,
          provider: row.provider,
          providerSubject: row.providerSubject,
          ref: desired.legacyCredentialRef,
          email: desired.verifiedEmail,
          narrowed,
        });
      }
      wantedMethods.delete(key);
      continue;
    }
    mirroredMethods++;
    if (desired && !row.legacyCredentialRef.equals(desired.legacyCredentialRef)) return conflict;
    if (
      replay &&
      (!desired ||
        row.verifiedEmail !== desired.verifiedEmail ||
        row.workosConnectionId !== desired.workosConnectionId)
    )
      return conflict;
    if (!desired) removeMethods.push(row);
  }
  for (const row of keys) {
    const key = row.credentialId.toString('hex');
    const desired = wantedKeys.get(key);
    if (
      desired &&
      (row.rpId !== rpId ||
        !row.publicKey.equals(desired.publicKey) ||
        !row.userHandle.equals(desired.userHandle))
    )
      return conflict;
    if (row.importedAt === null) {
      wantedKeys.delete(key);
      continue;
    }
    mirroredKeys++;
    if (row.rpId !== rpId) return conflict;
    if (!desired) removeKeys.push(row);
  }
  if (replay) {
    if (
      !account ||
      account.status !== request.status ||
      account.primaryEmail !== email ||
      mirroredMethods !== wantedMethods.size ||
      mirroredKeys !== wantedKeys.size ||
      removeMethods.length !== 0 ||
      removeKeys.length !== 0
    )
      return conflict;
    await adoptMethods();
    // A same-revision replay still carries WebAuthn counters the Web side advanced: apply the
    // same monotonic update as the normal path, or clone detection loses the advance.
    const replayKeys = keys.flatMap(row => {
      const desired = wantedKeys.get(row.credentialId.toString('hex'));
      return desired === undefined
        ? []
        : [{ id: row.id, name: desired.name, signCount: desired.signCount }];
    });
    await advancePasskeyCounters(tx, subject, rpId, replayKeys);
    const feedEntries =
      account.status === 'active'
        ? replayFeedEntries.filter(entry => entry.kind !== 'blocked_account')
        : replayFeedEntries;
    return { outcome: 'already_imported', feedEntries };
  }

  const lastStatus = tombstones.find(
    row => row.operation === 'unblock' || row.reason === 'access_block'
  );
  if (
    (account?.statusVersion === version && account.status !== request.status) ||
    (lastStatus?.sourceVersion === version &&
      (lastStatus.operation === 'unblock' ? 'active' : 'blocked') !== request.status) ||
    (account?.emailVersion === version && account.primaryEmail !== email)
  )
    return conflict;
  // Only the mailbox subject operation can revoke credentials derived from the old mailbox.
  if (account && account.primaryEmail !== email) return { outcome: 'unavailable' };
  // A block applies at once. An unblock is deferred until after the credential removals
  // below: when a removal lands the account in credential recovery, no unblocked_account
  // row is ever written beside the recovery block in the same transaction (both would
  // stamp in the same millisecond and the feed could merge them either way), and the
  // final status the snapshot asked for never briefly holds.
  const unblockDeferred =
    account && account.status !== request.status && request.status !== 'blocked'
      ? ({ ...operation, operation: 'unblock', reason: 'access_unblock' } as const)
      : null;
  // An unblock inside the 60-second wait after the block would only retry later; answer
  // that before any write, exactly as the early status change did, so no mirror receipt
  // or credential write from this snapshot is committed ahead of the unblock.
  if (
    unblockDeferred !== null &&
    account?.blockedAt != null &&
    Date.parse(account.blockedAt) > Date.now() - 60_000
  )
    return { outcome: 'unavailable' };
  if (account && account.status !== request.status && request.status === 'blocked') {
    const result = await applySubjectOperation(
      tx,
      { ...operation, operation: 'revoke', reason: 'access_block' },
      mirrorFeedMode
    );
    if (result.outcome === 'retry_later') return { outcome: 'unavailable' };
    if (result.outcome === 'refused') return conflict;
  }
  if (!account) {
    const cutoff = tombstoneRevocationCutoff(tombstones);
    await tx.execute(sql`
      INSERT INTO ${a} (id, primary_email, status, blocked_at, status_version,
        email_version, credential_import_version, imported_at, revoked_before)
      VALUES (${subject}, ${email}, ${request.status}, ${request.status === 'blocked' ? now : null},
        ${version}, ${version}, ${version}, now(), ${cutoff ?? null})
    `);
    if (tombstones.length !== 0) await tx.delete(t).where(eq(t.subject, subject));
  } else {
    const methodNarrowed =
      adoptions.some(row => row.narrowed) ||
      methods.some(row => {
        const desired = wantedMethods.get(methodKey(row.provider, row.providerSubject));
        return (
          desired &&
          (row.workosConnectionId !== desired.workosConnectionId ||
            (row.verifiedEmail !== null && row.verifiedEmail !== desired.verifiedEmail))
        );
      });
    if (methodNarrowed && account.status === 'active' && request.status === 'active') {
      await revokeForMirrorNarrowing(tx, { ...operation, operationId: randomUUID() });
    }
  }
  await mark([]);
  mirrorMarkedEmpty = true;
  await adoptMethods();
  const updatedMethods: { provider: typeof m.$inferSelect.provider; providerSubject: string }[] =
    [];
  const refreshedMethods: {
    id: string;
    verifiedEmail: string | null;
    workosConnectionId: string | null;
  }[] = [];
  for (const row of methods) {
    const key = methodKey(row.provider, row.providerSubject);
    const desired = wantedMethods.get(key);
    if (!desired) continue;
    if (
      row.workosConnectionId !== desired.workosConnectionId ||
      row.verifiedEmail !== desired.verifiedEmail
    ) {
      refreshedMethods.push({
        id: row.id,
        verifiedEmail: desired.verifiedEmail,
        workosConnectionId: desired.workosConnectionId,
      });
      updatedMethods.push(desired);
    }
    wantedMethods.delete(key);
  }
  if (refreshedMethods.length !== 0) {
    await tx.execute(sql`
      UPDATE ${m} AS method
      SET verified_email = incoming.verified_email,
        workos_connection_id = incoming.workos_connection_id
      FROM unnest(
        ${sql.param(refreshedMethods.map(row => row.id))}::uuid[],
        ${sql.param(refreshedMethods.map(row => row.verifiedEmail))}::text[],
        ${sql.param(refreshedMethods.map(row => row.workosConnectionId))}::text[]
      ) AS incoming (id, verified_email, workos_connection_id)
      WHERE method.id = incoming.id
        AND method.account_id = ${subject}
    `);
  }
  const retainedKeys: { id: string; name: string; signCount: string }[] = [];
  for (const row of keys) {
    const key = row.credentialId.toString('hex');
    const desired = wantedKeys.get(key);
    if (!desired) continue;
    retainedKeys.push({ id: row.id, name: desired.name, signCount: desired.signCount });
    wantedKeys.delete(key);
  }
  // One statement carries every retained passkey: the row, its subject and its RP stay the
  // guards, and the live counter never moves backwards.
  await advancePasskeyCounters(tx, subject, rpId, retainedKeys);
  if (wantedMethods.size !== 0)
    await tx.execute(sql`
    INSERT INTO ${m} (account_id, provider, provider_subject, verified_email, workos_connection_id,
      legacy_credential_ref, added_at)
    VALUES ${sql.join(
      [...wantedMethods.values()].map(
        row => sql`(${subject}, ${row.provider},
      ${row.providerSubject}, ${row.verifiedEmail}, ${row.workosConnectionId},
      ${row.legacyCredentialRef}, ${row.addedAt})`
      ),
      sql`, `
    )}
  `);
  await recordImportReceipts(tx, subject, [...updatedMethods, ...wantedMethods.values()]);
  if (wantedKeys.size !== 0)
    await tx.execute(sql`
    INSERT INTO ${k} (account_id, credential_id, public_key, sign_count, aaguid, transports,
      backup_eligible, backed_up, rp_id, name, added_at, user_handle, imported_at)
    VALUES ${sql.join(
      [...wantedKeys.values()].map(
        row => sql`(${subject}, ${row.credentialId},
      ${row.publicKey}, ${row.signCount}, ${row.aaguid}, ${sql.param(row.transports)},
      ${row.backupEligible}, ${row.backedUp}, ${rpId}, ${row.name}, ${row.addedAt},
      ${row.userHandle}, now())`
      ),
      sql`, `
    )}
  `);
  if (account) {
    await tx
      .update(a)
      .set({ credentialImportVersion: version, updatedAt: now })
      .where(eq(a.id, subject));
  }
  const removalResult = await syncMirrorCredentialRemovals(tx, {
    environment,
    actor: operation.actor,
    subject,
    sourceVersion,
    // A missing account was inserted above as an imported row with the snapshot's version,
    // so the batch sees the same account state the sequential removals read inside the transaction.
    account: account
      ? {
          email: account.primaryEmail,
          imported: account.importedAt !== null,
          recovery: account.credentialRecoveryRequired,
        }
      : { email, imported: true, recovery: false },
    requirement,
    unmirrored: authority.unmirrored,
    feedMode: mirrorFeedMode,
    methods: removeMethods.flatMap(row =>
      row.legacyCredentialRef === null
        ? []
        : [
            {
              provider: row.provider,
              providerSubject: row.providerSubject,
              legacyCredentialRef: row.legacyCredentialRef,
            },
          ]
    ),
    passkeys: removeKeys.map(row => ({ credentialId: row.credentialId })),
    deferReceipts: unblockDeferred !== null,
  });
  const recovery = removalResult.recovery;
  removalFeedEntries = removalResult.feedEntries;
  if (unblockDeferred !== null) {
    if (!recovery) {
      const result = await applySubjectOperation(tx, unblockDeferred, mirrorFeedMode);
      // Past the early wait check this can only race the boundary: roll the whole snapshot
      // back (a committed receipt would poison the replay) and let the caller retry it.
      if (result.outcome === 'retry_later') rejectAuthorityEffect('40001');
      else if (result.outcome === 'refused') return conflict;
      else removalFeedEntries = result.feedEntries;
    } else {
      removalFeedEntries = await feedEntriesOfTransaction(tx);
    }
    if (removalResult.receipts !== undefined && removalResult.receipts.length !== 0)
      await recordMirrorCredentialRemovalReceipts(tx, {
        subject,
        sourceVersion,
        feedEntries: removalFeedEntries,
        recovery,
        receipts: removalResult.receipts,
      });
  }
  await writeAuditEvent(tx, {
    environment,
    accountId: subject,
    type: 'ai.kilo.uts.account.imported',
    actor: { kind: 'workload', id: 'web' },
    classUid: 3001,
    activityId: 1,
    outcome: 'success',
    attributes: {
      status: recovery ? 'blocked' : request.status,
      identities: identities.length,
      passkeys: passkeys.length,
      sourceVersion,
      ...(recovery ? { recoveryRequired: true } : {}),
    },
  });
  if (recovery) {
    const feedEntries = removalFeedEntries ?? (await feedEntriesOfTransaction(tx));
    if (!(mirrorMarkedEmpty && feedEntries.length === 0)) await mark(feedEntries);
    return { ...refuse('credential_recovery_required'), feedEntries };
  }
  return save();
}
