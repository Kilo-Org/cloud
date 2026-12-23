import { eq } from 'drizzle-orm';
import { kilocode_users as users } from '@kilocode/db/schema';
import { ORGANIZATION_ROLE_PRIORITY } from '@kilocode/app-shared/organizations';
import {
  UTS_ORGS_LIST_SCOPE,
  UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER,
  UtsOrgServiceAccountCreateRequestSchema,
  UtsOrgServiceAccountIdempotencyKeySchema,
  type UtsOrgServiceAccountCreateResponse,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import {
  createOrganizationServiceAccount,
  ServiceAccountConflictError,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
} from '@/lib/service-accounts/service-account-service';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_ORGS_LIST_SCOPE, workload: 'uts', caller: 'uts' }];
const INVISIBLE_CHAR_RE = /[\s\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Internal UTS-only endpoint allowing an organization owner/admin to create a new Service Account
 * inline while approving a Third-Party OAuth 2.1 consent request.
 */
export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;

  const rawBody: unknown = await request.json().catch(() => null);
  const reply = (body: UtsOrgServiceAccountCreateResponse, status: number) =>
    Response.json(body, { status, headers });

  const parsed = UtsOrgServiceAccountCreateRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    // A malformed idempotency key is a retryable server-assignment failure, never the
    // non-retryable name answer below; inspect it separately so a bad key cannot mask itself as
    // `invalid_name`.
    if (isRecord(rawBody) && rawBody.idempotencyKey !== undefined) {
      const parsedKey = UtsOrgServiceAccountIdempotencyKeySchema.safeParse(rawBody.idempotencyKey);
      if (!parsedKey.success) return reply({ outcome: 'retry' }, 503);
    }
    // Return HTTP 200 for structured domain outcomes (matching /api/internal/uts/orgs/list) so UTS's
    // readWebAnswer parses created/forbidden/limit_reached/invalid_name cleanly; reserve 503 for retry.
    return reply({ outcome: 'invalid_name' }, 200);
  }

  const { appUserId, organizationId, name } = parsed.data;
  if (
    name.length === 0 ||
    hasControlChar(name) ||
    name.replace(INVISIBLE_CHAR_RE, '').length === 0
  ) {
    return reply({ outcome: 'invalid_name' }, 200);
  }

  const bodyKey = parsed.data.idempotencyKey;
  const headerKey = request.headers.get(UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER);
  let idempotencyKey = bodyKey;
  if (headerKey !== null) {
    const parsedKey = UtsOrgServiceAccountIdempotencyKeySchema.safeParse(headerKey);
    if (!parsedKey.success) return reply({ outcome: 'retry' }, 503);
    if (bodyKey !== undefined && parsedKey.data !== bodyKey) {
      return reply({ outcome: 'retry' }, 503);
    }
    idempotencyKey = parsedKey.data;
  }

  try {
    const [caller] = await db
      .select({
        id: users.id,
        is_bot: users.is_bot,
        blocked_at: users.blocked_at,
        blocked_reason: users.blocked_reason,
      })
      .from(users)
      .where(eq(users.id, appUserId))
      .limit(1);
    if (!caller || caller.is_bot || isBlockedAccount(caller)) {
      return reply({ outcome: 'forbidden' }, 200);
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
      return reply({ outcome: 'forbidden' }, 200);
    }

    const created = await createOrganizationServiceAccount({
      organizationId,
      name,
      createdByUserId: appUserId,
      ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    });
    return reply(
      {
        outcome: 'created',
        serviceAccount: { kiloUserId: created.kilo_user_id, name: created.name },
      },
      200
    );
  } catch (error) {
    if (error instanceof ServiceAccountLimitReachedError) {
      return reply({ outcome: 'limit_reached' }, 200);
    }
    if (error instanceof ServiceAccountConflictError) {
      return reply({ outcome: 'retry' }, 503);
    }
    if (error instanceof ServiceAccountNotFoundError) {
      return reply({ outcome: 'forbidden' }, 200);
    }
    return reply({ outcome: 'retry' }, 503);
  }
}
