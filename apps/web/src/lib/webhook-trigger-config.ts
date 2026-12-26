import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import type { TriggerConfigResponse } from '@/lib/webhook-agent/webhook-agent-client';

export type WebhookTriggerConfigRow = Pick<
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
  | 'created_at'
  | 'execution_user_id'
  | 'uts_work_grant_id'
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
  | 'webhook_auth_header'
  | 'webhook_auth_secret_hash'
>;

function normalizeTimestamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

/**
 * Projects the canonical PostgreSQL trigger configuration into the API response shape.
 * Runtime scheduler timestamps stay owned by the Trigger DO and are merged by the caller.
 */
export function webhookTriggerConfigFromRow(
  row: WebhookTriggerConfigRow & { prompt_template: string },
  scheduler: { lastScheduledAt?: string | null; nextScheduledAt?: string | null }
): TriggerConfigResponse {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const webhookAuthConfigured = Boolean(row.webhook_auth_header && row.webhook_auth_secret_hash);
  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id ?? null,
    createdAt: normalizeTimestamp(row.created_at),
    isActive: row.is_active,
    targetType,
    ...(row.cloud_agent_session_id ? { cloudAgentSessionId: row.cloud_agent_session_id } : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
    githubRepo: row.github_repo ?? null,
    mode: row.mode ?? null,
    model: row.model ?? null,
    variant: row.variant ?? undefined,
    sandboxAllocation:
      row.sandbox_allocation == null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation),
    environmentId: row.environment_id ?? null,
    promptTemplate: row.prompt_template,
    profileId: row.profile_id ?? null,
    bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
    autoCommit: row.auto_commit != null ? row.auto_commit : undefined,
    condenseOnComplete: row.condense_on_complete != null ? row.condense_on_complete : undefined,
    skipIfRunning: row.skip_if_running === true && supportsSkipIfRunning(targetType),
    webhookAuthHeader: webhookAuthConfigured ? (row.webhook_auth_header ?? undefined) : undefined,
    webhookAuthConfigured,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: scheduler.lastScheduledAt,
    nextScheduledAt: scheduler.nextScheduledAt,
  };
}
