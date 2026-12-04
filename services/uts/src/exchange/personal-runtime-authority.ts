import { KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE } from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, lte, or, sql } from 'drizzle-orm';
import { auditClientId, writeAuditEvent } from '../audit/write';
import { IdentityStoreError, type UtsDb } from '../db/client';
import {
  accounts, authorityHolds, deviceSessions, orgMemberships, refreshGrants, revocations,
  runtimeDelegationRevokedKeys as revokedKeys, ssoConnections, webOrganizationAuthorityHolds,
} from '../db/schema';
import type { DelegatedExchangeInput, DelegatedExchangeResult } from '../grants/store';

type Exchange = Omit<DelegatedExchangeInput, 'subjectIssuedAt' | 'clientKind'> & { subjectIssuedAt: string };
type GrantAuthority = {
  boundOrg: string | null;
  live: boolean;
  scopeHeld: boolean;
  connection: string | null;
  organization: string | null;
  activation: string | null;
};

export const grantIdentity = (input: Pick<Exchange, 'grantId' | 'accountId' | 'clientId'>) => and(
  eq(refreshGrants.id, input.grantId), eq(refreshGrants.accountId, input.accountId),
  eq(refreshGrants.clientId, input.clientId)
);

export const activeGrant = () => and(
  eq(refreshGrants.status, 'active'), gt(refreshGrants.expiresAt, sql`now()`),
  gt(refreshGrants.idleExpiresAt, sql`now()`), eq(deviceSessions.status, 'active')
);

export async function leaseAuthority(tx: UtsDb, accountId: string, issuedAt: string, kid: string, deadline: string) {
  const { rows: [result] } = await tx.execute<{ active: boolean }>(sql`
    select ${deadline}::timestamptz > clock_timestamp()
      and not exists (select 1 from ${revokedKeys} where ${revokedKeys.kid} = ${kid})
      and not exists (select 1 from ${accounts} where ${accounts.id} = ${accountId}
        and ${accounts.revokedBefore} >= ${issuedAt}::timestamptz)
      and not exists (select 1 from ${revocations} where ${revocations.kind} = 'subject'
        and ${revocations.subjectId} = ${accountId}
        and ${revocations.revokedBefore} >= ${issuedAt}::timestamptz) as active
  `);
  return result.active;
}

export async function grantAuthority(tx: UtsDb, input: Pick<Exchange, 'grantId' | 'accountId' | 'clientId' | 'orgId' | 'subjectScope' | 'scope'>): Promise<GrantAuthority | undefined> {
  const [grant] = await tx.select({
    boundOrg: refreshGrants.orgId,
    live: sql<boolean>`(${activeGrant()}) and ${accounts.status} = 'active'
      and ${refreshGrants.orgId} is not distinct from ${input.orgId}::uuid`,
    scopeHeld: sql<boolean>`${input.subjectScope} = any(${refreshGrants.allowedScopes})`,
    connection: refreshGrants.selectedSsoConnection,
    organization: refreshGrants.selectedSsoOrganization,
    activation: refreshGrants.selectedSsoActivation,
  }).from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(grantIdentity(input));
  return grant && { ...grant, scopeHeld: grant.scopeHeld && input.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
    input.subjectScope === 'kilo-api:cloud-agent.sessions.write' };
}

