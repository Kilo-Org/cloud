import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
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
import { and, eq, isNull } from 'drizzle-orm';
import type { TriggerDO } from '../dos/TriggerDO';
import { getWorkerDb } from '../db/queries';
import { createCron } from './cron';
import { logger } from './logger';
import { sanitizeWebhookAuth, type StoredWebhookAuth } from './webhook-auth';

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

export type TriggerConfigSource = {
  env: Env;
  namespace: string;
  triggerId: string;
};

function parseNamespace(namespace: string): { userId: string | null; orgId: string | null } {
  if (namespace.startsWith('user/')) {
    return { userId: namespace.slice(5), orgId: null };
  }
  if (namespace.startsWith('org/')) {
    return { userId: null, orgId: namespace.slice(4) };
  }
  return { userId: namespace, orgId: null };
}

async function readRegistryRow(source: TriggerConfigSource) {
  const connectionString = source.env.HYPERDRIVE?.connectionString;
  if (!connectionString) return null;
  const { userId, orgId } = parseNamespace(source.namespace);
  const owner = orgId
    ? eq(cloud_agent_webhook_triggers.organization_id, orgId)
    : and(
        eq(cloud_agent_webhook_triggers.user_id, userId ?? ''),
        isNull(cloud_agent_webhook_triggers.organization_id)
      );
  const rows = await getWorkerDb(connectionString)
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(and(eq(cloud_agent_webhook_triggers.trigger_id, source.triggerId), owner))
    .limit(1);
  return rows[0] ?? null;
}

function mergeRegistryRow(
  row: typeof cloud_agent_webhook_triggers.$inferSelect,
  doConfig: TriggerConfig
): TriggerConfig {
  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const cloudAgentSessionId = row.cloud_agent_session_id
    ? triggerChatIdSchema.parse(row.cloud_agent_session_id)
    : undefined;
  return {
    ...doConfig,
    executionUserId: row.execution_user_id,
    isActive: row.is_active,
    targetType,
    cloudAgentSessionId,
    kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
    githubRepo: row.github_repo ?? null,
    mode: row.mode ?? null,
    model: row.model ?? null,
    variant: row.variant ?? undefined,
    sandboxAllocation:
      row.sandbox_allocation === null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation),
    environmentId: row.environment_id ?? null,
    // Callers only merge rows whose prompt_template is populated.
    promptTemplate: row.prompt_template ?? doConfig.promptTemplate,
    profileId: row.profile_id ?? null,
    bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
    autoCommit: row.auto_commit !== null ? row.auto_commit : undefined,
    condenseOnComplete: row.condense_on_complete !== null ? row.condense_on_complete : undefined,
    skipIfRunning: row.skip_if_running === true && supportsSkipIfRunning(targetType),
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? undefined,
    activationMode: triggerActivationModeSchema.catch('webhook').parse(row.activation_mode),
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
}

export function extractStoredWebhookAuth(config: TriggerConfig | null): StoredWebhookAuth | null {
  if (!config?.webhookAuthHeader || !config.webhookAuthSecretHash) {
    return null;
  }
  return {
    header: config.webhookAuthHeader,
    secretHash: config.webhookAuthSecretHash,
  };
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
  const webhookAuth = sanitizeWebhookAuth(extractStoredWebhookAuth(config));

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

async function readStubTriggerConfig(
  stub: DurableObjectStub<TriggerDO>
): Promise<TriggerConfig | null> {
  return await stub.getConfig();
}

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. The helper boundary above restores
 * `TriggerConfig | null` without a cast.
 *
 * When a source with a Hyperdrive binding is provided, the PostgreSQL registry row is canonical
 * for a populated row (`prompt_template` non-null) whose projected configuration generation
 * matches the Durable Object's current generation. A missing or outdated row falls back to the DO
 * config so a failed or out-of-order projection cannot serve stale configuration. A missing DO
 * returns `null` before any database read so deleted triggers cannot resurrect, and DO-owned
 * runtime scheduling fields always come from the Durable Object response.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  source?: TriggerConfigSource
): Promise<TriggerConfig | null> {
  const doConfig = await readStubTriggerConfig(stub);
  if (doConfig === null) return null;
  if (!source?.env.HYPERDRIVE?.connectionString) return doConfig;

  try {
    const row = await readRegistryRow(source);
    if (!row || row.prompt_template === null) return doConfig;
    if (
      doConfig.configGeneration !== undefined &&
      row.config_generation !== doConfig.configGeneration
    ) {
      logger.warn('Ignoring stale canonical trigger config projection', {
        triggerId: source.triggerId,
        namespace: source.namespace,
        rowGeneration: row.config_generation,
        doGeneration: doConfig.configGeneration,
      });
      return doConfig;
    }
    return mergeRegistryRow(row, doConfig);
  } catch (error) {
    logger.warn('Failed to read canonical trigger config from PostgreSQL', {
      triggerId: source.triggerId,
      namespace: source.namespace,
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return doConfig;
  }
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
