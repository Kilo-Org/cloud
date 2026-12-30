import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  MAX_AUTHORIZATION_LENGTH,
  NO_STORE_HEADERS,
  bearerChallengeHeader,
} from '@kilocode/verify';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { requireActiveSubscriptionOrTrial } from '@kilocode/web-shared/lib/organizations/trial-middleware';
import { KILO_API_UTS_SCOPES } from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { utsSignedOrganizationId } from '@/lib/trpc/uts-signed-organization';
import { canonicalOrganizationIdSchema } from '@kilocode/app-shared/organizations';
import { meetsCloudAgentMinimumBalance } from '@kilocode/app-shared/cloud-agent';
import { storedCloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';

const admissionPayerFields = {
  organizationId: canonicalOrganizationIdSchema.nullable(),
  requiresBalance: z.boolean(),
  modelId: z.string().min(1).max(255).optional(),
};

const admissionInput = z.union([
  z.strictObject({
    cloudAgentSessionId: storedCloudAgentSessionIdSchema,
    ...admissionPayerFields,
  }),
  z.strictObject({
    operation: z.literal('prepare'),
    ...admissionPayerFields,
  }),
]);

function tagRequired<Result>(result: Result) {
  return { required: true as const, result };
}

function unauthorizedResponse(): Response {
  return new Response(null, {
    status: 401,
    headers: { ...NO_STORE_HEADERS, 'www-authenticate': bearerChallengeHeader() },
  });
}

export async function POST(request: Request): Promise<Response> {
  const authorization = request.headers.get('authorization');
  if (!authorization || authorization.length > MAX_AUTHORIZATION_LENGTH) {
    return unauthorizedResponse();
  }
  const organizationId = await utsSignedOrganizationId(authorization);
  const auth = await getUserFromAuth({
    adminOnly: false,
    requestHeaders: request.headers,
    uts: { scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, organizationId },
  });
  if (auth.authFailedResponse) return auth.authFailedResponse;
  if (auth.userBearerFamily !== 'uts') return unauthorizedResponse();

  const parsed = admissionInput.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return new Response(null, { status: 400 });
  const input = parsed.data;
  if (organizationId !== undefined && input.organizationId !== organizationId) {
    return new Response(null, { status: 403 });
  }

  let payerOrganizationId: string | null;
  if ('cloudAgentSessionId' in input) {
    const access = await queryAccessibleCloudAgentSession(db, {
      kiloUserId: auth.user.id,
      cloudAgentSessionId: input.cloudAgentSessionId,
      expectedOrganizationId: input.organizationId,
    });
    if (!access || access.organizationId !== input.organizationId) {
      return new Response(null, { status: 403 });
    }
    payerOrganizationId = access.organizationId;
  } else {
    // Preparation has no session to resolve its tenant from, so the request organization must
    // match the credential exactly, just as the Worker's prepare route requires.
    if (input.organizationId !== (organizationId ?? null)) {
      return new Response(null, { status: 403 });
    }
    payerOrganizationId = input.organizationId;
  }

  // Once the tenant scope is verified, the SSO policy, organization
  // entitlement, and payer balance checks are independent. Run them concurrently while keeping
  // strict status precedence when evaluating their settled results.
  const ssoCheck =
    payerOrganizationId !== null
      ? assertOrganizationSso(auth, payerOrganizationId)
      : Promise.resolve();
  const entitlementCheck =
    payerOrganizationId !== null
      ? requireActiveSubscriptionOrTrial(payerOrganizationId)
      : Promise.resolve();
  const balanceCheck = input.requiresBalance
    ? getBalanceAndOrgSettings(payerOrganizationId ?? undefined, auth.user).then(tagRequired)
    : Promise.resolve({ required: false as const });

  const [ssoResult, entitlementResult, balanceResult] = await Promise.allSettled([
    ssoCheck,
    entitlementCheck,
    balanceCheck,
  ] as const);

  // A request that pays an organization answers to that organization's live SSO policy: an
  // interactive personal token owns neither the payer nor the sign-in requirement it names. A
  // policy that cannot be read is retryable, never open.
  if (ssoResult.status === 'rejected') {
    const error = ssoResult.reason;
    if (!(error instanceof TRPCError)) throw error;
    return new Response(null, { status: error.code === 'FORBIDDEN' ? 403 : 503 });
  }

  if (entitlementResult.status === 'rejected') {
    const error = entitlementResult.reason;
    if (error instanceof TRPCError && (error.code === 'NOT_FOUND' || error.code === 'FORBIDDEN')) {
      return new Response(null, { status: 403 });
    }
    throw error;
  }

  if (balanceResult.status === 'rejected') {
    throw balanceResult.reason;
  }
  if (balanceResult.value.required) {
    const { balance, payer } = balanceResult.value.result;
    if (!payer) return new Response(null, { status: 403 });
    if (!meetsCloudAgentMinimumBalance(balance)) {
      const eligibility =
        input.modelId === undefined
          ? undefined
          : await computeCloudAgentNextBalanceCheckEligibility({
              fromDb: db,
              user: auth.user,
              organizationId: payerOrganizationId ?? undefined,
              modelId: input.modelId,
            });
      if (!eligibility?.isFree && !eligibility?.hasUserByokAvailable) {
        return new Response(null, { status: 402 });
      }
    }
  }
  return new Response(null, { status: 204 });
}
