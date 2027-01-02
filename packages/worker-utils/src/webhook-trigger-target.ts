import { cloudAgentSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { z } from 'zod';
import {
  MIN_WEBHOOK_SECRET_LENGTH,
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_PATTERN,
  meetsWebhookSecretStrength,
} from '@kilocode/app-shared/utils';
import {
  getSandboxAllocationProvider,
  sandboxAllocationSchema,
  type SandboxAllocation,
} from './sandbox-allocation';
import {
  storedWebhookBodySchema,
  webhookBodySchema,
  type WebhookBodySchema,
} from './webhook-body-validation';
import {
  MIN_CRON_INTERVAL_MS,
  validateCronExpression as validateCronExpressionWithFactory,
  enforcesMinimumInterval as enforcesMinimumIntervalWithFactory,
  computeNextCronTime as computeNextCronTimeWithFactory,
  isValidTimezone,
  type CronFactory,
  type CronJob,
} from './cron-validation';

export { buildDeterministicMessageId } from '@kilocode/session-ingest-contracts/message-id';

export {
  MIN_WEBHOOK_SECRET_LENGTH,
  TRIGGER_ID_MAX_LENGTH,
  TRIGGER_ID_PATTERN,
  meetsWebhookSecretStrength,
};

export const WEBHOOK_TRIGGER_TARGETS = [
  'cloud_agent',
  'cloud_agent_chat',
  'kiloclaw_chat',
] as const;
export type WebhookTriggerTarget = (typeof WEBHOOK_TRIGGER_TARGETS)[number];
export const webhookTriggerTargetSchema = z.enum(WEBHOOK_TRIGGER_TARGETS);

export function supportsSkipIfRunning(target: string): boolean {
  return target === 'cloud_agent';
}

export const skipIfRunningUnsupported =
  'Skip if running is only available for triggers that start a new Cloud Agent run.';

export const triggerChatIdSchema = cloudAgentSessionIdSchema;
export const triggerChatIdRequired = 'Enter the Cloud Agent chat ID (workspace_…).';
export const triggerChatRequiresCreator =
  'Organization triggers for an existing chat must run as their creator.';

export const existingChatWorkspaceSettings = [
  'githubRepo',
  'profileId',
  'environmentId',
  'sandboxAllocation',
  'kiloclawInstanceId',
] as const;

export function hasExistingChatWorkspaceSettings(
  input: Partial<Record<(typeof existingChatWorkspaceSettings)[number], unknown>>
): boolean {
  return existingChatWorkspaceSettings.some(field => input[field] != null);
}

export const existingChatWorkspaceSettingsError =
  'An existing chat uses its workspace settings. Do not specify a repository, profile, environment, sandbox, or KiloClaw instance.';

export const TRIGGER_ACTIVATION_MODES = ['webhook', 'scheduled'] as const;
export type TriggerActivationMode = (typeof TRIGGER_ACTIVATION_MODES)[number];
export const triggerActivationModeSchema = z.enum(TRIGGER_ACTIVATION_MODES);

export const WEBHOOK_PROCESS_STATUSES = ['captured', 'inprogress', 'success', 'failed'] as const;
export type WebhookProcessStatus = (typeof WEBHOOK_PROCESS_STATUSES)[number];
export const webhookProcessStatusSchema = z.enum(WEBHOOK_PROCESS_STATUSES);
export const ACTIVE_WEBHOOK_PROCESS_STATUSES = [
  'captured',
  'inprogress',
] as const satisfies readonly WebhookProcessStatus[];
export type ActiveWebhookProcessStatus = (typeof ACTIVE_WEBHOOK_PROCESS_STATUSES)[number];
export const TERMINAL_WEBHOOK_PROCESS_STATUSES = [
  'success',
  'failed',
] as const satisfies readonly WebhookProcessStatus[];
export const DEDUPLICATING_WEBHOOK_PROCESS_STATUSES = [
  'captured',
  'inprogress',
  'success',
] as const satisfies readonly WebhookProcessStatus[];
export function isActiveWebhookProcessStatus(
  status: string | null | undefined
): status is ActiveWebhookProcessStatus {
  return ACTIVE_WEBHOOK_PROCESS_STATUSES.some(active => active === status);
}

export const TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH = 10_000;
export const TRIGGER_VARIANT_MAX_LENGTH = 50;
export const TRIGGER_CRON_EXPRESSION_MAX_LENGTH = 100;
export const TRIGGER_CRON_TIMEZONE_MAX_LENGTH = 50;

export const TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH_MESSAGE = `Prompt template must be ${TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH.toLocaleString('en-US')} characters or less`;
export const WEBHOOK_SECRET_LENGTH_MESSAGE = `Webhook auth secret must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`;

export const webhookTriggerVariantSchema = z.string().min(1).max(TRIGGER_VARIANT_MAX_LENGTH);

export const webhookAuthCreateSchema = z.object({
  header: z.string().trim().min(1, 'webhookAuth.header is required'),
  secret: z
    .string()
    .trim()
    .min(1, 'webhookAuth.secret is required')
    .refine(meetsWebhookSecretStrength, WEBHOOK_SECRET_LENGTH_MESSAGE),
});

export const webhookAuthUpdateSchema = z.object({
  header: z.string().trim().min(1, 'webhookAuth.header is required').nullable().optional(),
  secret: z
    .string()
    .trim()
    .min(1, 'webhookAuth.secret is required')
    .refine(meetsWebhookSecretStrength, WEBHOOK_SECRET_LENGTH_MESSAGE)
    .nullable()
    .optional(),
});

/** A trigger may still read a saved Vercel allocation, but it cannot newly choose one. */
export const writableSandboxAllocationSchema = sandboxAllocationSchema.refine(
  allocation => getSandboxAllocationProvider(allocation) !== 'vercel',
  'Vercel compute is retired'
);

export const triggerConfigSchema = z.object({
  triggerId: z.string(),
  namespace: z.string(),
  userId: z.string().nullable(),
  orgId: z.string().nullable(),
  executionUserId: z.string().min(1).nullable().optional(),
  createdAt: z.string(),
  isActive: z.boolean(),
  targetType: webhookTriggerTargetSchema.default('cloud_agent'),
  utsWorkGrantId: z.uuid().nullable().optional(),
  cloudAgentSessionId: triggerChatIdSchema.nullish(),
  kiloclawInstanceId: z.string().nullable().optional(),
  githubRepo: z.string().nullable().optional(),
  mode: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  variant: z.string().optional(),
  sandboxAllocation: sandboxAllocationSchema.optional(),
  environmentId: z.string().uuid().nullable().optional(),
  promptTemplate: z.string(),
  profileId: z.string().nullable().optional(),
  bodySchema: webhookBodySchema.nullable().optional(),
  autoCommit: z.boolean().optional(),
  condenseOnComplete: z.boolean().optional(),
  skipIfRunning: z.boolean().optional(),
  webhookAuthHeader: z.string().optional(),
  webhookAuthSecretHash: z.string().optional(),
  activationMode: triggerActivationModeSchema.default('webhook'),
  cronExpression: z.string().nullable().optional(),
  cronTimezone: z.string().nullable().optional().default('UTC'),
  lastScheduledAt: z.string().nullable().optional(),
  nextScheduledAt: z.string().nullable().optional(),
});
export type TriggerConfig = z.infer<typeof triggerConfigSchema>;

/**
 * Response schema shared by the worker and web clients. `.passthrough()` keeps
 * fields emitted by newer or older workers across rolling deploys, while the
 * nullable target fields match what the worker responds with.
 */
export const triggerConfigResponseSchema: z.ZodType<TriggerConfigResponse> = z
  .object({
    triggerId: z.string(),
    namespace: z.string(),
    userId: z.string().nullable(),
    orgId: z.string().nullable(),
    executionUserId: z.string().min(1).nullable().optional(),
    createdAt: z.string(),
    isActive: z.boolean(),
    targetType: webhookTriggerTargetSchema,
    cloudAgentSessionId: triggerChatIdSchema.nullish(),
    kiloclawInstanceId: z.string().nullable().optional(),
    githubRepo: z.string().nullable(),
    mode: z.string().nullable(),
    model: z.string().nullable(),
    variant: z.string().nullable().optional(),
    sandboxAllocation: sandboxAllocationSchema.optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z.string(),
    profileId: z.string().nullable().optional(),
    bodySchema: storedWebhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().optional(),
    condenseOnComplete: z.boolean().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuthHeader: z.string().optional(),
    webhookAuthConfigured: z.boolean(),
    activationMode: triggerActivationModeSchema,
    cronExpression: z.string().nullable().optional(),
    cronTimezone: z.string().nullable().optional(),
    lastScheduledAt: z.string().nullable().optional(),
    nextScheduledAt: z.string().nullable().optional(),
  })
  .passthrough();

/**
 * Explicit response type kept in lockstep with {@link triggerConfigResponseSchema}.
 * Declaring the shape avoids compiler-specific inference degradation of loose
 * object schemas in large consumer programs.
 */
export type TriggerConfigResponse = {
  triggerId: string;
  namespace: string;
  userId: string | null;
  orgId: string | null;
  executionUserId?: string | null | undefined;
  createdAt: string;
  isActive: boolean;
  targetType: WebhookTriggerTarget;
  cloudAgentSessionId?: string | null | undefined;
  kiloclawInstanceId?: string | null | undefined;
  githubRepo: string | null;
  mode: string | null;
  model: string | null;
  variant?: string | null | undefined;
  sandboxAllocation?: SandboxAllocation | undefined;
  environmentId?: string | null | undefined;
  promptTemplate: string;
  profileId?: string | null | undefined;
  bodySchema?: WebhookBodySchema | null | undefined;
  autoCommit?: boolean | undefined;
  condenseOnComplete?: boolean | undefined;
  skipIfRunning?: boolean | undefined;
  webhookAuthHeader?: string | undefined;
  webhookAuthConfigured: boolean;
  activationMode: TriggerActivationMode;
  cronExpression?: string | null | undefined;
  cronTimezone?: string | null | undefined;
  lastScheduledAt?: string | null | undefined;
  nextScheduledAt?: string | null | undefined;
};

/** Canonical Postgres row backing a webhook trigger after the expand migration. */
export type CanonicalWebhookTriggerRow = {
  trigger_id: string;
  user_id: string | null;
  organization_id: string | null;
  target_type: string;
  cloud_agent_session_id: string | null;
  kiloclaw_instance_id: string | null;
  activation_mode: string;
  cron_expression: string | null;
  cron_timezone: string | null;
  github_repo: string | null;
  is_active: boolean;
  profile_id: string | null;
  execution_user_id: string | null;
  uts_work_grant_id: string | null;
  mode: string | null;
  model: string | null;
  variant: string | null;
  sandbox_allocation: string | null;
  environment_id: string | null;
  prompt_template: string | null;
  body_schema: unknown;
  auto_commit: boolean | null;
  condense_on_complete: boolean | null;
  skip_if_running: boolean | null;
  webhook_auth_header: string | null;
  webhook_auth_secret_hash: string | null;
  created_at: string | Date;
};

/** Runtime-only fields owned by TriggerDO SQLite and merged onto canonical config reads. */
export type CanonicalTriggerRuntimeFields = {
  lastScheduledAt?: string | null | undefined;
  nextScheduledAt?: string | null | undefined;
  utsWorkGrantId?: string | null | undefined;
};

/**
 * Build the full internal trigger config from a canonical Postgres row. Returns
 * null for legacy pre-expand rows (`prompt_template IS NULL`) so callers keep
 * falling back to TriggerDO SQLite.
 */
export function buildTriggerConfigFromRow(
  row: CanonicalWebhookTriggerRow,
  runtime?: CanonicalTriggerRuntimeFields
): TriggerConfig | null {
  if (row.prompt_template === null || row.prompt_template === undefined) {
    return null;
  }

  const targetType = webhookTriggerTargetSchema.parse(row.target_type);
  const createdAt = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at;

  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id ?? ''}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt,
    isActive: row.is_active,
    utsWorkGrantId: row.uts_work_grant_id ?? runtime?.utsWorkGrantId ?? null,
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
      row.sandbox_allocation === null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation),
    environmentId: row.environment_id ?? null,
    promptTemplate: row.prompt_template,
    profileId: row.profile_id ?? null,
    bodySchema:
      row.body_schema === null || row.body_schema === undefined
        ? null
        : storedWebhookBodySchema.parse(row.body_schema),
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: (row.skip_if_running ?? false) && supportsSkipIfRunning(targetType),
    webhookAuthHeader: row.webhook_auth_header ?? undefined,
    webhookAuthSecretHash: row.webhook_auth_secret_hash ?? undefined,
    activationMode: triggerActivationModeSchema.catch('webhook').parse(row.activation_mode),
    cronExpression: row.cron_expression ?? null,
    cronTimezone: row.cron_timezone ?? 'UTC',
    lastScheduledAt: runtime?.lastScheduledAt ?? null,
    nextScheduledAt: runtime?.nextScheduledAt ?? null,
  };
}

