import {
  createTriggerConfigInputSchema,
  createTriggerConfigUpdateInputSchema,
  formatTriggerConfigIssues,
  supportsSkipIfRunning,
  triggerActivationModeSchema,
  triggerChatIdSchema,
  triggerConfigErrors,
  validateTriggerCreateCron as validateTriggerCreateCronWithFactory,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  validateTriggerUpdateCrossFields as validateTriggerUpdateCrossFieldsWithFactory,
  webhookTriggerTargetSchema,
  writableSandboxAllocationSchema,
  type TriggerConfig,
  type TriggerConfigIssue,
  type TriggerConfigResponse,
  type TriggerCreateCronInput,
  type TriggerCreateExecutionInput,
  type TriggerTargetSettingsInput,
  type TriggerUpdateCrossFieldInput,
  type TriggerUpdateExistingConfig,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { cloud_agent_webhook_triggers, type WebhookTrigger } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import type { TriggerDO } from '../dos/TriggerDO';
import { getWorkerDb } from '../db/queries';
import { sanitizeWebhookAuth, type StoredWebhookAuth } from './webhook-auth';
import { createCron } from './cron';

export {
  formatTriggerConfigIssues,
  triggerConfigErrors,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  writableSandboxAllocationSchema,
};
export type {
  TriggerConfigIssue,
  TriggerCreateCronInput,
  TriggerCreateExecutionInput,
  TriggerTargetSettingsInput,
  TriggerUpdateCrossFieldInput,
  TriggerUpdateExistingConfig,
};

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

function triggerOwnerWhere(namespace: string, triggerId: string) {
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

async function readPostgresTriggerRow(
  env: Env,
  namespace: string,
  triggerId: string
): Promise<WebhookTrigger | null> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  const [row] = await db
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(triggerOwnerWhere(namespace, triggerId))
    .limit(1);
  return row ?? null;
}

function storedWebhookAuth(config: TriggerConfig): StoredWebhookAuth | null {
  if (!config.webhookAuthHeader || !config.webhookAuthSecretHash) {
    return null;
  }
  return {
    header: config.webhookAuthHeader,
    secretHash: config.webhookAuthSecretHash,
  };
}

function canonicalConfigFromRow(row: WebhookTrigger, doConfig: TriggerConfig): TriggerConfig {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const namespace = row.organization_id
    ? `org/${row.organization_id}`
    : `user/${row.user_id ?? ''}`;
  return {
    triggerId: row.trigger_id,
    namespace,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    utsWorkGrantId: row.uts_work_grant_id ?? doConfig.utsWorkGrantId,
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
    promptTemplate: row.prompt_template ?? doConfig.promptTemplate,
    profileId: row.profile_id ?? null,
    bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: row.skip_if_running === true && supportsSkipIfRunning(targetType),
    webhookAuthHeader: row.webhook_auth_header ?? doConfig.webhookAuthHeader,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? doConfig.webhookAuthSecretHash,
    activationMode: triggerActivationModeSchema.catch('webhook').parse(row.activation_mode),
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: doConfig.lastScheduledAt ?? null,
    nextScheduledAt: doConfig.nextScheduledAt ?? null,
  };
}

/**
 * Reads the canonical trigger config from PostgreSQL for populated rows
 * (`prompt_template` non-null), merging TriggerDO-owned runtime schedule state.
 * Missing TriggerDO config always returns null so orphaned rows are never
 * resurrected. Legacy rows without a populated Postgres config fall back to the
 * TriggerDO config.
 */
export async function readCanonicalTriggerConfig(
  env: Env,
  namespace: string,
  triggerId: string,
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfig | null> {
  const [doConfig, row] = await Promise.all([
    readTriggerConfig(stub),
    readPostgresTriggerRow(env, namespace, triggerId),
  ]);
  if (doConfig === null) {
    return null;
  }
  if (!row || row.prompt_template == null) {
    return doConfig;
  }
  return canonicalConfigFromRow(row, doConfig);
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
  const webhookAuth = sanitizeWebhookAuth(storedWebhookAuth(config));
  return {
    ...rest,
    githubRepo: config.githubRepo ?? null,
    mode: config.mode ?? null,
    model: config.model ?? null,
    cronTimezone: config.cronTimezone ?? 'UTC',
    webhookAuthHeader: webhookAuth.webhookAuthHeader,
    webhookAuthConfigured: webhookAuth.webhookAuthConfigured,
  };
}

/**
 * Persists worker-owned columns (hashed webhook auth and, on create, the work
 * grant id) into the canonical PostgreSQL trigger row when one exists. A no-op
 * for triggers created through the worker without a registry row.
 */
export async function syncWorkerOwnedTriggerFields(
  env: Env,
  namespace: string,
  triggerId: string,
  config: TriggerConfig,
  options: { includeWorkGrantId: boolean }
): Promise<void> {
  const db = getWorkerDb(env.HYPERDRIVE.connectionString);
  await db
    .update(cloud_agent_webhook_triggers)
    .set({
      webhook_auth_header: config.webhookAuthHeader ?? null,
      webhook_auth_secret_hash: config.webhookAuthSecretHash ?? null,
      ...(options.includeWorkGrantId ? { uts_work_grant_id: config.utsWorkGrantId ?? null } : {}),
    })
    .where(triggerOwnerWhere(namespace, triggerId));
}

export const TriggerConfigInput = createTriggerConfigInputSchema(createCron);
export const TriggerConfigUpdateInput = createTriggerConfigUpdateInputSchema(createCron);

export function validateTriggerCreateCron(input: TriggerCreateCronInput): TriggerConfigIssue[] {
  return validateTriggerCreateCronWithFactory(input, createCron);
}

export function validateTriggerUpdateCrossFields(
  updates: TriggerUpdateCrossFieldInput,
  existingConfig: TriggerUpdateExistingConfig
): TriggerConfigIssue[] {
  return validateTriggerUpdateCrossFieldsWithFactory(updates, existingConfig, createCron);
}
