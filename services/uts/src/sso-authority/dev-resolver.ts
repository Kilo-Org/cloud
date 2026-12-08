import { z } from 'zod';
import {
  OrgRoleSchema,
  SsoDomainSchema,
  SsoEnforcementSchema,
  UtsOrganizationNameSchema,
  WorkosConnectionIdSchema,
  type UtsOrgsListItem,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import type { OrgsDirectory, SsoAuthority } from './ports';

/**
 * Development-only SSO authority and organization directory, held in the isolate for a local
 * end-to-end run that has no Web deployment. Only `src/dev.ts` wires it, and only when no
 * stand-in STS serves the real routes (`UTS_DEV_REAL_STS`); the local run seeds it through
 * `POST /__dev/authority/organizations`. It reads no table: the organization mirror is retired.
 */

const MemberSchema = z.strictObject({
  appUserId: z.string().min(1).max(255),
  role: OrgRoleSchema,
});

/** One organization the local run recognizes: its policy, its WorkOS facts and its members. */
export const DevOrganizationSchema = z.strictObject({
  id: z.uuid(),
  name: UtsOrganizationNameSchema.optional(),
  enforcement: SsoEnforcementSchema.default('off'),
  workosOrganizationId: z.string().min(1).max(255).optional(),
  workosConnectionIds: z.array(WorkosConnectionIdSchema).max(16).default([]),
  verifiedDomains: z.array(SsoDomainSchema).max(100).default([]),
  members: z.array(MemberSchema).max(500).default([]),
});
export type DevOrganization = z.output<typeof DevOrganizationSchema>;

/** The body of the local fixture route: every organization the run recognizes, replacing the set. */
export const DevOrganizationsSchema = z.array(DevOrganizationSchema).max(500);

let organizations: readonly DevOrganization[] = [];

/** Replaces the fixture. Called by the development route, never by deployed code. */
export function setDevOrganizations(next: readonly DevOrganization[]) {
  organizations = next;
}

const notFound = { outcome: 'not_found' } as const;

/** The fixture's authority for one organization, as Web answers it from its live policy. */
function authorityOf(organization: DevOrganization): UtsSsoResolveResponse {
  const connections = organization.workosConnectionIds;
  if (connections.length === 0)
    return organization.enforcement === 'required'
      ? { outcome: 'misconfigured', reason: 'workos_organization_missing' }
      : notFound;
  if (connections.length > 1) return { outcome: 'misconfigured', reason: 'multiple_connections' };
  if (organization.workosOrganizationId === undefined)
    return { outcome: 'misconfigured', reason: 'workos_organization_missing' };
  return {
    outcome: 'ok',
    appOrganizationId: organization.id.toLowerCase(),
    orgName: organization.name ?? `Organization ${organization.id.slice(0, 8)}`,
    workosOrganizationId: organization.workosOrganizationId,
    workosConnectionIds: [connections[0]],
    workosConnectionId: connections[0],
    verifiedDomains: [...organization.verifiedDomains].sort(),
    enforcement: organization.enforcement,
  };
}

/** The fixture's answer for one request: the same questions Web answers from its live policy. */
function resolve(input: Parameters<SsoAuthority>[0]): UtsSsoResolveResponse {
  if (input.kind === 'organization') {
    const organization = organizations.find(
      candidate => candidate.id.toLowerCase() === input.appOrganizationId.toLowerCase()
    );
    return organization === undefined ? notFound : authorityOf(organization);
  }
  if (input.kind === 'domain') {
    const domain = input.domain.toLowerCase();
    const holders = organizations.filter(organization =>
      organization.verifiedDomains.some(candidate => candidate.toLowerCase() === domain)
    );
    if (holders.length === 0) return notFound;
    if (holders.length > 1) return { outcome: 'misconfigured', reason: 'ambiguous_domain' };
    const [holder] = holders;
    if (holder.enforcement !== 'required') return notFound;
    // A required policy answers with its organization's whole authority, including the reason it
    // cannot be applied, exactly as the live route does.
    return authorityOf(holder);
  }
  const connection = organizations.find(organization =>
    organization.workosConnectionIds.includes(input.workosConnectionId)
  );
  if (connection === undefined) return notFound;
  const authority = authorityOf(connection);
  if (authority.outcome !== 'ok') return authority;
  return authority.workosConnectionIds.includes(input.workosConnectionId) &&
    authority.verifiedDomains.length > 0
    ? authority
    : { outcome: 'misconfigured', reason: 'connection_organization_mismatch' };
}

/** The development SSO authority: the in-memory fixture, never a Web call. */
export function devSsoAuthority(): SsoAuthority {
  return async input => resolve(input);
}

/** The development organization directory: the fixture's memberships of one account. */
export function devOrgsDirectory(): OrgsDirectory {
  return async input => {
    const wanted = input.appOrganizationId?.toLowerCase();
    const rows: UtsOrgsListItem[] = organizations
      .filter(organization => wanted === undefined || organization.id.toLowerCase() === wanted)
      .flatMap(organization => {
        const member = organization.members.find(
          candidate => candidate.appUserId === input.appUserId
        );
        return member === undefined
          ? []
          : [
              {
                id: organization.id.toLowerCase(),
                name: organization.name ?? `Organization ${organization.id.slice(0, 8)}`,
                role: member.role,
                ssoEnforcement: organization.enforcement,
              },
            ];
      })
      .sort((left, right) => left.id.localeCompare(right.id));
    return {
      outcome: 'ok',
      organizations: rows,
    } satisfies UtsOrgsListResponse;
  };
}