/** Remove secrets and derive the auth summary for HTTP/tRPC responses. */
export function sanitizeTriggerConfigForResponse(
  config: TriggerConfig | null
): TriggerConfigResponse | null {
  if (!config) {
    return null;
  }

  const { webhookAuthSecretHash, utsWorkGrantId: _utsWorkGrantId, ...rest } = config;
  const webhookAuthConfigured = Boolean(config.webhookAuthHeader && webhookAuthSecretHash);

  return {
    ...rest,
    githubRepo: config.githubRepo ?? null,
    mode: config.mode ?? null,
    model: config.model ?? null,
    cronTimezone: config.cronTimezone ?? 'UTC',
    webhookAuthHeader: webhookAuthConfigured ? config.webhookAuthHeader : undefined,
    webhookAuthConfigured,
  };
}

/** Request payload accepted by the worker create-trigger endpoint. */
export type TriggerConfigCreateInput = {
  executionUserId?: string;
  targetType?: WebhookTriggerTarget;
  cloudAgentSessionId?: string;
  kiloclawInstanceId?: string;
  githubRepo?: string;
  mode?: string;
  model?: string;
  variant?: string;
  sandboxAllocation?: SandboxAllocation;
  environmentId?: string | null;
  promptTemplate: string;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  /** Internal: registry row and creation time used to order writes for a reused trigger id. */
  registryRowId?: string;
  registryCreatedAtMs?: number;
  autoCommit?: boolean;
  condenseOnComplete?: boolean;
  skipIfRunning?: boolean;
  webhookAuth?: {
    header: string;
    secret: string;
  };
  activationMode?: TriggerActivationMode;
  cronExpression?: string;
  cronTimezone?: string;
};

