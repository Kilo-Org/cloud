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
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { meetsCloudAgentMinimumBalance } from '@kilocode/app-shared/cloud-agent';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';

const admissionInput = z.strictObject({
  cloudAgentSessionId: z.string().min(1).max(256),
  organizationId: z.uuid().toLowerCase().nullable(),
  requiresBalance: z.boolean(),
  modelId: z.string().min(1).max(255).optional(),
});

export async function POST(request: Request): Promise<Response> {
  const authorization = request.headers.get('authorization');
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) {
    return new Response(null, { status: 401 });
  }
  const organizationId = await utsSignedOrganizationId(authorization);
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    uts: { scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, organizationId },
  });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  if (auth.userBearerFamily !== 'uts') return new Response(null, { status: 401 });

  const parsed = admissionInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  if (organizationId !== undefined && input.organizationId !== organizationId) {
    return new Response(null, { status: 403 });
  }
  const access = await queryAccessibleCloudAgentSession(db, {
    kiloUserId: auth.user.id,
    cloudAgentSessionId: input.cloudAgentSessionId,
    expectedOrganizationId: input.organizationId,
  });
  if (!access || access.organizationId !== input.organizationId) {
    return new Response(null, { status: 403 });
  }
  const sessionOrganizationId = access.organizationId;

  // Capture each promise immediately so a concurrent failure never becomes an unhandled rejection
  // while an earlier check decides the response. Precedence stays SSO policy, then entitlement,
  // then balance.
  const capture = <T>(run: () => Promise<T>) =>
    Promise.resolve()
      .then(run)
      .then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );

  // A session that belongs to an organization answers to that organization's live SSO policy: an
  // interactive personal token owns neither the payer nor the sign-in requirement it names, and
  // resolving the organization from the session is the only place this route sees it. A policy
  // that cannot be read is retryable, never open.
  const ssoCheck =
    sessionOrganizationId !== null
      ? capture(() => assertOrganizationSso(auth, sessionOrganizationId))
      : undefined;
  const entitlementCheck =
    sessionOrganizationId !== null
      ? capture(() => requireActiveSubscriptionOrTrial(sessionOrganizationId))
      : undefined;
  const balanceCheck = input.requiresBalance
    ? capture(() => getBalanceAndOrgSettings(sessionOrganizationId ?? undefined, auth.user))
    : undefined;

  if (ssoCheck) {
    const result = await ssoCheck;
    if (!result.ok) {
      if (!(result.error instanceof TRPCError)) throw result.error;
      return new Response(null, { status: result.error.code === 'FORBIDDEN' ? 403 : 503 });
    }
  }

  if (entitlementCheck) {
    const result = await entitlementCheck;
    if (!result.ok) {
      if (
        result.error instanceof TRPCError &&
        (result.error.code === 'NOT_FOUND' || result.error.code === 'FORBIDDEN')
      ) {
        return new Response(null, { status: 403 });
      }
      throw result.error;
    }
  }

  if (balanceCheck) {
    const result = await balanceCheck;
    if (!result.ok) throw result.error;
    const { balance, payer } = result.value;
    if (!payer) return new Response(null, { status: 403 });
    if (!meetsCloudAgentMinimumBalance(balance)) {
      const eligibility =
        input.modelId === undefined
          ? undefined
          : await computeCloudAgentNextBalanceCheckEligibility({
              fromDb: db,
              user: auth.user,
              organizationId: sessionOrganizationId ?? undefined,
              modelId: input.modelId,
            });
      if (!eligibility?.isFree && !eligibility?.hasUserByokAvailable) {
        return new Response(null, { status: 402 });
      }
    }
  }
  return new Response(null, { status: 204 });
}
