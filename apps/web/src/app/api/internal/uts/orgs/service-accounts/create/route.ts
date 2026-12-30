import { captureException } from '@sentry/nextjs';
import { eq } from 'drizzle-orm';
import { kilocode_users as users } from '@kilocode/db/schema';
import {
  UTS_IDEMPOTENCY_KEY_HEADER,
  UTS_ORGS_LIST_SCOPE,
  UtsIdempotencyKeySchema,
  UtsOrgServiceAccountCreateRequestSchema,
  type UtsOrgServiceAccountCreateResponse,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { loadEffectiveMembershipNames } from '@kilocode/web-shared/lib/organizations/effective-membership';
import { effectiveMembershipRole } from '@kilocode/web-shared/routers/organizations/utils';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { BoundedJsonTooLargeError, readBoundedJson } from '@/lib/auth/bounded-json';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import {
  createOrganizationServiceAccount,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
} from '@/lib/service-accounts/service-account-service';

const headers = { 'Cache-Control': 'no-store' };
const grants = [{ scope: UTS_ORGS_LIST_SCOPE, workload: 'uts', caller: 'uts' }];
const MAX_SERVICE_ACCOUNT_CREATE_BODY_BYTES = 16 * 1024;
const INVISIBLE_CHAR_RE = /[\s\u200b-\u200f\u2028-\u202f\u2060-\u206f\ufeff]/g;
const SAFE_ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

function errorDetails(error: unknown): {
  name: string;
  status?: number;
  code?: string;
} {
  const record =
    error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined;
  const rawName =
    error instanceof Error
      ? error.name
      : typeof record?.name === 'string'
        ? record.name
        : typeof error;
  const details: { name: string; status?: number; code?: string } = {
    name: SAFE_ERROR_CODE.test(rawName) ? rawName : 'Error',
  };
  if (typeof record?.status === 'number' && Number.isInteger(record.status)) {
    details.status = record.status;
  }
  const cause =
    record?.cause !== null && typeof record?.cause === 'object'
      ? (record.cause as Record<string, unknown>)
      : undefined;
  const rawCode =
    typeof record?.code === 'string'
      ? record.code
      : typeof cause?.code === 'string'
        ? cause.code
        : undefined;
  if (rawCode !== undefined && SAFE_ERROR_CODE.test(rawCode)) {
    details.code = rawCode;
  }
  return details;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Internal UTS-only endpoint allowing an organization owner/admin to create a new Service Account
 * inline while approving a Third-Party OAuth 2.1 consent request.
 */
export async function POST(request: Request): Promise<Response> {
  const admission = await verifyInternalServiceCall(request, grants, { outcome: 'retry' });
  if (!admission.ok) return admission.response;

  let rawBody: unknown;
  try {
    rawBody = await readBoundedJson(request, MAX_SERVICE_ACCOUNT_CREATE_BODY_BYTES);
  } catch (error) {
    if (error instanceof BoundedJsonTooLargeError) {
      return Response.json({ error: 'payload_too_large' }, { status: 413, headers });
    }
    throw error;
  }
  const parsed = UtsOrgServiceAccountCreateRequestSchema.safeParse(rawBody);
  const reply = (body: UtsOrgServiceAccountCreateResponse, status: number) =>
    Response.json(body, { status, headers });

  // Return HTTP 200 for structured domain outcomes (matching /api/internal/uts/orgs/list) so UTS's
  // readWebAnswer parses created/forbidden/limit_reached/invalid_name cleanly; reserve 503 for retry.
  if (!parsed.success) {
    return reply({ outcome: 'invalid_name' }, 200);
  }

  const { appUserId, organizationId, name } = parsed.data;
  const rawIdempotencyKey = request.headers.get(UTS_IDEMPOTENCY_KEY_HEADER);
  const parsedIdempotencyKey =
    rawIdempotencyKey === null ? null : UtsIdempotencyKeySchema.safeParse(rawIdempotencyKey);
  // Absent is the legacy wire shape from an older UTS; a present header that fails validation
  // (including duplicate headers joined by Fetch) must fail closed instead of silently creating
  // a fresh account on every retry.
  if (rawIdempotencyKey !== null && !parsedIdempotencyKey?.success) {
    return reply({ outcome: 'retry' }, 503);
  }
  const idempotencyKey = parsedIdempotencyKey?.success ? parsedIdempotencyKey.data : undefined;
  if (
    name.length === 0 ||
    hasControlChar(name) ||
    name.replace(INVISIBLE_CHAR_RE, '').length === 0
  ) {
    return reply({ outcome: 'invalid_name' }, 200);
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
    const highestRole = effectiveMembershipRole(
      memberships.filter(row => row.organizationId.toLowerCase() === organizationId.toLowerCase())
    );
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
    if (error instanceof ServiceAccountNotFoundError) {
      return reply({ outcome: 'forbidden' }, 200);
    }
    const details = errorDetails(error);
    console.error(
      JSON.stringify({ event: 'uts.org_service_account_create.error', error: details })
    );
    captureException(new Error('UTS org service account create failed'), {
      tags: { operation: 'uts_org_service_account_create' },
      extra: { error: details },
    });
    return reply({ outcome: 'retry' }, 503);
  }
}
