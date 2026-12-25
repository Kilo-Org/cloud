import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { TRPCError } from '@trpc/server';
import { and, eq, isNull, desc } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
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
  listWorkerRequests,
  buildInboundUrl,
  type TriggerConfigResponse,
} from '@/lib/webhook-agent/webhook-agent-client';
import {
  summarizeRequestForAdmin,
  type AdminWebhookRequestSummary,
} from '@/lib/webhook-agent/request-projection';
import {
  canonicalTriggerConfigToResponse,
  hasCanonicalTriggerConfig,
  mergeCanonicalTriggerRuntimeFields,
} from '@/lib/webhook-agent/canonical-trigger-config';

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
    limit: z.number().min(1).max(100).default(50),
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
        githubRepo: cloud_agent_webhook_triggers.github_repo,
        isActive: cloud_agent_webhook_triggers.is_active,
        createdAt: cloud_agent_webhook_triggers.created_at,
        updatedAt: cloud_agent_webhook_triggers.updated_at,
      })
      .from(cloud_agent_webhook_triggers)
      .where(whereClause)
      .orderBy(desc(cloud_agent_webhook_triggers.created_at));

    return triggers.map(trigger => ({
      ...trigger,
      inboundUrl: buildInboundUrl(
        scope === 'user' ? id : undefined,
        scope === 'org' ? id : undefined,
        trigger.triggerId
      ),
    }));
  }),

  get: adminProcedure.input(AdminTriggerGetInput).query(async ({ input }) => {
    const { scope, id } = resolveScope(input);

    const whereClause =
      scope === 'org'
        ? and(
            eq(cloud_agent_webhook_triggers.organization_id, id),
            eq(cloud_agent_webhook_triggers.trigger_id, input.triggerId)
          )
        : and(
            eq(cloud_agent_webhook_triggers.user_id, id),
            eq(cloud_agent_webhook_triggers.trigger_id, input.triggerId),
            isNull(cloud_agent_webhook_triggers.organization_id)
          );

    const [trigger] = await db.select().from(cloud_agent_webhook_triggers).where(whereClause);

    if (!trigger) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
    }

    let config: TriggerConfigResponse;
    if (hasCanonicalTriggerConfig(trigger)) {
      config = canonicalTriggerConfigToResponse(trigger);
      if (trigger.activation_mode === 'scheduled') {
        const workerResult = await getWorkerTrigger(
          scope === 'user' ? id : undefined,
          scope === 'org' ? id : undefined,
          input.triggerId
        );
        if (workerResult.found === true) {
          config = mergeCanonicalTriggerRuntimeFields(config, workerResult.config);
        }
      }
    } else {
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

      config = workerResult.config;
    }

    const inboundUrl = buildInboundUrl(
      scope === 'user' ? id : undefined,
      scope === 'org' ? id : undefined,
      input.triggerId
    );

    return {
      ...config,
      inboundUrl,
      canEdit: true,
      canEditReason: null as WebhookTriggerEditRestriction,
      canRun: true,
    };
  }),

  getRequestLogs: sessionViewerProcedure
    .input(
      AdminTriggerGetInput.and(
        z.object({ requestId: z.string().uuid(), cursor: z.string().optional() })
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
      return input.cursor !== undefined
        ? getWebhookRequestLogs(
            scope === 'user' ? id : undefined,
            scope === 'org' ? id : undefined,
            input.triggerId,
            input.requestId,
            { cursor: input.cursor }
          )
        : getWebhookRequestLogs(
            scope === 'user' ? id : undefined,
            scope === 'org' ? id : undefined,
            input.triggerId,
            input.requestId
          );
    }),

  listRequests: sessionViewerProcedure
    .input(AdminTriggerRequestsInput)
    .query(async ({ input }): Promise<AdminWebhookRequestSummary[]> => {
      const { scope, id } = resolveScope(input);

      const whereClause =
        scope === 'org'
          ? and(
              eq(cloud_agent_webhook_triggers.organization_id, id),
              eq(cloud_agent_webhook_triggers.trigger_id, input.triggerId)
            )
          : and(
              eq(cloud_agent_webhook_triggers.user_id, id),
              eq(cloud_agent_webhook_triggers.trigger_id, input.triggerId),
              isNull(cloud_agent_webhook_triggers.organization_id)
            );

      const [trigger] = await db
        .select({
          id: cloud_agent_webhook_triggers.id,
          triggerId: cloud_agent_webhook_triggers.trigger_id,
        })
        .from(cloud_agent_webhook_triggers)
        .where(whereClause);

      if (!trigger) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
      }

      const result = await listWorkerRequests(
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
