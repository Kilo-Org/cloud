import { and, eq, isNull } from 'drizzle-orm';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { getWorkerDb } from '../db/queries';
import { logger } from './logger';
import { sanitizeWebhookAuth } from './webhook-auth';

type TriggerConfigEnv = { HYPERDRIVE?: { connectionString: string } };

type PostgresTriggerRow = typeof cloud_agent_webhook_triggers.$inferSelect;

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. This function boundary restores
 * `TriggerConfig | null` without a cast.
 */
async function readDurableObjectConfig(
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfig | null> {
  return await stub.getConfig();
}

function triggerOwnerFilter(config: TriggerConfig) {
  if (config.orgId) {
    return eq(cloud_agent_webhook_triggers.organization_id, config.orgId);
  }
  if (!config.userId) return null;
  return and(
    eq(cloud_agent_webhook_triggers.user_id, config.userId),
    isNull(cloud_agent_webhook_triggers.organization_id)
  );
}

async function readPostgresTriggerRow(
  env: TriggerConfigEnv | undefined,
  config: TriggerConfig
): Promise<PostgresTriggerRow | null> {
  const connectionString = env?.HYPERDRIVE?.connectionString;
  if (!connectionString) return null;
  const ownerFilter = triggerOwnerFilter(config);
  if (!ownerFilter) return null;

  const db = getWorkerDb(connectionString);
  const [row] = await db
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(and(eq(cloud_agent_webhook_triggers.trigger_id, config.triggerId), ownerFilter))
    .limit(1);
  return row ?? null;
}

function rowToTriggerConfig(
  row: PostgresTriggerRow,
  durableConfig: TriggerConfig
): TriggerConfig | null {
  // A NULL prompt_template marks a legacy row whose config still lives in TriggerDO SQLite.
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
    utsWorkGrantId: row.uts_work_grant_id ?? durableConfig.utsWorkGrantId,
    ...(row.cloud_agent_session_id
      ? { cloudAgentSessionId: triggerChatIdSchema.parse(row.cloud_agent_session_id) }
      : {}),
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
    bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: row.skip_if_running ?? false,
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? undefined,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    // Dynamic scheduling state remains owned by TriggerDO.
    lastScheduledAt: durableConfig.lastScheduledAt,
    nextScheduledAt: durableConfig.nextScheduledAt,
  };
}

/**
 * Resolves a trigger's configuration from the canonical PostgreSQL row, falling back to the
 * legacy TriggerDO SQLite config when the row is unpopulated or unavailable. A missing TriggerDO
 * config always returns null so deleted/orphaned triggers keep their existing missing-DO handling.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  env?: TriggerConfigEnv
): Promise<TriggerConfig | null> {
  const durableConfig = await readDurableObjectConfig(stub);
  if (!durableConfig) return null;

  try {
    const row = await readPostgresTriggerRow(env, durableConfig);
    if (!row) return durableConfig;
    return rowToTriggerConfig(row, durableConfig) ?? durableConfig;
  } catch (error) {
    logger.error('Failed to read trigger config from PostgreSQL; using TriggerDO fallback', {
      triggerId: durableConfig.triggerId,
      namespace: durableConfig.namespace,
      error: error instanceof Error ? error.message : String(error),
    });
    return durableConfig;
  }
}

export function sanitizeTriggerConfig(config: TriggerConfig | null): TriggerConfigResponse | null {
  if (!config) return null;
  const { webhookAuthSecretHash, utsWorkGrantId: _utsWorkGrantId, ...rest } = config;
  const webhookAuth = sanitizeWebhookAuth(
    config.webhookAuthHeader && webhookAuthSecretHash
      ? { header: config.webhookAuthHeader, secretHash: webhookAuthSecretHash }
      : null
  );
  return {
    ...rest,
    webhookAuthHeader: webhookAuth.webhookAuthHeader,
    webhookAuthConfigured: webhookAuth.webhookAuthConfigured,
  };
}

export async function readTriggerConfigForResponse(
  stub: DurableObjectStub<TriggerDO>,
  env?: TriggerConfigEnv
): Promise<TriggerConfigResponse | null> {
  return sanitizeTriggerConfig(await readTriggerConfig(stub, env));
}

/**
 * Reads the TriggerDO config directly for mutation responses. Writes land in the DO first and the
 * caller projects that response into PostgreSQL afterwards, so consulting PostgreSQL here would
 * return the pre-update row and discard the mutation during projection.
 */
export async function readDurableObjectConfigForResponse(
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfigResponse | null> {
  return sanitizeTriggerConfig(await readDurableObjectConfig(stub));
}
