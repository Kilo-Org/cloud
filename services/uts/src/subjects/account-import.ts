import { and, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
  credentialRemovalFences,
  passkeyCredentials,
  pendingMailboxMoves,
  REVOKING_TOMBSTONE_OPERATIONS,
  signInMethods,
  subjectTombstones,
} from '../db/schema';
import { lockSsoDomain, lockSubject } from './authority-locks';
import type { RequiredSso } from './credential-authority';
import {
  identityRef,
  importBytes,
  lockMailboxes,
  mailboxDomain,
  mailboxEmailMethodPredicate,
  mailboxHolderPredicate,
  passkeyRef,
  pendingMailboxMovePredicate,
  workosAnswerOf,
  workosConnectionQualifies,
} from './credential-authority';
import type { OrgAuthority } from '../sso-authority/ports';
import { recordImportReceipts } from './account-import-receipts';
import { rejectAuthorityEffect } from './held-effects';
import { freshReadiness } from './readiness-store';
import type { ImportInput, ImportRow } from './store';

const READINESS_EXPIRED = Symbol('authority readiness expired');
const revokingTombstoneOperations = new Set<string>(REVOKING_TOMBSTONE_OPERATIONS);
const stale = { outcome: 'refused', error: 'stale' } as const;
const ssoMismatch = { outcome: 'refused', error: 'sso_authority_mismatch' } as const;
const unverified = { outcome: 'refused', error: 'unverified_primary_email' } as const;
const emailTaken = { outcome: 'refused', error: 'email_taken' } as const;
const recovery = { outcome: 'refused', error: 'credential_recovery_required' } as const;
const notReady = { outcome: 'not_ready' } as const;
const a = accounts;
const t = subjectTombstones;
const m = signInMethods;
const k = passkeyCredentials;
const p = pendingMailboxMoves;
const f = credentialRemovalFences;

const TombstoneRow = z.object({
  operation: z.string(),
  reason: z.string().nullable(),
  version: z.string(),
  createdAt: z.string(),
});
const PrelockStateRow = z.object({
  existing: z.boolean(),
  email: z.string().nullable(),
  tombstones: z.array(TombstoneRow),
});
const PendingMoveRow = z.object({
  subject: z.string(),
  email: z.string(),
  version: z.string(),
});
const KnownMethodRow = z.object({
  subject: z.string(),
  provider: z.string(),
  key: z.string(),
  ref: z.string().nullable(),
});
const StoredPasskeyRow = z.object({
  accountId: z.string(),
  credentialId: z.string(),
});
const FenceRow = z.object({
  version: z.string(),
  legacyClass: z.string().nullable(),
  ref: z.string(),
  effectiveRef: z.string().nullable(),
});
const PostLockStateRow = z.object({
  pending: z.array(PendingMoveRow),
  known: z.array(KnownMethodRow),
  passkeys: z.array(StoredPasskeyRow),
  fences: z.array(FenceRow).default([]),
  holder: z.boolean().default(false),
  otherMethod: z.boolean().default(false),
});

function prelockStateQuery(subject: string) {
  return sql`
    WITH subject_account AS (
      SELECT ${a.id} AS id, ${a.primaryEmail} AS email
      FROM ${a}
      WHERE ${a.id} = ${subject}
    )
    SELECT
      EXISTS (SELECT 1 FROM subject_account) AS "existing",
      (SELECT email FROM subject_account) AS "email",
      COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'operation', ${t.operation},
          'reason', ${t.reason},
          'version', ${t.sourceVersion}::text,
          'createdAt', ${t.createdAt}::text
        ) ORDER BY ${t.sourceVersion} DESC, ${t.id} DESC)
        FROM ${t}
        WHERE ${t.subject} = ${subject} AND NOT EXISTS (SELECT 1 FROM subject_account)
      ), '[]'::jsonb) AS "tombstones"
  `;
}

