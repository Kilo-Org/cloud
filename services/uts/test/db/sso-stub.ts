import type {
  OrgRoleSchema,
  SsoEnforcement,
  UtsOrgsListResponse,
  UtsSsoResolveRequest,
  UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import type { z } from 'zod';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';

/**
 * The organization authority as Web answers it, read from the identity store's own mirror by the
 * test's owner connection. PR 2a stopped reading the mirror on the AuthN paths, so a test that
 * still seeds `sso_connections`, `sso_domains` and `org_sso_policies` answers through this port
 * exactly as the live route would: a required policy serves a domain, a connection serves the
 * organization its policy names, and an optional organization serves only by id or connection.
 */

const organizationName = (id: string) => `Organization ${id.slice(0, 8)}`;

async function authorityOfOrganization(
  owner: pg.Client,
  appOrganizationId: string
): Promise<UtsSsoResolveResponse> {
  const orgId = appOrganizationId.toLowerCase();
  const policy = await owner.query<{ enforcement: SsoEnforcement }>(
    'SELECT enforcement FROM uts.org_sso_policies WHERE org_id = $1',
    [orgId]
  );
  const connections = await owner.query<{
    workos_connection_id: string;
    workos_organization_id: string | null;
  }>(
    `SELECT workos_connection_id, workos_organization_id FROM uts.sso_connections
     WHERE org_id = $1 AND status = 'active' ORDER BY workos_connection_id`,
    [orgId]
  );
  const domains = await owner.query<{ domain: string }>(
    `SELECT domain FROM uts.sso_domains WHERE org_id = $1 AND status = 'verified'
     ORDER BY domain`,
    [orgId]
  );
  if (connections.rows.length === 0)
    return policy.rows[0]?.enforcement === 'required'
      ? { outcome: 'misconfigured', reason: 'workos_organization_missing' }
      : { outcome: 'not_found' };
  if (connections.rows.length > 1)
    return { outcome: 'misconfigured', reason: 'multiple_connections' };
  const [connection] = connections.rows;
  if (connection.workos_organization_id === null)
    return { outcome: 'misconfigured', reason: 'workos_organization_missing' };
  return {
    outcome: 'ok',
    appOrganizationId: orgId,
    orgName: organizationName(orgId),
    workosOrganizationId: connection.workos_organization_id,
    workosConnectionIds: [connection.workos_connection_id],
    workosConnectionId: connection.workos_connection_id,
    verifiedDomains: domains.rows.map(row => row.domain),
    enforcement: policy.rows[0]?.enforcement === 'required' ? 'required' : 'optional',
  };
}

async function resolveWith(
  owner: pg.Client,
  input: UtsSsoResolveRequest
): Promise<UtsSsoResolveResponse> {
  if (input.kind === 'organization')
    return await authorityOfOrganization(owner, input.appOrganizationId);
  if (input.kind === 'domain') {
    const holders = await owner.query<{ org_id: string }>(
      `SELECT org_id FROM uts.sso_domains
       WHERE domain = $1 AND status = 'verified' LIMIT 2`,
      [input.domain.toLowerCase()]
    );
    if (holders.rows.length === 0) return { outcome: 'not_found' };
    if (holders.rows.length > 1) return { outcome: 'misconfigured', reason: 'ambiguous_domain' };
    const orgId = holders.rows[0].org_id;
    const policy = await owner.query<{ enforcement: SsoEnforcement }>(
      'SELECT enforcement FROM uts.org_sso_policies WHERE org_id = $1',
      [orgId]
    );
    if (policy.rows[0]?.enforcement !== 'required') return { outcome: 'not_found' };
    // A required policy answers with its organization's whole authority, including the reason it
    // cannot be applied (`misconfigured`), exactly as the live route does.
    return await authorityOfOrganization(owner, orgId);
  }
  const connection = await owner.query<{ org_id: string }>(
    `SELECT org_id FROM uts.sso_connections
     WHERE workos_connection_id = $1 AND status = 'active'`,
    [input.workosConnectionId]
  );
  if (connection.rows.length === 0) return { outcome: 'not_found' };
  const authority = await authorityOfOrganization(owner, connection.rows[0].org_id);
  if (authority.outcome !== 'ok') return authority;
  return authority.workosConnectionIds.includes(input.workosConnectionId) &&
    authority.verifiedDomains.length > 0
    ? authority
    : { outcome: 'misconfigured', reason: 'connection_organization_mismatch' };
}

/** The mirror-backed authority a test passes where the deployed service passes its STS port. */
export function mirrorSsoAuthority(owner: pg.Client): SsoAuthority {
  return async input => await resolveWith(owner, input);
}

/** Every active organization membership of the account, as Web's list answers it. */
export function mirrorOrgsDirectory(owner: pg.Client): OrgsDirectory {
  return async input => {
    const { rows } = await owner.query<{
      id: string;
      role: z.output<typeof OrgRoleSchema>;
      sso_enforcement: SsoEnforcement | null;
    }>(
      `SELECT m.org_id::text AS id, m.role::text AS role, p.enforcement::text AS sso_enforcement
       FROM uts.org_memberships AS m
       LEFT JOIN uts.org_sso_policies AS p ON p.org_id = m.org_id
       WHERE m.account_id = $1 AND m.status = 'active'
         AND ($2::uuid IS NULL OR m.org_id = $2::uuid)
       ORDER BY m.org_id`,
      [input.appUserId, input.appOrganizationId ?? null]
    );
    return {
      outcome: 'ok',
      organizations: rows.map(row => ({
        id: row.id,
        name: organizationName(row.id),
        role: row.role,
        // An organization with no policy row is `not_required` in Web's effective policy, so
        // the picker shows `off`; only a policy the resolver cannot decide reports `required`.
        ssoEnforcement: row.sso_enforcement ?? 'off',
      })),
    } satisfies UtsOrgsListResponse;
  };
}

/** An authority that cannot tell: every path that gates on it refuses. */
export const unavailableSsoAuthority: SsoAuthority = async () => ({ outcome: 'retry' });

/** An authority that knows no organization. */
export const absentSsoAuthority: SsoAuthority = async () => ({ outcome: 'not_found' });
