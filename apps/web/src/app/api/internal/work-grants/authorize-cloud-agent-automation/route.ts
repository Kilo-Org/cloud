import { computeCloudAgentNextBalanceCheckEligibility } from '@/lib/cloud-agent-next/balance-check-eligibility';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { getWorkerTrigger } from '@/lib/webhook-agent/webhook-agent-client';
import {
  cloud_agent_webhook_triggers as triggers,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import {
  AutomationRuntimeAdmissionSchema,
  automationWorkspaceId,
  INTERNAL_BOT_ORGANIZATION_ROLES,
  UTS_AUTOMATION_RUNTIME_ADMISSION_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
} from '@kilocode/uts-contracts';
import { isGatewayModelAvailable } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getBalanceAndOrgSettings } from '@kilocode/web-shared/lib/organizations/organization-usage';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { queryAccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { activeFinding, activeReview } from '../job-link';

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
    if (unbound && cloudAgentSessionId !== (await automationWorkspaceId(source)))
      return outcome(403);

    const payer = await findUserById(source.subject);
    if (!payer || payer.blocked_at !== null || payer.blocked_reason !== null) return outcome(403);
    if (source.scope === 'cloud-agent-next:webhook.org-bot.execute' && payer.is_bot !== true)
      return outcome(403);

    const organizationId = source.organizationId;
    if (organizationId !== null) {
      const [organization] = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)))
        .limit(1);
      if (!organization) return outcome(403);

      const allowedRoles =
        source.scope === 'cloud-agent-next:webhook.creator.execute'
          ? (['owner', 'admin', 'member'] as const)
          : source.scope === 'cloud-agent-next:security-analysis.control' ||
              source.scope === 'cloud-agent-next:webhook.org-bot.execute'
            ? INTERNAL_BOT_ORGANIZATION_ROLES
            : undefined;
      const [membership] = await db
        .select({ id: organization_memberships.id })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, organizationId),
            eq(organization_memberships.kilo_user_id, source.subject),
            allowedRoles === undefined
              ? undefined
              : inArray(organization_memberships.role, [...allowedRoles])
          )
        )
        .limit(1);
      if (!membership) return outcome(403);

      const [disabledServiceAccount] = await db
        .select({ id: organization_service_accounts.id })
        .from(organization_service_accounts)
        .where(
          and(
            eq(organization_service_accounts.organization_id, organizationId),
            eq(organization_service_accounts.kilo_user_id, source.subject),
            or(
              sql`${organization_service_accounts.status} <> 'active'`,
              isNotNull(organization_service_accounts.deleted_at)
            )
          )
        )
        .limit(1);
      if (disabledServiceAccount) return outcome(403);
    }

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
      if (!(await (security ? activeFinding(link, input) : activeReview(link, input))))
        return outcome(403);
    } else {
      // The Worker checks the exact captured request and active grant on the Trigger DO. Web
      // independently verifies the configured payer's namespace and its declared target.
      if (issuerCall || phase === 'credit' || phase === 'health') return outcome(403);
      const prefix =
        source.organizationId === null
          ? `user/${source.subject}/`
          : `org/${source.organizationId}/`;
      const [trigger] = await db
        .select({ id: triggers.id, triggerId: triggers.trigger_id })
        .from(triggers)
        .where(
          and(
            sql`${prefix} || ${triggers.trigger_id} = ${source.target}`,
            source.organizationId === null
              ? and(isNull(triggers.organization_id), eq(triggers.user_id, source.subject))
              : eq(triggers.organization_id, source.organizationId),
            eq(triggers.is_active, true),
            phase === 'continue' && cloudAgentSessionId !== (await automationWorkspaceId(source))
              ? and(
                  eq(triggers.target_type, 'cloud_agent_chat'),
                  eq(triggers.cloud_agent_session_id, cloudAgentSessionId)
                )
              : eq(triggers.target_type, 'cloud_agent'),
            repository === undefined
              ? undefined
              : and(
                  sql`${repository.platform} = 'github'`,
                  eq(triggers.github_repo, repository.identity)
                )
          )
        )
        .limit(1);
      if (!trigger) return outcome(403);
      if (source.organizationId !== null) {
        const worker = await getWorkerTrigger(undefined, source.organizationId, trigger.triggerId);
        if (worker.found === 'error') return outcome(503);
        if (!worker.found) return outcome(403);
        const config = worker.config;
        if (!config.isActive) return outcome(403);
        if (source.scope === 'cloud-agent-next:webhook.creator.execute') {
          if (config.executionUserId !== source.subject) return outcome(403);
        } else if (source.scope === 'cloud-agent-next:webhook.org-bot.execute') {
          if (config.executionUserId !== null && config.executionUserId !== undefined)
            return outcome(403);
          if (config.targetType === 'cloud_agent_chat') return outcome(403);
        } else {
          return outcome(403);
        }
        if (config.targetType === 'cloud_agent_chat') {
          if (
            phase !== 'continue' ||
            config.cloudAgentSessionId !== cloudAgentSessionId ||
            !(await queryAccessibleCloudAgentSession(db, {
              kiloUserId: source.subject,
              cloudAgentSessionId,
              expectedOrganizationId: source.organizationId,
            }))
          )
            return outcome(403);
        } else if (
          config.targetType !== 'cloud_agent' ||
          (phase === 'continue' && cloudAgentSessionId !== (await automationWorkspaceId(source)))
        ) {
          return outcome(403);
        }
      }
    }

    if (issuerCall || phase === 'health' || (phase === 'prepare' && modelId === undefined))
      return outcome(204);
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
    return outcome(balance >= 1 ? 204 : 402);
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND'))
      return outcome(403);
    return outcome(503);
  }
}
