import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { meetsCloudAgentMinimumBalance } from '@kilocode/app-shared/cloud-agent';
import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import {
  getWorkerTrigger,
  type TriggerConfigResponse,
} from '@/lib/webhook-agent/webhook-agent-client';
import {
  canonicalTriggerConfigToResponse,
  hasCanonicalTriggerConfig,
} from '@/lib/webhook-agent/canonical-trigger-config';
import {
  cloud_agent_webhook_triggers as triggers,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import {
  AutomationRuntimeAdmissionSchema,
  automationWorkspaceId,
  INTERNAL_BOT_ORGANIZATION_ROLES,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
  type AutomationRuntimeSource,
} from '@kilocode/uts-contracts';
import { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { activeFinding, activeReview } from '../job-link';

// Admission callers time out at 4s, so the worker lookup must share that
// deadline instead of spending the full 8s control-plane budget.
const WORKER_TRIGGER_ADMISSION_BUDGET_MS = 3_000;

const grants = [
  {
    scope: UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
    workload: 'cloud-agent-next',
    caller: 'cloud-agent-next',
  },
  { scope: UTS_WORK_GRANT_LINK_SCOPE, workload: 'uts', caller: 'uts' },
] as const;

function outcome(status: 204 | 402 | 403 | 503) {
  return new Response(null, { status, headers: { 'cache-control': 'no-store' } });
}

function unwrapSettled<T>(result: PromiseSettledResult<T>): T {
  if (result.status === 'rejected') throw result.reason;
  return result.value;
}

async function hasActiveOrganizationMembership(source: AutomationRuntimeSource) {
  const organizationId = source.organizationId;
  if (organizationId === null) return true;
  const roles =
    source.scope === 'cloud-agent-next:security-analysis.control' ||
    source.scope === 'cloud-agent-next:webhook.org-bot.execute'
      ? INTERNAL_BOT_ORGANIZATION_ROLES
      : source.scope === 'cloud-agent-next:webhook.creator.execute'
        ? ORGANIZATION_SESSION_ACCESS_ROLES
        : undefined;
  const [membership] = await db
    .select({ id: organization_memberships.id })
    .from(organizations)
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.organization_id, organizationId),
        eq(organization_memberships.kilo_user_id, source.subject)
      )
    )
    .where(
      and(
        eq(organizations.id, organizationId),
        isNull(organizations.deleted_at),
        roles === undefined ? undefined : inArray(organization_memberships.role, roles)
      )
    )
    .limit(1);
  return membership !== undefined;
}

