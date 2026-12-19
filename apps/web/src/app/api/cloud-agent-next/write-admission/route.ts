import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { MAX_AUTHORIZATION_LENGTH } from '@kilocode/verify';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { kiloApiUserVerifier } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';

const admissionInput = z.strictObject({
  cloudAgentSessionId: z.string().min(1).max(256),
  organizationId: z.uuid().toLowerCase().nullable(),
  requiresBalance: z.boolean(),
  modelId: z.string().min(1).max(255).optional(),
});

function bearerChallenge(withInvalidTokenError: boolean): string {
  const state = kiloApiUserVerifier();
  const metadata =
    state.status === 'ready'
      ? `resource_metadata="${state.resource}/.well-known/oauth-protected-resource"`
      : null;
  const error = withInvalidTokenError ? 'error="invalid_token"' : null;
  const params = [error, metadata].filter(part => part !== null).join(', ');
  return params === '' ? 'Bearer' : `Bearer ${params}`;
}

function unauthorized(withInvalidTokenError: boolean): Response {
  return new Response(null, {
    status: 401,
    headers: {
      'www-authenticate': bearerChallenge(withInvalidTokenError),
      'cache-control': 'no-store',
    },
  });
}

function ensureUnauthorizedHeaders(response: Response): Response {
  if (response.status !== 401) return response;
  if (!response.headers.has('www-authenticate')) {
    response.headers.set('www-authenticate', bearerChallenge(true));
  }
  response.headers.set('cache-control', 'no-store');
  return response;
}

export async function POST(request: Request): Promise<Response> {
  const authorization = request.headers.get('authorization');
  if (!authorization) return unauthorized(false);
  if (authorization.length > MAX_AUTHORIZATION_LENGTH) return unauthorized(true);
  const organizationId = await utsSignedOrganizationId(authorization);
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    uts: { scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, organizationId },
  });
  if (auth.authFailedResponse) return ensureUnauthorizedHeaders(auth.authFailedResponse);
  if (auth.userBearerFamily !== 'uts') return unauthorized(true);

  const parsed = admissionInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  if (organizationId !== undefined && input.organizationId !== organizationId) {
    return new Response(null, { status: 403 });
  }
  const access = await queryAccessibleCloudAgentSession(db, {
    kiloUserId: auth.user.id,
    cloudAgentSessionId: input.cloudAgentSessionId,
  });
  if (!access || access.organizationId !== input.organizationId) {
    return new Response(null, { status: 403 });
  }

  // A session that belongs to an organization answers to that organization's live SSO policy: an
  // interactive personal token owns neither the payer nor the sign-in requirement it names, and
  // resolving the organization from the session is the only place this route sees it. A policy
  // that cannot be read is retryable, never open.
  if (access.organizationId !== null) {
    try {
      await assertOrganizationSso(auth, access.organizationId);
    } catch (error) {
      if (!(error instanceof TRPCError)) throw error;
      return new Response(null, { status: error.code === 'FORBIDDEN' ? 403 : 503 });
    }
  }

  try {
    if (access.organizationId !== null) {
      await requireActiveSubscriptionOrTrial(access.organizationId);
    }
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')) {
      return new Response(null, { status: 403 });
    }
    throw error;
  }
  if (input.requiresBalance) {
    const { balance, payer } = await getBalanceAndOrgSettings(
      access.organizationId ?? undefined,
      auth.user
    );
    if (!payer) return new Response(null, { status: 403 });
    if (balance < 1) {
      const eligibility =
        input.modelId === undefined
          ? undefined
          : await computeCloudAgentNextBalanceCheckEligibility({
              fromDb: db,
              user: auth.user,
              organizationId: access.organizationId ?? undefined,
              modelId: input.modelId,
            });
      if (!eligibility?.isFree && !eligibility?.hasUserByokAvailable) {
        return new Response(null, { status: 402 });
      }
    }
  }
  return new Response(null, { status: 204 });
}
