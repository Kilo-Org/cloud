import type { SelectedOrganizationMobileCurrentRequest } from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, deviceSessions, refreshGrants } from '../db/schema';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../sso-authority/ports';
import {
  authorityAnswerFenced,
  selectedOrgAuthorityIsCurrent,
  subjectAuthorityHeld,
} from './selected-sso';

export function selectedOrganizationMobileCurrent(
  env: { IDENTITY_STORE?: Pick<Hyperdrive, 'connectionString'> },
  ctx: WaitUntil,
  ports: AuthorityPorts
) {
  const connectionString = env.IDENTITY_STORE?.connectionString;
  if (connectionString === undefined) return undefined;
  return async (request: SelectedOrganizationMobileCurrentRequest) => {
    const { subject, grantId, clientId, organizationId, scope } = request;
    // The scope carries the selected organization's proof even where its policy is optional.
    const authority = await resolveOrgAuthorityOrNull(ports, subject, organizationId, {
      requireSsoAuthority: true,
    });
    return withIdentityStore(connectionString, ctx, store =>
      store.transaction(async tx => {
        // The user's own hold and the local account answer first: a prepared credential removal
        // makes the grant not current at once, and a blocked account never is.
        if (await subjectAuthorityHeld(tx, subject)) return { current: false };
        // Read-only current check: a fenced (stale) answer reads as not current, never throws.
        if (await authorityAnswerFenced(tx, subject, authority)) return { current: false };
        const [source] = await tx
          .select({
            connection: refreshGrants.selectedSsoConnection,
            organization: refreshGrants.selectedSsoOrganization,
          })
          .from(refreshGrants)
          .innerJoin(deviceSessions, eq(deviceSessions.id, refreshGrants.deviceSessionId))
          .innerJoin(
            accounts,
            and(eq(accounts.id, refreshGrants.accountId), eq(accounts.status, 'active'))
          )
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
