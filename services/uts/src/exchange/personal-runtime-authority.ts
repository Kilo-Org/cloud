import {
  isRuntimeDelegationScopePair,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_MOBILE_CLIENT_ID,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import type { UtsDb } from '../db/client';
import {
  accounts,
  deviceSessions,
  refreshGrants,
  runtimeDelegationRevokedKeys as revokedKeys,
} from '../db/schema';
import { MOBILE_SILENT_ORG_SCOPES, mobileSilentOrgAuthority } from '../grants/first-party-refresh';
import { personalGrantSsoAllows, type PersonalGrantSso } from '../grants/personal-sso';
import { roleAllowsScopes } from '../grants/refresh-queries';
import type { DelegatedExchangeInput } from '../grants/store';
import type { OrgAuthorityAnswer } from '../sso-authority/ports';
import { refreshGrantLivenessSql, subjectRevocationFenceSql } from '../subjects/predicates';
import { selectedOrgAuthorityIsCurrent } from '../subjects/selected-sso';

type Exchange = DelegatedExchangeInput;
type GrantAuthority = {
  boundOrg: string | null;
  parentId: string | null;
  scopes: readonly string[];
  deviceAmr: readonly string[];
  connection: string | null;
  organization: string | null;
};

/** Only a primary mobile grant can back an org subject without itself binding that org. */
export function grantOrgMatches(
  input: Pick<Exchange, 'orgId' | 'clientId' | 'subjectScope'>,
  grant: GrantAuthority
) {
  if (grant.boundOrg === (input.orgId?.toLowerCase() ?? null)) return true;
  return (
    grant.boundOrg === null &&
    input.orgId !== null &&
    input.clientId === KILO_MOBILE_CLIENT_ID &&
    grant.parentId === null &&
    MOBILE_SILENT_ORG_SCOPES.includes(input.subjectScope) &&
    grant.scopes.includes(KILO_API_PROFILE_READ_SCOPE) &&
    grant.scopes.includes(input.subjectScope)
  );
}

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
) {
  const [grant] = await tx
    .select({
      boundOrg: refreshGrants.orgId,
      live: sql<boolean>`(${activeGrant()}) and ${accounts.status} = 'active'`,
      scopes: refreshGrants.allowedScopes,
      connection: refreshGrants.selectedSsoConnection,
      organization: refreshGrants.selectedSsoOrganization,
      parentId: refreshGrants.parentGrantId,
      deviceAmr: deviceSessions.amr,
    })
    .from(refreshGrants)
    .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
    .innerJoin(accounts, eq(accounts.id, refreshGrants.accountId))
    .where(grantIdentity(input));
  return (
    grant && {
      ...grant,
      live: grant.live && grantOrgMatches(input, grant),
      // Renewable runtime exchanges are limited to the delegated-scope pair mapped by
      // uts.delegated_scopes (kilo-api:cloud-agent.sessions.write -> kilo-gateway:inference)
      // and pinned on runtime_delegations.scope; rechecked on lease renewal and rotation.
      scopeHeld:
        grant.scopes.includes(input.subjectScope) &&
        isRuntimeDelegationScopePair({
          subjectScope: input.subjectScope,
          targetScope: input.scope,
        }),
    }
  );
}

export function selectedOrgCurrent(
  authority: OrgAuthorityAnswer | null,
  { orgId, grantId, subjectScope }: Pick<Exchange, 'orgId' | 'grantId' | 'subjectScope'>,
  grant: GrantAuthority | undefined,
  personal: PersonalGrantSso
) {
  if (orgId === null) return true;
  if (grant === undefined) return false;
  if (grant.boundOrg !== null)
    return (
      grant.boundOrg === orgId.toLowerCase() && selectedOrgAuthorityIsCurrent(authority, grant)
    );

  // grantOrgMatches admitted a silent-org subject. Its personal grant must still pass
  // both halves of personal SSO, even if the selected organization is open.
  const org = mobileSilentOrgAuthority(orgId, authority, grant.deviceAmr, grant);
  return (
    typeof org !== 'string' &&
    roleAllowsScopes([subjectScope], org.role) &&
    personalGrantSsoAllows(personal, grant, {
      flow: 'delegated_exchange',
      clientKind: 'first_party',
      grantId,
    })
  );
}