function postLockStateQuery(
  subject: string,
  email: string,
  existing: boolean,
  identities: ImportInput['request']['verified_identities'],
  keyIds: readonly Buffer[]
) {
  const identityMatch =
    identities.length === 0
      ? sql`false`
      : sql`${sql.join(
          identities.map(
            identity =>
              sql`(${m.provider} = ${identity.provider} AND ${m.providerSubject} = ${identity.provider_subject})`
          ),
          sql` OR `
        )}`;
  const fields = [
    sql`COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'subject', ${p.subject},
        'email', ${p.primaryEmail},
        'version', ${p.sourceVersion}::text
      ))
      FROM ${p}
      WHERE ${pendingMailboxMovePredicate(subject, email)}
    ), '[]'::jsonb) AS "pending"`,
    sql`COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'subject', ${m.accountId},
        'provider', ${m.provider},
        'key', ${m.providerSubject},
        'ref', CASE WHEN ${m.legacyCredentialRef} IS NULL THEN NULL ELSE encode(${m.legacyCredentialRef}, 'hex') END
      ))
      FROM ${m}
      WHERE ${identityMatch}
    ), '[]'::jsonb) AS "known"`,
    sql`COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'accountId', ${k.accountId},
        'credentialId', encode(${k.credentialId}, 'hex')
      ))
      FROM ${k}
      WHERE ${keyIds.length === 0 ? sql`false` : sql`${k.credentialId} = ANY(${sql.param(keyIds)}::bytea[])`}
    ), '[]'::jsonb) AS "passkeys"`,
  ];
  if (!existing) {
    fields.push(
      sql`COALESCE((
        SELECT jsonb_agg(jsonb_build_object(
          'version', ${f.sourceVersion}::text,
          'legacyClass', ${f.legacyClass},
          'ref', encode(${f.targetRef}, 'hex'),
          'effectiveRef', CASE WHEN ${f.effectiveRef} IS NULL THEN NULL ELSE encode(${f.effectiveRef}, 'hex') END
        ))
        FROM ${f}
        WHERE ${f.subject} = ${subject}
      ), '[]'::jsonb) AS "fences"`,
      sql`EXISTS (
        SELECT 1 FROM ${a} WHERE ${mailboxHolderPredicate(email)}
      ) AS "holder"`,
      sql`EXISTS (
        SELECT 1 FROM ${m} WHERE ${mailboxEmailMethodPredicate(email)}
      ) AS "otherMethod"`
    );
  }
  return sql`SELECT ${sql.join(fields, sql`, `)}`;
}

/** The live answers an import needs, read before its transaction: the policy and the tie's organization. */
export type ImportAuthority = { required: RequiredSso; authority: OrgAuthority | null };

function hasSsoIdentity(request: ImportInput['request']) {
  const sso = request.sso_authority;
  return (
    sso !== null &&
    request.verified_identities.some(
      identity =>
        identity.provider === 'workos' && identity.workos_connection_id === sso.workos_connection_id
    )
  );
}

/**
 * The missing-account replacement decision after a credential removal: with removal fences on
 * record, a snapshot carrying no methods and no passkeys leaves the account without any
 * sign-in method. A removed passkey alone does not demand a passkey replacement. Method
 * normalization, locks, version checks, and writes stay with each caller.
 */
export function absentAccountLacksReplacement(
  fenceCount: number,
  identityCount: number,
  passkeyCount: number
): boolean {
  return passkeyCount === 0 && fenceCount !== 0 && identityCount === 0;
}

/**
 * Whether an SSO removal fence on an absent account still needs a qualified SSO replacement:
 * only when the account's domain requires SSO, the same rule a removal on an imported account
 * applies. The caller's own qualification check decides the rest.
 */
export function absentAccountSsoReplacementNeeded(
  fences: readonly { legacyClass: string | null }[],
  ssoRequired: boolean
): boolean {
  return ssoRequired && fences.some(fence => fence.legacyClass === 'sso');
}

