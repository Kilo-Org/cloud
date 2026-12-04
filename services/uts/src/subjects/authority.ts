import { and, eq } from 'drizzle-orm';
import type { IdentityStore } from '../db/client';
import { accounts, orgMemberships, ssoConnections } from '../db/schema';

/**
 * The authority check behind the legacy bridge's SSO provenance and the browser replies'
 * `sso_app_organization` (design 5.8). The web app verified a WorkOS sign-in server-side and names
 * its connection and organization; UTS accepts them only when its own authority data (the
 * `sso-organization` and `membership` syncs) maps that connection to that WorkOS organization,
 * whose `externalId` is an app organization, and the active account holds an active membership
 * there. Nothing is taken from a cookie claim.
 *
 * * `verified`: the app organization the sign-in counts for.
 * * `unverified`: any check failed; the caller goes on without SSO provenance and the field stays
 *   absent. A store failure throws, and the caller decides (the bridge answers 503).
 */
export type SsoAuthorityResult =
  | { status: 'verified'; appOrganizationId: string }
  | { status: 'unverified' };

export type SsoAuthorityCheck = (input: {
  subject: string;
  workosConnectionId: string;
  workosOrganizationId: string;
}) => Promise<SsoAuthorityResult>;

export function identityStoreSsoAuthority(store: IdentityStore): SsoAuthorityCheck {
  return async input => {
    const [row] = await store.drizzle(db =>
      db
        .select({ orgId: ssoConnections.orgId })
        .from(ssoConnections)
        .innerJoin(orgMemberships, eq(orgMemberships.orgId, ssoConnections.orgId))
        .innerJoin(accounts, eq(accounts.id, orgMemberships.accountId))
        .where(
          and(
            eq(orgMemberships.accountId, input.subject),
            eq(ssoConnections.workosConnectionId, input.workosConnectionId),
            eq(ssoConnections.workosOrganizationId, input.workosOrganizationId),
            eq(ssoConnections.status, 'active'),
            eq(orgMemberships.status, 'active'),
            eq(accounts.status, 'active')
          )
        )
    );
    return row
      ? { status: 'verified', appOrganizationId: row.orgId }
      : { status: 'unverified' };
  };
}
