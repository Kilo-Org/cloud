import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import {
  findWebhookTriggerConfigRow,
  getWorkerDb,
  writeWebhookTriggerConfig,
  type WebhookTriggerConfigRow,
  type WebhookTriggerConfigWrite,
} from '../db/queries';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { logger } from './logger';
import { sanitizeWebhookAuth } from './webhook-auth';

export type TriggerConfigLookup = {
  namespace: string;
  triggerId: string;
  /** Hyperdrive connection string; absent only in test/worker harnesses without the binding. */
  connectionString?: string;
};

function normalizeTimestamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
}

function triggerConfigFromRow(
  row: WebhookTriggerConfigRow & { prompt_template: string },
  namespace: string
): TriggerConfig {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  return {
    triggerId: row.trigger_id,
    namespace,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: normalizeTimestamp(row.created_at),
    isActive: row.is_active,
    utsWorkGrantId: row.uts_work_grant_id,
    targetType,
    ...(row.cloud_agent_session_id
      ? { cloudAgentSessionId: triggerChatIdSchema.parse(row.cloud_agent_session_id) }
      : {}),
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
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? undefined,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
}

export function triggerConfigToRow(config: TriggerConfig): WebhookTriggerConfigWrite {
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

export function toTriggerConfigResponse(config: TriggerConfig): TriggerConfigResponse {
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

type CanonicalRowLookupResult = { ok: true; row: WebhookTriggerConfigRow | null } | { ok: false };

async function readCanonicalRow(lookup: TriggerConfigLookup): Promise<CanonicalRowLookupResult> {
  if (!lookup.connectionString) return { ok: false };
  try {
    return {
      ok: true,
      row: await findWebhookTriggerConfigRow(
        getWorkerDb(lookup.connectionString),
        lookup.namespace,
        lookup.triggerId
      ),
    };
  } catch (error) {
    logger.warn('Failed to read trigger config from PostgreSQL; using TriggerDO config', {
      namespace: lookup.namespace,
      triggerId: lookup.triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false };
  }
}

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. This function boundary restores
 * `TriggerConfig | null` without a cast.
 */
async function readDoConfig(stub: DurableObjectStub<TriggerDO>): Promise<TriggerConfig | null> {
  return await stub.getConfig();
}

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * The Durable Object must still hold the trigger: a missing DO returns null even when a
 * PostgreSQL row exists. When that row has a populated `prompt_template`, PostgreSQL fields are
 * canonical and only the DO-owned scheduler timestamps are merged. Legacy rows with a null
 * `prompt_template` fall back to the Durable Object config.
 */
export type TriggerConfigCanonicalState = 'canonical' | 'legacy' | 'unknown';

export type TriggerConfigReadResult = {
  config: TriggerConfig;
  canonicalState: TriggerConfigCanonicalState;
};

export async function readTriggerConfigWithState(
  stub: DurableObjectStub<TriggerDO>,
  lookup?: TriggerConfigLookup
): Promise<TriggerConfigReadResult | null> {
  const doConfig = await readDoConfig(stub);
  if (!doConfig) return null;
  if (!lookup) return { config: doConfig, canonicalState: 'unknown' };

  const lookupResult = await readCanonicalRow(lookup);
  if (!lookupResult.ok) {
    return { config: doConfig, canonicalState: 'unknown' };
  }

  const row = lookupResult.row;
  if (!row || row.prompt_template == null) {
    return { config: doConfig, canonicalState: 'legacy' };
  }

  return {
    config: {
      ...triggerConfigFromRow({ ...row, prompt_template: row.prompt_template }, lookup.namespace),
      lastScheduledAt: doConfig.lastScheduledAt,
      nextScheduledAt: doConfig.nextScheduledAt,
    },
    canonicalState: 'canonical',
  };
}

export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  lookup?: TriggerConfigLookup
): Promise<TriggerConfig | null> {
  const result = await readTriggerConfigWithState(stub, lookup);
  return result?.config ?? null;
}

export async function readTriggerConfigForResponse(
  stub: DurableObjectStub<TriggerDO>,
  lookup?: TriggerConfigLookup
): Promise<TriggerConfigResponse | null> {
  const config = await readTriggerConfig(stub, lookup);
  return config ? toTriggerConfigResponse(config) : null;
}

export async function syncTriggerConfigToPostgres(
  lookup: TriggerConfigLookup,
  config: TriggerConfig
): Promise<boolean> {
  if (!lookup.connectionString) return false;
  return await writeWebhookTriggerConfig(
    getWorkerDb(lookup.connectionString),
    lookup.namespace,
    lookup.triggerId,
    triggerConfigToRow(config)
  );
}
