import type { WebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import type { SandboxAllocation } from '@kilocode/worker-utils/sandbox-allocation';
import type { WebhookTriggerTarget } from '@kilocode/worker-utils/webhook-trigger-target';
import type { WebhookTrigger } from '@kilocode/db/schema';
import type { TriggerConfigResponse } from './webhook-agent-client';

/**
 * The canonical PostgreSQL configuration row for a webhook trigger. Legacy
 * rows created before the expand migration have `prompt_template === null` and
 * transparently fall back to the TriggerDO SQLite mirror.
 */
export type CanonicalTriggerConfigRow = Pick<
  WebhookTrigger,
  | 'id'
  | 'trigger_id'
  | 'user_id'
  | 'organization_id'
  | 'target_type'
  | 'cloud_agent_session_id'
  | 'kiloclaw_instance_id'
  | 'activation_mode'
  | 'cron_expression'
  | 'cron_timezone'
  | 'github_repo'
  | 'is_active'
  | 'profile_id'
  | 'execution_user_id'
  | 'mode'
  | 'model'
  | 'variant'
  | 'sandbox_allocation'
  | 'environment_id'
  | 'prompt_template'
  | 'body_schema'
  | 'auto_commit'
  | 'condense_on_complete'
  | 'skip_if_running'
  | 'webhook_auth_header'
  | 'webhook_auth_secret_hash'
  | 'created_at'
>;

export type CanonicalTriggerConfigProjection = {
  target_type: WebhookTriggerTarget;
  cloud_agent_session_id: string | null;
  kiloclaw_instance_id: string | null;
  activation_mode: 'webhook' | 'scheduled';
  cron_expression: string | null;
  cron_timezone: string | null;
  github_repo: string | null;
  is_active: boolean;
  profile_id: string | null;
  execution_user_id: string | null;
  mode: string | null;
  model: string | null;
  variant: string | null;
  sandbox_allocation: SandboxAllocation | null;
  environment_id: string | null;
  prompt_template: string | null;
  body_schema: WebhookBodySchema | null;
  auto_commit: boolean | null;
  condense_on_complete: boolean | null;
  skip_if_running: boolean | null;
  webhook_auth_header: string | null;
  webhook_auth_secret_hash: string | null;
};

export type ResolvedCanonicalWebhookAuth = {
  header: string | null;
  secretHash: string | null;
  complete: boolean;
};

/**
 * A row is canonical exactly when its prompt_template is non-null. Empty legacy
 * rows and partial projections must keep using the TriggerDO fallback.
 */
export function hasCanonicalTriggerConfig(
  row: { prompt_template?: string | null } | null | undefined
): boolean {
  return row?.prompt_template !== null && row?.prompt_template !== undefined;
}

export function canonicalTriggerNamespace(
  row: Pick<CanonicalTriggerConfigRow, 'organization_id' | 'user_id'>
): string {
  return row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`;
}

export function normalizeWebhookAuthHeader(header: string): string {
  return header.trim().toLowerCase();
}

export async function hashWebhookSecret(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Resolve the canonical webhook auth columns for a worker-confirmed config
 * response. When the worker reports auth configured but the existing row has
 * no stored hash and the update supplies no secret, the result is marked
 * incomplete so the row stays on the legacy fallback instead of storing a
 * configuration that could never authenticate.
 */
export async function resolveCanonicalWebhookAuth(
  input: { header?: string | null; secret?: string | null } | undefined,
  existing:
    | { webhook_auth_header?: string | null; webhook_auth_secret_hash?: string | null }
    | null
    | undefined,
  config: Pick<TriggerConfigResponse, 'webhookAuthConfigured' | 'webhookAuthHeader'>
): Promise<ResolvedCanonicalWebhookAuth> {
  if (input && (input.header === null || input.secret === null)) {
    return { header: null, secretHash: null, complete: true };
  }
  if (!config.webhookAuthConfigured) {
    return { header: null, secretHash: null, complete: true };
  }

  let headerSource: string | null | undefined;
  if (input?.header) headerSource = input.header;
  else if (config.webhookAuthHeader) headerSource = config.webhookAuthHeader;
  else headerSource = existing?.webhook_auth_header;

  const normalizedHeader = headerSource ? normalizeWebhookAuthHeader(headerSource) : '';
  const header = normalizedHeader.length > 0 ? normalizedHeader : null;

  const secretHash = input?.secret
    ? await hashWebhookSecret(input.secret.trim())
    : (existing?.webhook_auth_secret_hash ?? null);

  return { header, secretHash, complete: header !== null && secretHash !== null };
}

/**
 * Map an authoritative TriggerConfigResponse onto the canonical PostgreSQL
 * columns. Pass the resolved auth from `resolveCanonicalWebhookAuth`; when the
 * resolved auth is incomplete, the row stays legacy (prompt_template null) so
 * reads continue to fall back to TriggerDO.
 */
export function canonicalTriggerConfigProjection(
  config: TriggerConfigResponse,
  webhookAuth: ResolvedCanonicalWebhookAuth
): CanonicalTriggerConfigProjection {
  const complete = webhookAuth.complete;
  const authConfigured = config.webhookAuthConfigured && complete;
  return {
    target_type: config.targetType,
    cloud_agent_session_id: config.cloudAgentSessionId ?? null,
    kiloclaw_instance_id: config.kiloclawInstanceId ?? null,
    activation_mode: config.activationMode,
    cron_expression: config.cronExpression ?? null,
    cron_timezone: config.cronTimezone ?? 'UTC',
    github_repo: config.githubRepo,
    is_active: config.isActive,
    profile_id: config.profileId ?? null,
    execution_user_id: config.executionUserId ?? null,
    mode: config.mode,
    model: config.model,
    variant: config.variant ?? null,
    sandbox_allocation: config.sandboxAllocation ?? null,
    environment_id: config.environmentId ?? null,
    prompt_template: complete ? config.promptTemplate : null,
    body_schema: config.bodySchema ?? null,
    auto_commit: config.autoCommit ?? null,
    condense_on_complete: config.condenseOnComplete ?? null,
    skip_if_running: config.skipIfRunning ?? null,
    webhook_auth_header: authConfigured ? webhookAuth.header : null,
    webhook_auth_secret_hash: authConfigured ? webhookAuth.secretHash : null,
  };
}

/**
 * Build the public worker response shape from a canonical PostgreSQL row. The
 * secret hash never leaves the database; callers only learn whether auth is
 * configured.
 */
export function canonicalTriggerConfigToResponse(
  row: CanonicalTriggerConfigRow
): TriggerConfigResponse {
  const webhookAuthConfigured =
    row.webhook_auth_header !== null && row.webhook_auth_secret_hash !== null;
  const response: TriggerConfigResponse = {
    triggerId: row.trigger_id,
    namespace: canonicalTriggerNamespace(row),
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType: row.target_type as WebhookTriggerTarget,
    kiloclawInstanceId: row.kiloclaw_instance_id,
    githubRepo: row.github_repo,
    mode: row.mode,
    model: row.model,
    environmentId: row.environment_id,
    promptTemplate: row.prompt_template ?? '',
    profileId: row.profile_id,
    bodySchema: (row.body_schema ?? null) as WebhookBodySchema | null,
    webhookAuthConfigured,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
  if (row.cloud_agent_session_id !== null) {
    response.cloudAgentSessionId = row.cloud_agent_session_id;
  }
  if (row.variant !== null) response.variant = row.variant;
  if (row.sandbox_allocation !== null) {
    response.sandboxAllocation = row.sandbox_allocation as SandboxAllocation;
  }
  if (row.auto_commit !== null) response.autoCommit = row.auto_commit;
  if (row.condense_on_complete !== null) response.condenseOnComplete = row.condense_on_complete;
  if (row.skip_if_running !== null) response.skipIfRunning = row.skip_if_running;
  if (row.webhook_auth_header !== null) response.webhookAuthHeader = row.webhook_auth_header;
  return response;
}

/**
 * Preserve TriggerDO-owned runtime schedule timestamps when serving a canonical
 * PostgreSQL row. `lastScheduledAt` and `nextScheduledAt` only live in the DO,
 * so scheduled triggers must merge them from the worker response.
 */
export function mergeCanonicalTriggerRuntimeFields(
  canonical: TriggerConfigResponse,
  runtime: TriggerConfigResponse | null | undefined
): TriggerConfigResponse {
  if (!runtime) return canonical;
  const merged = { ...canonical };
  if (runtime.lastScheduledAt !== undefined) merged.lastScheduledAt = runtime.lastScheduledAt;
  if (runtime.nextScheduledAt !== undefined) merged.nextScheduledAt = runtime.nextScheduledAt;
  return merged;
}
