import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { cloud_agent_webhook_triggers } from '@kilocode/db/schema';
import { and, eq, isNull } from 'drizzle-orm';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { getWorkerDb } from '../db/queries';
import { logger } from './logger';
import { sanitizeWebhookAuth, type StoredWebhookAuth } from './webhook-auth';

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
  const storedAuth: StoredWebhookAuth | null =
    config.webhookAuthHeader && config.webhookAuthSecretHash
      ? { header: config.webhookAuthHeader, secretHash: config.webhookAuthSecretHash }
      : null;
  const webhookAuth = sanitizeWebhookAuth(storedAuth);

  return {
    ...rest,
    webhookAuthHeader: webhookAuth.webhookAuthHeader,
    webhookAuthConfigured: webhookAuth.webhookAuthConfigured,
  };
}

function parseCanonicalNamespace(
  namespace: string
): { column: 'user_id'; id: string } | { column: 'organization_id'; id: string } | null {
  if (namespace.startsWith('user/')) {
    const userId = namespace.slice(5);
    return userId.length > 0 ? { column: 'user_id', id: userId } : null;
  }
  if (namespace.startsWith('org/')) {
    const organizationId = namespace.slice(4);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(organizationId)) {
      return null;
    }
    return { column: 'organization_id', id: organizationId };
  }
  return null;
}

/**
 * Reads a trigger's canonical config during the expand phase.
 *
 * The Durable Object is checked first so a deleted trigger is never resurrected from a stale
 * PostgreSQL row. When the PostgreSQL row carries the canonical configuration (prompt_template
 * populated and webhook auth hash parity holds), its fields are returned with the DO-owned runtime
 * state merged in. Legacy rows, absent rows, missing Hyperdrive, malformed namespaces, and
 * transient database errors fall back to the DO config.
 */
export async function readCanonicalTriggerConfig(
  env: Env,
  stub: DurableObjectStub<TriggerDO>,
  namespace: string,
  triggerId: string
): Promise<TriggerConfig | null> {
  const doConfig = await readTriggerConfig(stub);
  if (!doConfig) {
    return null;
  }

  const connectionString = env.HYPERDRIVE?.connectionString;
  if (!connectionString) {
    return doConfig;
  }

  const owner = parseCanonicalNamespace(namespace);
  if (!owner) {
    return doConfig;
  }

  try {
    const db = getWorkerDb(connectionString);
    const ownerFilter =
      owner.column === 'user_id'
        ? and(
            eq(cloud_agent_webhook_triggers.user_id, owner.id),
            isNull(cloud_agent_webhook_triggers.organization_id)
          )
        : eq(cloud_agent_webhook_triggers.organization_id, owner.id);
    const [row] = await db
      .select()
      .from(cloud_agent_webhook_triggers)
      .where(and(eq(cloud_agent_webhook_triggers.trigger_id, triggerId), ownerFilter))
      .limit(1);

    if (!row || row.prompt_template == null) {
      return doConfig;
    }

    const doHasAuth = Boolean(doConfig.webhookAuthHeader || doConfig.webhookAuthSecretHash);
    if (doHasAuth && row.webhook_auth_secret_hash == null) {
      return doConfig;
    }
    if (row.webhook_auth_secret_hash != null && row.webhook_auth_header == null) {
      return doConfig;
    }

    const targetType = webhookTriggerTargetSchema.parse(row.target_type);
    const cloudAgentSessionId =
      row.cloud_agent_session_id == null
        ? undefined
        : triggerChatIdSchema.parse(row.cloud_agent_session_id);
    const sandboxAllocation =
      row.sandbox_allocation == null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation);

    return {
      triggerId: row.trigger_id,
      namespace: doConfig.namespace,
      userId: row.user_id,
      orgId: row.organization_id,
      executionUserId: row.execution_user_id,
      utsWorkGrantId: doConfig.utsWorkGrantId,
      createdAt: new Date(row.created_at).toISOString(),
      isActive: row.is_active,
      targetType,
      ...(cloudAgentSessionId ? { cloudAgentSessionId } : {}),
      kiloclawInstanceId: row.kiloclaw_instance_id ?? null,
      githubRepo: row.github_repo ?? null,
      mode: row.mode ?? null,
      model: row.model ?? null,
      variant: row.variant ?? undefined,
      sandboxAllocation,
      environmentId: row.environment_id ?? null,
      promptTemplate: row.prompt_template,
      profileId: row.profile_id ?? null,
      bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
      autoCommit: row.auto_commit === null ? undefined : row.auto_commit,
      condenseOnComplete: row.condense_on_complete === null ? undefined : row.condense_on_complete,
      skipIfRunning:
        row.skip_if_running === null
          ? doConfig.skipIfRunning
          : row.skip_if_running && supportsSkipIfRunning(targetType),
      webhookAuthHeader: row.webhook_auth_header ?? undefined,
      webhookAuthSecretHash: row.webhook_auth_secret_hash ?? undefined,
      activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
      cronExpression: row.cron_expression ?? null,
      cronTimezone: row.cron_timezone ?? 'UTC',
      lastScheduledAt: doConfig.lastScheduledAt ?? null,
      nextScheduledAt: doConfig.nextScheduledAt ?? null,
    };
  } catch (error) {
    logger.warn('Failed to read canonical trigger config from PostgreSQL; using TriggerDO config', {
      namespace,
      triggerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return doConfig;
  }
}
