import { validateBotGrantPayer } from '@/lib/bot-grants';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE } from '@kilocode/sts-contracts';
import {
  BOT_RUNTIME_PROVIDER_BY_PURPOSE,
  BotRuntimeLinkSchema,
  BotRuntimeSessionIdSchema,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import {
  admissionOutcome,
  resolveModelAndBalanceAdmission,
  startModelAndEligibilityChecks,
  unwrapSettled,
} from '../admission';

const grants = [
  {
    scope: STS_WEB_CLOUD_AGENT_BOT_AUTHORIZE.scope,
    workload: 'cloud-agent-next',
    caller: 'cloud-agent-next',
  },
];
const admission = z
  .strictObject({
    ...BotRuntimeLinkSchema.shape,
    phase: z.enum(['prepare', 'initiate', 'continue']),
    cloudAgentSessionId: BotRuntimeSessionIdSchema,
    modelId: z.string().min(1).max(255).optional(),
  })
  .refine(input => input.phase === 'continue' || input.modelId !== undefined);

export async function POST(request: Request): Promise<Response> {
  try {
    const deployment = await webStsDeployment();
    if (!deployment) return admissionOutcome(503);
    const auth = await verifyServiceToken(
      request,
      deployment,
      grants,
      `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
    );
    if (!auth.ok) return auth.response;

    const parsed = admission.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return admissionOutcome(403);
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
    const platform = BOT_RUNTIME_PROVIDER_BY_PURPOSE[purpose];
    const [modelCheck, eligibilityCheck] =
      modelId !== undefined
        ? startModelAndEligibilityChecks({
            modelId,
            organizationId,
            modelPayer: { kiloUserId: subject, organizationId },
            eligibilityUser: { id: subject },
            requireCustomRouterLookup: true,
            includeSharedServicesConnection: organizationId !== null && platform === 'discord',
          })
        : ([Promise.resolve(true), Promise.resolve(null)] as const);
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
      modelCheck,
      eligibilityCheck,
    ] as const);

    const payer = unwrapSettled(grantResult);
    if (!payer) return admissionOutcome(403);
    if (!unwrapSettled(sessionResult)) return admissionOutcome(403);
    return await resolveModelAndBalanceAdmission({
      modelResult,
      eligibilityResult,
      organizationId,
      payer,
    });
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND')) {
      return admissionOutcome(403);
    }
    console.error('[cloud-agent-bot-admission] dependency unavailable', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return admissionOutcome(503);
  }
}
