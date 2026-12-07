import { type UtsOrgRole, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  dpopProofs,
  orgMemberships,
  orgSsoPolicies,
  refreshGrants as refreshGrantsTable,
  ssoConnections,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies as thirdPartyGrantFamiliesTable,
  thirdPartyRefreshTokens as thirdPartyRefreshTokensTable,
} from '../db/schema';

const refreshGrants = alias(refreshGrantsTable, 'grant_row');
const thirdPartyGrantFamilies = alias(thirdPartyGrantFamiliesTable, 'family');
const thirdPartyRefreshTokens = alias(thirdPartyRefreshTokensTable, 'token');

/**
 * The account and its active membership of `orgId`, without any SSO judgement: an SSO sign-in for
 * another organization cannot stand in for this one, so callers verify the selected organization's
 * authority through `browserSessionSatisfiesOrgSso` (a browser session) or
 * `selectedOrgAuthorityIsCurrent` (a stored proof).
 */
export async function grantAuthority(tx: UtsDb, accountId: string, orgId: string | null) {
  const [account] = await tx
    .select({ status: accounts.status })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  const [member] =
    orgId === null
      ? []
      : await tx
          .select({ status: orgMemberships.status, role: orgMemberships.role })
          .from(orgMemberships)
          .where(and(eq(orgMemberships.accountId, accountId), eq(orgMemberships.orgId, orgId)));
  return {
    active: account?.status === 'active' && (orgId === null || member?.status === 'active'),
    role: member?.role ?? null,
  };
}

export type ScopedRefresh = {
  scopes: readonly string[] | null;
  resources: readonly string[] | null;
};

export function selectTokenScopes(
  allowed: string[],
  { scopes, resources }: ScopedRefresh,
  role?: UtsOrgRole | null
):
  | { outcome: 'ok'; scopes: string[]; audiences: string[] }
  | { outcome: 'invalid_scope' | 'invalid_target' } {
  const chosen =
    scopes === null
      ? resources === null
        ? allowed
        : allowed.filter(scope => resources.includes(scope.slice(0, scope.indexOf(':'))))
      : [...scopes];
  const audiences = chosen.map(scope => scope.slice(0, scope.indexOf(':')));
  if (
    resources !== null &&
    (audiences.some(audience => !resources.includes(audience)) ||
      resources.some(resource => !audiences.includes(resource)))
  )
    return { outcome: 'invalid_target' };
  if (chosen.length === 0 || chosen.length > 8 || new Set(chosen).size !== chosen.length) {
    return { outcome: 'invalid_scope' };
  }
  if (
    chosen.some(scope => !allowed.includes(scope)) ||
    (role !== undefined && !roleAllowsScopes(chosen, role))
  ) {
    return { outcome: 'invalid_scope' };
  }
  return { outcome: 'ok', scopes: chosen, audiences };
}

export function roleAllowsScopes(scopes: readonly string[], role: UtsOrgRole | null): boolean {
  return scopes.every(scope => {
    const subject = utsScopeEntry(scope)?.subjects;
    return (
      subject?.kind !== 'org_member' ||
      subject.roles === 'any' ||
      (role !== null && subject.roles.includes(role))
    );
  });
}

export async function consumeProof(tx: UtsDb, jkt: Buffer, jti: string): Promise<boolean> {
  const rows = await tx
    .insert(dpopProofs)
    .values({ jkt, jti, expiresAt: sql`now() + interval '121 seconds'` })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return rows.length !== 0;
}

