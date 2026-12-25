import type { WebhookTrigger } from '@kilocode/db/schema';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { webhookTriggerTargetSchema } from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfigResponse } from './webhook-agent-client';

export type TriggerSchedulingState = {
  lastScheduledAt?: string | null;
  nextScheduledAt?: string | null;
};

/**
 * True when the PostgreSQL row carries canonical trigger configuration. Rows
 * written before the expand migration keep reading from the TriggerDO.
 */
export function hasCanonicalTriggerConfig(row: Pick<WebhookTrigger, 'prompt_template'>): boolean {
  return row.prompt_template != null;
}

/**
 * Builds a client-safe response from the canonical PostgreSQL registry row.
 * Secret hashes and work grant identifiers are never included: only the
 * whether-auth-is-configured signal and header name are exposed.
 */
export function triggerConfigFromRegistryRow(
  row: WebhookTrigger,
  scheduling: TriggerSchedulingState = {}
): TriggerConfigResponse {
  if (row.prompt_template == null) {
    throw new Error('Trigger registry row has no canonical prompt template');
  }

  const webhookAuthConfigured =
    row.webhook_auth_header != null && row.webhook_auth_secret_hash != null;

  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType: webhookTriggerTargetSchema.parse(row.target_type),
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
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: row.skip_if_running ?? undefined,
    webhookAuthHeader: webhookAuthConfigured ? (row.webhook_auth_header ?? undefined) : undefined,
    webhookAuthConfigured,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: scheduling.lastScheduledAt ?? null,
    nextScheduledAt: scheduling.nextScheduledAt ?? null,
  };
}

/**
 * Resolves a trigger response from PostgreSQL when the row is canonical,
 * otherwise falls back to the worker's TriggerDO config. DO-local scheduling
 * state is always merged from the worker response.
 */
export function resolveTriggerConfig(
  row: WebhookTrigger,
  workerConfig: TriggerConfigResponse
): TriggerConfigResponse {
  if (!hasCanonicalTriggerConfig(row)) return workerConfig;

  const canonical = triggerConfigFromRegistryRow(row, {
    lastScheduledAt: workerConfig.lastScheduledAt ?? null,
    nextScheduledAt: workerConfig.nextScheduledAt ?? null,
  });
  // Legacy rows may not have their hashed secret backfilled yet; the worker
  // response carries the sanitized configured/header signal from the DO copy.
  if (!canonical.webhookAuthConfigured && workerConfig.webhookAuthConfigured) {
    return {
      ...canonical,
      webhookAuthHeader: workerConfig.webhookAuthHeader,
      webhookAuthConfigured: true,
    };
  }
  return canonical;
}