export async function POST(request: Request): Promise<Response> {
  try {
    const deployment = await webStsDeployment();
    if (deployment === null) return outcome(503);
    const auth = await verifyServiceToken(
      request,
      deployment,
      grants,
      `${deployment.origin}/.well-known/oauth-protected-resource/api/internal`
    );
    if (!auth.ok) return auth.response;
    const parsed = AutomationRuntimeAdmissionSchema.safeParse(
      await request.json().catch(() => null)
    );
    if (!parsed.success) return outcome(403);
    const input = parsed.data;
    const { source, phase, cloudAgentSessionId, repository, modelId } = input;
    const issuerCall = auth.grant.scope === UTS_WORK_GRANT_LINK_SCOPE;
    if (
      issuerCall !== (phase === 'lease' || phase === 'renew') ||
      (phase === 'prepare') !== (repository !== undefined) ||
      (phase === 'initiate' && modelId === undefined) ||
      ((issuerCall || phase === 'health' || phase === 'credit') && modelId !== undefined)
    )
      return outcome(403);

    const security = source.scope === 'cloud-agent-next:security-analysis.control';
    const unbound = phase === 'credit' || phase === 'prepare' || phase === 'lease';
    const workspace = await automationWorkspaceId(source);
    if (unbound && cloudAgentSessionId !== workspace) return outcome(403);

    let linkOrTrigger: Promise<boolean>;
    let canonicalTrigger: typeof triggers.$inferSelect | null = null;
    let workerTrigger: {
      userId: string | undefined;
      organizationId: string | undefined;
      triggerId: string;
      expectedExecutionUserId: string | null;
      chatSessionId: string | null;
      repository: { platform: string; identity: string } | undefined;
    } | null = null;
    if ('rootGrantId' in source) {
      if (
        (phase === 'credit' && !security) ||
        ((phase === 'continue' || phase === 'health') &&
          source.scope !== 'cloud-agent-next:review-session.resume') ||
        (source.scope === 'cloud-agent-next:review-session.resume' &&
          phase !== 'continue' &&
          phase !== 'health')
      )
        return outcome(403);
      const link = {
        grant_id: source.rootGrantId,
        org: source.organizationId,
        scope: source.scope,
        target: source.target,
      };
      linkOrTrigger = security ? activeFinding(link, input) : activeReview(link, input);
    } else {
      // The Worker checks the exact captured request and active grant on the Trigger DO. Web
      // independently verifies the configured payer's namespace and its declared target.
      if (issuerCall || phase === 'credit' || phase === 'health') return outcome(403);
      const prefix =
        source.organizationId === null
          ? `user/${source.subject}/`
          : `org/${source.organizationId}/`;
      if (!source.target.startsWith(prefix)) return outcome(403);
      const triggerId = source.target.slice(prefix.length);
      if (triggerId.length === 0) return outcome(403);
      const continuesAnotherWorkspace = phase === 'continue' && cloudAgentSessionId !== workspace;
      if (continuesAnotherWorkspace && source.scope === 'cloud-agent-next:webhook.org-bot.execute')
        return outcome(403);
      linkOrTrigger = (async () => {
        // PostgreSQL is canonical for backfilled rows; legacy rows still fall
        // back to the live Trigger DO configuration below.
        const [trigger] = await db
          .select()
          .from(triggers)
          .where(
            and(
              eq(triggers.trigger_id, triggerId),
              source.organizationId === null
                ? and(isNull(triggers.organization_id), eq(triggers.user_id, source.subject))
                : eq(triggers.organization_id, source.organizationId)
            )
          )
          .limit(1);
        canonicalTrigger = trigger ?? null;
        return trigger !== undefined;
      })();
      workerTrigger = {
        userId: source.organizationId === null ? source.subject : undefined,
        organizationId: source.organizationId ?? undefined,
        triggerId,
        expectedExecutionUserId:
          source.scope === 'cloud-agent-next:webhook.creator.execute' ? source.subject : null,
        chatSessionId: continuesAnotherWorkspace ? cloudAgentSessionId : null,
        repository,
      };
    }

    const [payerResult, membershipResult, linkOrTriggerResult] = await Promise.allSettled([
      findUserById(source.subject),
      hasActiveOrganizationMembership(source),
      linkOrTrigger,
    ] as const);
    const payer = unwrapSettled(payerResult);
    if (!payer || isBlockedAccount(payer)) return outcome(403);
    if (source.scope === 'cloud-agent-next:webhook.org-bot.execute') {
      if (payer.is_bot !== true) return outcome(403);
    } else if (source.scope === 'cloud-agent-next:webhook.creator.execute') {
      if (payer.is_bot !== false) return outcome(403);
    }
    if (!unwrapSettled(membershipResult)) return outcome(403);
    if (!unwrapSettled(linkOrTriggerResult)) return outcome(403);
    if (workerTrigger !== null) {
      let config: TriggerConfigResponse;
      if (canonicalTrigger && hasCanonicalTriggerConfig(canonicalTrigger)) {
        config = canonicalTriggerConfigToResponse(canonicalTrigger);
      } else {
        const worker = await getWorkerTrigger(
          workerTrigger.userId,
          workerTrigger.organizationId,
          workerTrigger.triggerId,
          { budgetMs: WORKER_TRIGGER_ADMISSION_BUDGET_MS, signal: request.signal }
        );
        if (worker.found === 'error') return outcome(503);
        if (!worker.found) return outcome(403);
        config = worker.config;
      }
      if (!config.isActive) return outcome(403);
      if ((config.executionUserId ?? null) !== workerTrigger.expectedExecutionUserId)
        return outcome(403);
      if (workerTrigger.chatSessionId !== null) {
        if (
          config.targetType !== 'cloud_agent_chat' ||
          (config.cloudAgentSessionId ?? null) !== workerTrigger.chatSessionId
        )
          return outcome(403);
      } else if (config.targetType !== 'cloud_agent') {
        return outcome(403);
      }
      if (workerTrigger.repository !== undefined) {
        if (
          workerTrigger.repository.platform !== 'github' ||
          config.githubRepo !== workerTrigger.repository.identity
        )
          return outcome(403);
      }
    }

    if (issuerCall || phase === 'health' || (phase === 'prepare' && modelId === undefined))
      return outcome(204);
    const organizationId = source.organizationId;
    if (modelId !== undefined) {
      if (
        !(await isGatewayModelAvailable({
          fromDb: db,
          modelId,
          countryCode: null,
          payer: { kiloUserId: source.subject, organizationId },
        }))
      )
        return outcome(403);
      const eligibility = await computeCloudAgentNextBalanceCheckEligibility({
        fromDb: db,
        user: payer,
        modelId,
        organizationId: organizationId ?? undefined,
      });
      if (eligibility.reconnectRequired) return outcome(403);
      if (eligibility.isFree || eligibility.hasUserByokAvailable) return outcome(204);
    }
    const { balance } = await getBalanceAndOrgSettings(organizationId ?? undefined, payer);
    return outcome(meetsCloudAgentMinimumBalance(balance) ? 204 : 402);
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND'))
      return outcome(403);
    return outcome(503);
  }
}
