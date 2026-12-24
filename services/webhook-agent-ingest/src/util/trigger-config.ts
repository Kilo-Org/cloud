import type { TriggerConfig, TriggerDO } from '../dos/TriggerDO';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  findWebhookTriggerConfigRow,
  getWorkerDb,
  type WebhookTriggerConfigRow,
} from '../db/queries';
import { logger } from './logger';

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. This function boundary restores
 * `TriggerConfig | null` without a cast.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfig | null> {
  return await stub.getConfig();
}

function parseSandboxAllocationColumn(value: string | null): TriggerConfig['sandboxAllocation'] {
  if (value == null) return undefined;
  const parsed = sandboxAllocationSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Builds the queue-consumer trigger config from the canonical PostgreSQL row,
 * preserving runtime-only state that remains owned by the Trigger DO.
 */
export function canonicalTriggerConfigFromRow(
  row: WebhookTriggerConfigRow,
  doConfig: TriggerConfig | null
): TriggerConfig {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id}`,
    userId: row.user_id ?? null,
    orgId: row.organization_id ?? null,
    executionUserId: row.execution_user_id ?? null,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType,
    utsWorkGrantId: doConfig?.utsWorkGrantId ?? null,
    ...(row.cloud_agent_session_id
      ? { cloudAgentSessionId: triggerChatIdSchema.parse(row.cloud_agent_session_id) }
      : {}),
    kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
    githubRepo: row.github_repo ?? null,
    mode: row.mode ?? null,
    model: row.model ?? null,
    variant: row.variant ?? undefined,
    sandboxAllocation: parseSandboxAllocationColumn(row.sandbox_allocation),
    environmentId: row.environment_id ?? null,
    promptTemplate: row.prompt_template ?? '',
    profileId: row.profile_id ?? null,
    bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: (row.skip_if_running ?? false) && supportsSkipIfRunning(targetType),
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash: doConfig?.webhookAuthSecretHash ?? undefined,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: doConfig?.lastScheduledAt ?? null,
    nextScheduledAt: doConfig?.nextScheduledAt ?? null,
  };
}

type TriggerConfigEnv = {
  HYPERDRIVE?: { connectionString: string };
};

/**
 * Resolves the authoritative trigger configuration for queue delivery.
 *
 * PostgreSQL is canonical once a row has `prompt_template` set: its config
 * overrides stale DO SQLite fields while the DO keeps runtime-only state.
 * Legacy rows and transient database unavailability fall back to the DO. An
 * absent PostgreSQL row means the DO is orphaned and is rejected.
 */
export async function resolveTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  namespace: string,
  triggerId: string,
  env: TriggerConfigEnv
): Promise<TriggerConfig | null> {
  const doConfig = await readTriggerConfig(stub);

  let row: WebhookTriggerConfigRow | null;
  try {
    if (!env.HYPERDRIVE) return doConfig;
    const db = getWorkerDb(env.HYPERDRIVE.connectionString);
    row = await findWebhookTriggerConfigRow(db, namespace, triggerId);
  } catch (error) {
    logger.warn('Failed to read canonical trigger configuration; using Durable Object', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return doConfig;
  }

  if (row === null) {
    // A DO with no PostgreSQL row is orphaned: the trigger was deleted or never registered.
    return null;
  }
  if (row.prompt_template === null) {
    // Legacy pre-migration row: the Durable Object still owns its configuration.
    return doConfig;
  }
  try {
    return canonicalTriggerConfigFromRow(row, doConfig);
  } catch (error) {
    logger.error('Invalid canonical trigger configuration; using Durable Object', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return doConfig;
  }
}
