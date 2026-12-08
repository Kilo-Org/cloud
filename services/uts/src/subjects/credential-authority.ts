import { createHash } from 'node:crypto';
import { and, eq, exists, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts,
  orgSsoPolicies,
  passkeyCredentials,
  signInMethods,
  ssoConnections,
  ssoDomains,
} from '../db/schema';
import type { OrgAuthority, SsoAuthority } from '../sso-authority/ports';
import { ssoAuthorityForConnection } from '../sso-authority/ports';
import { lockSsoDomain } from './authority-locks';
import { rejectAuthorityEffect } from './held-effects';
import { blockInFeed, revokeEverything } from './revoke-store';

export const mailboxDomain = (email: string) => email.slice(email.indexOf('@') + 1);

/** A live authority read that failed: the removal may retry rather than decide on a guess. */
function remainingAuthorityUnavailable() {
  return new IdentityStoreError('retryable', {
    sqlState: '40001',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

/** What the live authority said about one unmirrored WorkOS connection: its verified set, or why not. */
export type UnmirroredWorkos = ReadonlyMap<
  string,
  { kind: 'ok'; verifiedDomains: ReadonlySet<string> } | { kind: 'unusable' } | { kind: 'retry' }
>;

/**
 * The WorkOS connections the mirror does not hold for `subject`, read before any transaction.
 * `remainingMethods` never calls Web itself: a caller resolves these ids first and hands the
 * answers in, so no lock is ever held across a network read.
 */
export async function unmirroredWorkosOf(db: UtsDb, subject: string): Promise<string[]> {
  const rows = await db
    .select({ connectionId: signInMethods.workosConnectionId })
    .from(signInMethods)
    .leftJoin(
      ssoConnections,
      or(
        eq(ssoConnections.id, signInMethods.ssoConnectionId),
        eq(ssoConnections.workosConnectionId, signInMethods.workosConnectionId)
      )
    )
    .where(
      and(
        eq(signInMethods.accountId, subject),
        eq(signInMethods.provider, 'workos'),
        isNotNull(signInMethods.workosConnectionId),
        isNull(ssoConnections.id)
      )
    );
  return [...new Set(rows.flatMap(row => (row.connectionId === null ? [] : [row.connectionId])))];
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
      const answer =
        authority.kind === 'ok' && authority.workosConnectionIds.includes(connectionId)
          ? ({ kind: 'ok', verifiedDomains: new Set(authority.verifiedDomains) } as const)
          : authority.kind === 'unavailable'
            ? ({ kind: 'retry' } as const)
            : ({ kind: 'unusable' } as const);
      return [connectionId, answer] as const;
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
  // The contract checks the alphabet. A one-character final group is not valid base64url.
  if (value.length % 4 === 1) rejectAuthorityEffect('22023');
  return Buffer.from(value, 'base64url');
}

export function lockMailboxes(tx: UtsDb, ...addresses: (string | undefined)[]) {
  return tx.execute(sql`
    SELECT pg_advisory_xact_lock(hashtextextended('uts.primary_email:' || address, 0))
    FROM (SELECT DISTINCT address FROM unnest(${sql.param(addresses.filter(address => address !== undefined))}::text[]) AS item(address)) AS ordered
    ORDER BY address
  `);
}

export async function lockCredentialMailbox(tx: UtsDb, email: string) {
  await lockSsoDomain(tx, mailboxDomain(email), 'shared');
  await lockMailboxes(tx, email);
}

export async function requiredSsoOrganization(tx: UtsDb, email: string) {
  const [policy] = await tx
    .select({ org: ssoDomains.orgId })
    .from(ssoDomains)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoDomains.orgId))
    .where(
      and(
        eq(ssoDomains.domain, mailboxDomain(email)),
        eq(ssoDomains.status, 'verified'),
        eq(orgSsoPolicies.enforcement, 'required')
      )
    );
  return policy?.org;
}

export function qualifyingSsoMethod(tx: UtsDb, email: string) {
  const domains = tx
    .select({ id: ssoDomains.id })
    .from(ssoDomains)
    .where(
      and(
        eq(ssoDomains.orgId, ssoConnections.orgId),
        eq(ssoDomains.status, 'verified'),
        eq(
          ssoDomains.domain,
          sql`split_part(coalesce(${signInMethods.verifiedEmail}, ${email}::text), '@', 2)`
        )
      )
    );
  return and(
    eq(signInMethods.provider, 'workos'),
    eq(ssoConnections.status, 'active'),
    exists(domains)
  );
}

export async function remainingMethods(
  tx: UtsDb,
  subject: string,
  email: string,
  unmirrored: UnmirroredWorkos = new Map()
) {
  const ssoRequired = (await requiredSsoOrganization(tx, email)) !== undefined;
  const passkey = tx
    .select({ id: passkeyCredentials.id })
    .from(passkeyCredentials)
    .where(eq(passkeyCredentials.accountId, subject));
  const method = tx
    .select({ id: signInMethods.id })
    .from(signInMethods)
    .where(and(eq(signInMethods.accountId, subject), sql`${signInMethods.provider} <> 'workos'`));
  // A WorkOS method names its connection by the mirror uuid or the WorkOS id the worker writes,
  // and a newly linked method may carry only the latter: match either, so a re-bound method keeps
  // the authority of its organization.
  const sso = tx
    .select({ id: signInMethods.id })
    .from(signInMethods)
    .innerJoin(
      ssoConnections,
      or(
        eq(ssoConnections.id, signInMethods.ssoConnectionId),
        eq(ssoConnections.workosConnectionId, signInMethods.workosConnectionId)
      )
    )
    .where(and(eq(signInMethods.accountId, subject), qualifyingSsoMethod(tx, email)));
  // A method whose connection the mirror knows, by either id, never falls back to the answers
  // below: an inactive mirrored connection keeps no authority even if Web still serves it.
  const unmirroredRows = await tx
    .select({
      connectionId: signInMethods.workosConnectionId,
      verifiedEmail: signInMethods.verifiedEmail,
    })
    .from(signInMethods)
    .leftJoin(
      ssoConnections,
      or(
        eq(ssoConnections.id, signInMethods.ssoConnectionId),
        eq(ssoConnections.workosConnectionId, signInMethods.workosConnectionId)
      )
    )
    .where(
      and(
        eq(signInMethods.accountId, subject),
        eq(signInMethods.provider, 'workos'),
        isNotNull(signInMethods.workosConnectionId),
        isNull(ssoConnections.id)
      )
    );
  const {
    rows: [found],
  } = await tx.execute<{ passkey: boolean; method: boolean; sso: boolean }>(sql`
    SELECT ${exists(passkey)} AS passkey, ${exists(method)} AS method, ${exists(sso)} AS sso
  `);
  // A local method that already makes the account usable decides on its own, so a failed live read
  // of an unmirrored connection never blocks an operation it cannot affect.
  if (found.sso || (!ssoRequired && (found.passkey || found.method)))
    return { ...found, ssoRequired, usable: true };
  // Otherwise the unmirrored WorkOS methods decide, from the answers the caller resolved before
  // its transaction. The domain is the one the method's own address names, so a method linked for
  // its organization's domain keeps its authority after the primary mailbox moves elsewhere. No
  // network read happens here. A missing answer (the method appeared after the read) or a failed
  // one retries, never a guess.
  let unmirroredUsable = false;
  let sawRetry = false;
  for (const candidate of unmirroredRows) {
    if (candidate.connectionId === null) continue;
    const domain = mailboxDomain(candidate.verifiedEmail ?? email);
    const authority = unmirrored.get(candidate.connectionId);
    if (authority === undefined || authority.kind === 'retry') sawRetry = true;
    else if (authority.kind === 'ok' && domain !== '' && authority.verifiedDomains.has(domain))
      unmirroredUsable = true;
  }
  if (!unmirroredUsable && sawRetry) throw remainingAuthorityUnavailable();
  return { ...found, ssoRequired, usable: unmirroredUsable };
}

export async function containCredentialRecovery(
  tx: UtsDb,
  subject: string,
  reason: 'credential_change' | 'scim_mailbox_move',
  environment: string
) {
  await revokeEverything(tx, subject, reason, 70, { environment });
  await tx
    .update(accounts)
    .set({
      status: 'blocked',
      blockedAt: sql`coalesce(${accounts.blockedAt}, now())`,
      credentialRecoveryRequired: true,
      updatedAt: sql`now()`,
    })
    .where(eq(accounts.id, subject));
  await blockInFeed(tx, subject, 70);
}
