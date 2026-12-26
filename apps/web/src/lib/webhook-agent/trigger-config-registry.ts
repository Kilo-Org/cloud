import type { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfigResponse } from './webhook-agent-client';

export type WebhookTriggerRegistryRow = typeof cloud_agent_webhook_triggers.$inferSelect;

/**
 * Projects the canonical PostgreSQL trigger row onto the worker response shape.
 * Returns null for legacy rows whose configuration still lives only in TriggerDO.
 */
export function triggerConfigFromRegistryRow(
  row: WebhookTriggerRegistryRow,
  fallbackConfig?: TriggerConfigResponse
): TriggerConfigResponse | null {
  if (row.prompt_template == null) return null;

  const targetType = webhookTriggerTargetSchema.safeParse(row.target_type);
  if (!targetType.success) return null;

  let cloudAgentSessionId: string | undefined;
  if (row.cloud_agent_session_id != null) {
    const parsed = triggerChatIdSchema.safeParse(row.cloud_agent_session_id);
    if (!parsed.success) return null;
    cloudAgentSessionId = parsed.data;
  }

  let sandboxAllocation: SandboxAllocation | undefined;
  if (row.sandbox_allocation != null) {
    const parsed = sandboxAllocationSchema.safeParse(row.sandbox_allocation);
    if (!parsed.success) return null;
    sandboxAllocation = parsed.data;
  }

  let bodySchema: TriggerConfigResponse['bodySchema'] = null;
  if (row.body_schema != null) {
    try {
      bodySchema = parseStoredWebhookBodySchema(row.body_schema);
    } catch {
      return null;
    }
  }

  // The webhook secret hash is written by the worker and omitted from the web
  // projection, so a row with a header but no stored hash is incomplete for auth.
  const webhookAuthIncomplete =
    row.webhook_auth_header != null && row.webhook_auth_secret_hash == null;
  const webhookAuthConfigured = webhookAuthIncomplete
    ? (fallbackConfig?.webhookAuthConfigured ?? false)
    : row.webhook_auth_header != null && row.webhook_auth_secret_hash != null;
  const webhookAuthHeader = webhookAuthIncomplete
    ? fallbackConfig?.webhookAuthHeader
    : (row.webhook_auth_header ?? undefined);

  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: new Date(row.created_at).toISOString(),
    isActive: row.is_active,
    targetType: targetType.data,
    ...(cloudAgentSessionId !== undefined ? { cloudAgentSessionId } : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id,
    githubRepo: row.github_repo,
    mode: row.mode,
    model: row.model,
    variant: row.variant ?? undefined,
    sandboxAllocation,
    environmentId: row.environment_id,
    promptTemplate: row.prompt_template,
    profileId: row.profile_id,
    bodySchema,
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: Boolean(row.skip_if_running) && supportsSkipIfRunning(targetType.data),
    webhookAuthHeader: webhookAuthConfigured ? webhookAuthHeader : undefined,
    webhookAuthConfigured,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
}
