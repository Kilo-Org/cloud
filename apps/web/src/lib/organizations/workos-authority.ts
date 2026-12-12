import { OrganizationDomainState, type WorkOS } from '@workos-inc/node';
import { resolveEffectiveOrganizationSsoPolicy } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getWorkOsClient } from '@/lib/workos';

export type WorkosAuthority = { id: string; connectionIds: string[]; verifiedDomains: string[] };

/** The SDK's 404: the provider holds no such object, which is an answer, not a failure. */
export function isWorkosNotFound(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 404;
}

/** A provider organization's authority, or what keeps it from being answered. */
export type LiveWorkosAuthority =
  | { status: 'ok'; authority: WorkosAuthority }
  | { status: 'not_found' }
  | { status: 'too_many_connections' };

/** The page size WorkOS serves, one round trip per page. */
const WORKOS_CONNECTION_PAGE_SIZE = 100;
/** Ten pages: a provider organization beyond this is not one a sign-in can enumerate. */
const WORKOS_CONNECTION_PAGE_CAP = 10;

/**
 * The active connections of one provider organization, page by page: a provider organization can
 * hold more connections than one page serves while only a few are active, so refusing a second page
 * would leave a sign-in unanswered. A repeated cursor (which would page forever) and a list past the
 * page cap stay failures the caller can retry.
 */
async function activeWorkosConnections(
  workos: WorkOS,
  organizationId: string,
  stopAfter?: number
): Promise<{ connectionIds: string[]; exceeded: boolean }> {
  const activeIds: string[] = [];
  const cursors = new Set<string>();
  let after: string | undefined;
  for (let page = 0; page < WORKOS_CONNECTION_PAGE_CAP; page++) {
    const connections = await workos.sso.listConnections({
      organizationId,
      limit: WORKOS_CONNECTION_PAGE_SIZE,
      ...(after === undefined ? {} : { after }),
    });
    for (const item of connections.data) {
      if (item.state === 'active' && item.organizationId === organizationId)
        activeIds.push(item.id);
    }
    if (stopAfter !== undefined && activeIds.length > stopAfter)
      return { connectionIds: activeIds, exceeded: true };
    const next = connections.listMetadata.after;
    // The provider's last page names no cursor: null, undefined, or an empty string.
    if (!next) return { connectionIds: activeIds.sort(), exceeded: false };
    if (cursors.has(next)) throw new Error('WorkOS connection pagination repeated a cursor');
    cursors.add(next);
    after = next;
  }
  throw new Error('Too many WorkOS connection pages');
}

async function workosOrganization(workos: WorkOS, appOrganizationId: string) {
  const organization = await workos.organizations
    .getOrganizationByExternalId(appOrganizationId)
    .catch((error: unknown) => {
      if (isWorkosNotFound(error)) return null;
      throw error;
    });
  if (!organization) return null;
  if (organization.externalId !== appOrganizationId)
    throw new Error('WorkOS organization mapping changed');
  return organization;
}

function verifiedDomainsOf(organization: {
  domains?: readonly { state: string; domain: string }[];
}): string[] {
  return (organization.domains ?? [])
    .filter(item => item.state === OrganizationDomainState.Verified)
    .map(item => item.domain.toLowerCase());
}

/** A provider organization's authority read, without its mapping or absence. */
type WorkosAuthorityRead =
  | { status: 'ok'; authority: WorkosAuthority }
  | { status: 'too_many_connections' };

/**
 * The authority of one provider organization already read: its active connections page by page
 * (stopping past `maxActiveConnections` when a caller sets one) and its verified domains.
 */
async function readWorkosAuthority(
  workos: WorkOS,
  organization: { id: string; domains?: readonly { state: string; domain: string }[] },
  maxActiveConnections?: number
): Promise<WorkosAuthorityRead> {
  const { connectionIds, exceeded } = await activeWorkosConnections(
    workos,
    organization.id,
    maxActiveConnections
  );
  if (exceeded) return { status: 'too_many_connections' };
  return {
    status: 'ok',
    authority: {
      id: organization.id,
      connectionIds,
      verifiedDomains: verifiedDomainsOf(organization),
    },
  };
}

