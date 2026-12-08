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
import type { SsoAuthority } from '../sso-authority/ports';
import { ssoAuthorityForDomain } from '../sso-authority/ports';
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
  ssoAuthority: SsoAuthority | null = null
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
  // A method whose connection the mirror knows, by either id, never falls back to the list below:
  // an inactive mirrored connection keeps no authority even if Web still serves it.
  const unmirrored = await tx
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
  // A genuinely unmirrored connection names no local organization to qualify, so only the live
  // authority can say it serves the method's address. A read that failed is a retry, never a
  // guess, and an authority that does not list the connection keeps the method unusable.
  let unmirroredUsable = false;
  for (const candidate of unmirrored) {
    if (unmirroredUsable || candidate.connectionId === null) break;
    if (ssoAuthority === null) throw remainingAuthorityUnavailable();
    const authority = await ssoAuthorityForDomain(
      ssoAuthority,
      mailboxDomain(candidate.verifiedEmail ?? email)
    );
    if (authority.kind === 'unavailable') throw remainingAuthorityUnavailable();
    unmirroredUsable =
      authority.kind === 'ok' && authority.workosConnectionIds.includes(candidate.connectionId);
  }
  const {
    rows: [found],
  } = await tx.execute<{ passkey: boolean; method: boolean; sso: boolean }>(sql`
    SELECT ${exists(passkey)} AS passkey, ${exists(method)} AS method, ${exists(sso)} AS sso
  `);
  return {
    ...found,
    ssoRequired,
    usable: found.sso || (!ssoRequired && (found.passkey || found.method || unmirroredUsable)),
  };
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
