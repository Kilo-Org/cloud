import type { WebhookTrigger } from '@kilocode/db/schema';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { parseStoredWebhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  supportsSkipIfRunning,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import type { TriggerConfigResponse } from './webhook-agent-client';

/**
 * Overlays the canonical PostgreSQL trigger configuration onto the worker's
 * response when the registry row is populated (`prompt_template` non-null) and
 * its projected configuration generation matches the worker config. Legacy,
 * outdated, or malformed rows fall back to the worker config. DO-owned runtime
 * scheduling fields (`lastScheduledAt`, `nextScheduledAt`) and identity
 * timestamps always come from the worker response.
 */
export function mergeTriggerConfigWithRegistry(
  dbTrigger: WebhookTrigger,
  workerConfig: TriggerConfigResponse
): TriggerConfigResponse {
  if (dbTrigger.prompt_template === null || dbTrigger.prompt_template === undefined) {
    return workerConfig;
  }
  if (
    workerConfig.configGeneration !== undefined &&
    dbTrigger.config_generation !== workerConfig.configGeneration
  ) {
    return workerConfig;
  }

  try {
    const targetType = webhookTriggerTargetSchema.parse(dbTrigger.target_type);
    return {
      ...workerConfig,
      executionUserId: dbTrigger.execution_user_id ?? null,
      isActive: dbTrigger.is_active,
      targetType,
      cloudAgentSessionId: dbTrigger.cloud_agent_session_id ?? undefined,
      kiloclawInstanceId: dbTrigger.kiloclaw_instance_id ?? null,
      githubRepo: dbTrigger.github_repo ?? null,
      mode: dbTrigger.mode ?? null,
      model: dbTrigger.model ?? null,
      variant: dbTrigger.variant ?? undefined,
      sandboxAllocation:
        dbTrigger.sandbox_allocation === null
          ? undefined
          : sandboxAllocationSchema.parse(dbTrigger.sandbox_allocation),
      environmentId: dbTrigger.environment_id ?? null,
      promptTemplate: dbTrigger.prompt_template,
      profileId: dbTrigger.profile_id ?? null,
      bodySchema:
        dbTrigger.body_schema == null ? null : parseStoredWebhookBodySchema(dbTrigger.body_schema),
      autoCommit: dbTrigger.auto_commit ?? undefined,
      condenseOnComplete: dbTrigger.condense_on_complete ?? undefined,
      skipIfRunning: dbTrigger.skip_if_running === true && supportsSkipIfRunning(targetType),
      webhookAuthHeader: dbTrigger.webhook_auth_header ?? undefined,
      webhookAuthConfigured: Boolean(
        dbTrigger.webhook_auth_header && dbTrigger.webhook_auth_secret_hash
      ),
      activationMode: dbTrigger.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
      cronExpression: dbTrigger.cron_expression ?? null,
      cronTimezone: dbTrigger.cron_timezone ?? 'UTC',
    };
  } catch {
    return workerConfig;
  }
}
