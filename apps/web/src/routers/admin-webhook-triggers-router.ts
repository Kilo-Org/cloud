import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull, desc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import {
  buildTriggerConfigFromRow,
  sanitizeTriggerConfigForResponse,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { resolveCloudAgentSessionIds } from '@/lib/webhook-session-resolution';
import { getWebhookRequestLogs } from '@/lib/webhook-request-logs';
import { sessionViewerProcedure } from '@/lib/trpc/admin-procedures';
import {
  organizationActionTarget,
  recordAdminAction,
  userActionTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  triggerIdSchema,
  type WebhookTriggerEditRestriction,
} from '@/lib/webhook-trigger-validation';
import {
  getWorkerTrigger,
  listWorkerAdminRequestSummaries,
} from '@/lib/webhook-agent/webhook-agent-client';
import {
  summarizeRequestForAdmin,
  type AdminWebhookRequestSummary,
} from '@/lib/webhook-agent/request-projection';

const AdminUserScope = z.object({ scope: z.literal('user'), userId: z.string() });
const AdminOrgScope = z.object({
  scope: z.literal('organization'),
  organizationId: z.string().uuid(),
});
const AdminTriggerScopeSchema = z.discriminatedUnion('scope', [AdminUserScope, AdminOrgScope]);

const AdminTriggerListInput = AdminTriggerScopeSchema;

const AdminTriggerGetInput = AdminTriggerScopeSchema.and(
  z.object({
    triggerId: triggerIdSchema,
  })
);

const AdminTriggerRequestsInput = AdminTriggerGetInput.and(
  z.object({
    limit: z.number().int().min(1).max(100).default(50),
  })
);

function resolveScope(input: z.infer<typeof AdminTriggerScopeSchema>) {
  if (input.scope === 'organization') {
    return { scope: 'org' as const, id: input.organizationId };
  }
  return { scope: 'user' as const, id: input.userId };
}

export const adminWebhookTriggersRouter = createTRPCRouter({
  list: adminProcedure.input(AdminTriggerListInput).query(async ({ input }) => {
    const { scope, id } = resolveScope(input);

    const whereClause =
      scope === 'org'
        ? eq(cloud_agent_webhook_triggers.organization_id, id)
        : and(
            eq(cloud_agent_webhook_triggers.user_id, id),
            isNull(cloud_agent_webhook_triggers.organization_id)
          );

    const triggers = await db
      .select({
        id: cloud_agent_webhook_triggers.id,
        triggerId: cloud_agent_webhook_triggers.trigger_id,
        targetType: cloud_agent_webhook_triggers.target_type,
        githubRepo: cloud_agent_webhook_triggers.github_repo,
        isActive: cloud_agent_webhook_triggers.is_active,
        activationMode: cloud_agent_webhook_triggers.activation_mode,
        cronExpression: cloud_agent_webhook_triggers.cron_expression,
        cronTimezone: cloud_agent_webhook_triggers.cron_timezone,
        createdAt: cloud_agent_webhook_triggers.created_at,
        updatedAt: cloud_agent_webhook_triggers.updated_at,
      })
      .from(cloud_agent_webhook_triggers)
      .where(whereClause)
      .orderBy(desc(cloud_agent_webhook_triggers.created_at));

    return triggers.map(trigger => ({
      ...trigger,
      activationMode:
        trigger.activationMode === 'scheduled' ? ('scheduled' as const) : ('webhook' as const),
    }));
  }),

  get: adminProcedure.input(AdminTriggerGetInput).query(async ({ input }) => {
    const { scope, id } = resolveScope(input);

    const [dbTrigger] = await db
      .select()
      .from(cloud_agent_webhook_triggers)
      .where(
        and(
          eq(cloud_agent_webhook_triggers.trigger_id, input.triggerId),
          scope === 'org'
            ? eq(cloud_agent_webhook_triggers.organization_id, id)
            : and(
                eq(cloud_agent_webhook_triggers.user_id, id),
                isNull(cloud_agent_webhook_triggers.organization_id)
              )
        )
      )
      .limit(1);

    if (dbTrigger && dbTrigger.prompt_template !== null) {
      let runtime: { lastScheduledAt?: string | null; nextScheduledAt?: string | null } | undefined;
      try {
        const workerResult = await getWorkerTrigger(
          scope === 'user' ? id : undefined,
          scope === 'org' ? id : undefined,
          input.triggerId
        );
        if (workerResult.found === false) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
        }
        if (workerResult.found === true) {
          runtime = {
            lastScheduledAt: workerResult.config.lastScheduledAt,
            nextScheduledAt: workerResult.config.nextScheduledAt,
          };
        }
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        console.error('Failed to read trigger runtime fields from worker', {
          triggerId: input.triggerId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      const config = sanitizeTriggerConfigForResponse(
        buildTriggerConfigFromRow(dbTrigger, runtime)
      );
      if (config) {
        return {
          ...config,
          canEdit: true,
          canEditReason: null as WebhookTriggerEditRestriction,
          canRun: true,
        };
      }
    }

    const workerResult = await getWorkerTrigger(
      scope === 'user' ? id : undefined,
      scope === 'org' ? id : undefined,
      input.triggerId
    );

    if (workerResult.found === false) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
    }

    if (workerResult.found === 'error') {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Failed to fetch trigger configuration',
      });
    }

    return {
      ...workerResult.config,
      canEdit: true,
      canEditReason: null as WebhookTriggerEditRestriction,
      canRun: true,
    };
  }),

  getRequestLogs: sessionViewerProcedure
    .input(
      AdminTriggerGetInput.and(
        z.object({
          requestId: z.string().uuid(),
          cursor: z.string().optional(),
          errorsOnly: z.boolean().optional(),
        })
      )
    )
    .query(async ({ input, ctx }) => {
      const { scope, id } = resolveScope(input);
      const [trigger] = await db
        .select({ id: cloud_agent_webhook_triggers.id })
        .from(cloud_agent_webhook_triggers)
        .where(
          and(
            eq(cloud_agent_webhook_triggers.trigger_id, input.triggerId),
            scope === 'org'
              ? eq(cloud_agent_webhook_triggers.organization_id, id)
              : and(
                  eq(cloud_agent_webhook_triggers.user_id, id),
                  isNull(cloud_agent_webhook_triggers.organization_id)
                )
          )
        );
      if (!trigger) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
      }
      await recordAdminAction(ctx, {
        action: 'webhook_trigger.request_logs.view',
        target: scope === 'org' ? organizationActionTarget(id) : userActionTarget(id),
        message: 'Viewed webhook trigger request logs',
        metadata: { triggerId: input.triggerId, requestId: input.requestId },
      });
      const logOptions: { cursor?: string; errorsOnly?: boolean } = {};
      if (input.cursor !== undefined) logOptions.cursor = input.cursor;
      if (input.errorsOnly !== undefined) logOptions.errorsOnly = input.errorsOnly;
      const scopeUserId = scope === 'user' ? id : undefined;
      const scopeOrganizationId = scope === 'org' ? id : undefined;
      if (Object.keys(logOptions).length === 0) {
        return getWebhookRequestLogs(
          scopeUserId,
          scopeOrganizationId,
          input.triggerId,
          input.requestId
        );
      }
      return getWebhookRequestLogs(
        scopeUserId,
        scopeOrganizationId,
        input.triggerId,
        input.requestId,
        logOptions
      );
    }),

  listRequests: sessionViewerProcedure
    .input(AdminTriggerRequestsInput)
    .query(async ({ input }): Promise<AdminWebhookRequestSummary[]> => {
      const { scope, id } = resolveScope(input);

      const result = await listWorkerAdminRequestSummaries(
        scope === 'user' ? id : undefined,
        scope === 'org' ? id : undefined,
        input.triggerId,
        input.limit
      );

      if (!result.success) {
        if (result.isNotFound) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to list requests',
        });
      }

      const cloudAgentSessionIds = result.requests
        .map(request => request.cloudAgentSessionId)
        .filter((sessionId): sessionId is string => sessionId !== null);

      const sessionIdMap = await resolveCloudAgentSessionIds(cloudAgentSessionIds, {
        includeLegacyV1: true,
      });

      return result.requests.map(request =>
        summarizeRequestForAdmin({
          ...request,
          kiloSessionId: request.cloudAgentSessionId
            ? (sessionIdMap.get(request.cloudAgentSessionId) ?? null)
            : null,
        })
      );
    }),
});
