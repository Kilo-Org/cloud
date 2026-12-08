import { and, eq, sql } from 'drizzle-orm';
import type {
  UtsOrgsListResponse,
  UtsSsoMisconfiguredReason,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { orgMemberships, orgSsoPolicies, ssoConnections, ssoDomains } from '../db/schema';
import type { OrgsDirectory, SsoAuthority } from './ports';

/**
 * Development-only SSO authority and organization directory, read from the identity store's own
 * mirror so a local end-to-end run works without a Web deployment. Only `src/dev.ts` wires it, and
 * only when no stand-in STS serves the real routes (`UTS_DEV_REAL_STS`); it is deleted with the
 * mirror in PR 4.
 */

const misconfigured = (reason: UtsSsoMisconfiguredReason): UtsSsoResolveResponse => ({
  outcome: 'misconfigured',
  reason,
});
const notFound = { outcome: 'not_found' } as const;

/** The mirror's authority for one app organization, as Web answers it for a live read. */
async function organizationAuthority(
  connectionString: string,
  context: WaitUntil,
  appOrganizationId: string
): Promise<UtsSsoResolveResponse> {
  return await withIdentityStore(connectionString, context, store =>
    store.drizzle(async db => {
      const orgId = appOrganizationId.toLowerCase();
      const [policy] = await db
        .select({ enforcement: orgSsoPolicies.enforcement })
        .from(orgSsoPolicies)
        .where(eq(orgSsoPolicies.orgId, orgId));
      const connections = await db
        .select({
          workosConnectionId: ssoConnections.workosConnectionId,
          workosOrganizationId: ssoConnections.workosOrganizationId,
        })
        .from(ssoConnections)
        .where(and(eq(ssoConnections.orgId, orgId), eq(ssoConnections.status, 'active')));
      const domains = await db
        .select({ domain: ssoDomains.domain })
        .from(ssoDomains)
        .where(and(eq(ssoDomains.orgId, orgId), eq(ssoDomains.status, 'verified')))
        .orderBy(ssoDomains.domain);
      if (connections.length === 0) {
        return policy?.enforcement === 'required'
          ? misconfigured('workos_organization_missing')
          : notFound;
      }
      if (connections.length > 1) return misconfigured('multiple_connections');
      const [connection] = connections;
      if (connection.workosOrganizationId === null)
        return misconfigured('workos_organization_missing');
      return {
        outcome: 'ok',
        appOrganizationId: orgId,
        orgName: `Organization ${orgId.slice(0, 8)}`,
        workosOrganizationId: connection.workosOrganizationId,
        workosConnectionIds: [connection.workosConnectionId],
        workosConnectionId: connection.workosConnectionId,
        verifiedDomains: domains.map(row => row.domain),
        enforcement: policy?.enforcement === 'required' ? 'required' : 'optional',
      } as const;
    })
  );
}

/** The mirror's answer for one request: the same questions Web answers from its live policy. */
async function resolve(
  connectionString: string,
  context: WaitUntil,
  input: UtsSsoResolveRequest
): Promise<UtsSsoResolveResponse> {
  if (input.kind === 'organization')
    return await organizationAuthority(connectionString, context, input.appOrganizationId);
  if (input.kind === 'domain') {
    const holders = await withIdentityStore(connectionString, context, store =>
      store.drizzle(async db => {
        const rows = await db
          .select({ orgId: ssoDomains.orgId })
          .from(ssoDomains)
          .where(
            and(
              eq(ssoDomains.domain, input.domain.toLowerCase()),
              eq(ssoDomains.status, 'verified')
            )
          )
          .limit(2);
        return rows;
      })
    );
    if (holders.length === 0) return notFound;
    if (holders.length > 1) return misconfigured('ambiguous_domain');
    const holdersPolicy = await withIdentityStore(connectionString, context, store =>
      store.drizzle(async db => {
        const [policy] = await db
          .select({ enforcement: orgSsoPolicies.enforcement })
          .from(orgSsoPolicies)
          .where(eq(orgSsoPolicies.orgId, holders[0].orgId));
        return policy;
      })
    );
    if (holdersPolicy?.enforcement !== 'required') return notFound;
    // A required policy answers with its organization's whole authority, including the reason it
    // cannot be applied, exactly as the live route does.
    return await organizationAuthority(connectionString, context, holders[0].orgId);
  }
  const connection = await withIdentityStore(connectionString, context, store =>
    store.drizzle(async db => {
      const [row] = await db
        .select({ orgId: ssoConnections.orgId })
        .from(ssoConnections)
        .where(
          and(
            eq(ssoConnections.workosConnectionId, input.workosConnectionId),
            eq(ssoConnections.status, 'active')
          )
        );
      return row;
    })
  );
  if (connection === undefined) return notFound;
  const authority = await organizationAuthority(connectionString, context, connection.orgId);
  if (authority.outcome !== 'ok') return authority;
  if (
    !authority.workosConnectionIds.includes(input.workosConnectionId) ||
    authority.verifiedDomains.length === 0
  )
    return misconfigured('connection_organization_mismatch');
  return authority;
}

/** The development SSO authority: the identity store's mirror, never a Web call. */
export function devSsoAuthority(connectionString: string, context: WaitUntil): SsoAuthority {
  return async input => await resolve(connectionString, context, input);
}

/**
 * The development organization directory: every active organization membership of the account,
 * which is what the local end-to-end run's consent picker offers. The mirror holds no
 * organization name, so each row names its id.
 */
export function devOrgsDirectory(connectionString: string, context: WaitUntil): OrgsDirectory {
  return async input => {
    const organizations = await withIdentityStore(connectionString, context, store =>
      store.drizzle(async db => {
        const { rows } = await db.execute<{
          id: string;
          role: 'owner' | 'admin' | 'member' | 'billing_manager';
          sso_enforcement: 'off' | 'optional' | 'required' | null;
        }>(sql`
          SELECT m.org_id::text AS id, m.role::text AS role,
            p.enforcement::text AS sso_enforcement
          FROM ${orgMemberships} m
          LEFT JOIN ${orgSsoPolicies} p ON p.org_id = m.org_id
          WHERE m.account_id = ${input.appUserId} AND m.status = 'active'
            ${input.appOrganizationId === undefined ? sql`` : sql`AND m.org_id = ${input.appOrganizationId}::uuid`}
          ORDER BY m.org_id
        `);
        return rows;
      })
    );
    return {
      outcome: 'ok',
      organizations: organizations.map(row => ({
        id: row.id,
        name: `Organization ${row.id.slice(0, 8)}`,
        role: row.role,
        ssoEnforcement: row.sso_enforcement ?? 'off',
      })),
    } satisfies UtsOrgsListResponse;
  };
}