export async function selectedOrgCurrent(
  tx: UtsDb,
  { clientId, accountId, orgId }: Pick<Exchange, 'clientId' | 'accountId' | 'orgId'>,
  grant: GrantAuthority | undefined
) {
  if (clientId !== 'kilo-extension' || orgId === null) return true;
  if (grant === undefined || grant.boundOrg !== orgId || grant.connection === null ||
      grant.organization === null || grant.activation === null) return false;
  const { rows: [lock] } = await tx.execute<{ available: boolean }>(sql`
    select pg_try_advisory_xact_lock_shared(hashtextextended('uts.subject:' || ${accountId}, 0))
      and pg_try_advisory_xact_lock_shared(hashtextextended('uts.organization:' || ${orgId}::uuid::text, 0))
      and not exists (select 1 from ${authorityHolds} where ${authorityHolds.subject} = ${accountId} and ${authorityHolds.state} = 'prepared')
      and not exists (select 1 from ${webOrganizationAuthorityHolds}
        where ${webOrganizationAuthorityHolds.orgId} = ${orgId} and ${webOrganizationAuthorityHolds.state} = 'prepared') as available
  `);
  if (!lock.available) throw new IdentityStoreError('retryable', {
    sqlState: '40001', constraint: undefined, table: undefined, systemCode: undefined,
  });
  const [current] = await tx.select({ id: ssoConnections.id }).from(ssoConnections)
    .innerJoin(orgMemberships, eq(orgMemberships.orgId, ssoConnections.orgId))
    .innerJoin(accounts, eq(accounts.id, orgMemberships.accountId))
    .where(and(
      eq(ssoConnections.orgId, orgId), eq(ssoConnections.workosConnectionId, grant.connection),
      eq(ssoConnections.workosOrganizationId, grant.organization), eq(ssoConnections.selectedSsoActivation, grant.activation),
      eq(ssoConnections.status, 'active'), eq(orgMemberships.accountId, accountId),
      eq(orgMemberships.status, 'active'), eq(accounts.status, 'active'),
    )).for('share', { noWait: true });
  return current !== undefined;
}

export async function personalExchange(tx: UtsDb, input: Exchange): Promise<DelegatedExchangeResult> {
  if (!Number.isInteger(input.lifetimeSeconds) || input.lifetimeSeconds < 1 || input.lifetimeSeconds > 300) {
    throw new IdentityStoreError('permanent', {
      sqlState: '22023', constraint: undefined, table: undefined, systemCode: undefined,
    });
  }
  const grant = await grantAuthority(tx, input);
  if (!await selectedOrgCurrent(tx, input, grant)) return { outcome: 'invalid_grant' };
  let refusal: 'invalid_grant' | 'invalid_scope' | null = null;
  if (!grant?.live) {
    refusal = 'invalid_grant';
  } else {
    const { rows: [revocation] } = await tx.execute<{ revoked: boolean }>(sql`
      select exists (select 1 from ${revocations} where
        (${revocations.kind} = 'subject' and ${revocations.subjectId} = ${input.accountId}
          and date_trunc('second', ${revocations.revokedBefore}) >= ${input.subjectIssuedAt}::timestamptz)
        or (${revocations.kind} = 'kid' and ${revocations.subjectId} = ${input.subjectKid})) as revoked
    `);
    if (revocation.revoked) refusal = 'invalid_grant';
    else if (!grant.scopeHeld) refusal = 'invalid_scope';
  }
  const common = {
    environment: input.environment, classUid: 6003, activityId: 1, accountId: input.accountId,
  };
  if (refusal !== null) {
    const [claimed] = await tx.update(refreshGrants).set({ deniedAuditedAt: sql`now()` })
      .where(and(eq(refreshGrants.id, input.grantId), or(isNull(refreshGrants.deniedAuditedAt),
        lte(refreshGrants.deniedAuditedAt, sql`now() - interval '1 minute'`))))
      .returning({ id: refreshGrants.id });
    if (claimed !== undefined) {
      await writeAuditEvent(tx, {
        ...common, type: 'ai.kilo.uts.token.exchange_refused', outcome: 'denied', outcomeDetail: refusal,
        attributes: {
          grantType: 'token_exchange', clientId: await auditClientId(input.clientId), clientKind: 'first_party',
          grantId: input.grantId, actor: input.actor, subjectTokenRef: input.subjectTokenId, scopes: [input.scope],
        },
      });
    }
    return { outcome: refusal };
  }
  const tokenId = crypto.randomUUID();
  await writeAuditEvent(tx, {
    ...common, type: 'ai.kilo.uts.token.exchanged', outcome: 'success',
    attributes: {
      grantType: 'token_exchange', clientId: await auditClientId(input.clientId), clientKind: 'first_party',
      grantId: input.grantId, actor: input.actor, subjectTokenRef: input.subjectTokenId,
      subjectScope: input.subjectScope, scopes: [input.scope], tokenRefs: [tokenId],
      audiences: [KILO_GATEWAY_AUDIENCE], tokenLifetimeSeconds: [String(input.lifetimeSeconds)], org: input.orgId,
    },
  });
  return { outcome: 'issued', tokenId };
}
