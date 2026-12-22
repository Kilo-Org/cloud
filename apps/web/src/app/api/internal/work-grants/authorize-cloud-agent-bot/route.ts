import { meetsCloudAgentMinimumBalance } from '@kilocode/app-shared/cloud-agent';
import { validateBotGrantPayer } from '@/lib/bot-grants';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { cloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE } from '@kilocode/sts-contracts';
import { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';

const grants = [
  {
    scope: STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE.scope,
    workload: 'cloud-agent-next',
    caller: 'cloud-agent-next',
  },
];
const platformByPurpose = {
  'slack-bot': 'slack',
  'github-bot': 'github',
  'discord-bot': 'discord',
} as const;
const admission = z
  .strictObject({
    grantId: z.uuid(),
    subject: z.string().min(1).max(255),
    purpose: z.enum(['slack-bot', 'github-bot', 'discord-bot']),
    target: z.templateLiteral(['installation:', z.uuid()]),
    organizationId: z.uuid().nullable(),
    phase: z.enum(['prepare', 'initiate', 'continue']),
    cloudAgentSessionId: cloudAgentSessionIdSchema,
    modelId: z.string().min(1).max(255).optional(),
  })
  .refine(input => input.phase === 'continue' || input.modelId !== undefined);

function outcome(status: 204 | 402 | 403 | 503): Response {
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
}

function settled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

export async function POST(request: Request): Promise<Response> {
  try {
    const deployment = await webStsDeployment();
    if (!deployment) return outcome(503);
    const auth = await verifyServiceToken(
      request,
      deployment,
      grants,
      `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
    );
    if (!auth.ok) return auth.response;

    const parsed = admission.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return outcome(403);
    const {
      grantId,
      subject,
      purpose,
      target,
      organizationId,
      phase,
      cloudAgentSessionId,
      modelId,
    } = parsed.data;
    const platform = platformByPurpose[purpose];
    const [grantResult, sessionResult, modelResult, eligibilityResult] = await Promise.allSettled([
      validateBotGrantPayer({
        platform,
        integrationId: target.slice('installation:'.length),
        subject,
        organizationId,
        grantId,
      }),
      phase !== 'prepare'
        ? queryAccessibleCloudAgentSession(db, {
            kiloUserId: subject,
            cloudAgentSessionId,
            expectedOrganizationId: organizationId,
          })
        : Promise.resolve(true),
      modelId !== undefined
        ? isGatewayModelAvailable({
            fromDb: db,
            modelId,
            countryCode: null,
            payer: { kiloUserId: subject, organizationId },
            requireCustomRouterLookup: true,
          })
        : Promise.resolve(true),
      modelId !== undefined
        ? computeCloudAgentNextBalanceCheckEligibility({
            fromDb: db,
            user: { id: subject },
            modelId,
            organizationId: organizationId ?? undefined,
            includeSharedServicesConnection: organizationId !== null && platform === 'discord',
          })
        : Promise.resolve(null),
    ]);

    const payer = settled(grantResult);
    if (!payer) return outcome(403);
    if (!settled(sessionResult)) return outcome(403);
    if (!settled(modelResult)) return outcome(403);
    const eligibility = settled(eligibilityResult);
    if (eligibility) {
      if (eligibility.reconnectRequired) return outcome(403);
      if (eligibility.isFree || eligibility.hasUserByokAvailable) return outcome(204);
    }

    const { balance } = await getBalanceAndOrgSettings(organizationId ?? undefined, payer);
    return outcome(meetsCloudAgentMinimumBalance(balance) ? 204 : 402);
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) {
      return outcome(403);
    }
    console.error('[cloud-agent-bot-admission] dependency unavailable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return outcome(503);
  }
}
