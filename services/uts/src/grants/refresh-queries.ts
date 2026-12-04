import { type UtsOrgRole, utsScopeEntry } from '@kilocode/uts-contracts';
import { and, eq, gt, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  dpopProofs,
  orgMemberships,
  orgSsoPolicies,
  refreshGrants,
  thirdPartyClients,
  thirdPartyConsents,
  thirdPartyGrantFamilies,
  thirdPartyRefreshTokens,
} from '../db/schema';

export type ScopedRefresh = { scopes: readonly string[] | null; resources: readonly string[] | null };

export function selectTokenScopes(
  allowed: string[],
  { scopes, resources }: ScopedRefresh,
  role?: UtsOrgRole | null
): { outcome: 'ok'; scopes: string[]; audiences: string[] } | { outcome: 'invalid_scope' | 'invalid_target' } {
  const chosen = scopes === null
    ? resources === null
      ? allowed
      : allowed.filter(scope => resources.includes(scope.slice(0, scope.indexOf(':'))))
    : [...scopes];
  const audiences = chosen.map(scope => scope.slice(0, scope.indexOf(':')));
  if (resources !== null && (
    audiences.some(audience => !resources.includes(audience)) ||
    resources.some(resource => !audiences.includes(resource))
  )) return { outcome: 'invalid_target' };
  if (chosen.length === 0 || chosen.length > 8 || new Set(chosen).size !== chosen.length) {
    return { outcome: 'invalid_scope' };
  }
  if (chosen.some(scope => !allowed.includes(scope)) || (role !== undefined && !roleAllowsScopes(chosen, role))) {
    return { outcome: 'invalid_scope' };
  }
  return { outcome: 'ok', scopes: chosen, audiences };
}

export function roleAllowsScopes(scopes: readonly string[], role: UtsOrgRole | null): boolean {
  return scopes.every(scope => {
    const subject = utsScopeEntry(scope)?.subjects;
    return subject?.kind !== 'org_member' || subject.roles === 'any' || (role !== null && subject.roles.includes(role));
  });
}

export async function consumeProof(tx: UtsDb, jkt: Buffer, jti: string): Promise<boolean> {
  const rows = await tx.insert(dpopProofs)
    .values({ jkt, jti, expiresAt: sql`now() + interval '121 seconds'` })
    .onConflictDoNothing({ target: [dpopProofs.jkt, dpopProofs.jti] })
    .returning({ jti: dpopProofs.jti });
  return rows.length !== 0;
}

export async function readFirstPartyRefresh(tx: UtsDb, tokenHash: Uint8Array) {
  const [row] = await tx.select({
    id: refreshGrants.id,
    accountId: refreshGrants.accountId,
    deviceSessionId: refreshGrants.deviceSessionId,
    clientId: refreshGrants.clientId,
    jkt: refreshGrants.dpopJkt,
    scopes: refreshGrants.allowedScopes,
    orgId: refreshGrants.orgId,
    createdAt: refreshGrants.createdAt,
    expiresAt: refreshGrants.expiresAt,
    deadline: sql<string>`least(${refreshGrants.expiresAt}, ${refreshGrants.idleExpiresAt})`,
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
      AND (${orgSsoPolicies.enforcement} IS DISTINCT FROM 'required' OR 'sso' = ANY(${deviceSessions.amr}))
    ))`,
    role: orgMemberships.role,
    due: sql<boolean>`${refreshGrants.lastUsedAt} < now() - interval '1 hour'`,
  }).from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .leftJoin(orgMemberships, and(eq(orgMemberships.orgId, refreshGrants.orgId), eq(orgMemberships.accountId, refreshGrants.accountId)))
    .leftJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, refreshGrants.orgId))
    .where(sql`${refreshGrants.tokenHash} = ${tokenHash}`);
  return row;
}

export async function readThirdPartyRefresh(tx: UtsDb, tokenHash: Uint8Array, lock: boolean) {
  const query = tx.select({
    id: thirdPartyGrantFamilies.id,
    clientId: thirdPartyGrantFamilies.clientId,
    accountId: thirdPartyGrantFamilies.accountId,
    orgId: thirdPartyGrantFamilies.orgId,
    scopes: thirdPartyGrantFamilies.scopes,
    authTime: thirdPartyGrantFamilies.authTime,
    amr: thirdPartyGrantFamilies.amr,
    issuedAt: thirdPartyRefreshTokens.issuedAt,
    expiresAt: thirdPartyGrantFamilies.expiresAt,
    deadline: sql<string>`least(${thirdPartyGrantFamilies.expiresAt}, ${thirdPartyRefreshTokens.idleExpiresAt})`,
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
          WHERE policy.org_id = ${thirdPartyGrantFamilies.orgId}) IS DISTINCT FROM 'required' OR 'sso' = ANY(${thirdPartyGrantFamilies.amr}))
      )))`,
  }).from(thirdPartyRefreshTokens)
    .innerJoin(thirdPartyGrantFamilies, eq(thirdPartyGrantFamilies.id, thirdPartyRefreshTokens.familyId))
    .innerJoin(thirdPartyConsents, eq(thirdPartyConsents.id, thirdPartyGrantFamilies.consentId))
    .innerJoin(accounts, eq(accounts.id, thirdPartyGrantFamilies.accountId))
    .where(sql`${thirdPartyRefreshTokens.tokenHash} = ${tokenHash}`);
  const [row] = await (lock ? query.for('update', { of: [thirdPartyRefreshTokens, thirdPartyGrantFamilies] }) : query);
  return row;
}
