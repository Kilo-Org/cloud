import type { WebhookTrigger } from '@kilocode/db/schema';
import {
  parseStoredWebhookBodySchema,
  type WebhookBodySchema,
} from '@kilocode/worker-utils/webhook-body-validation';
import {
  supportsSkipIfRunning,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import {
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import type { TriggerConfigResponse } from './webhook-agent-client';

/**
 * Columns that hold the canonical trigger configuration in PostgreSQL.
 * Legacy pre-migration rows have `prompt_template === null` and still read
 * their configuration from the worker's Trigger DO.
 */
export type CanonicalTriggerConfigRow = Pick<
  WebhookTrigger,
  | 'trigger_id'
  | 'user_id'
  | 'organization_id'
  | 'target_type'
  | 'cloud_agent_session_id'
  | 'kiloclaw_instance_id'
  | 'github_repo'
  | 'is_active'
  | 'activation_mode'
  | 'cron_expression'
  | 'cron_timezone'
  | 'profile_id'
  | 'created_at'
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
  | 'webhook_auth_header'
  | 'webhook_auth_configured'
>;

export function isCanonicalTriggerRow(row: { prompt_template?: string | null }): boolean {
  return row.prompt_template != null;
}

function parseSandboxAllocationColumn(value: string | null): SandboxAllocation | undefined {
  if (value == null) return undefined;
  const parsed = sandboxAllocationSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function parseBodySchemaColumn(value: unknown): WebhookBodySchema | null {
  if (value == null) return null;
  return parseStoredWebhookBodySchema(value);
}

export function canonicalTriggerNamespace(row: {
  user_id: string | null;
  organization_id: string | null;
}): string {
  if (row.organization_id) return `org/${row.organization_id}`;
  if (row.user_id) return `user/${row.user_id}`;
  throw new Error('Webhook trigger row has no owner');
}

export function canonicalTriggerConfigFromRow(
  row: CanonicalTriggerConfigRow
): TriggerConfigResponse {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const skipIfRunning = row.skip_if_running === true && supportsSkipIfRunning(targetType);
  return {
    triggerId: row.trigger_id,
    namespace: canonicalTriggerNamespace(row),
    userId: row.user_id ?? null,
    orgId: row.organization_id ?? null,
    executionUserId: row.execution_user_id ?? null,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType,
    cloudAgentSessionId: row.cloud_agent_session_id ?? null,
    kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
    githubRepo: row.github_repo ?? null,
    mode: row.mode ?? null,
    model: row.model ?? null,
    variant: row.variant ?? undefined,
    sandboxAllocation: parseSandboxAllocationColumn(row.sandbox_allocation ?? null),
    environmentId: row.environment_id ?? null,
    promptTemplate: row.prompt_template ?? '',
    profileId: row.profile_id ?? null,
    bodySchema: parseBodySchemaColumn(row.body_schema),
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning,
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthConfigured: row.webhook_auth_configured === true,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
}

/**
 * Canonical PostgreSQL columns projected from an authoritative trigger config.
 * `webhook_auth_configured` records whether auth is enabled without storing the
 * secret hash, which remains owned by the Trigger DO.
 */
export function triggerRegistryProjection(config: TriggerConfigResponse) {
  return {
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
    prompt_template: config.promptTemplate,
    body_schema: config.bodySchema ?? null,
    auto_commit: config.autoCommit ?? null,
    condense_on_complete: config.condenseOnComplete ?? null,
    skip_if_running: config.skipIfRunning ?? false,
    webhook_auth_header: config.webhookAuthHeader ?? null,
    webhook_auth_configured: config.webhookAuthConfigured,
  };
}