/** Request payload accepted by the worker update-trigger endpoint. */
export type TriggerConfigUpdateInput = {
  /**
   * Internal-only: clear creator execution when it still names this user.
   * Trigger owners cannot change the execution identity through normal edits.
   */
  clearExecutionUserId?: string;
  /**
   * Internal-only: clear the profile when it still names this profile.
   * Trigger owners clear profiles through `profileId` instead.
   */
  clearProfileId?: string;
  mode?: string;
  model?: string;
  variant?: string | null;
  sandboxAllocation?: SandboxAllocation | null;
  environmentId?: string | null;
  promptTemplate?: string;
  isActive?: boolean;
  profileId?: string | null;
  bodySchema?: WebhookBodySchema | null;
  autoCommit?: boolean | null;
  condenseOnComplete?: boolean | null;
  skipIfRunning?: boolean;
  webhookAuth?: {
    header?: string | null;
    secret?: string | null;
  };
  cronExpression?: string;
  cronTimezone?: string;
};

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
  activationMode: TriggerActivationMode;
  bodySchema?: unknown;
  sandboxAllocation?: unknown;
  environmentId?: string | null | undefined;
  skipIfRunning?: boolean | undefined;
  existingChatWorkspaceSettings?: boolean | undefined;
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
  activationMode: TriggerActivationMode;
  executionUserId?: string | null | undefined;
  hasWebhookAuth: boolean;
  isOrganization?: boolean | undefined;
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
  activationMode: TriggerActivationMode;
  cronExpression?: string | null | undefined;
  cronTimezone?: string | null | undefined;
  hasWebhookAuth: boolean;
};

