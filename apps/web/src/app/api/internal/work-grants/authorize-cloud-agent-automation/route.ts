import { ORGANIZATION_SESSION_ACCESS_ROLES } from '@kilocode/app-shared/organizations';
import { getPostgresErrorCode } from '@/lib/db-errors';
import { verifyServiceToken, webStsDeployment } from '@/lib/internal-api-auth';
import { getWorkerTrigger } from '@/lib/webhook-agent/webhook-agent-client';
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
  UTS_REVIEW_SESSION_RESUME_SCOPE,
  UTS_SECURITY_ANALYSIS_CONTROL_SCOPE,
  UTS_WORK_GRANT_LINK_SCOPE,
  type AutomationRuntimeAdmission,
  type AutomationRuntimeSource,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  parseTraceContext,
  traceLogFields,
} from '@kilocode/web-shared/lib/observability/trace-context';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBlockedAccount } from '@kilocode/web-shared/lib/user/account-status';
import { TRPCError } from '@trpc/server';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { activeFinding, activeReview } from '../job-link';
import {
  admissionOutcome,
  resolveModelAndBalanceAdmission,
  startModelAndEligibilityChecks,
  unwrapSettled,
} from '../admission';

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

async function hasActiveOrganizationMembership(source: AutomationRuntimeSource) {
  const organizationId = source.organizationId;
  if (organizationId === null) return true;
  const roles =
    source.scope === UTS_SECURITY_ANALYSIS_CONTROL_SCOPE ||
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
  const traceContext = parseTraceContext(request.headers);
  let admissionPhase: AutomationRuntimeAdmission['phase'] | undefined;
  let admissionSourceScope: AutomationRuntimeSource['scope'] | undefined;
  try {
    const deployment = await webStsDeployment();
    if (deployment === null) {
      const traceFields = traceLogFields(traceContext);
      if (Object.keys(traceFields).length > 0) {
        console.error('[cloud-agent-automation-admission] STS deployment unavailable', traceFields);
      } else {
        console.error('[cloud-agent-automation-admission] STS deployment unavailable');
      }
      return admissionOutcome(503);
    }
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
    if (!parsed.success) return admissionOutcome(403);
    const input = parsed.data;
    const { source, phase, cloudAgentSessionId, repository, modelId } = input;
    admissionPhase = phase;
    admissionSourceScope = source.scope;
    const issuerCall = auth.grant.scope === UTS_WORK_GRANT_LINK_SCOPE;
    if (
      issuerCall !== (phase === 'lease' || phase === 'renew') ||
      (phase === 'prepare') !== (repository !== undefined) ||
      (phase === 'initiate' && modelId === undefined) ||
      ((issuerCall || phase === 'health' || phase === 'credit') && modelId !== undefined)
    )
      return admissionOutcome(403);

    const security = source.scope === UTS_SECURITY_ANALYSIS_CONTROL_SCOPE;
    const unbound = phase === 'credit' || phase === 'prepare' || phase === 'lease';
    const workspace = await automationWorkspaceId(source);
    if (unbound && cloudAgentSessionId !== workspace) return admissionOutcome(403);

    let linkOrTrigger: Promise<boolean>;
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
          source.scope !== UTS_REVIEW_SESSION_RESUME_SCOPE) ||
        (source.scope === UTS_REVIEW_SESSION_RESUME_SCOPE &&
          phase !== 'continue' &&
          phase !== 'health')
      )
        return admissionOutcome(403);
      const link = {
        grant_id: source.rootGrantId,
        org: source.organizationId,
        scope: source.scope,
        target: source.target,
      };
      linkOrTrigger = security
        ? activeFinding(link, input)
        : activeReview(link, input, request.signal);
    } else {
      // The Worker checks the exact captured request and active grant on the Trigger DO. Web
      // independently verifies the configured payer's namespace and its declared target.
      if (issuerCall || phase === 'credit' || phase === 'health') return admissionOutcome(403);
      const prefix =
        source.organizationId === null
          ? `user/${source.subject}/`
          : `org/${source.organizationId}/`;
      if (!source.target.startsWith(prefix)) return admissionOutcome(403);
      const triggerId = source.target.slice(prefix.length);
      if (triggerId.length === 0) return admissionOutcome(403);
      const continuesAnotherWorkspace = phase === 'continue' && cloudAgentSessionId !== workspace;
      if (continuesAnotherWorkspace && source.scope === 'cloud-agent-next:webhook.org-bot.execute')
        return admissionOutcome(403);
      linkOrTrigger = (async () => {
        // PostgreSQL owns uniqueness/listings only. Every behavioral attribute comes
        // from the live Trigger DO configuration below.
        const [trigger] = await db
          .select({ id: triggers.id })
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

    let workerAbort: AbortController | undefined;
    let workerLookup: Promise<
      | { ok: true; value: Awaited<ReturnType<typeof getWorkerTrigger>> }
      | { ok: false; reason: unknown }
    > | null = null;
    const modelAndEligibility =
      modelId === undefined
        ? undefined
        : (() => {
            const [modelCheck, eligibilityCheck] = startModelAndEligibilityChecks({
              modelId,
              organizationId: source.organizationId,
              modelPayer: { kiloUserId: source.subject, organizationId: source.organizationId },
              eligibilityUser: { id: source.subject },
            });
            return Promise.allSettled([modelCheck, eligibilityCheck] as const);
          })();
    if (workerTrigger !== null) {
      const abort = new AbortController();
      workerAbort = abort;
      const target = workerTrigger;
      workerLookup = (async () => {
        try {
          return {
            ok: true as const,
            value: await getWorkerTrigger(target.userId, target.organizationId, target.triggerId, {
              budgetMs: WORKER_TRIGGER_ADMISSION_BUDGET_MS,
              signal: AbortSignal.any([request.signal, abort.signal]),
              ...(traceContext !== undefined ? { traceContext } : {}),
            }),
          };
        } catch (reason) {
          return { ok: false as const, reason };
        }
      })();
    }

    let workerAwaited = false;
    try {
      const [payerResult, membershipResult, linkOrTriggerResult] = await Promise.allSettled([
        findUserById(source.subject),
        hasActiveOrganizationMembership(source),
        linkOrTrigger,
      ] as const);
      const payer = unwrapSettled(payerResult);
      if (!payer || isBlockedAccount(payer)) return admissionOutcome(403);
      if (source.scope === 'cloud-agent-next:webhook.org-bot.execute') {
        if (payer.is_bot !== true) return admissionOutcome(403);
      } else if (source.scope === 'cloud-agent-next:webhook.creator.execute') {
        if (payer.is_bot !== false) return admissionOutcome(403);
      }
      if (!unwrapSettled(membershipResult)) return admissionOutcome(403);
      if (!unwrapSettled(linkOrTriggerResult)) return admissionOutcome(403);
      if (workerTrigger !== null && workerLookup !== null) {
        workerAwaited = true;
        const settled = await workerLookup;
        if (!settled.ok) throw settled.reason;
        const worker = settled.value;
        if (worker.found === 'error') {
          console.error('[cloud-agent-automation-admission] worker trigger lookup failed', {
            phase: admissionPhase,
            sourceScope: admissionSourceScope,
            status: worker.status,
            error: worker.error,
            ...traceLogFields(traceContext),
          });
          return admissionOutcome(503);
        }
        if (!worker.found) return admissionOutcome(403);
        const config = worker.config;
        if (!config.isActive) return admissionOutcome(403);
        if ((config.executionUserId ?? null) !== workerTrigger.expectedExecutionUserId)
          return admissionOutcome(403);
        if (workerTrigger.chatSessionId !== null) {
          if (
            config.targetType !== 'cloud_agent_chat' ||
            (config.cloudAgentSessionId ?? null) !== workerTrigger.chatSessionId
          )
            return admissionOutcome(403);
        } else if (config.targetType !== 'cloud_agent') {
          return admissionOutcome(403);
        }
        if (workerTrigger.repository !== undefined) {
          if (
            workerTrigger.repository.platform !== 'github' ||
            config.githubRepo !== workerTrigger.repository.identity
          )
            return admissionOutcome(403);
        }
      }

      if (issuerCall || phase === 'health' || (phase === 'prepare' && modelId === undefined))
        return admissionOutcome(204);
      const organizationId = source.organizationId;
      if (modelAndEligibility !== undefined) {
        const [modelResult, eligibilityResult] = await modelAndEligibility;
        return await resolveModelAndBalanceAdmission({
          modelResult,
          eligibilityResult,
          organizationId,
          payer,
        });
      }
      return await resolveModelAndBalanceAdmission({
        organizationId,
        payer,
      });
    } finally {
      if (!workerAwaited) workerAbort?.abort();
    }
  } catch (error) {
    if (error instanceof TRPCError && (error.code === 'FORBIDDEN' || error.code === 'NOT_FOUND'))
      return admissionOutcome(403);
    const errorCode = getPostgresErrorCode(error);
    console.error('[cloud-agent-automation-admission] dependency unavailable', {
      ...(admissionPhase !== undefined ? { phase: admissionPhase } : {}),
      ...(admissionSourceScope !== undefined ? { sourceScope: admissionSourceScope } : {}),
      errorName: error instanceof Error ? error.name : typeof error,
      ...(errorCode !== null ? { errorCode } : {}),
      ...traceLogFields(traceContext),
    });
    return admissionOutcome(503);
  }
}
