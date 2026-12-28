import { createHash } from 'node:crypto';
import { and, eq, exists, isNotNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import { advisoryLockSql } from '../db/advisory-locks';
import { IdentityStoreError, type UtsDb } from '../db/client';
import { accounts, passkeyCredentials, pendingMailboxMoves, signInMethods } from '../db/schema';
import type { FeedMode } from '../grants/end';
import type { OrgAuthority, SsoAuthority } from '../sso-authority/ports';
import {
  requiresSsoAuthority,
  ssoAuthorityForConnection,
  ssoAuthorityForDomain,
} from '../sso-authority/ports';
import { lockSsoDomain } from './authority-locks';
import { rejectAuthorityEffect } from './held-effects';
import { SUBJECT_REVOCATION_RETENTION_MINUTES } from './revocation-cutoff';
import { blockInFeed, revokeEverything } from './revoke-store';

export const mailboxDomain = (email: string) => email.slice(email.indexOf('@') + 1);

/** A live authority read that failed: the removal may retry rather than decide on a guess. */
export function remainingAuthorityUnavailable() {
  return new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/** What the live authority said about one WorkOS connection: its organization and domains, or why not. */
export type WorkosAnswer =
  | {
      kind: 'ok';
      appOrganizationId: string;
      workosOrganizationId: string;
      verifiedDomains: ReadonlySet<string>;
    }
  | { kind: 'unusable' }
  | { kind: 'retry' };

export type UnmirroredWorkos = ReadonlyMap<string, WorkosAnswer>;

/**
 * The account's primary email and the WorkOS connections its methods name, read in one
 * pre-transaction LEFT JOIN statement. A missing account is `{ email: null, connections: [] }`,
 * and an account without WorkOS connections keeps its email with an empty connection list.
 */
export async function accountEmailAndUnmirroredWorkosOf(
  db: UtsDb,
  subject: string
): Promise<{ email: string | null; connections: string[] }> {
  const rows = await db
    .select({
      email: accounts.primaryEmail,
      connectionId: signInMethods.workosConnectionId,
    })
    .from(accounts)
    .leftJoin(
      signInMethods,
      and(
        eq(signInMethods.accountId, accounts.id),
        eq(signInMethods.provider, 'workos'),
        isNotNull(signInMethods.workosConnectionId)
      )
    )
    .where(eq(accounts.id, subject));
  if (rows.length === 0) return { email: null, connections: [] };
  return {
    email: rows[0]?.email ?? null,
    connections: [
      ...new Set(rows.flatMap(row => (row.connectionId === null ? [] : [row.connectionId]))),
    ],
  };
}

/**
 * The WorkOS connections the account's methods name, read before any transaction. UTS holds no
 * connection mirror, so every one of them is asked about live: `remainingMethods` never calls Web
 * itself, and a caller hands its answers in, so no lock is ever held across a network read.
 */
export async function unmirroredWorkosOf(db: UtsDb, subject: string): Promise<string[]> {
  const rows = await db
    .select({ connectionId: signInMethods.workosConnectionId })
    .from(signInMethods)
    .where(
      and(
        eq(signInMethods.accountId, subject),
        eq(signInMethods.provider, 'workos'),
        isNotNull(signInMethods.workosConnectionId)
      )
    );
  return [...new Set(rows.flatMap(row => (row.connectionId === null ? [] : [row.connectionId])))];
}

/** Maps a live `OrgAuthority` answer for `connectionId` to the settlement `WorkosAnswer` shape. */
export function workosAnswerOf(authority: OrgAuthority, connectionId: string): WorkosAnswer {
  if (authority.kind === 'ok' && authority.workosConnectionIds.includes(connectionId)) {
    return {
      kind: 'ok',
      appOrganizationId: authority.appOrganizationId,
      workosOrganizationId: authority.workosOrganizationId,
      verifiedDomains: new Set(authority.verifiedDomains),
    };
  }
  return authority.kind === 'unavailable' ? { kind: 'retry' } : { kind: 'unusable' };
}

/**
 * Asks the live authority about each unmirrored connection, in parallel and before a
 * transaction. A connection the authority serves carries its verified domain set, which the
 * settlement compares with the domain the method's own address names; an absence or a mismatch is
 * unusable, and a failed read is `retry`. The account's own domain resolver would answer
 * `not_found` while SSO is off or optional, so the connection is asked about by its own id.
 */
export async function resolveUnmirroredWorkos(
  sso: SsoAuthority | null,
  connections: readonly string[]
): Promise<UnmirroredWorkos> {
  const answers = await Promise.all(
    [...new Set(connections)].map(async connectionId => {
      const authority: OrgAuthority =
        sso !== null ? await ssoAuthorityForConnection(sso, connectionId) : { kind: 'unavailable' };
      return [connectionId, workosAnswerOf(authority, connectionId)] as const;
    })
  );
  return new Map(answers);
}

export function identityRef(provider: string, subject: string) {
  return createHash('sha256').update(`identity:${provider}:${subject}`).digest();
}

export function passkeyRef(id: Buffer) {
  return createHash('sha256').update('passkey:').update(id).digest();
}

export function importBytes(value: string) {
  // The contract checks the alphabet. A one-character final group is not valid base64url, and
  // Buffer.from ignores non-zero trailing pad bits and non-alphabet bytes, so re-encoding is the
  // canonicality check that keeps distinct accepted strings from decoding to the same bytes.
  if (value.length % 4 === 1) rejectAuthorityEffect('22023');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) rejectAuthorityEffect('22023');
  return bytes;
}

export function lockMailboxes(tx: UtsDb, ...addresses: (string | undefined)[]) {
  return tx.execute(sql`
    SELECT ${advisoryLockSql('primaryEmail', sql`address`, 'exclusive')}
    FROM (SELECT DISTINCT address FROM unnest(${sql.param(addresses.filter(address => address !== undefined))}::text[]) AS item(address)) AS ordered
    ORDER BY address
  `);
}

export async function lockCredentialMailbox(tx: UtsDb, email: string) {
  await lockSsoDomain(tx, mailboxDomain(email), 'shared');
  await lockMailboxes(tx, email);
}

/**
 * Locks the SSO domains in sorted unique order, then the mailboxes, for the requested address
 * and the account's current primary email, and returns the locked account snapshot. A mailbox
 * that moved between the pre-lock read and the locks retries.
 */
export async function lockSubjectMailbox(tx: UtsDb, subject: string, email: string) {
  const [seen] = await tx
    .select({ email: accounts.primaryEmail })
    .from(accounts)
    .where(eq(accounts.id, subject));
  const addresses = seen === undefined ? [email] : [email, seen.email];
  for (const domain of [...new Set(addresses.map(mailboxDomain))].sort())
    await lockSsoDomain(tx, domain, 'shared');
  await lockMailboxes(tx, ...addresses);
  const [account] = await tx
    .select({
      primaryEmail: accounts.primaryEmail,
      importVersion: accounts.credentialImportVersion,
      importedAt: accounts.importedAt,
      recovery: accounts.credentialRecoveryRequired,
    })
    .from(accounts)
    .where(eq(accounts.id, subject))
    .for('update');
  // The mailbox locks cover the address read before them; a mailbox that moved since retries.
  if (account?.primaryEmail !== seen?.email) rejectAuthorityEffect('40001');
  return account;
}

/** Whether an address is subject to a pending mailbox move by `subject` or for `email`. */
export function pendingMailboxMovePredicate(subject: string, email: string) {
  const p = pendingMailboxMoves;
  return sql`${p.subject} = ${subject} OR ${p.primaryEmail} = ${email}`;
}

/** Whether an account other than `excludeSubject` holds `email` as its primary address. */
export function mailboxHolderPredicate(email: string, excludeSubject?: string) {
  const a = accounts;
  return excludeSubject === undefined
    ? sql`${a.primaryEmail} = ${email}`
    : sql`${a.primaryEmail} = ${email} AND ${a.id} <> ${excludeSubject}`;
}

/** Whether an account other than `excludeSubject` has an `email` sign-in method for `email`. */
export function mailboxEmailMethodPredicate(email: string, excludeSubject?: string) {
  const m = signInMethods;
  return excludeSubject === undefined
    ? sql`${m.provider} = 'email' AND ${m.providerSubject} = ${email}`
    : sql`${m.provider} = 'email' AND ${m.providerSubject} = ${email} AND ${m.accountId} <> ${excludeSubject}`;
}

const MailboxConflictsRow = z.object({
  otherPending: z.boolean(),
  anyPending: z.boolean(),
  holder: z.boolean(),
  otherMethod: z.boolean(),
});

/**
 * Who else claims `email`, read in one statement once its mailbox lock is held: a pending move of
 * this subject or of the address (`otherPending` when another subject's), another account's
 * primary address, and another account's `email` sign-in method for it.
 */
export async function mailboxConflicts(tx: UtsDb, subject: string, email: string) {
  const p = pendingMailboxMoves;
  const m = signInMethods;
  const {
    rows: [row],
  } = await tx.execute(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM ${p}
        WHERE (${pendingMailboxMovePredicate(subject, email)}) AND ${p.subject} <> ${subject}
      ) AS "otherPending",
      EXISTS (
        SELECT 1 FROM ${p}
        WHERE ${pendingMailboxMovePredicate(subject, email)}
      ) AS "anyPending",
      EXISTS (
        SELECT 1 FROM ${accounts}
        WHERE ${mailboxHolderPredicate(email, subject)}
      ) AS holder,
      EXISTS (
        SELECT 1 FROM ${m}
        WHERE ${mailboxEmailMethodPredicate(email, subject)}
      ) AS "otherMethod"
  `);
  return MailboxConflictsRow.parse(row);
}

/**
 * What the live authority says about the policy that must hold the address domain. `orgId` is
 * null when the policy requires SSO but its authority cannot be applied: an importer refuses
 * every tie rather than deciding the stricter policy does not apply.
 */
export type RequiredSso =
  | { kind: 'required'; orgId: string | null; workosOrganizationId: string | null }
  | { kind: 'not_required' }
  | { kind: 'unavailable' };

/** A requirement the caller resolved before its transaction: a failed read never gets this far. */
export type SsoRequirement = Exclude<RequiredSso, { kind: 'unavailable' }>;

/**
 * Whether a WorkOS connection proves SSO strength for `address`: the live answer is usable, the
 * mailbox domain is non-empty and verified by the connection, and under a required policy the
 * connection's organization is the one requiring SSO.
 */
export function workosConnectionQualifies(
  authority: WorkosAnswer | undefined,
  address: string,
  required: SsoRequirement
): boolean {
  if (authority?.kind !== 'ok') return false;
  const domain = mailboxDomain(address);
  return (
    domain !== '' &&
    authority.verifiedDomains.has(domain) &&
    (required.kind !== 'required' || authority.appOrganizationId === required.orgId)
  );
}

/**
 * The organization whose policy requires SSO for `email`'s domain, asked live before a
 * transaction. A failed read is `unavailable`: a caller refuses and retries rather than deciding
 * that a stricter policy does not apply. A required policy whose authority is misconfigured stays
 * `required` with no organization: it fails closed instead of reading as no policy.
 */
export async function requiredSsoOrganization(
  sso: SsoAuthority | null,
  email: string
): Promise<RequiredSso> {
  if (sso === null) return { kind: 'unavailable' };
  const authority = await ssoAuthorityForDomain(sso, mailboxDomain(email));
  if (authority.kind === 'unavailable') return { kind: 'unavailable' };
  if (!requiresSsoAuthority(authority)) return { kind: 'not_required' };
  if (authority.kind === 'misconfigured')
    return { kind: 'required', orgId: null, workosOrganizationId: null };
  return {
    kind: 'required',
    orgId: authority.appOrganizationId,
    workosOrganizationId: authority.workosOrganizationId,
  };
}

/**
 * Whether the account keeps a usable way back in, from the account's own rows and the live
 * answers the caller resolved before its transaction. Under a required policy only a WorkOS
 * method of the requiring organization proves SSO: another organization's connection covering its
 * own domain is no way back into this one.
 */
export async function remainingMethods(
  tx: UtsDb,
  subject: string,
  email: string,
  required: SsoRequirement,
  unmirrored: UnmirroredWorkos = new Map()
) {
  const ssoRequired = required.kind === 'required';
  const passkey = tx
    .select({ id: passkeyCredentials.id })
    .from(passkeyCredentials)
    .where(eq(passkeyCredentials.accountId, subject));
  const method = tx
    .select({ id: signInMethods.id })
    .from(signInMethods)
    .where(and(eq(signInMethods.accountId, subject), sql`${signInMethods.provider} <> 'workos'`));
  const workos = await tx
    .select({
      connectionId: signInMethods.workosConnectionId,
      verifiedEmail: signInMethods.verifiedEmail,
    })
    .from(signInMethods)
    .where(
      and(
        eq(signInMethods.accountId, subject),
        eq(signInMethods.provider, 'workos'),
        isNotNull(signInMethods.workosConnectionId)
      )
    );
  const {
    rows: [found],
  } = await tx.execute<{ passkey: boolean; method: boolean }>(sql`
    SELECT ${exists(passkey)} AS passkey, ${exists(method)} AS method
  `);
  // The WorkOS methods decide the SSO strength, from the live answers the caller resolved before
  // its transaction. The domain is the one the method's own address names, so a method linked for
  // its organization's domain keeps its authority after the primary mailbox moves elsewhere. No
  // network read happens here. A missing answer (the method appeared after the read) or a failed
  // one retries, never a guess.
  let sso = false;
  let sawRetry = false;
  for (const candidate of workos) {
    if (candidate.connectionId === null) continue;
    const authority = unmirrored.get(candidate.connectionId);
    if (authority === undefined || authority.kind === 'retry') sawRetry = true;
    else if (workosConnectionQualifies(authority, candidate.verifiedEmail ?? email, required))
      sso = true;
  }
  if (sso) return { ...found, ssoRequired, sso: true, usable: true };
  // A local method that already makes the account usable decides on its own, so a failed live read
  // of a WorkOS connection never blocks an operation it cannot affect. It never stands in for the
  // SSO strength a live answer proves.
  if (!ssoRequired && (found.passkey || found.method))
    return { ...found, ssoRequired, sso: false, usable: true };
  if (sawRetry) throw remainingAuthorityUnavailable();
  return { ...found, ssoRequired, sso: false, usable: false };
}

export async function containCredentialRecovery(
  tx: UtsDb,
  subject: string,
  reason: 'credential_change' | 'scim_mailbox_move',
  environment: string,
  feedMode: FeedMode = 'credential'
) {
  await revokeEverything(
    tx,
    subject,
    reason,
    SUBJECT_REVOCATION_RETENTION_MINUTES,
    { environment, auditPats: true, consumeEmailCodes: false },
    feedMode
  );
  await tx
    .update(accounts)
    .set({
      status: 'blocked',
      blockedAt: sql`coalesce(${accounts.blockedAt}, now())`,
      credentialRecoveryRequired: true,
      updatedAt: sql`now()`,
    })
    .where(eq(accounts.id, subject));
  await blockInFeed(tx, subject, SUBJECT_REVOCATION_RETENTION_MINUTES);
}
