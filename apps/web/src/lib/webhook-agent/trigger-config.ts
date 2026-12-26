import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { supportsSkipIfRunning } from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfigResponse } from './webhook-agent-client';

export type CanonicalTriggerConfigRow = {
  trigger_id: string;
  user_id: string | null;
  organization_id: string | null;
  execution_user_id: string | null;
  created_at: string;
  is_active: boolean;
  target_type: string;
  cloud_agent_session_id: string | null;
  kiloclaw_instance_id: string | null;
  github_repo: string | null;
  mode: string | null;
  model: string | null;
  variant: string | null;
  sandbox_allocation: string | null;
  environment_id: string | null;
  prompt_template: string | null;
  profile_id: string | null;
  body_schema: Record<string, unknown> | null;
  auto_commit: boolean | null;
  condense_on_complete: boolean | null;
  skip_if_running: boolean | null;
  webhook_auth_header: string | null;
  webhook_auth_secret_hash: string | null;
  activation_mode: string;
  cron_expression: string | null;
  cron_timezone: string | null;
};

export type StoredWebhookAuthFields = {
  header: string | null;
  secretHash: string | null;
};

export type ExistingWebhookAuthFields = {
  header?: string | null;
  secretHash?: string | null;
};

export type WebhookAuthUpdateInput = {
  header?: string | null;
  secret?: string | null;
};

/** A PostgreSQL row is canonical only once its execution configuration was written. */
export function hasCanonicalTriggerConfig(
  row: Pick<CanonicalTriggerConfigRow, 'prompt_template'>
): boolean {
  return row.prompt_template != null;
}

export function normalizeWebhookAuthHeader(header: string): string {
  return header.trim().toLowerCase();
}

/**
 * Resolves the webhook auth fields to persist on the canonical PostgreSQL row.
 * Mirrors the worker's update semantics: an omitted input preserves the existing
 * auth, a null header or secret clears it, and a new secret is hashed with SHA-256.
 */
export async function resolveStoredWebhookAuth(
  existing: ExistingWebhookAuthFields | null,
  update: WebhookAuthUpdateInput | undefined
): Promise<StoredWebhookAuthFields | null> {
  const existingHeader = existing?.header ?? null;
  const existingSecretHash = existing?.secretHash ?? null;

  if (update === undefined) {
    if (existingHeader == null && existingSecretHash == null) {
      return null;
    }
    return { header: existingHeader, secretHash: existingSecretHash };
  }

  if (update.header === null || update.secret === null) {
    return null;
  }

  let header = existingHeader;
  if (update.header !== undefined) {
    const normalized = normalizeWebhookAuthHeader(update.header);
    if (!normalized) {
      throw new Error('Webhook auth header cannot be empty');
    }
    header = normalized;
  }

  let secretHash = existingSecretHash;
  if (update.secret !== undefined) {
    const trimmedSecret = update.secret.trim();
    if (!trimmedSecret) {
      throw new Error('Webhook auth secret cannot be empty');
    }
    secretHash = await sha256Hex(trimmedSecret);
  }

  if (header == null && secretHash == null) {
    return null;
  }
  return { header, secretHash };
}

/**
 * Builds the API response config from a canonical PostgreSQL row while merging
 * the runtime timestamps owned by the Durable Object. Falls back to the worker
 * config for legacy rows and when webhook auth hash parity is not satisfied.
 */
export function resolveCanonicalTriggerConfig(
  row: CanonicalTriggerConfigRow,
  workerConfig: TriggerConfigResponse
): TriggerConfigResponse {
  if (!hasCanonicalTriggerConfig(row)) {
    return workerConfig;
  }
  if (workerConfig.webhookAuthConfigured && row.webhook_auth_secret_hash == null) {
    return workerConfig;
  }
  if (row.webhook_auth_secret_hash != null && row.webhook_auth_header == null) {
    return workerConfig;
  }

  try {
    const sandboxAllocation =
      row.sandbox_allocation == null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation);
    const webhookAuthConfigured =
      row.webhook_auth_header != null && row.webhook_auth_secret_hash != null;

    return {
      triggerId: row.trigger_id,
      namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`,
      userId: row.user_id,
      orgId: row.organization_id,
      executionUserId: row.execution_user_id,
      createdAt: new Date(row.created_at).toISOString(),
      isActive: row.is_active,
      targetType: row.target_type as TriggerConfigResponse['targetType'],
      cloudAgentSessionId: row.cloud_agent_session_id,
      kiloclawInstanceId: row.kiloclaw_instance_id,
      githubRepo: row.github_repo,
      mode: row.mode,
      model: row.model,
      variant: row.variant,
      sandboxAllocation,
      environmentId: row.environment_id,
      promptTemplate: row.prompt_template ?? '',
      profileId: row.profile_id,
      bodySchema: row.body_schema == null ? null : parseStoredWebhookBodySchema(row.body_schema),
      autoCommit: row.auto_commit ?? undefined,
      condenseOnComplete: row.condense_on_complete ?? undefined,
      skipIfRunning:
        row.skip_if_running == null
          ? workerConfig.skipIfRunning
          : row.skip_if_running && supportsSkipIfRunning(row.target_type),
      webhookAuthHeader: webhookAuthConfigured ? (row.webhook_auth_header ?? undefined) : undefined,
      webhookAuthConfigured,
      activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
      cronExpression: row.cron_expression,
      cronTimezone: row.cron_timezone ?? 'UTC',
      lastScheduledAt: workerConfig.lastScheduledAt ?? null,
      nextScheduledAt: workerConfig.nextScheduledAt ?? null,
    };
  } catch {
    return workerConfig;
  }
}
