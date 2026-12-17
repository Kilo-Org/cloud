import { eq } from 'drizzle-orm';
import { kilocode_users as users } from '@kilocode/db/schema';
import { ORGANIZATION_ROLE_PRIORITY } from '@kilocode/app-shared/organizations';
import {
  UTS_ORGS_LIST_SCOPE,
  UtsOrgServiceAccountCreateRequestSchema,
  type UtsOrgServiceAccountCreateResponse,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import {
  createOrganizationServiceAccount,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
} from '@/lib/service-accounts/service-account-service';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_ORGS_LIST_SCOPE, workload: 'uts', caller: 'uts' }];
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const INVISIBLE_CHAR_RE = /[\s\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;

/**
 * Internal UTS-only endpoint allowing an organization owner/admin to create a new Service Account
 * inline while approving a Third-Party OAuth 2.1 consent request.
 */
export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;

  const parsed = UtsOrgServiceAccountCreateRequestSchema.safeParse(
    await request.json().catch(() => null)
  );
  if (!parsed.success) {
    return Response.json(
      { outcome: 'invalid_name' } satisfies UtsOrgServiceAccountCreateResponse,
      { status: 400, headers }
    );
  }

  const { appUserId, organizationId, name } = parsed.data;
  if (
    name.length === 0 ||
    CONTROL_CHAR_RE.test(name) ||
    name.replace(INVISIBLE_CHAR_RE, '').length === 0
  ) {
    return Response.json(
      { outcome: 'invalid_name' } satisfies UtsOrgServiceAccountCreateResponse,
      { status: 400, headers }
    );
  }

  try {
    const [caller] = await db
      .select({ id: users.id, is_bot: users.is_bot, blocked_at: users.blocked_at })
      .from(users)
      .where(eq(users.id, appUserId))
      .limit(1);
    if (!caller || caller.is_bot || isBlockedAccount(caller)) {
      return Response.json(
        { outcome: 'forbidden' } satisfies UtsOrgServiceAccountCreateResponse,
        { status: 403, headers }
      );
    }

    const memberships = await loadEffectiveMembershipNames(
      appUserId,
      organizationId.toLowerCase(),
      db
    );
    let highestRole: (typeof memberships)[number]['role'] | null = null;
    for (const row of memberships) {
      if (row.organizationId.toLowerCase() !== organizationId.toLowerCase()) continue;
      if (
        highestRole === null ||
        ORGANIZATION_ROLE_PRIORITY.indexOf(row.role) <
          ORGANIZATION_ROLE_PRIORITY.indexOf(highestRole)
      ) {
        highestRole = row.role;
      }
    }
    if (highestRole !== 'owner' && highestRole !== 'admin') {
      return Response.json(
        { outcome: 'forbidden' } satisfies UtsOrgServiceAccountCreateResponse,
        { status: 403, headers }
      );
    }

    const created = await createOrganizationServiceAccount({
      organizationId,
      name,
      createdByUserId: appUserId,
    });
    return Response.json(
      {
        outcome: 'created',
        serviceAccount: { kiloUserId: created.kilo_user_id, name: created.name },
      } satisfies UtsOrgServiceAccountCreateResponse,
      { status: 201, headers }
    );
  } catch (error) {
    if (error instanceof ServiceAccountLimitReachedError) {
      return Response.json(
        { outcome: 'limit_reached' } satisfies UtsOrgServiceAccountCreateResponse,
        { status: 409, headers }
      );
    }
    if (error instanceof ServiceAccountNotFoundError) {
      return Response.json(
        { outcome: 'forbidden' } satisfies UtsOrgServiceAccountCreateResponse,
        { status: 403, headers }
      );
    }
    return Response.json(
      { outcome: 'retry' } satisfies UtsOrgServiceAccountCreateResponse,
      { status: 503, headers }
    );
  }
}
