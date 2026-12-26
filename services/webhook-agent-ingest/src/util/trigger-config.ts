import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { WebhookTriggerConfigRecord } from '../db/queries';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { logger } from './logger';
import { sanitizeWebhookAuth } from './webhook-auth';

export type CanonicalTriggerConfigSource = () => Promise<WebhookTriggerConfigRecord | null>;

/**
 * Overlays canonical PostgreSQL configuration onto the Durable Object copy while
 * preserving DO-owned auth hashes, work grants, and scheduler runtime timestamps.
 */
export function mergeCanonicalTriggerConfig(
  doConfig: TriggerConfig,
  pgRow: WebhookTriggerConfigRecord | null
): TriggerConfig {
  if (pgRow === null) return doConfig;
  const promptTemplate = pgRow.prompt_template;
  if (promptTemplate === null) return doConfig;
  const targetType = webhookTriggerTargetSchema.parse(pgRow.target_type);
  return {
    ...doConfig,
    executionUserId: pgRow.execution_user_id,
    targetType,
    cloudAgentSessionId: pgRow.cloud_agent_session_id
      ? triggerChatIdSchema.parse(pgRow.cloud_agent_session_id)
      : undefined,
    kiloclawInstanceId: pgRow.kiloclaw_instance_id,
    githubRepo: pgRow.github_repo,
    mode: pgRow.mode,
    model: pgRow.model,
    variant: pgRow.variant ?? undefined,
    sandboxAllocation: pgRow.sandbox_allocation
      ? sandboxAllocationSchema.parse(pgRow.sandbox_allocation)
      : undefined,
    environmentId: pgRow.environment_id,
    promptTemplate,
    profileId: pgRow.profile_id,
    bodySchema: pgRow.body_schema === null ? null : parseStoredWebhookBodySchema(pgRow.body_schema),
    autoCommit: pgRow.auto_commit ?? undefined,
    condenseOnComplete: pgRow.condense_on_complete ?? undefined,
    skipIfRunning: (pgRow.skip_if_running ?? false) && supportsSkipIfRunning(targetType),
    isActive: pgRow.is_active,
    activationMode: pgRow.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: pgRow.cron_expression,
    cronTimezone: pgRow.cron_timezone ?? 'UTC',
  };
}

/**
 * Reads the trigger config through a Durable Object stub with its real type.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member. The assertion restores `TriggerConfig | null` at this boundary.
 *
 * A missing DO is authoritative: deleted triggers must never be resurrected from a stale
 * PostgreSQL row. Canonical PostgreSQL rows (prompt_template backfilled) take precedence over the
 * DO copy; legacy rows and transient PostgreSQL read failures fall back to the DO config.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  source?: CanonicalTriggerConfigSource
): Promise<TriggerConfig | null> {
  const doConfig = (await stub.getConfig()) as TriggerConfig | null;
  if (doConfig === null) return null;
  if (!source) return doConfig;

  let pgRow: WebhookTriggerConfigRecord | null;
  try {
    pgRow = await source();
  } catch (error) {
    logger.warn('Failed to read canonical trigger config; using Durable Object config', {
      triggerId: doConfig.triggerId,
      namespace: doConfig.namespace,
      error: error instanceof Error ? error.message : String(error),
    });
    return doConfig;
  }

  const hasCanonicalConfig =
    pgRow !== null && pgRow.prompt_template !== null && pgRow.prompt_template !== undefined;
  if (!hasCanonicalConfig) return doConfig;

  return mergeCanonicalTriggerConfig(doConfig, pgRow);
}

/** Strip DO-owned secret material before returning a trigger config to callers. */
export function toTriggerConfigResponse(
  config: TriggerConfig | null
): TriggerConfigResponse | null {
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