export async function lookupSso(appOrganizationId: string): Promise<WorkosAuthority | null> {
  const workos = await getWorkOsClient();
  const organization = await workosOrganization(workos, appOrganizationId);
  if (!organization) return null;
  const live = await readWorkosAuthority(workos, organization);
  return live.status === 'ok' ? live.authority : null;
}

/**
 * Targeted WorkOS verification for a single named connection (avoids paging up to 10 pages of
 * `listConnections` when sign-in resolve only needs to verify one connection id). Verifies the
 * organization first so a missing organization stays authoritative, then reads the live connection
 * last so deactivation observed before settlement is never masked by an earlier read.
 */
export async function lookupWorkosConnection(
  appOrganizationId: string,
  connectionId: string
): Promise<WorkosAuthority | null> {
  const workos = await getWorkOsClient();
  const organization = await workosOrganization(workos, appOrganizationId);
  if (!organization) return null;
  const connection = await workos.sso.getConnection(connectionId).catch((error: unknown) => {
    if (isWorkosNotFound(error)) return null;
    throw error;
  });
  if (
    !connection ||
    connection.state !== 'active' ||
    connection.organizationId !== organization.id
  ) {
    return {
      id: organization.id,
      connectionIds: [],
      verifiedDomains: verifiedDomainsOf(organization),
    };
  }
  return {
    id: organization.id,
    connectionIds: [connection.id],
    verifiedDomains: verifiedDomainsOf(organization),
  };
}

/**
 * The authority a cold sign-in must see, read page by page: a provider organization can hold more
 * connections than one page serves while only a few are active, so refusing a second page would
 * leave that sign-in unanswered. The read stops as soon as the active set is past
 * `maxActiveConnections`, because the answer could not carry it.
 *
 * When `knownWorkosOrganizationId` is supplied (from Postgres `organizations.external_org_id` or a
 * prior lookup), connection enumeration overlaps with `getOrganizationByExternalId` and is used
 * only if the live forward mapping still points to that exact WorkOS organization id.
 */
export async function lookupLiveSso(
  appOrganizationId: string,
  maxActiveConnections: number,
  knownWorkosOrganizationId?: string | null
): Promise<LiveWorkosAuthority> {
  const workos = await getWorkOsClient();
  if (knownWorkosOrganizationId) {
    const speculativeConnections = activeWorkosConnections(
      workos,
      knownWorkosOrganizationId,
      maxActiveConnections
    ).then(
      value => ({ ok: true as const, value }),
      error => ({ ok: false as const, error })
    );
    const organization = await workosOrganization(workos, appOrganizationId);
    if (!organization) return { status: 'not_found' };
    if (organization.id === knownWorkosOrganizationId) {
      const connResult = await speculativeConnections;
      if (!connResult.ok) {
        if (!isWorkosNotFound(connResult.error)) throw connResult.error;
        return readWorkosAuthority(workos, organization, maxActiveConnections);
      }
      if (connResult.value.exceeded) return { status: 'too_many_connections' };
      return {
        status: 'ok',
        authority: {
          id: organization.id,
          connectionIds: connResult.value.connectionIds,
          verifiedDomains: verifiedDomainsOf(organization),
        },
      };
    }
    return readWorkosAuthority(workos, organization, maxActiveConnections);
  }
  const organization = await workosOrganization(workos, appOrganizationId);
  if (!organization) return { status: 'not_found' };
  return readWorkosAuthority(workos, organization, maxActiveConnections);
}

/**
 * The SSO authority this organization's members are actually held to: only an organization whose
 * domain the effective policy marks `required`. A WorkOS organization that merely exists (or holds
 * its own optional connection) is not an enforcement source.
 */
export async function lookupRequiredSso(
  appOrganizationId: string
): Promise<WorkosAuthority | null> {
  // The canonical policy walks the parent chain, so a child organization that inherits a
  // mandatory parent policy is held to it. An unresolvable required policy refuses rather than
  // silently skipping SSO.
  const policy = await resolveEffectiveOrganizationSsoPolicy(appOrganizationId);
  if (policy.status === 'not_required') return null;
  if (policy.status === 'misconfigured') throw new Error('SSO policy is unavailable');
  const authority = await lookupSso(policy.sourceOrganizationId);
  // A required policy whose WorkOS organization cannot be resolved refuses instead of silently
  // skipping the SSO check.
  if (authority === null) throw new Error('SSO authority is unavailable');
  return authority;
}