export async function readFirstPartyRefresh(tx: UtsDb, tokenHash: Uint8Array, lock = false) {
  const query = tx
    .select({
      id: refreshGrants.id,
      accountId: refreshGrants.accountId,
      deviceSessionId: refreshGrants.deviceSessionId,
      clientId: refreshGrants.clientId,
      clientClass: refreshGrants.clientClass,
      parentId: refreshGrants.parentGrantId,
      idleExpiresAt: refreshGrants.idleExpiresAt,
      jkt: refreshGrants.dpopJkt,
      scopes: refreshGrants.allowedScopes,
      orgId: refreshGrants.orgId,
      selectedSsoConnection: refreshGrants.selectedSsoConnection,
      selectedSsoOrganization: refreshGrants.selectedSsoOrganization,
      selectedSsoActivation: refreshGrants.selectedSsoActivation,
      createdAt: refreshGrants.createdAt,
      expiresAt: refreshGrants.expiresAt,
      deadline: sql<string>`least(${refreshGrants.expiresAt}, ${refreshGrants.idleExpiresAt})::text`,
      revision: refreshGrants.widgetRevision,
      authTime: deviceSessions.authTime,
      amr: deviceSessions.amr,
      live: sql<boolean>`(${and(
        eq(refreshGrants.status, 'active'),
        eq(deviceSessions.status, 'active'),
        eq(accounts.status, 'active'),
        gt(refreshGrants.expiresAt, sql`now()`),
        gt(refreshGrants.idleExpiresAt, sql`now()`)
      )})`,
      orgAllowed: sql<boolean>`(${refreshGrants.orgId} IS NULL OR (
      ${orgMemberships.status} IS NOT DISTINCT FROM 'active'
      AND (${orgSsoPolicies.enforcement} IS DISTINCT FROM 'required' OR EXISTS (
        SELECT 1 FROM ${ssoConnections}
        WHERE ${ssoConnections.orgId} = ${refreshGrants.orgId}
          AND ${ssoConnections.status} = 'active'
          AND ${ssoConnections.workosConnectionId} = ${refreshGrants.selectedSsoConnection}
          AND ${ssoConnections.workosOrganizationId} = ${refreshGrants.selectedSsoOrganization}
          AND ${ssoConnections.selectedSsoActivation} = ${refreshGrants.selectedSsoActivation}
      ))
    ))`,
      role: orgMemberships.role,
      due: sql<boolean>`${refreshGrants.lastUsedAt} < now() - interval '1 hour'`,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .leftJoin(
      orgMemberships,
      and(
        eq(orgMemberships.orgId, refreshGrants.orgId),
        eq(orgMemberships.accountId, refreshGrants.accountId)
      )
    )
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, refreshGrants.orgId))
    .where(sql`${refreshGrants.tokenHash} = ${tokenHash}`);
  const [row] = await (lock ? query.for('no key update', { of: refreshGrants }) : query);
  return row;
}

export async function readThirdPartyRefresh(tx: UtsDb, tokenHash: Uint8Array, lock: boolean) {
  const query = tx
    .select({
      id: thirdPartyGrantFamilies.id,
      clientId: thirdPartyGrantFamilies.clientId,
      accountId: thirdPartyGrantFamilies.accountId,
      orgId: thirdPartyGrantFamilies.orgId,
      scopes: thirdPartyGrantFamilies.scopes,
      authTime: thirdPartyGrantFamilies.authTime,
      amr: thirdPartyGrantFamilies.amr,
      browserSessionId: thirdPartyGrantFamilies.selectedSsoBrowserSessionId,
      issuedAt: thirdPartyRefreshTokens.issuedAt,
      expiresAt: thirdPartyGrantFamilies.expiresAt,
      deadline: sql<string>`least(${thirdPartyGrantFamilies.expiresAt}, ${thirdPartyRefreshTokens.idleExpiresAt})::text`,
      live: sql<boolean>`(${thirdPartyRefreshTokens.idleExpiresAt} > now()
      AND ${thirdPartyGrantFamilies.status} = 'active'
      AND ${thirdPartyGrantFamilies.expiresAt} > now()
      AND ${thirdPartyConsents.status} = 'active'
      AND ${accounts.status} = 'active'
      AND (SELECT client.status FROM ${thirdPartyClients} AS client WHERE client.client_id = ${thirdPartyGrantFamilies.clientId}) = 'active'
      AND (${thirdPartyGrantFamilies.orgId} IS NULL OR (
        (SELECT membership.status FROM ${orgMemberships} AS membership
          WHERE membership.org_id = ${thirdPartyGrantFamilies.orgId} AND membership.account_id = ${thirdPartyGrantFamilies.accountId}) IS NOT DISTINCT FROM 'active'
        AND ((SELECT policy.enforcement FROM ${orgSsoPolicies} AS policy
          WHERE policy.org_id = ${thirdPartyGrantFamilies.orgId}) IS DISTINCT FROM 'required' OR EXISTS (
          SELECT 1 FROM ${ssoConnections}
          WHERE ${ssoConnections.orgId} = ${thirdPartyGrantFamilies.orgId}
            AND ${ssoConnections.status} = 'active'
            AND ${ssoConnections.workosConnectionId} = ${thirdPartyGrantFamilies.selectedSsoConnection}
            AND ${ssoConnections.workosOrganizationId} = ${thirdPartyGrantFamilies.selectedSsoOrganization}
        ))
      )))`,
    })
    .from(thirdPartyRefreshTokens)
    .innerJoin(
      thirdPartyGrantFamilies,
      eq(thirdPartyGrantFamilies.id, thirdPartyRefreshTokens.familyId)
    )
    .innerJoin(thirdPartyConsents, eq(thirdPartyConsents.id, thirdPartyGrantFamilies.consentId))
    .innerJoin(accounts, eq(accounts.id, thirdPartyGrantFamilies.accountId))
    .where(sql`${thirdPartyRefreshTokens.tokenHash} = ${tokenHash}`);
  const [row] = await (lock
    ? query.for('update', { of: [thirdPartyRefreshTokens, thirdPartyGrantFamilies] })
    : query);
  return row;
}
