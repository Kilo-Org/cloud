import { and, eq, isNull } from 'drizzle-orm';
import { cloud_agent_webhook_triggers, type WebhookTrigger } from '@kilocode/db/schema';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import {
  supportsSkipIfRunning,
  triggerChatIdSchema,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { WorkerDb } from '../db/queries';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { sanitizeWebhookAuth } from './webhook-auth';

export type TriggerConfigSource = {
  db: WorkerDb;
  namespace: string;
  triggerId: string;
};

function namespaceOwner(namespace: string): {
  userId: string | null;
  organizationId: string | null;
} {
  if (namespace.startsWith('user/')) {
    return { userId: namespace.slice(5), organizationId: null };
  }
  if (namespace.startsWith('org/')) {
    return { userId: null, organizationId: namespace.slice(4) };
  }
  return { userId: namespace, organizationId: null };
}

/**
 * Reads the canonical PostgreSQL row for a trigger. Returns null when the row
 * is absent (for example a trigger created before the expand migration) so the
 * caller can fall back to the TriggerDO SQLite config.
 */
export async function readCanonicalTriggerRow(
  db: WorkerDb,
  namespace: string,
  triggerId: string
): Promise<WebhookTrigger | null> {
  const { userId, organizationId } = namespaceOwner(namespace);
  const ownerCondition = organizationId
    ? eq(cloud_agent_webhook_triggers.organization_id, organizationId)
    : and(
        eq(cloud_agent_webhook_triggers.user_id, userId ?? ''),
        isNull(cloud_agent_webhook_triggers.organization_id)
      );

  const [row] = await db
    .select()
    .from(cloud_agent_webhook_triggers)
    .where(and(eq(cloud_agent_webhook_triggers.trigger_id, triggerId), ownerCondition))
    .limit(1);

  return row ?? null;
}

/**
 * Overlays an authoritative PostgreSQL configuration row onto a TriggerDO
 * record. Rows with a null prompt_template are legacy/un-backfilled and keep
 * the TriggerDO SQLite configuration. DO-local scheduling state always comes
 * from the TriggerDO.
 */
export function overlayTriggerConfig(
  doConfig: TriggerConfig,
  row: WebhookTrigger | null
): TriggerConfig {
  if (row?.prompt_template == null) return doConfig;

  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    utsWorkGrantId: row.uts_work_grant_id ?? doConfig.utsWorkGrantId ?? null,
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
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning:
      row.skip_if_running == null
        ? (doConfig.skipIfRunning ?? false)
        : row.skip_if_running && supportsSkipIfRunning(targetType),
    // Webhook secrets are only ever held hashed. A legacy row that the web
    // tier could not hash (no plaintext on an unrelated update) keeps the
    // TriggerDO copy until a new secret is written.
    webhookAuthHeader: row.webhook_auth_header ?? doConfig.webhookAuthHeader,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? doConfig.webhookAuthSecretHash,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: doConfig.lastScheduledAt ?? null,
    nextScheduledAt: doConfig.nextScheduledAt ?? null,
  };
}

/**
 * Reads the trigger config through a Durable Object stub with its real type,
 * then overlays canonical PostgreSQL configuration when available.
 *
 * `Rpc.Result` derives the stub method's type from its return type, and `bodySchema`
 * (`Record<string, unknown>`) is not RPC-`Serializable`, so `stub.getConfig()` types only as the
 * `null` member and control flow narrows the rest to `never`. This function boundary restores
 * `TriggerConfig | null` without a cast.
 *
 * A missing Durable Object config always returns null, even when a populated
 * PostgreSQL row exists: deleted triggers must not be resurrected from the
 * registry.
 */
export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  source?: TriggerConfigSource
): Promise<TriggerConfig | null> {
  const doConfig = await stub.getConfig();
  if (!doConfig) return null;
  if (!source) return doConfig;

  const row = await readCanonicalTriggerRow(source.db, source.namespace, source.triggerId);
  return overlayTriggerConfig(doConfig, row);
}

/** Shapes a trigger config for API responses, stripping secret material. */
export function toTriggerConfigResponse(
  config: TriggerConfig | null
): TriggerConfigResponse | null {
  if (!config) return null;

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
