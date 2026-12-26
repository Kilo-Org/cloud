import type { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfigResponse } from './webhook-agent-client';

export type WebhookTriggerRegistryRow = Pick<
  typeof cloud_agent_webhook_triggers.$inferSelect,
  | 'trigger_id'
  | 'user_id'
  | 'organization_id'
  | 'target_type'
  | 'cloud_agent_session_id'
  | 'kiloclaw_instance_id'
  | 'activation_mode'
  | 'cron_expression'
  | 'cron_timezone'
  | 'github_repo'
  | 'is_active'
  | 'profile_id'
  | 'execution_user_id'
  | 'mode'
  | 'model'
  | 'variant'
  | 'sandbox_allocation'
  | 'environment_id'
  | 'prompt_template'
  | 'body_schema'
  | 'auto_commit'
  | 'condense_on_complete'
  | 'skip_if_running'
  | 'created_at'
>;

/**
 * Legacy rows predate the configuration projection and still carry only the
 * listing/ownership columns; their full configuration lives in TriggerDO.
 */
export function hasCanonicalTriggerConfig(row: {
  prompt_template: string | null | undefined;
}): row is { prompt_template: string } {
  return row.prompt_template !== null && row.prompt_template !== undefined;
}

/**
 * Return the canonical PostgreSQL configuration overlaid with the Durable
 * Object's secret presence and scheduler runtime timestamps. Legacy rows keep
 * the worker response unchanged.
 */
export function mergeCanonicalTriggerConfig(
  row: WebhookTriggerRegistryRow,
  workerConfig: TriggerConfigResponse
): TriggerConfigResponse {
  if (!hasCanonicalTriggerConfig(row)) return workerConfig;

  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  return {
    triggerId: row.trigger_id,
    namespace: row.user_id ? `user/${row.user_id}` : `org/${row.organization_id}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType,
    ...(row.cloud_agent_session_id
      ? { cloudAgentSessionId: triggerChatIdSchema.parse(row.cloud_agent_session_id) }
      : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id,
    githubRepo: row.github_repo,
    mode: row.mode,
    model: row.model,
    ...(row.variant !== null ? { variant: row.variant } : {}),
    ...(row.sandbox_allocation !== null
      ? { sandboxAllocation: sandboxAllocationSchema.parse(row.sandbox_allocation) }
      : {}),
    environmentId: row.environment_id,
    promptTemplate: row.prompt_template,
    profileId: row.profile_id,
    bodySchema: row.body_schema === null ? null : parseStoredWebhookBodySchema(row.body_schema),
    ...(row.auto_commit !== null ? { autoCommit: row.auto_commit } : {}),
    ...(row.condense_on_complete !== null ? { condenseOnComplete: row.condense_on_complete } : {}),
    skipIfRunning: (row.skip_if_running ?? false) && supportsSkipIfRunning(targetType),
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression,
    cronTimezone: row.cron_timezone ?? 'UTC',
    ...(workerConfig.lastScheduledAt !== undefined
      ? { lastScheduledAt: workerConfig.lastScheduledAt }
      : {}),
    ...(workerConfig.nextScheduledAt !== undefined
      ? { nextScheduledAt: workerConfig.nextScheduledAt }
      : {}),
    ...(workerConfig.webhookAuthHeader !== undefined
      ? { webhookAuthHeader: workerConfig.webhookAuthHeader }
      : {}),
    webhookAuthConfigured: workerConfig.webhookAuthConfigured,
  };
}