export function validateTriggerCreateCron(
  input: TriggerCreateCronInput,
  createCron: CronFactory
): TriggerConfigIssue[] {
  const issues: TriggerConfigIssue[] = [];
  if (input.activationMode !== 'scheduled') {
    return issues;
  }
  const cronValidation = input.cronExpression
    ? validateCronExpressionWithFactory(input.cronExpression, createCron)
    : null;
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
    !enforcesMinimumIntervalWithFactory(
      input.cronExpression,
      input.cronTimezone ?? 'UTC',
      createCron
    )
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

export function createTriggerConfigInputSchema(createCron: CronFactory) {
  return z
    .object({
      targetType: webhookTriggerTargetSchema.default('cloud_agent'),
      cloudAgentSessionId: triggerChatIdSchema.optional(),
      executionUserId: z.string().min(1).optional(),
      kiloclawInstanceId: z.string().uuid().optional(),
      githubRepo: z.string().trim().min(1, 'githubRepo is required').optional(),
      mode: z.string().trim().min(1, 'mode is required').optional(),
      model: z.string().trim().min(1, 'model is required').optional(),
      variant: webhookTriggerVariantSchema.optional(),
      sandboxAllocation: writableSandboxAllocationSchema.optional(),
      environmentId: z.string().uuid().nullable().optional(),
      promptTemplate: z
        .string()
        .trim()
        .min(1, 'promptTemplate is required')
        .max(TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH, TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH_MESSAGE),
      profileId: z.string().uuid().nullable().optional(),
      bodySchema: webhookBodySchema.nullable().optional(),
      registryRowId: z.string().min(1).optional(),
      registryCreatedAtMs: z.number().int().nonnegative().optional(),
      autoCommit: z.boolean().optional(),
      condenseOnComplete: z.boolean().optional(),
      skipIfRunning: z.boolean().optional(),
      webhookAuth: webhookAuthCreateSchema.optional(),
      activationMode: triggerActivationModeSchema.default('webhook'),
      cronExpression: z.string().max(TRIGGER_CRON_EXPRESSION_MAX_LENGTH).optional(),
      cronTimezone: z.string().max(TRIGGER_CRON_TIMEZONE_MAX_LENGTH).optional().default('UTC'),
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
        ...validateTriggerCreateCron(
          {
            activationMode: data.activationMode,
            cronExpression: data.cronExpression,
            cronTimezone: data.cronTimezone,
            hasWebhookAuth: data.webhookAuth !== undefined,
          },
          createCron
        ),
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
      if ((data.registryRowId === undefined) !== (data.registryCreatedAtMs === undefined)) {
        issues.push({
          path: ['registryRowId'],
          message: 'registryRowId and registryCreatedAtMs must be provided together',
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
}

// Schema for partial updates (PUT endpoint)
// null = explicitly clear the field, undefined = leave unchanged
export function createTriggerConfigUpdateInputSchema(createCron: CronFactory) {
  return z
    .object({
      executionUserId: z.never().optional(),
      clearExecutionUserId: z.string().min(1).optional(),
      clearProfileId: z.string().uuid().optional(),
      cloudAgentSessionId: z
        .never({
          error: 'The target chat cannot be changed. Create a new trigger to use a different chat.',
        })
        .optional(),
      mode: z.string().trim().min(1).optional(),
      model: z.string().trim().min(1).optional(),
      variant: webhookTriggerVariantSchema.nullable().optional(),
      sandboxAllocation: writableSandboxAllocationSchema.nullable().optional(),
      environmentId: z.string().uuid().nullable().optional(),
      promptTemplate: z
        .string()
        .trim()
        .min(1)
        .max(TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH, TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH_MESSAGE)
        .optional(),
      isActive: z.boolean().optional(),
      profileId: z.string().uuid().nullable().optional(),
      bodySchema: webhookBodySchema.nullable().optional(),
      autoCommit: z.boolean().nullable().optional(),
      condenseOnComplete: z.boolean().nullable().optional(),
      skipIfRunning: z.boolean().optional(),
      webhookAuth: webhookAuthUpdateSchema.optional(),
      // activationMode is immutable — not included here
      cronExpression: z.string().max(TRIGGER_CRON_EXPRESSION_MAX_LENGTH).optional(),
      cronTimezone: z.string().max(TRIGGER_CRON_TIMEZONE_MAX_LENGTH).optional(),
    })
    .superRefine((data, ctx) => {
      if (data.cronExpression !== undefined) {
        const validation = validateCronExpressionWithFactory(data.cronExpression, createCron);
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
}

export type TriggerUpdateCrossFieldInput = {
  clearExecutionUserId?: string | undefined;
  sandboxAllocation?: SandboxAllocation | null | undefined;
  environmentId?: string | null | undefined;
  bodySchema?: WebhookBodySchema | null | undefined;
  skipIfRunning?: boolean | undefined;
  profileId?: string | null | undefined;
  webhookAuth?:
    | { header?: string | null | undefined; secret?: string | null | undefined }
    | undefined;
  cronExpression?: string | undefined;
  cronTimezone?: string | undefined;
};

export type TriggerUpdateExistingConfig = {
  targetType: WebhookTriggerTarget;
  activationMode: TriggerActivationMode;
  executionUserId?: string | null | undefined;
  sandboxAllocation?: SandboxAllocation | undefined;
  environmentId?: string | null | undefined;
  bodySchema?: WebhookBodySchema | null | undefined;
  cronExpression?: string | null | undefined;
  cronTimezone?: string | null | undefined;
  webhookAuthHeader?: string | undefined;
  webhookAuthSecretHash?: string | undefined;
  webhookAuthConfigured?: boolean | undefined;
};

function hasWebhookAuthAfterUpdate(
  existingConfig: Pick<
    TriggerUpdateExistingConfig,
    'webhookAuthHeader' | 'webhookAuthSecretHash' | 'webhookAuthConfigured'
  >,
  update?: {
    header?: string | null | undefined;
    secret?: string | null | undefined;
  }
): boolean {
  if (update && (update.header === null || update.secret === null)) {
    return false;
  }
  const header = update?.header !== undefined ? update.header : existingConfig.webhookAuthHeader;
  const secret =
    update?.secret !== undefined ? update.secret : existingConfig.webhookAuthSecretHash;
  if (header && secret) {
    return true;
  }
  if (update?.header && update?.secret) {
    return true;
  }
  // Sanitized responses expose only `webhookAuthConfigured`: a partial update
  // keeps the stored counterpart, so it remains configured unless cleared.
  return existingConfig.webhookAuthConfigured === true;
}

export function validateTriggerUpdateCrossFields(
  updates: TriggerUpdateCrossFieldInput,
  existingConfig: TriggerUpdateExistingConfig,
  createCron: CronFactory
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
    const validation = validateCronExpressionWithFactory(updates.cronExpression, createCron);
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
    if (
      !enforcesMinimumIntervalWithFactory(updates.cronExpression, effectiveTimezone, createCron)
    ) {
      issues.push({
        path: ['cronExpression'],
        message: 'Schedule interval must be at least 1 minute',
      });
    }
  }

  if (
    existingConfig.executionUserId &&
    existingConfig.executionUserId !== updates.clearExecutionUserId &&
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

export {
  MIN_CRON_INTERVAL_MS,
  validateCronExpressionWithFactory as validateCronExpression,
  enforcesMinimumIntervalWithFactory as enforcesMinimumInterval,
  computeNextCronTimeWithFactory as computeNextCronTime,
  isValidTimezone,
  type CronFactory,
  type CronJob,
};
