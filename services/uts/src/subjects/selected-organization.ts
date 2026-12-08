import type { SelectedOrganizationMobileCurrentRequest } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { deviceSessions, refreshGrants } from '../db/schema';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import { selectedOrgAuthorityIsCurrent } from './selected-sso';

export function selectedOrganizationMobileCurrent(
  env: { IDENTITY_STORE?: Pick<Hyperdrive, 'connectionString'> },
  ctx: WaitUntil,
  ports: AuthorityPorts
) {
  const connectionString = env.IDENTITY_STORE?.connectionString;
  if (connectionString === undefined) return undefined;
  return async (request: SelectedOrganizationMobileCurrentRequest) => {
    const { subject, grantId, clientId, organizationId, scope } = request;
    const authority = await resolveOrgAuthorityOrNull(ports, subject, organizationId);
    return withIdentityStore(connectionString, ctx, store =>
      store.transaction(async tx => {
        const [source] = await tx
          .select({
            connection: refreshGrants.selectedSsoConnection,
            organization: refreshGrants.selectedSsoOrganization,
          })
          .from(refreshGrants)
          .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
          .where(
            and(
              eq(refreshGrants.id, grantId),
              eq(refreshGrants.accountId, subject),
              eq(refreshGrants.clientId, clientId),
              eq(refreshGrants.orgId, organizationId),
              sql`${refreshGrants.allowedScopes} = array[${scope}::text]`,
              eq(refreshGrants.status, 'active'),
              sql`now() < least(${refreshGrants.idleExpiresAt}, ${refreshGrants.expiresAt})`,
              eq(deviceSessions.status, 'active'),
              eq(deviceSessions.accountId, subject)
            )
          )
          .for('share', { noWait: true });
        return {
          current: source !== undefined && selectedOrgAuthorityIsCurrent(authority, source),
        };
      })
    );
  };
}
