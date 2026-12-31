import { createHmac } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { organization_memberships, organizations } from '@kilocode/db/schema';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { PermissionPolicyExecutionOsSchema } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { getUserFromAccountBearerOrUts, uuidSchema } from '@kilocode/web-shared/lib/user/server';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { directOrganizationMembershipCondition } from '@kilocode/worker-utils/organization-membership';
import { extractBearerToken } from '@kilocode/worker-utils/extract-bearer-token';
import { and, eq, isNull } from 'drizzle-orm';
import { captureException } from '@sentry/nextjs';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { sanitizeErrorForTelemetry } from '@/lib/sanitize-error-for-telemetry';

const cacheControl = 'private, no-store';
const ROUTE = '/api/organizations/[id]/policy/permission';
const ERROR_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type PermissionPolicyOperation = 'authenticate' | 'resolve_policy' | 'sign_etag';

function sanitizedErrorName(error: unknown): string {
  if (!(error instanceof Error)) return 'NonError';
  return ERROR_NAME_PATTERN.test(error.name) ? error.name : 'Error';
}

function reportPermissionPolicyError(
  operation: PermissionPolicyOperation,
  error: unknown,
  secrets: readonly string[]
): void {
  const errorCode = getPostgresErrorCode(error);
  console.error(
    JSON.stringify({
      event: 'organization_permission_policy.error',
      route: ROUTE,
      operation,
      errorName: sanitizedErrorName(error),
      ...(errorCode === null ? {} : { errorCode }),
    })
  );
  captureException(sanitizeErrorForTelemetry(error, secrets), {
    tags: { route: ROUTE, operation },
  });
}

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': cacheControl } });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
  let operation: PermissionPolicyOperation = 'authenticate';
  let signingSecret: string | undefined;
  try {
    const rawId = (await params).id;
    const id = uuidSchema.safeParse(rawId);
    const auth = await getUserFromAccountBearerOrUts(
      request.headers,
      {
        scope: KILO_API_UTS_SCOPES.permissionPolicyRead,
        organizationId: rawId,
        requiresSession: true,
        allowedClients: ['kilo-cli'],
      },
      'route'
    );
    if (!auth.user) {
      auth.authFailedResponse.headers.set('Cache-Control', cacheControl);
      return auth.authFailedResponse;
    }

    if (!id.success) return errorResponse(400, 'Invalid organization ID');
    const organizationId = id.data.toLowerCase();
    if (auth.organizationId !== undefined && auth.organizationId.toLowerCase() !== organizationId) {
      return errorResponse(
        403,
        'Organization credential does not match the requested organization'
      );
    }

    const query = new URL(request.url).searchParams;
    const os = PermissionPolicyExecutionOsSchema.optional().safeParse(query.get('os') ?? undefined);
    if (!os.success || query.size !== (os.data === undefined ? 0 : 1)) {
      return errorResponse(400, 'Invalid execution OS selector');
    }

    if (auth.userBearerFamily !== 'uts') {
      // Membership comes before the live SSO policy so a caller outside the
      // organization never learns whether it requires SSO. Legacy API bearers
      // carry no SSO provenance, so they answer to the organization's live
      // policy as an unproven credential before any policy snapshot or ETag.
      const [membership] = await db
        .select({ userId: organization_memberships.kilo_user_id })
        .from(organization_memberships)
        .innerJoin(organizations, eq(organizations.id, organization_memberships.organization_id))
        .where(
          and(
            directOrganizationMembershipCondition({
              organizationId,
              kiloUserId: auth.user.id,
            }),
            isNull(organizations.deleted_at)
          )
        )
        .limit(1);
      if (!membership) return errorResponse(403, 'Organization access denied');
      try {
        await assertOrganizationSso({ browserSso: {} }, organizationId);
      } catch (error) {
        if (error instanceof TRPCError) {
          if (error.code === 'FORBIDDEN') return errorResponse(403, 'sso_required');
          if (error.code === 'SERVICE_UNAVAILABLE') return errorResponse(503, error.message);
        }
        throw error;
      }
    }

    operation = 'resolve_policy';
    const response = await getNamedPolicyV2MemberSnapshot({
      organizationId,
      kiloUserId: auth.user.id,
      executionOs: os.data,
    });
    operation = 'sign_etag';
    signingSecret = await readNextAuthSecret();
    const body = JSON.stringify(response);
    const digest = createHmac('sha256', signingSecret)
      .update(
        JSON.stringify(['organization-permission-policy', auth.user.id, organizationId, os.data])
      )
      .update(body)
      .digest('base64url');
    const etag = `"${digest}"`;
    const headers = new Headers({ 'Cache-Control': `${cacheControl}, no-transform`, ETag: etag });
    if (request.headers.get('If-None-Match') === etag) {
      return new Response(null, { status: 304, headers });
    }

    // Vercel's CDN can compress application/json and weaken the ETag even with no-transform.
    headers.set('Content-Type', 'application/vnd.kilo.permission-policy+json');
    return new Response(body, { headers });
  } catch (error) {
    if (error instanceof TRPCError) {
      if (error.code === 'UNAUTHORIZED') return errorResponse(403, 'Organization access denied');
      if (error.code === 'NOT_FOUND') return errorResponse(404, 'Organization not found');
    }
    const authorization = request.headers.get('authorization');
    const secrets = [authorization, extractBearerToken(authorization), signingSecret].filter(
      (secret): secret is string => typeof secret === 'string' && secret.length > 0
    );
    reportPermissionPolicyError(operation, error, secrets);
    return errorResponse(500, 'Organization permission policy is unavailable');
  }
}
