import { createHmac } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import {
  PERMISSION_POLICY_MAX_AGE_SECONDS,
  PermissionPolicyExecutionOsSchema,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.schema';
import {
  getNamedPolicyMemberSnapshot,
  getNamedPolicyV2MemberSnapshot,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { isOrganizationPermissionPolicyV2Enabled } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/permission-policy.server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { getUserFromAccountBearerOrUts, uuidSchema } from '@kilocode/web-shared/lib/user/server';
import { errorExceptInTest } from '@kilocode/web-shared/lib/utils.server';

const cacheControl = 'private, no-store';

function errorResponse(status: number, error: string): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': cacheControl } });
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
): Promise<Response> {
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

    const response = isOrganizationPermissionPolicyV2Enabled()
      ? await getNamedPolicyV2MemberSnapshot({
          organizationId,
          kiloUserId: auth.user.id,
          executionOs: os.data,
        })
      : await getNamedPolicyV1Response(organizationId, auth.user.id, os.data);
    const body = JSON.stringify(response);
    const digest = createHmac('sha256', await readNextAuthSecret())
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
    errorExceptInTest('Failed to resolve organization permission policy');
    return errorResponse(500, 'Organization permission policy is unavailable');
  }
}

async function getNamedPolicyV1Response(
  organizationId: string,
  kiloUserId: string,
  executionOs: 'linux' | 'macos' | 'windows' | 'other' | undefined
) {
  const snapshot = await getNamedPolicyMemberSnapshot({
    organizationId,
    kiloUserId,
    executionOs: executionOs === 'other' ? undefined : executionOs,
  });
  return {
    schema_version: 1 as const,
    organization_id: organizationId,
    managed: snapshot.managed,
    revision: snapshot.policyRevision,
    max_age_seconds: PERMISSION_POLICY_MAX_AGE_SECONDS,
    policy: snapshot.policy,
  };
}
