import {
  UTS_EXACT_IMPORT_REPLAY,
  UTS_EXACT_MAILBOX_REPLAY,
  UTS_EXACT_PORTABLE_REPLAY,
} from '@kilocode/uts-contracts';
import { and, desc, eq, inArray, isNotNull, or, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import type { UtsDb } from '../db/client';
import {
  accounts,
  authorityHolds,
  credentialRemovalFences,
  guidedMailboxImportProofs,
  orgMemberships,
  passkeyCredentials,
  pendingMailboxMoves,
  signInMethods,
  ssoConnections,
  ssoDomains,
  subjectTombstones,
  webOrganizationAuthorityDomains,
  webOrganizationAuthorityHolds,
} from '../db/schema';
import { ssoConnection } from '../signin/guided-store';
import { lockSsoDomain, lockSubject, tryLockOrganizationAuthorityShared } from './authority-locks';
import {
  identityRef,
  importBytes,
  lockMailboxes,
  mailboxDomain,
  passkeyRef,
  requiredSsoOrganization,
} from './credential-authority';
import { rejectAuthorityEffect } from './held-effects';
import { freshReadiness } from './readiness-store';
import type { ImportInput, ImportRow } from './store';

const READINESS_EXPIRED = Symbol('authority readiness expired');
const INACTIVE_IMPORT = Symbol('attested import did not create an active account');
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
const c = ssoConnections;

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

async function lockImportAuthority(
  tx: UtsDb,
  orgId: string | undefined,
  domain: string,
  subject: string
) {
  // An enclosing caller may hold the shared domain lock already, so never wait for the org lock.
  if (orgId !== undefined) {
    if (!(await tryLockOrganizationAuthorityShared(tx, orgId))) rejectAuthorityEffect('40001');
    const h = webOrganizationAuthorityHolds;
    const [held] = await tx
      .select({ id: h.intentId })
      .from(h)
      .where(and(eq(h.orgId, orgId), eq(h.state, 'prepared')))
      .limit(1);
    if (held) rejectAuthorityEffect('40001');
  }
  await lockSsoDomain(tx, domain, 'shared');
  const d = webOrganizationAuthorityDomains;
  const [reservation] = await tx.select({ domain: d.domain }).from(d).where(eq(d.domain, domain));
  if (reservation) rejectAuthorityEffect('40001');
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
  mailbox: boolean
): Promise<ImportRow> {
  const { request, rpId, environment, workload, replayMode, enforceSsoPolicy } = input;
  const {
    app_user_id: subject,
    primary_email: email,
    source_version: version,
    sso_authority: sso,
    verified_identities: identities,
    passkeys,
  } = request;
  const domain = mailboxDomain(email);
  if (mailbox) {
    if (identities.some(identity => identity.provider === 'email')) return unverified;
    if (
      sso !== null ||
      identities.some(identity => identity.provider === 'workos') ||
      (await requiredSsoOrganization(tx, email)) !== undefined
    )
      return ssoMismatch;
    if (request.status !== 'active') return stale;
    const [pending] = await tx.select({ subject: p.subject }).from(p).where(eq(p.subject, subject));
    if (pending) return stale;
  }
  const matchingSso = hasSsoIdentity(request);
  if (bulk) {
    if (sso !== null && !matchingSso) return ssoMismatch;
    await lockSsoDomain(tx, domain, 'shared');
    await lockMailboxes(tx, email);
    if (!mailbox && !identities.some(identity => identity.verified_email === email)) {
      if (sso === null) return unverified;
      const [verified] = await tx
        .select({ id: c.id })
        .from(c)
        .innerJoin(ssoDomains, eq(ssoDomains.orgId, c.orgId))
        .where(
          and(
            eq(c.orgId, sso.app_organization_id),
            eq(c.workosOrganizationId, sso.workos_organization_id),
            eq(c.workosConnectionId, sso.workos_connection_id),
            eq(c.status, 'active'),
            eq(ssoDomains.domain, domain),
            eq(ssoDomains.status, 'verified')
          )
        );
      if (!verified) return ssoMismatch;
    }
    if ((await freshReadiness(tx, environment)).length === 0) return notReady;
  }
  const [existing] = await tx.select({ id: a.id }).from(a).where(eq(a.id, subject));
  const tombstones = existing
    ? []
    : await tx
        .select({
          operation: t.operation,
          reason: t.reason,
          version: t.sourceVersion,
          createdAt: t.createdAt,
        })
        .from(t)
        .where(eq(t.subject, subject))
        .orderBy(desc(t.sourceVersion), desc(t.id));
  const deleted = tombstones.some(row => row.reason === 'account_deleted');
  if (
    !existing &&
    !deleted &&
    (bulk || mailbox || enforceSsoPolicy || replayMode === UTS_EXACT_PORTABLE_REPLAY)
  ) {
    await lockSsoDomain(tx, domain, 'shared');
    const required = await requiredSsoOrganization(tx, email);
    if (
      required !== undefined &&
      (!matchingSso || sso?.app_organization_id.toLowerCase() !== required)
    )
      return ssoMismatch;
  }
  await lockImportAuthority(tx, sso?.app_organization_id, domain, subject);
  await lockMailboxes(tx, email);
  if (deleted) return { outcome: 'refused', error: 'deleted' };
  const pending = await tx
    .select({ subject: p.subject, email: p.primaryEmail, version: p.sourceVersion })
    .from(p)
    .where(or(eq(p.subject, subject), eq(p.primaryEmail, email)));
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
  const checked = existing
    ? identities.filter(identity => identity.legacy_provider_subject !== undefined)
    : identities;
  if (existing && checked.length === 0) return { outcome: 'already_imported' };
  const aliases = checked.map(identity => ({
    ...identity,
    ref: identityRef(
      identity.provider,
      identity.legacy_provider_subject ?? identity.provider_subject
    ),
  }));
  const known =
    checked.length === 0
      ? []
      : await tx
          .select({
            subject: m.accountId,
            provider: m.provider,
            key: m.providerSubject,
            ref: m.legacyCredentialRef,
          })
          .from(m)
          .where(
            or(
              ...checked.map(identity =>
                and(
                  eq(m.provider, identity.provider),
                  eq(m.providerSubject, identity.provider_subject)
                )
              )
            )
          );
  if (existing) {
    return aliases.every(identity =>
      known.some(
        row =>
          row.subject === subject &&
          row.provider === identity.provider &&
          row.key === identity.provider_subject &&
          row.ref?.equals(identity.ref)
      )
    )
      ? { outcome: 'already_imported' }
      : stale;
  }
  const keyIds = passkeys.map(key => importBytes(key.credential_id));
  const fences = await tx
    .select({
      version: credentialRemovalFences.sourceVersion,
      class: credentialRemovalFences.legacyClass,
      ref: credentialRemovalFences.targetRef,
    })
    .from(credentialRemovalFences)
    .where(eq(credentialRemovalFences.subject, subject));
  const newer = tombstones[0] !== undefined && BigInt(tombstones[0].version) > BigInt(version);
  if (newer || fences.some(fence => BigInt(fence.version) > BigInt(version))) return stale;
  const sameVersion = fences.filter(fence => BigInt(fence.version) === BigInt(version));
  if (sameVersion.length !== 0) {
    const refs = [...aliases.map(identity => identity.ref), ...keyIds.map(passkeyRef)];
    if (sameVersion.some(fence => refs.some(ref => ref.equals(fence.ref)))) return stale;
  }
  const [holder] = await tx.select({ id: a.id }).from(a).where(eq(a.primaryEmail, email));
  const ssoIds = new Set(identities.flatMap(identity => identity.workos_connection_id ?? []));
  if (sso !== null) ssoIds.add(sso.workos_connection_id);
  const connections =
    ssoIds.size === 0
      ? []
      : await tx
          .select({
            id: c.id,
            externalId: c.workosConnectionId,
            org: c.orgId,
            externalOrg: c.workosOrganizationId,
            status: c.status,
          })
          .from(c)
          .where(inArray(c.workosConnectionId, [...ssoIds]));
  if (
    fences.length !== 0 &&
    ((identities.length === 0 && passkeys.length === 0) ||
      (passkeys.length === 0 && fences.some(fence => fence.class === 'passkey')))
  )
    return recovery;
  if (
    fences.some(fence => fence.class === 'sso') &&
    (passkeys.length === 0 || (await requiredSsoOrganization(tx, email)) !== undefined)
  ) {
    const qualified = identities.flatMap(identity => {
      const connection = connections.find(
        row => row.externalId === identity.workos_connection_id && row.status === 'active'
      );
      return connection
        ? [
            and(
              eq(ssoDomains.orgId, connection.org),
              eq(ssoDomains.domain, mailboxDomain(identity.verified_email ?? email))
            ),
          ]
        : [];
    });
    if (
      qualified.length === 0 ||
      (
        await tx
          .select({ id: ssoDomains.id })
          .from(ssoDomains)
          .where(and(eq(ssoDomains.status, 'verified'), or(...qualified)))
          .limit(1)
      ).length === 0
    )
      return recovery;
  }
  if (holder) return emailTaken;
  if (known.length !== 0) return { outcome: 'refused', error: 'identity_taken' };
  if (
    keyIds.length !== 0 &&
    (await tx.select({ id: k.id }).from(k).where(inArray(k.credentialId, keyIds)).limit(1))
      .length !== 0
  )
    return { outcome: 'refused', error: 'passkey_taken' };
  if (connections.length !== ssoIds.size)
    return { outcome: 'retry_later', error: 'sso_connection_unknown' };
  const orgId = sso?.app_organization_id.toLowerCase();
  if (
    connections.some(
      row =>
        row.status !== 'active' ||
        row.org !== orgId ||
        (row.externalId === sso?.workos_connection_id &&
          row.externalOrg !== sso.workos_organization_id)
    )
  )
    return ssoMismatch;

  const blockedBy = tombstones.find(
    row => row.operation === 'unblock' || row.reason === 'access_block'
  );
  const blocked = request.status === 'blocked' || blockedBy?.reason === 'access_block';
  const status = blocked ? 'blocked' : 'active';
  if (blocked && (mailbox || replayMode === UTS_EXACT_PORTABLE_REPLAY)) return stale;
  const cutoff = tombstones.reduce<string | null>(
    (latest, row) =>
      row.operation === 'revoke' && (latest === null || row.createdAt > latest)
        ? row.createdAt
        : latest,
    null
  );
  await tx.execute(sql`
    INSERT INTO ${a} (id, primary_email, status, blocked_at, status_version, email_version, imported_at, revoked_before, credential_import_version)
    VALUES (${subject}, ${email}, ${status}, ${blocked ? sql`coalesce(${blockedBy?.reason === 'access_block' ? blockedBy.createdAt : null}::timestamptz, now())` : null},
      ${version}, ${version}, now(), ${cutoff}, ${version})
  `);
  if (aliases.length !== 0)
    await tx.execute(sql`
    INSERT INTO ${m} (account_id, provider, provider_subject, verified_email, sso_connection_id, added_at, legacy_credential_ref)
    VALUES ${sql.join(
      aliases.map(
        identity => sql`(${subject}, ${identity.provider}, ${identity.provider_subject},
      ${identity.verified_email}, ${connections.find(row => row.externalId === identity.workos_connection_id)?.id ?? null},
      least(${identity.linked_at}::timestamptz, now()), ${identity.ref})`
      ),
      sql`, `
    )}
  `);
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
  if (sso !== null)
    await tx.execute(sql`
    INSERT INTO ${orgMemberships} (org_id, account_id, role, event_version)
    VALUES (${orgId}, ${subject}, ${sso.role}, ${version})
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

async function exactCredentials(tx: UtsDb, input: ImportInput, portable: boolean) {
  const { app_user_id: subject, verified_identities: identities, passkeys } = input.request;
  const methods =
    identities.length === 0
      ? []
      : await tx
          .select({
            provider: m.provider,
            key: m.providerSubject,
            email: m.verifiedEmail,
            ref: m.legacyCredentialRef,
          })
          .from(m)
          .where(
            and(
              eq(m.accountId, subject),
              or(
                ...identities.map(identity =>
                  and(
                    eq(m.provider, identity.provider),
                    eq(m.providerSubject, identity.provider_subject)
                  )
                )
              )
            )
          );
  if (
    !identities.every(identity =>
      methods.some(
        method =>
          method.provider === identity.provider &&
          method.key === identity.provider_subject &&
          (!portable || method.email === identity.verified_email) &&
          method.ref?.equals(
            identityRef(
              identity.provider,
              identity.legacy_provider_subject ?? identity.provider_subject
            )
          )
      )
    )
  )
    return false;
  if (passkeys.length === 0) return true;
  const requested = passkeys.map(key => ({
    id: importBytes(key.credential_id),
    publicKey: importBytes(key.public_key),
    handle: importBytes(key.user_handle),
  }));
  const keys = await tx
    .select({ id: k.credentialId, publicKey: k.publicKey, handle: k.userHandle })
    .from(k)
    .where(
      and(
        eq(k.accountId, subject),
        eq(k.rpId, input.rpId),
        isNotNull(k.importedAt),
        inArray(
          k.credentialId,
          requested.map(key => key.id)
        )
      )
    );
  return requested.every(key =>
    keys.some(
      row =>
        row.id.equals(key.id) &&
        row.publicKey.equals(key.publicKey) &&
        row.handle.equals(key.handle)
    )
  );
}

async function exactSso(tx: UtsDb, input: ImportInput, email: string, portable: boolean) {
  const {
    sso_authority: sso,
    app_user_id: subject,
    verified_identities: identities,
  } = input.request;
  const required = await requiredSsoOrganization(tx, email);
  if (
    required !== undefined &&
    (required !== sso?.app_organization_id.toLowerCase() || !hasSsoIdentity(input.request))
  )
    return false;
  const workos = identities.filter(identity => identity.provider === 'workos');
  if (sso === null) return workos.length === 0;
  if (workos.length === 0) return false;
  const org = sso.app_organization_id;
  const [selected] = await ssoConnection(
    tx,
    sql`${org}::uuid`,
    sql`${sso.workos_organization_id}::text`,
    sql`${mailboxDomain(email)}::text`
  );
  if (selected.connection !== sso.workos_connection_id) return false;
  const memberships = orgMemberships;
  const methods = await tx
    .select({ subject: m.providerSubject })
    .from(m)
    .innerJoin(c, eq(c.id, m.ssoConnectionId))
    .innerJoin(
      memberships,
      and(eq(memberships.orgId, c.orgId), eq(memberships.accountId, m.accountId))
    )
    .where(
      and(
        eq(m.accountId, subject),
        eq(m.provider, 'workos'),
        eq(c.orgId, org),
        eq(c.workosConnectionId, selected.connection),
        eq(memberships.status, 'active'),
        portable ? eq(memberships.role, sso.role) : undefined
      )
    );
  return workos.every(
    identity =>
      identity.workos_connection_id === selected.connection &&
      methods.some(method => method.subject === identity.provider_subject)
  );
}

export async function importAccountRows(
  tx: UtsDb,
  input: ImportInput,
  bulk: boolean
): Promise<ImportRow> {
  const { request, environment, workload, replayMode } = input;
  const {
    app_user_id: subject,
    primary_email: email,
    source_version: version,
    verified_identities: identities,
    passkeys,
  } = request;
  const portable = replayMode === UTS_EXACT_PORTABLE_REPLAY;
  const mailbox = replayMode === UTS_EXACT_MAILBOX_REPLAY;
  if (subject.startsWith('uts_') || ((bulk || replayMode !== undefined) && workload !== 'web'))
    rejectAuthorityEffect('22023');
  if (
    portable &&
    (request.status !== 'active' ||
      identities.some(identity => identity.legacy_provider_subject !== undefined) ||
      !identities.some(identity => identity.verified_email === email))
  )
    rejectAuthorityEffect('22023');
  if (
    replayMode === UTS_EXACT_IMPORT_REPLAY &&
    !identities.some(identity => identity.legacy_provider_subject !== undefined)
  )
    rejectAuthorityEffect('22023');
  if (
    mailbox &&
    passkeys.length === 0 &&
    !identities.some(identity => identity.provider !== 'email' && identity.provider !== 'workos')
  )
    rejectAuthorityEffect('22023');
  await lockSubject(tx, subject);
  if (bulk && (await freshReadiness(tx, environment)).length === 0) return notReady;
  if (mailbox) await lockSsoDomain(tx, mailboxDomain(email), 'shared');
  const result = await coreImport(tx, input, bulk, mailbox);
  const proof = guidedMailboxImportProofs;
  const fingerprint = sql`sha256(convert_to('guided-mailbox-import:' || ${subject}::text || ':' || ${email}::text, 'UTF8'))`;
  if (result.outcome === 'imported') {
    if (bulk && (await freshReadiness(tx, environment)).length === 0) throw READINESS_EXPIRED;
    if (mailbox || portable) {
      const [current] = await tx
        .select({ version: a.emailVersion })
        .from(a)
        .where(
          and(
            eq(a.id, subject),
            eq(a.status, 'active'),
            eq(a.primaryEmail, email),
            isNotNull(a.importedAt)
          )
        );
      if (!current) throw INACTIVE_IMPORT;
      if (mailbox) {
        await tx
          .insert(proof)
          .values({
            accountId: subject,
            emailVersion: current.version,
            mailboxFingerprint: fingerprint,
          });
        return { outcome: 'imported_mailbox' };
      }
    }
    return result;
  }
  if (result.outcome !== 'already_imported' || replayMode === undefined) return result;
  const [current] = await tx
    .select({ email: a.primaryEmail, emailVersion: a.emailVersion, statusVersion: a.statusVersion })
    .from(a)
    .where(and(eq(a.id, subject), eq(a.status, 'active'), isNotNull(a.importedAt)))
    .for('update');
  if (!current || request.status !== 'active') return stale;
  if (bulk && (await freshReadiness(tx, environment)).length === 0) return notReady;
  if (BigInt(version) < BigInt(current.emailVersion)) return stale;
  if (portable) {
    if (
      current.email !== email ||
      BigInt(version) < BigInt(current.statusVersion) ||
      (await tx.select({ subject: p.subject }).from(p).where(eq(p.subject, subject))).length !== 0
    )
      return stale;
  }
  if (mailbox) {
    if (current.email !== email || !(await exactCredentials(tx, input, false))) return stale;
    const f = credentialRemovalFences;
    const addressRef = identityRef('email', email);
    const [removed] = await tx
      .select({ subject: f.subject })
      .from(f)
      .where(
        and(
          eq(f.subject, subject),
          sql`${f.sourceVersion} >= ${current.emailVersion}::bigint`,
          or(eq(f.targetRef, addressRef), eq(f.effectiveRef, addressRef))
        )
      )
      .limit(1);
    if (removed) return unverified;
    const [marker] = await tx
      .select({ subject: proof.accountId })
      .from(proof)
      .where(
        and(
          eq(proof.accountId, subject),
          eq(proof.emailVersion, current.emailVersion),
          eq(proof.mailboxFingerprint, fingerprint)
        )
      );
    if (!marker) {
      const [verified] =
        identities.length === 0
          ? []
          : await tx
              .select({ id: m.id })
              .from(m)
              .where(
                and(
                  eq(m.accountId, subject),
                  eq(m.verifiedEmail, email),
                  or(
                    ...identities.map(identity =>
                      and(
                        eq(m.provider, identity.provider),
                        eq(m.providerSubject, identity.provider_subject)
                      )
                    )
                  )
                )
              )
              .limit(1);
      if (!verified) return unverified;
    }
    return { outcome: 'replayed_mailbox' };
  }
  if (mailboxDomain(current.email) !== mailboxDomain(email)) return stale;
  if (!(await exactSso(tx, input, current.email, portable))) return ssoMismatch;
  if (portable && !(await exactCredentials(tx, input, true))) return stale;
  return { outcome: 'replayed_exact' };
}

export function abortedImport(error: unknown): ImportRow | undefined {
  if (error === READINESS_EXPIRED) return notReady;
  if (error === INACTIVE_IMPORT) return stale;
  return undefined;
}
