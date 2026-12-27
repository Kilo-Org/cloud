import {
  parseStoredWebhookBodySchema,
  webhookBodySchema,
  type WebhookBodySchema,
} from '@kilocode/worker-utils/webhook-body-validation';
import {
  MIN_WEBHOOK_SECRET_LENGTH,
  existingChatWorkspaceSettingsError,
  hasExistingChatWorkspaceSettings,
  meetsWebhookSecretStrength,
  skipIfRunningUnsupported,
  supportsSkipIfRunning,
  triggerChatIdRequired,
  triggerChatIdSchema,
  triggerChatRequiresCreator,
  webhookTriggerTargetSchema,
  type WebhookTriggerTarget,
} from '@kilocode/worker-utils/webhook-trigger-target';
import {
  getSandboxAllocationProvider,
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';
import { z } from 'zod';
import type { WebhookTriggerConfigRecord } from '../db/queries';
import type { TriggerConfig, TriggerConfigResponse, TriggerDO } from '../dos/TriggerDO';
import { enforcesMinimumInterval, isValidTimezone, validateCronExpression } from './cron';
import { logger } from './logger';
import { sanitizeWebhookAuth } from './webhook-auth';

export type CanonicalTriggerConfigSource = () => Promise<WebhookTriggerConfigRecord | null>;

export type EnvironmentExistsCheck = (environmentId: string) => Promise<boolean>;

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

export type TriggerConfigSnapshot = {
  config: TriggerConfig | null;
  /** Whether the returned config carries canonical PostgreSQL fields. */
  canonical: boolean;
  /** Environment selection still stored on the DO that no longer exists. */
  staleDoEnvironmentId?: string;
};

async function storedEnvironmentExists(
  check: EnvironmentExistsCheck | undefined,
  environmentId: string,
  triggerId: string
): Promise<boolean> {
  if (!check) return true;
  try {
    return await check(environmentId);
  } catch (error) {
    logger.warn('Failed to verify trigger environment selection; keeping stored selection', {
      triggerId,
      environmentId,
      error: error instanceof Error ? error.message : String(error),
    });
    return true;
  }
}

async function dropMissingEnvironment(
  config: TriggerConfig,
  doEnvironmentId: string | null | undefined,
  triggerId: string,
  environmentExists: EnvironmentExistsCheck | undefined
): Promise<{ config: TriggerConfig; staleDoEnvironmentId?: string }> {
  const checked = new Map<string, boolean>();
  const exists = async (environmentId: string): Promise<boolean> => {
    let result = checked.get(environmentId);
    if (result === undefined) {
      result = await storedEnvironmentExists(environmentExists, environmentId, triggerId);
      checked.set(environmentId, result);
    }
    return result;
  };

  let effectiveConfig = config;
  if (config.environmentId && !(await exists(config.environmentId))) {
    effectiveConfig = { ...config, environmentId: null };
  }

  let staleDoEnvironmentId: string | undefined;
  if (doEnvironmentId && !(await exists(doEnvironmentId))) {
    staleDoEnvironmentId = doEnvironmentId;
    if (effectiveConfig.environmentId === doEnvironmentId) {
      effectiveConfig = { ...effectiveConfig, environmentId: null };
    }
  }

  return {
    config: effectiveConfig,
    ...(staleDoEnvironmentId ? { staleDoEnvironmentId } : {}),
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
 * Environment selections whose environment was deleted are dropped from the returned config, and
 * a deleted selection still stored on the legacy DO copy is reported for convergence on update.
 */
export async function readTriggerConfigSnapshot(
  stub: DurableObjectStub<TriggerDO>,
  source?: CanonicalTriggerConfigSource,
  environmentExists?: EnvironmentExistsCheck
): Promise<TriggerConfigSnapshot> {
  const doConfig = (await stub.getConfig()) as TriggerConfig | null;
  if (doConfig === null) return { config: null, canonical: false };

  let config = doConfig;
  let canonical = false;
  if (source) {
    let pgRow: WebhookTriggerConfigRecord | null;
    try {
      pgRow = await source();
    } catch (error) {
      logger.warn('Failed to read canonical trigger config; using Durable Object config', {
        triggerId: doConfig.triggerId,
        namespace: doConfig.namespace,
        error: error instanceof Error ? error.message : String(error),
      });
      pgRow = null;
    }

    const hasCanonicalConfig =
      pgRow !== null && pgRow.prompt_template !== null && pgRow.prompt_template !== undefined;
    if (hasCanonicalConfig) {
      config = mergeCanonicalTriggerConfig(doConfig, pgRow);
      canonical = true;
    }
  }

  const { config: effectiveConfig, staleDoEnvironmentId } = await dropMissingEnvironment(
    config,
    doConfig.environmentId,
    doConfig.triggerId,
    environmentExists
  );

  return {
    config: effectiveConfig,
    canonical,
    ...(staleDoEnvironmentId ? { staleDoEnvironmentId } : {}),
  };
}

export async function readTriggerConfig(
  stub: DurableObjectStub<TriggerDO>,
  source?: CanonicalTriggerConfigSource,
  environmentExists?: EnvironmentExistsCheck
): Promise<TriggerConfig | null> {
  return (await readTriggerConfigSnapshot(stub, source, environmentExists)).config;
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

/** A trigger may still read a saved Vercel allocation, but it cannot newly choose one. */
export const writableSandboxAllocationSchema = sandboxAllocationSchema.refine(
  allocation => getSandboxAllocationProvider(allocation) !== 'vercel',
  'Vercel compute is retired'
);

const webhookSecretTooShort = `Webhook auth secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`;

export const triggerConfigErrors = {
  bodyValidationOnlyCloudAgentWebhooks:
    'Body validation is only available for Cloud Agent webhooks',
  sandboxAllocationOnlyCloudAgent: 'Sandbox allocation is only supported for cloud agent triggers',
  environmentSelectionOnlyCloudAgent:
    'Environment selection is only supported for Cloud Agent triggers',
  executionUserOnlyOrganizationCloudAgent:
    'Execution user is only supported for organization Cloud Agent triggers',
  webhookAuthRequiredForCreator: 'Webhook auth is required for creator execution',
} as const;

export type TriggerConfigIssue = { path: (string | number)[]; message: string };

export function formatTriggerConfigIssues(issues: readonly { message: string }[]): string {
  return issues.map(issue => issue.message).join('\n');
}

export type TriggerTargetSettingsInput = {
  targetType: WebhookTriggerTarget;
  activationMode: 'webhook' | 'scheduled';
  bodySchema?: unknown;
  sandboxAllocation?: unknown;
  environmentId?: string | null;
  skipIfRunning?: boolean;
  existingChatWorkspaceSettings?: boolean;
};

export function validateTriggerTargetSettings(
  input: TriggerTargetSettingsInput
): TriggerConfigIssue[] {
  const issues: TriggerConfigIssue[] = [];
  if (input.skipIfRunning && !supportsSkipIfRunning(input.targetType)) {
    issues.push({ path: ['skipIfRunning'], message: skipIfRunningUnsupported });
  }
  if (
    input.bodySchema != null &&
    (input.targetType === 'kiloclaw_chat' || input.activationMode !== 'webhook')
  ) {
    issues.push({
      path: ['bodySchema'],
      message: triggerConfigErrors.bodyValidationOnlyCloudAgentWebhooks,
    });
  }
  if (input.targetType === 'cloud_agent_chat' && input.existingChatWorkspaceSettings) {
    issues.push({ path: [], message: existingChatWorkspaceSettingsError });
  }
  if (input.targetType === 'kiloclaw_chat' && input.sandboxAllocation !== undefined) {
    issues.push({
      path: ['sandboxAllocation'],
      message: triggerConfigErrors.sandboxAllocationOnlyCloudAgent,
    });
  }
  if (input.targetType === 'kiloclaw_chat' && input.environmentId != null) {
    issues.push({
      path: ['environmentId'],
      message: triggerConfigErrors.environmentSelectionOnlyCloudAgent,
    });
  }
  return issues;
}

export type TriggerCreateExecutionInput = {
  targetType: WebhookTriggerTarget;
  activationMode: 'webhook' | 'scheduled';
  executionUserId?: string | null;
  hasWebhookAuth: boolean;
  isOrganization?: boolean;
};

export function validateTriggerCreateExecution(
  input: TriggerCreateExecutionInput
): TriggerConfigIssue[] {
  const issues: TriggerConfigIssue[] = [];
  const hasExecutionUser = input.executionUserId != null;
  if (hasExecutionUser) {
    if (input.targetType === 'kiloclaw_chat' || input.isOrganization === false) {
      issues.push({
        path: ['executionUserId'],
        message: triggerConfigErrors.executionUserOnlyOrganizationCloudAgent,
      });
    }
    if (input.activationMode !== 'scheduled' && !input.hasWebhookAuth) {
      issues.push({
        path: ['webhookAuth'],
        message: triggerConfigErrors.webhookAuthRequiredForCreator,
      });
    }
  }
  if (
    input.targetType === 'cloud_agent_chat' &&
    input.isOrganization === true &&
    !hasExecutionUser
  ) {
    issues.push({ path: ['executionUserId'], message: triggerChatRequiresCreator });
  }
  return issues;
}

export type TriggerCreateCronInput = {
  activationMode: 'webhook' | 'scheduled';
  cronExpression?: string | null;
  cronTimezone?: string | null;
  hasWebhookAuth: boolean;
};

export function validateTriggerCreateCron(input: TriggerCreateCronInput): TriggerConfigIssue[] {
  const issues: TriggerConfigIssue[] = [];
  if (input.activationMode !== 'scheduled') {
    return issues;
  }
  const cronValidation = input.cronExpression ? validateCronExpression(input.cronExpression) : null;
  if (!input.cronExpression) {
    issues.push({
      path: ['cronExpression'],
      message: 'cronExpression is required for scheduled triggers',
    });
  } else if (cronValidation && !cronValidation.valid) {
    issues.push({
      path: ['cronExpression'],
      message: cronValidation.error ?? 'Invalid cron expression',
    });
  }
  const timezoneValid = !input.cronTimezone || isValidTimezone(input.cronTimezone);
  if (!timezoneValid) {
    issues.push({ path: ['cronTimezone'], message: 'Invalid timezone' });
  }
  if (
    input.cronExpression &&
    cronValidation?.valid &&
    timezoneValid &&
    !enforcesMinimumInterval(input.cronExpression, input.cronTimezone ?? 'UTC')
  ) {
    issues.push({
      path: ['cronExpression'],
      message: 'Schedule interval must be at least 1 minute',
    });
  }
  if (input.hasWebhookAuth) {
    issues.push({
      path: ['webhookAuth'],
      message: 'webhookAuth is not applicable for scheduled triggers',
    });
  }
  return issues;
}

export const TriggerConfigInput = z
  .object({
    targetType: webhookTriggerTargetSchema.default('cloud_agent'),
    cloudAgentSessionId: triggerChatIdSchema.optional(),
    executionUserId: z.string().min(1).optional(),
    kiloclawInstanceId: z.string().uuid().optional(),
    githubRepo: z.string().trim().min(1, 'githubRepo is required').optional(),
    mode: z.string().trim().min(1, 'mode is required').optional(),
    model: z.string().trim().min(1, 'model is required').optional(),
    variant: z.string().min(1).max(50).optional(),
    sandboxAllocation: writableSandboxAllocationSchema.optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z.string().trim().min(1, 'promptTemplate is required'),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().optional(),
    condenseOnComplete: z.boolean().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuth: z
      .object({
        header: z.string().trim().min(1, 'webhookAuth.header is required'),
        secret: z
          .string()
          .trim()
          .min(1, 'webhookAuth.secret is required')
          .refine(meetsWebhookSecretStrength, webhookSecretTooShort),
      })
      .optional(),
    activationMode: z.enum(['webhook', 'scheduled']).default('webhook'),
    cronExpression: z.string().max(100).optional(),
    cronTimezone: z.string().max(50).optional().default('UTC'),
  })
  .superRefine((data, ctx) => {
    const issues = [
      ...validateTriggerTargetSettings({
        targetType: data.targetType,
        activationMode: data.activationMode,
        bodySchema: data.bodySchema,
        sandboxAllocation: data.sandboxAllocation,
        environmentId: data.environmentId,
        skipIfRunning: data.skipIfRunning,
        existingChatWorkspaceSettings:
          data.targetType === 'cloud_agent_chat' && hasExistingChatWorkspaceSettings(data),
      }),
      ...validateTriggerCreateExecution({
        targetType: data.targetType,
        activationMode: data.activationMode,
        executionUserId: data.executionUserId,
        hasWebhookAuth: data.webhookAuth !== undefined,
      }),
      ...validateTriggerCreateCron({
        activationMode: data.activationMode,
        cronExpression: data.cronExpression,
        cronTimezone: data.cronTimezone,
        hasWebhookAuth: data.webhookAuth !== undefined,
      }),
    ];

    if (data.targetType === 'cloud_agent' && !data.githubRepo) {
      issues.push({
        path: ['githubRepo'],
        message: 'githubRepo is required for cloud_agent triggers',
      });
    }
    if (data.targetType !== 'kiloclaw_chat') {
      if (!data.mode) {
        issues.push({ path: ['mode'], message: 'mode is required for cloud_agent triggers' });
      }
      if (!data.model) {
        issues.push({ path: ['model'], message: 'model is required for cloud_agent triggers' });
      }
    }
    if (data.targetType === 'cloud_agent_chat') {
      if (!data.cloudAgentSessionId) {
        issues.push({ path: ['cloudAgentSessionId'], message: triggerChatIdRequired });
      }
    } else if (data.cloudAgentSessionId !== undefined) {
      issues.push({
        path: ['cloudAgentSessionId'],
        message: 'A chat ID is only used for an existing chat target.',
      });
    }
    if (data.targetType === 'kiloclaw_chat' && !data.kiloclawInstanceId) {
      issues.push({
        path: ['kiloclawInstanceId'],
        message: 'kiloclawInstanceId is required for kiloclaw_chat triggers',
      });
    }

    for (const issue of issues) {
      ctx.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
    }
  });

// Schema for partial updates (PUT endpoint)
// null = explicitly clear the field, undefined = leave unchanged
export const TriggerConfigUpdateInput = z
  .object({
    executionUserId: z.never().optional(),
    cloudAgentSessionId: z.never().optional(),
    mode: z.string().trim().min(1).optional(),
    model: z.string().trim().min(1).optional(),
    variant: z.string().min(1).max(50).nullable().optional(),
    sandboxAllocation: writableSandboxAllocationSchema.nullable().optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z.string().trim().min(1).optional(),
    isActive: z.boolean().optional(),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().nullable().optional(),
    condenseOnComplete: z.boolean().nullable().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuth: z
      .object({
        header: z.string().trim().min(1).nullable().optional(),
        secret: z
          .string()
          .trim()
          .min(1)
          .refine(meetsWebhookSecretStrength, webhookSecretTooShort)
          .nullable()
          .optional(),
      })
      .optional(),
    // activationMode is immutable — not included here
    cronExpression: z.string().max(100).optional(),
    cronTimezone: z.string().max(50).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.cronExpression !== undefined) {
      const validation = validateCronExpression(data.cronExpression);
      if (!validation.valid) {
        ctx.addIssue({
          code: 'custom',
          message: validation.error ?? 'Invalid cron expression',
          path: ['cronExpression'],
        });
      }
    }
    if (data.cronTimezone !== undefined && !isValidTimezone(data.cronTimezone)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Invalid timezone',
        path: ['cronTimezone'],
      });
    }
  });

export type TriggerUpdateCrossFieldInput = {
  sandboxAllocation?: SandboxAllocation | null;
  environmentId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  skipIfRunning?: boolean;
  profileId?: string | null;
  webhookAuth?: { header?: string | null; secret?: string | null };
  cronExpression?: string;
  cronTimezone?: string;
};

export type TriggerUpdateExistingConfig = {
  targetType: WebhookTriggerTarget;
  activationMode: 'webhook' | 'scheduled';
  executionUserId?: string | null;
  sandboxAllocation?: SandboxAllocation;
  environmentId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  cronExpression?: string | null;
  cronTimezone?: string | null;
  webhookAuthHeader?: string;
  webhookAuthSecretHash?: string;
};

function hasWebhookAuthAfterUpdate(
  existingConfig: Pick<TriggerUpdateExistingConfig, 'webhookAuthHeader' | 'webhookAuthSecretHash'>,
  update?: { header?: string | null; secret?: string | null }
): boolean {
  if (update && (update.header === null || update.secret === null)) {
    return false;
  }
  const header = update?.header !== undefined ? update.header : existingConfig.webhookAuthHeader;
  const secret =
    update?.secret !== undefined ? update.secret : existingConfig.webhookAuthSecretHash;
  return Boolean(header && secret);
}

export function validateTriggerUpdateCrossFields(
  updates: TriggerUpdateCrossFieldInput,
  existingConfig: TriggerUpdateExistingConfig
): TriggerConfigIssue[] {
  const issues = validateTriggerTargetSettings({
    targetType: existingConfig.targetType,
    activationMode: existingConfig.activationMode,
    bodySchema: updates.bodySchema,
    sandboxAllocation: updates.sandboxAllocation,
    environmentId: updates.environmentId,
    skipIfRunning: updates.skipIfRunning,
    existingChatWorkspaceSettings: hasExistingChatWorkspaceSettings(updates),
  });

  let cronExpressionValid = false;
  if (updates.cronExpression !== undefined) {
    const validation = validateCronExpression(updates.cronExpression);
    cronExpressionValid = validation.valid;
    if (!validation.valid) {
      issues.push({
        path: ['cronExpression'],
        message: validation.error ?? 'Invalid cron expression',
      });
    }
  }
  let cronTimezoneValid = true;
  const effectiveTimezone = updates.cronTimezone ?? existingConfig.cronTimezone ?? 'UTC';
  if (updates.cronTimezone !== undefined && !isValidTimezone(updates.cronTimezone)) {
    cronTimezoneValid = false;
    issues.push({ path: ['cronTimezone'], message: 'Invalid timezone' });
  } else if (
    updates.cronTimezone === undefined &&
    updates.cronExpression !== undefined &&
    !isValidTimezone(effectiveTimezone)
  ) {
    cronTimezoneValid = false;
    issues.push({ path: ['cronTimezone'], message: 'Invalid timezone' });
  }
  if (cronExpressionValid && cronTimezoneValid && updates.cronExpression !== undefined) {
    if (!enforcesMinimumInterval(updates.cronExpression, effectiveTimezone)) {
      issues.push({
        path: ['cronExpression'],
        message: 'Schedule interval must be at least 1 minute',
      });
    }
  }

  if (
    existingConfig.executionUserId &&
    existingConfig.activationMode !== 'scheduled' &&
    !hasWebhookAuthAfterUpdate(existingConfig, updates.webhookAuth)
  ) {
    issues.push({
      path: ['webhookAuth'],
      message: triggerConfigErrors.webhookAuthRequiredForCreator,
    });
  }

  return issues;
}
