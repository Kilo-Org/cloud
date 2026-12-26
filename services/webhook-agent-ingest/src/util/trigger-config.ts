import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import {
  parseStoredWebhookBodySchema,
  type WebhookBodySchema,
} from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { and, eq, isNull } from 'drizzle-orm';
import type { WorkerDb } from '../db/queries';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { logger } from './logger';
import { sanitizeWebhookAuth } from './webhook-auth';

type CanonicalTriggerRow = typeof cloud_agent_webhook_triggers.$inferSelect;

function toIsoTimestamp(value: string): string {
  return new Date(value).toISOString();
}

function triggerConfigWhere(namespace: string, triggerId: string) {
  if (namespace.startsWith('org/')) {
    return and(
      eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
      eq(cloud_agent_webhook_triggers.organization_id, namespace.slice(4))
    );
  }
  const userId = namespace.startsWith('user/') ? namespace.slice(5) : namespace;
  return and(
    eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
    eq(cloud_agent_webhook_triggers.user_id, userId),
    isNull(cloud_agent_webhook_triggers.organization_id)
  );
}

function configNamespace(config: TriggerConfig): string {
  if (config.namespace) return config.namespace;
  return config.orgId ? `org/${config.orgId}` : `user/${config.userId ?? ''}`;
}

async function loadCanonicalTriggerRow(
  db: WorkerDb | undefined,
  config: TriggerConfig
): Promise<CanonicalTriggerRow | null> {
  if (!db || typeof db.select !== 'function') return null;
  try {
    const rows = await db
      .select()
      .from(cloud_agent_webhook_triggers)
      .where(triggerConfigWhere(configNamespace(config), config.triggerId))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    logger.warn('Failed to read canonical trigger config from PostgreSQL; using TriggerDO config', {
      namespace: configNamespace(config),
      triggerId: config.triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function overlayCanonicalTriggerRow(
  config: TriggerConfig,
  row: CanonicalTriggerRow
): TriggerConfig {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const cloudAgentSessionId = row.cloud_agent_session_id
    ? triggerChatIdSchema.parse(row.cloud_agent_session_id)
    : undefined;
  const bodySchema: WebhookBodySchema | null =
    row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema);

  return {
    triggerId: row.trigger_id,
    namespace: configNamespace(config),
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: toIsoTimestamp(row.created_at),
    isActive: row.is_active,
    targetType,
    utsWorkGrantId: row.uts_work_grant_id ?? config.utsWorkGrantId,
    ...(cloudAgentSessionId !== undefined ? { cloudAgentSessionId } : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id,
    githubRepo: row.github_repo,
    mode: row.mode,
    model: row.model,
    variant: row.variant ?? undefined,
    sandboxAllocation:
      row.sandbox_allocation == null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation),
    environmentId: row.environment_id,
    promptTemplate: row.prompt_template ?? config.promptTemplate,
    profileId: row.profile_id,
    bodySchema,
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: Boolean(row.skip_if_running) && supportsSkipIfRunning(targetType),
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash:
      row.webhook_auth_header != null && row.webhook_auth_secret_hash == null
        ? config.webhookAuthSecretHash
        : (row.webhook_auth_secret_hash ?? undefined),
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression,
    cronTimezone: row.cron_timezone ?? 'UTC',
    // Scheduling timestamps are runtime state owned by TriggerDO.
    lastScheduledAt: config.lastScheduledAt,
    nextScheduledAt: config.nextScheduledAt,
  };
}

/**
 * Reads the canonical trigger config for a TriggerDO stub.
 *
 * A missing TriggerDO always answers `null` so existing missing-trigger guards keep
 * their behavior. When the PostgreSQL row has `prompt_template` populated it supplies
 * the configuration fields; TriggerDO-owned scheduling timestamps are preserved.
 * Legacy rows without canonical columns fall back to the TriggerDO config.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  db?: WorkerDb
): Promise<TriggerConfig | null> {
  // RPC.Result derives the stub method's type from its return type, and bodySchema
  // (`Record<string, unknown>`) is not RPC-`Serializable`, so stub.getConfig() types
  // only as the null member; this boundary restores TriggerConfig | null.
  const doConfig = (await stub.getConfig()) as TriggerConfig | null;
  if (!doConfig) {
    return null;
  }
  if (!db) {
    return doConfig;
  }
  const row = await loadCanonicalTriggerRow(db, doConfig);
  if (!row || row.prompt_template == null) {
    return doConfig;
  }
  const triggerId = doConfig.triggerId;
  const namespace = configNamespace(doConfig);
  try {
    return overlayCanonicalTriggerRow(doConfig, row);
  } catch (error) {
    logger.warn('Failed to parse canonical trigger config; using TriggerDO config', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return doConfig;
  }
}

export function sanitizeTriggerConfigForResponse(
  config: TriggerConfig | null
): TriggerConfigResponse | null {
  if (!config) {
    return null;
  }
  const {
    webhookAuthSecretHash: _webhookAuthSecretHash,
    utsWorkGrantId: _utsWorkGrantId,
    ...rest
  } = config;
  const webhookAuth = sanitizeWebhookAuth(
    config.webhookAuthHeader && config.webhookAuthSecretHash
      ? { header: config.webhookAuthHeader, secretHash: config.webhookAuthSecretHash }
      : null
  );
  return {
    ...rest,
    webhookAuthHeader: webhookAuth.webhookAuthHeader,
    webhookAuthConfigured: webhookAuth.webhookAuthConfigured,
  };
}

function canonicalTriggerConfigColumns(config: TriggerConfig) {
  return {
    target_type: config.targetType,
    cloud_agent_session_id: config.cloudAgentSessionId ?? null,
    kiloclaw_instance_id: config.kiloclawInstanceId ?? null,
    activation_mode: config.activationMode,
    cron_expression: config.cronExpression ?? null,
    cron_timezone: config.cronTimezone ?? 'UTC',
    github_repo: config.githubRepo ?? null,
    is_active: config.isActive,
    profile_id: config.profileId ?? null,
    execution_user_id: config.executionUserId ?? null,
    uts_work_grant_id: config.utsWorkGrantId ?? null,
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
    webhook_auth_secret_hash: config.webhookAuthSecretHash ?? null,
  };
}

/**
 * Writes the full TriggerDO config (including the webhook secret hash, which is
 * never exposed through API responses) to the canonical PostgreSQL row.
 */
export async function persistCanonicalTriggerConfig(
  db: WorkerDb | undefined,
  config: TriggerConfig
): Promise<void> {
  if (!db) {
    throw new Error('Cannot persist canonical trigger config without a database connection');
  }
  await db
    .update(cloud_agent_webhook_triggers)
    .set({
      ...canonicalTriggerConfigColumns(config),
      updated_at: new Date().toISOString(),
    })
    .where(triggerConfigWhere(configNamespace(config), config.triggerId));
}
