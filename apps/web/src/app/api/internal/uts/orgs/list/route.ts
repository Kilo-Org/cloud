import { eq } from 'drizzle-orm';
import { kilocode_users as users } from '@kilocode/db/schema';
import { ORGANIZATION_ROLE_PRIORITY } from '@kilocode/app-shared/organizations';
import {
  UTS_ORGS_LIST_MAX,
  UTS_ORGS_LIST_SCOPE,
  UtsOrgsListRequestSchema,
  utsOrganizationDisplayName,
  type UtsOrgsListItem,
  type UtsOrgsListResponse,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  loadEffectiveMembershipRowsForUser,
  loadEffectiveMembershipRowsWithOrganization,
} from '@kilocode/web-shared/lib/organizations/effective-membership';
import {
  resolveEffectiveOrganizationSsoPolicies,
  type EffectiveOrganizationSsoPolicy,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';

/**
 * The organizations a Web account may act in, read live for UTS: a third-party consent names one
 * organization, so UTS offers the list a person picks from without holding a membership mirror.
 * The answer carries names, roles and SSO enforcement only — never an address, token or provider id.
 */

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_ORGS_LIST_SCOPE, workload: 'uts', caller: 'uts' }];

/** A stable order the picker can render: name first, then the id that makes it total. */
function byNameAndId(a: UtsOrgsListItem, b: UtsOrgsListItem): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The answer for one named organization: read by its own key, so a membership check stays one
 * lookup at any organization count and no picker page size can hide it. A person who is not in
 * that organization, even one in others, gets an empty list — never another organization's entry.
 */
async function describeOrganization(
  appUserId: string,
  organizationId: string
): Promise<UtsOrgsListResponse> {
  // A direct row and a role inherited from a live parent can both answer one organization; it
  // keeps the higher-priority role, exactly as the full list does.
  const rows = await loadEffectiveMembershipRowsWithOrganization(appUserId, organizationId);
  const [first] = rows;
  if (first === undefined) return { outcome: 'ok', organizations: [] };
  const role = rows.reduce(
    (best, row) =>
      ORGANIZATION_ROLE_PRIORITY.indexOf(row.role) < ORGANIZATION_ROLE_PRIORITY.indexOf(best)
        ? row.role
        : best,
    first.role
  );
  const policies = await resolveEffectiveOrganizationSsoPolicies([organizationId]);
  const policy = policies.get(organizationId);
  // The same reading of a policy the full list uses: only `not_required` is `off`, and an
  // unresolvable policy reports `required`, so a check never offers a weaker sign-in.
  return {
    outcome: 'ok',
    organizations: [
      {
        id: organizationId,
        name: utsOrganizationDisplayName(first.organization.name, organizationId),
        role,
        ssoEnforcement: policy?.status === 'not_required' ? 'off' : 'required',
      },
    ],
  };
}

async function listOrganizations(
  appUserId: string,
  appOrganizationId?: string
): Promise<UtsOrgsListResponse> {
  const user = await db.query.kilocode_users.findFirst({
    where: eq(users.id, appUserId),
    columns: { blocked_at: true, blocked_reason: true },
  });
  if (!user || isBlockedAccount(user)) return { outcome: 'not_found' };
  // A named organization is answered on its own, before the capped list this route otherwise builds.
  if (appOrganizationId !== undefined) {
    return describeOrganization(appUserId, appOrganizationId.toLowerCase());
  }

  // One read of the effective memberships: a direct row, and the role a live parent organization
  // confers. An organization can answer both, so the higher-priority role is the one it keeps.
  const rows = await loadEffectiveMembershipRowsForUser(appUserId);
  const memberships = new Map<string, { name: string; role: UtsOrgsListItem['role'] }>();
  for (const row of rows) {
    const current = memberships.get(row.organizationId);
    if (
      current !== undefined &&
      ORGANIZATION_ROLE_PRIORITY.indexOf(current.role) <=
        ORGANIZATION_ROLE_PRIORITY.indexOf(row.role)
    )
      continue;
    memberships.set(row.organizationId, {
      name: row.organization.name,
      role: row.role,
    });
  }

  const policies =
    memberships.size === 0
      ? new Map<string, EffectiveOrganizationSsoPolicy>()
      : await resolveEffectiveOrganizationSsoPolicies([...memberships.keys()]);
  // The SSO enforcement comes from Postgres alone: `required` holds every member to SSO and `off`
  // does not, while an unresolvable policy reports `required`, so the picker never offers a weaker
  // sign-in than the organization demands. Nothing here calls WorkOS; UTS asks `sso/resolve` about
  // the one organization a person picks, so this list stays one query at any organization count.
  const list: UtsOrgsListItem[] = [...memberships].map(([id, membership]) => ({
    id,
    // Postgres stores the name unbounded; one pathological row must not fail the whole answer.
    name: utsOrganizationDisplayName(membership.name, id),
    role: membership.role,
    ssoEnforcement: policies.get(id)?.status === 'not_required' ? 'off' : 'required',
  }));
  list.sort(byNameAndId);
  // The contract carries at most `UTS_ORGS_LIST_MAX` organizations; an account beyond it keeps the
  // first names in that order, and the picker still works because the chosen organization is
  // resolved on its own.
  if (list.length > UTS_ORGS_LIST_MAX) {
    console.warn(
      JSON.stringify({ event: 'uts.orgs_list.truncated', reason: 'organization_limit' })
    );
    return { outcome: 'ok', organizations: list.slice(0, UTS_ORGS_LIST_MAX) };
  }
  return { outcome: 'ok', organizations: list };
}

export async function POST(request: Request): Promise<Response> {
  const deployment = await webStsDeployment();
  if (!deployment) return Response.json({ outcome: 'retry' }, { status: 503, headers });
  const auth = await verifyServiceToken(
    request,
    deployment,
    grants,
    `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
  );
  if (!auth.ok) return auth.response;
  const parsed = UtsOrgsListRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  try {
    return Response.json(
      await listOrganizations(parsed.data.appUserId, parsed.data.appOrganizationId),
      { headers }
    );
  } catch {
    return Response.json({ outcome: 'retry' }, { status: 503, headers });
  }
}
