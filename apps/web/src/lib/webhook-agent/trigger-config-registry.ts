import { createHash } from 'node:crypto';
import type { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import {
  parseStoredWebhookBodySchema,
  type WebhookBodySchema,
} from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { webhookTriggerTargetSchema } from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfigResponse } from '@/lib/webhook-agent/webhook-agent-client';

export type WebhookTriggerRegistryRow = typeof cloud_agent_webhook_triggers.$inferSelect;

/** SHA-256 hex of the trimmed secret, matching the worker's stored webhook auth hash. */
export function hashWebhookSecret(secret: string): string {
  return createHash('sha256').update(secret.trim()).digest('hex');
}

export type TriggerRegistryProjectionOptions = {
  /**
   * Webhook auth hash to write. `undefined` leaves the existing column untouched (callers that
   * could not determine the hash, such as a legacy row updated without supplying a new secret).
   */
  webhookAuthSecretHash?: string | null;
  /**
   * Skip the prompt_template sentinel so the row stays on the TriggerDO fallback. Used when a
   * legacy row has webhook auth configured but its secret hash is unknown to the web tier.
   */
  skipPromptTemplate?: boolean;
};

export function triggerRegistryProjection(
  config: TriggerConfigResponse,
  options: TriggerRegistryProjectionOptions = {}
) {
  const projection = {
    target_type: config.targetType,
    cloud_agent_session_id: config.cloudAgentSessionId ?? null,
    kiloclaw_instance_id: config.kiloclawInstanceId ?? null,
    activation_mode: config.activationMode,
    cron_expression: config.cronExpression ?? null,
    cron_timezone: config.cronTimezone ?? 'UTC',
    github_repo: config.githubRepo,
    is_active: config.isActive,
    profile_id: config.profileId ?? null,
    execution_user_id: config.executionUserId ?? null,
    mode: config.mode ?? null,
    model: config.model ?? null,
    variant: config.variant ?? null,
    sandbox_allocation: config.sandboxAllocation ?? null,
    environment_id: config.environmentId ?? null,
    body_schema: config.bodySchema ?? null,
    auto_commit: config.autoCommit ?? null,
    condense_on_complete: config.condenseOnComplete ?? null,
    skip_if_running: config.skipIfRunning ?? null,
    webhook_auth_header: config.webhookAuthHeader ?? null,
    ...(options.webhookAuthSecretHash !== undefined
      ? { webhook_auth_secret_hash: options.webhookAuthSecretHash }
      : {}),
    ...(options.skipPromptTemplate ? {} : { prompt_template: config.promptTemplate }),
  };
  return projection;
}

/**
 * Reconstructs a trigger config response from a populated PostgreSQL row. Returns null for
 * legacy rows whose prompt_template is still NULL so callers fall back to the worker/TriggerDO.
 */
export function triggerConfigFromRegistryRow(
  row: WebhookTriggerRegistryRow
): TriggerConfigResponse | null {
  if (row.prompt_template == null) return null;

  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id}`,
    userId: row.user_id,
    orgId: row.organization_id ?? null,
    executionUserId: row.execution_user_id ?? null,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType,
    ...(row.cloud_agent_session_id ? { cloudAgentSessionId: row.cloud_agent_session_id } : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
    githubRepo: row.github_repo ?? null,
    mode: row.mode ?? null,
    model: row.model ?? null,
    variant: row.variant ?? undefined,
    sandboxAllocation: row.sandbox_allocation
      ? sandboxAllocationSchema.parse(row.sandbox_allocation)
      : undefined,
    environmentId: row.environment_id ?? null,
    promptTemplate: row.prompt_template,
    profileId: row.profile_id ?? null,
    bodySchema:
      row.body_schema == null
        ? null
        : parseStoredWebhookBodySchema(row.body_schema as WebhookBodySchema),
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: row.skip_if_running ?? false,
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthConfigured: Boolean(row.webhook_auth_header && row.webhook_auth_secret_hash),
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
}
