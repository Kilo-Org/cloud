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
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { hasPendingWorkosRestorationInvite } from '@kilocode/web-shared/lib/organizations/organizations';
import { resolveEffectiveOrganizationSsoPolicies } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { readAuthoritySourceVersion } from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';

/**
 * The organizations a Web account may act in, read live for UTS: a third-party consent names one
 * organization, so UTS offers the list a person picks from without holding a membership mirror.
 * The answer carries names, roles and SSO enforcement only — never an address, token or provider id.
 */

const headers = { 'Cache-Control': 'no-store' };
const ORGS_PURPOSE_HEADER = 'x-uts-orgs-purpose';
const PENDING_WORKOS_INVITE_HEADER = 'x-uts-pending-workos-invite';
const grants = [{ scope: UTS_ORGS_LIST_SCOPE, workload: 'uts', caller: 'uts' }];

type Membership = Omit<UtsOrgsListItem, 'ssoEnforcement'>;

/** A stable order the picker can render: name first, then the id that makes it total. */
function byNameAndId(a: Membership, b: Membership): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * One `REPEATABLE READ` snapshot holds the account row, its memberships, the SSO policies and
 * the account's authority version, so `authority_version` names exactly the state of the
 * memberships and policies this answer carries — never a version read from a later commit.
 */
async function listOrganizations(
  appUserId: string,
  appOrganizationId?: string,
  checkPendingWorkosInvite = false
): Promise<{ body: UtsOrgsListResponse; pendingWorkosInvite: boolean }> {
  return db.transaction(
    async tx => {
      const [user] = await tx
        .select({
          blocked_at: users.blocked_at,
          blocked_reason: users.blocked_reason,
          is_bot: users.is_bot,
          google_user_email: users.google_user_email,
          normalized_email: users.normalized_email,
        })
        .from(users)
        .where(eq(users.id, appUserId))
        .limit(1);
      if (!user || isBlockedAccount(user)) {
        return { body: { outcome: 'not_found' } as const, pendingWorkosInvite: false };
      }
      const authorityVersion = await readAuthoritySourceVersion(tx, 'user', appUserId);
      const normalizedOrgId = appOrganizationId?.toLowerCase();
      // A named organization is looked up by key, independent of the picker limit. The same read
      // handles direct and inherited memberships; if both apply, keep the higher-priority role.
      const rows = await loadEffectiveMembershipNames(appUserId, normalizedOrgId, tx);
      if (rows.length === 0) {
        const pendingWorkosInvite =
          checkPendingWorkosInvite &&
          normalizedOrgId !== undefined &&
          !user.is_bot &&
          (await hasPendingWorkosRestorationInvite(
            normalizedOrgId,
            {
              id: appUserId,
              email: user.google_user_email,
              normalizedEmail: user.normalized_email,
            },
            tx
          ));
        const empty: UtsOrgsListResponse = {
          outcome: 'ok',
          organizations: [],
          authority_version: authorityVersion,
        };
        return { body: empty, pendingWorkosInvite };
      }
      const memberships = new Map<string, Membership>();
      for (const row of rows) {
        const current = memberships.get(row.organizationId);
        if (
          current !== undefined &&
          ORGANIZATION_ROLE_PRIORITY.indexOf(current.role) <=
            ORGANIZATION_ROLE_PRIORITY.indexOf(row.role)
        )
          continue;
        memberships.set(row.organizationId, {
          id: row.organizationId,
          name: utsOrganizationDisplayName(row.name, row.organizationId),
          role: row.role,
        });
      }

      const list = [...memberships.values()].sort(byNameAndId);
      if (list.length > UTS_ORGS_LIST_MAX) {
        console.warn(
          JSON.stringify({ event: 'uts.orgs_list.truncated', reason: 'organization_limit' })
        );
        list.length = UTS_ORGS_LIST_MAX;
      }
      const policies = await resolveEffectiveOrganizationSsoPolicies(
        list.map(({ id }) => id),
        tx
      );
      // The SSO enforcement comes from Postgres alone: `required` holds every member to SSO and `off`
      // does not, while an unresolvable policy reports `required`, so the picker never offers a weaker
      // sign-in than the organization demands. UTS asks WorkOS through `sso/resolve` only about
      // the organization the person picks.
      const body: UtsOrgsListResponse = {
        outcome: 'ok',
        organizations: list.map(membership => ({
          ...membership,
          ssoEnforcement:
            policies.get(membership.id)?.status === 'not_required' ? 'off' : 'required',
        })),
        authority_version: authorityVersion,
      };
      return { body, pendingWorkosInvite: false };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;
  const parsed = UtsOrgsListRequestSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: 'invalid_request' }, { status: 400, headers });
  const checkPendingWorkosInvite = request.headers.get(ORGS_PURPOSE_HEADER) === 'signin';
  try {
    const result = await listOrganizations(
      parsed.data.appUserId,
      parsed.data.appOrganizationId,
      checkPendingWorkosInvite
    );
    return Response.json(result.body, {
      headers: result.pendingWorkosInvite
        ? { ...headers, [PENDING_WORKOS_INVITE_HEADER]: '1' }
        : headers,
    });
  } catch {
    return Response.json({ outcome: 'retry' }, { status: 503, headers });
  }
}
