import { isRuntimeDelegationScopePair } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  refreshGrants,
  runtimeDelegationRevokedKeys as revokedKeys,
} from '../db/schema';
import type { DelegatedExchangeInput } from '../grants/store';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import { refreshGrantLivenessSql, subjectRevocationFenceSql } from '../subjects/predicates';
import { selectedOrgAuthorityIsCurrent } from '../subjects/selected-sso';

type Exchange = DelegatedExchangeInput;
type GrantAuthority = {
  boundOrg: string | null;
  live: boolean;
  scopeHeld: boolean;
  connection: string | null;
  organization: string | null;
  activation: string | null;
};

export const grantIdentity = (input: Pick<Exchange, 'grantId' | 'accountId' | 'clientId'>) =>
  and(
    eq(refreshGrants.id, input.grantId),
    eq(refreshGrants.accountId, input.accountId),
    eq(refreshGrants.clientId, input.clientId)
  );

export const activeGrant = () =>
  refreshGrantLivenessSql({
    status: refreshGrants.status,
    deviceStatus: deviceSessions.status,
    expiresAt: refreshGrants.expiresAt,
    idleExpiresAt: refreshGrants.idleExpiresAt,
  });

export async function leaseAuthority(
  tx: UtsDb,
  accountId: string,
  issuedAt: string,
  kid: string,
  deadline: string
) {
  const {
    rows: [result],
  } = await tx.execute<{ active: boolean }>(sql`
    select ${deadline}::timestamptz > clock_timestamp()
      and not exists (select 1 from ${revokedKeys} where ${revokedKeys.kid} = ${kid})
      and ${subjectRevocationFenceSql(sql`${accountId}`, sql`${issuedAt}::timestamptz`)} as active
  `);
  return result.active;
}

export async function grantAuthority(
  tx: UtsDb,
  input: Pick<Exchange, 'grantId' | 'accountId' | 'clientId' | 'orgId' | 'subjectScope' | 'scope'>
): Promise<GrantAuthority | undefined> {
  const [grant] = await tx
    .select({
      boundOrg: refreshGrants.orgId,
      live: sql<boolean>`(${activeGrant()}) and ${accounts.status} = 'active'
      and ${refreshGrants.orgId} is not distinct from ${input.orgId}::uuid`,
      scopeHeld: sql<boolean>`${input.subjectScope} = any(${refreshGrants.allowedScopes})`,
      connection: refreshGrants.selectedSsoConnection,
      organization: refreshGrants.selectedSsoOrganization,
      activation: refreshGrants.selectedSsoActivation,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(grantIdentity(input));
  return (
    grant && {
      ...grant,
      // Renewable runtime exchanges are limited to the delegated-scope pair mapped by
      // uts.delegated_scopes (kilo-api:cloud-agent.sessions.write -> kilo-gateway:inference)
      // and pinned on runtime_delegations.scope; rechecked on lease renewal and rotation.
      scopeHeld:
        grant.scopeHeld &&
        isRuntimeDelegationScopePair({
          subjectScope: input.subjectScope,
          targetScope: input.scope,
        }),
    }
  );
}

export function selectedOrgCurrent(
  authority: OrgAuthorityAnswer | null,
  { orgId }: Pick<Exchange, 'orgId'>,
  grant: GrantAuthority | undefined
) {
  if (orgId === null) return true;
  if (grant === undefined || grant.boundOrg !== orgId.toLowerCase()) return false;
  return selectedOrgAuthorityIsCurrent(authority, grant);
}