/**
 * The revocation cutoff an account imported after its tombstones must keep: the time of the latest
 * revoke, credential reset or WorkOS relink that found no account, whatever version each carried.
 */
export function tombstoneRevocationCutoff(
  tombstones: readonly { operation: string; createdAt: string }[]
): string | null {
  return tombstones.reduce<string | null>(
    (latest, row) =>
      revokingTombstoneOperations.has(row.operation) && (latest === null || row.createdAt > latest)
        ? row.createdAt
        : latest,
    null
  );
}

async function lockImportAuthority(tx: UtsDb, domain: string, subject: string) {
  await lockSsoDomain(tx, domain, 'shared');
  const h = authorityHolds;
  const [held] = await tx
    .select({ id: h.intentId })
    .from(h)
    .where(and(eq(h.subject, subject), eq(h.state, 'prepared')))
    .limit(1);
  if (held) rejectAuthorityEffect('40001');
}

async function coreImport(
  tx: UtsDb,
  input: ImportInput,
  bulk: boolean,
  authority: ImportAuthority
): Promise<ImportRow> {
  const { request, rpId, environment, workload, enforceSsoPolicy } = input;
  const {
    app_user_id: subject,
    primary_email: email,
    source_version: version,
    sso_authority: sso,
    verified_identities: identities,
    passkeys,
  } = request;
  const live = authority.authority;
  const domain = mailboxDomain(email);
  const matchingSso = hasSsoIdentity(request);
  if (bulk) {
    if (sso !== null && !matchingSso) return ssoMismatch;
    if (!identities.some(identity => identity.verified_email === email)) {
      if (sso === null) return unverified;
      if (live === null || live.kind === 'unavailable')
        return { outcome: 'retry_later', error: 'sso_connection_unknown' };
      if (
        live.kind !== 'ok' ||
        !live.workosConnectionIds.includes(sso.workos_connection_id) ||
        live.workosOrganizationId !== sso.workos_organization_id ||
        !live.verifiedDomains.includes(domain)
      )
        return ssoMismatch;
    }
  }
  const {
    rows: [prelockRow],
  } = await tx.execute(prelockStateQuery(subject));
  const prelock = PrelockStateRow.parse(prelockRow);
  const existing =
    prelock.existing && prelock.email !== null
      ? { id: subject, primaryEmail: prelock.email }
      : undefined;
  const tombstones = prelock.tombstones;
  const deleted = tombstones.some(row => row.reason === 'account_deleted');
  const required = authority.required.kind === 'required' ? authority.required.orgId : undefined;
  if (!existing && !deleted && (bulk || enforceSsoPolicy)) {
    if (
      required !== undefined &&
      (!matchingSso || sso?.app_organization_id.toLowerCase() !== required)
    )
      return ssoMismatch;
  }
  await lockImportAuthority(tx, domain, subject);
  await lockMailboxes(tx, email);
  if (deleted) return { outcome: 'refused', error: 'deleted' };
  const checked = identities;
  const aliases = checked.map(identity => ({
    ...identity,
    ref: identityRef(
      identity.provider,
      identity.legacy_provider_subject ?? identity.provider_subject
    ),
  }));
  const keyIds = passkeys.map(key => importBytes(key.credential_id));
  const {
    rows: [stateRow],
  } = await tx.execute(postLockStateQuery(subject, email, existing !== undefined, checked, keyIds));
  const state = PostLockStateRow.parse(stateRow);
  const pending = state.pending;
  if (pending.some(row => row.subject !== subject)) return emailTaken;
  const [ownMove] = pending;
  if (ownMove) {
    if (ownMove.email !== email || BigInt(ownMove.version) > BigInt(version)) return stale;
    if (
      identities.some(identity => identity.provider === 'email') ||
      (identities.length === 0 && passkeys.length === 0)
    )
      return recovery;
  }
  if (
    identities.some(
      identity =>
        identity.provider === 'email' &&
        (identity.provider_subject !== email || identity.verified_email !== email)
    )
  ) {
    return unverified;
  }
  const known = state.known.map(row => ({
    ...row,
    ref: row.ref === null ? null : Buffer.from(row.ref, 'hex'),
  }));
  if (existing) {
    // `already_imported` attests the whole snapshot is present: the primary email, every
    // identity (legacy-aliased or not) and every passkey must match a stored row, exactly as
    // the mirror replay requires. A stored legacy ref, when present, must equal the snapshot's.
    const storedKeyIds = new Set(
      state.passkeys.filter(row => row.accountId === subject).map(row => row.credentialId)
    );
    return existing.primaryEmail === email &&
      aliases.every(identity =>
        known.some(
          row =>
            row.subject === subject &&
            row.provider === identity.provider &&
            row.key === identity.provider_subject &&
            (identity.legacy_provider_subject === undefined || row.ref?.equals(identity.ref))
        )
      ) &&
      keyIds.every(keyId => storedKeyIds.has(keyId.toString('hex')))
      ? { outcome: 'already_imported' }
      : stale;
  }
  const fences = state.fences.map(fence => ({
    version: fence.version,
    legacyClass: fence.legacyClass,
    ref: Buffer.from(fence.ref, 'hex'),
    effectiveRef: fence.effectiveRef === null ? null : Buffer.from(fence.effectiveRef, 'hex'),
  }));
  const newer = tombstones[0] !== undefined && BigInt(tombstones[0].version) > BigInt(version);
  if (newer || fences.some(fence => BigInt(fence.version) > BigInt(version))) return stale;
  const sameVersion = fences.filter(fence => BigInt(fence.version) === BigInt(version));
  if (sameVersion.length !== 0) {
    const refs = [
      ...aliases.flatMap(identity =>
        identity.legacy_provider_subject === undefined ||
        identity.legacy_provider_subject === identity.provider_subject
          ? [identity.ref]
          : [identity.ref, identityRef(identity.provider, identity.provider_subject)]
      ),
      ...keyIds.map(passkeyRef),
    ];
    if (
      sameVersion.some(fence =>
        refs.some(
          ref =>
            ref.equals(fence.ref) || (fence.effectiveRef !== null && ref.equals(fence.effectiveRef))
        )
      )
    )
      return stale;
  }
  const ssoIds = new Set(identities.flatMap(identity => identity.workos_connection_id ?? []));
  if (sso !== null) ssoIds.add(sso.workos_connection_id);
  if (absentAccountLacksReplacement(fences.length, identities.length, passkeys.length))
    return recovery;
  if (absentAccountSsoReplacementNeeded(fences, required !== undefined)) {
    const qualified = identities.filter(
      identity =>
        identity.workos_connection_id !== null &&
        live !== null &&
        workosConnectionQualifies(
          workosAnswerOf(live, identity.workos_connection_id),
          identity.verified_email ?? email,
          authority.required.kind === 'required' ? authority.required : { kind: 'not_required' }
        )
    );
    if (qualified.length === 0) return recovery;
  }
  if (state.holder || state.otherMethod) return emailTaken;
  if (known.length !== 0) return { outcome: 'refused', error: 'identity_taken' };
  if (keyIds.length !== 0 && state.passkeys.length !== 0)
    return { outcome: 'refused', error: 'passkey_taken' };
  const orgId = sso?.app_organization_id.toLowerCase();
  if (sso === null) {
    // A WorkOS identity without its tie cannot be placed in any organization.
    if (ssoIds.size !== 0) return ssoMismatch;
  } else {
    if (live === null || live.kind === 'unavailable' || live.kind === 'absent')
      return { outcome: 'retry_later', error: 'sso_connection_unknown' };
    if (
      live.kind !== 'ok' ||
      live.appOrganizationId !== orgId ||
      live.workosOrganizationId !== sso.workos_organization_id ||
      // The organization speaks only for addresses in the domains it verified.
      !live.verifiedDomains.includes(domain) ||
      [...ssoIds].some(id => !live.workosConnectionIds.includes(id))
    )
      return ssoMismatch;
  }

  const blockedBy = tombstones.find(
    row => row.operation === 'unblock' || row.reason === 'access_block'
  );
  const blocked = request.status === 'blocked' || blockedBy?.reason === 'access_block';
  const status = blocked ? 'blocked' : 'active';
  const cutoff = tombstoneRevocationCutoff(tombstones);
  await tx.execute(sql`
    INSERT INTO ${a} (id, primary_email, status, blocked_at, status_version, email_version, imported_at, revoked_before, credential_import_version)
    VALUES (${subject}, ${email}, ${status}, ${blocked ? sql`coalesce(${blockedBy?.reason === 'access_block' ? blockedBy.createdAt : null}::timestamptz, now())` : null},
      ${version}, ${version}, now(), ${cutoff}, ${version})
  `);
  if (aliases.length !== 0)
    await tx.execute(sql`
    INSERT INTO ${m} (account_id, provider, provider_subject, verified_email, workos_connection_id, added_at, legacy_credential_ref)
    VALUES ${sql.join(
      aliases.map(
        identity => sql`(${subject}, ${identity.provider}, ${identity.provider_subject},
      ${identity.verified_email}, ${identity.workos_connection_id ?? null},
      least(${identity.linked_at}::timestamptz, now()), ${identity.ref})`
      ),
      sql`, `
    )}
  `);
  await recordImportReceipts(
    tx,
    subject,
    aliases.map(identity => ({
      provider: identity.provider,
      providerSubject: identity.provider_subject,
    }))
  );
  if (passkeys.length !== 0)
    await tx.execute(sql`
    INSERT INTO ${k} (account_id, credential_id, public_key, sign_count, aaguid, transports, backup_eligible,
      backed_up, rp_id, name, added_at, user_handle, imported_at)
    VALUES ${sql.join(
      passkeys.map(
        (key, index) => sql`(${subject}, ${keyIds[index]}, ${importBytes(key.public_key)},
      ${key.sign_count}, ${key.aaguid}, ${sql.param(key.transports)}, ${key.backup_eligible}, ${key.backed_up},
      ${rpId}, ${key.name}, least(${key.created_at}::timestamptz, now()), ${importBytes(key.user_handle)}, now())`
      ),
      sql`, `
    )}
  `);
  const consumed = await tx.delete(t).where(eq(t.subject, subject));
  await writeAuditEvent(tx, {
    environment,
    accountId: subject,
    type: 'ai.kilo.uts.account.imported',
    actor: { kind: 'workload', id: workload },
    classUid: 3001,
    activityId: 1,
    outcome: 'success',
    attributes: {
      status,
      identities: identities.length,
      passkeys: passkeys.length,
      ssoOrganization: sso?.app_organization_id,
      tombstonesApplied: consumed.rowCount,
      sourceVersion: version,
    },
  });
  return { outcome: 'imported' };
}

export async function importAccountRows(
  tx: UtsDb,
  input: ImportInput,
  bulk: boolean,
  authority: ImportAuthority
): Promise<ImportRow> {
  const { request, environment, workload } = input;
  const { app_user_id: subject } = request;
  if (subject.startsWith('uts_') || (bulk && workload !== 'web')) rejectAuthorityEffect('22023');
  await lockSubject(tx, subject);
  if (bulk && (await freshReadiness(tx, environment)).length === 0) return notReady;
  const result = await coreImport(tx, input, bulk, authority);
  if (result.outcome === 'imported' && bulk) {
    if ((await freshReadiness(tx, environment)).length === 0) throw READINESS_EXPIRED;
  }
  return result;
}

export function abortedImport(error: unknown): ImportRow | undefined {
  if (error === READINESS_EXPIRED) return notReady;
  return undefined;
}
