import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { webhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  existingChatWorkspaceSettingsError,
  hashWebhookSecret,
  hasExistingChatWorkspaceSettings,
  normalizeAuthHeader,
  skipIfRunningUnsupported,
  supportsSkipIfRunning,
  triggerChatIdRequired,
  triggerChatIdSchema,
  triggerChatRequiresCreator,
  webhookTriggerTargetSchema,
} from '@kilocode/worker-utils/webhook-trigger-target';
import { checkWorkspaceChatTarget } from '@kilocode/worker-utils/cloud-agent-session-access';
import {
  createTRPCRouter,
  baseProcedure,
  type TRPCContext,
} from '@kilocode/web-shared/lib/trpc/init';
import { createCloudAgentNextClient } from '@/lib/cloud-agent-next/cloud-agent-client';
import { generateCloudAgentWorkflowToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { prepareCloudAgentWorkflowUser } from '@/lib/auth/cloud-agent-workflow-user';
import {
  canManageOrganization,
  ORGANIZATION_SESSION_ACCESS_ROLES,
} from '@kilocode/app-shared/organizations';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  getEnvironment,
  normalizeRepoFullName,
  type EnvironmentOwner,
  type EnvironmentResponse,
} from '@kilocode/cloud-agent-profile';
import { TRPCError } from '@trpc/server';
import { and, desc, eq, isNotNull, isNull } from 'drizzle-orm';
import pLimit from 'p-limit';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isUniqueViolation } from '@/lib/db-errors';
import {
  cloud_agent_webhook_triggers,
  cli_sessions_v2,
  cloud_agent_worktrees,
  organization_memberships,
  agent_environment_profiles,
  kiloclaw_instances,
  organizations,
  type User,
} from '@kilocode/db/schema';
import {
  getSandboxAllocation,
  isSandboxAllocationAvailable,
  sandboxSelectionCapabilitiesSchema,
  sandboxAllocationSchema,
  type SandboxAllocation,
  type SandboxSelectionCapabilities,
} from '@kilocode/worker-utils/sandbox-allocation';
import { createScopedOrganizationQuery } from '@/lib/cloud-agent-next/scoped-browser-read';
import { resolveCloudAgentSessionIds } from '@/lib/webhook-session-resolution';
import { agentVariantSchema } from '@/routers/cloud-agent-next-schemas';
import { getWebhookRequestLogs } from '@/lib/webhook-request-logs';
import {
  triggerIdSchema,
  triggerIdCreateSchema,
  webhookTriggerModeSchema,
  WEBHOOK_SECRET_LENGTH_MESSAGE,
  type WebhookTriggerEditRestriction,
} from '@/lib/webhook-trigger-validation';
import { meetsWebhookSecretStrength } from '@kilocode/app-shared/utils';
import {
  validateCronExpression,
  enforcesMinimumInterval,
  isValidTimezone,
} from '@/lib/cron-validation';
import {
  createWorkerTrigger,
  getWorkerTrigger,
  getOrgWorkerTriggerExecutionUserIds,
  updateWorkerTrigger,
  deleteWorkerTrigger,
  invokeWorkerScheduledTrigger,
  listWorkerRequests,
  getWorkerRequestDetails,
  buildInboundUrl,
  isWebhookAgentConfigured,
  webhookTriggersUnavailable,
  type EnrichedCapturedRequest,
  type TriggerConfigResponse,
} from '@/lib/webhook-agent/webhook-agent-client';
import {
  summarizeRequest,
  type WebhookRequestSummary,
} from '@/lib/webhook-agent/request-projection';

const TRIGGER_WRITE_ROLES: readonly OrganizationRole[] = ORGANIZATION_SESSION_ACCESS_ROLES;

// `list` falls back to one worker read per row for workers without the batch
// execution-identity endpoint. The cap keeps that fallback from turning one
// query into an unbounded burst.
const TRIGGER_EDITABILITY_CONCURRENCY = 4;

export const WebhookTriggerCreateInput = z
  .object({
    triggerId: triggerIdCreateSchema,
    organizationId: z.string().uuid().optional(),
    runAsCreator: z.boolean().optional(),
    targetType: webhookTriggerTargetSchema.default('cloud_agent'),
    cloudAgentSessionId: triggerChatIdSchema.optional(),
    // KiloClaw Chat target fields
    kiloclawInstanceId: z.string().uuid().optional(),
    // Cloud Agent target fields (optional — required only when targetType = 'cloud_agent')
    githubRepo: z.string().min(1, 'GitHub repo is required').optional(),
    mode: webhookTriggerModeSchema.optional(),
    model: z.string().min(1, 'Model is required').optional(),
    variant: agentVariantSchema.optional(),
    sandboxAllocation: sandboxAllocationSchema.optional(),
    environmentId: z.string().uuid().nullable().optional(),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    // Shared fields
    promptTemplate: z
      .string()
      .min(1, 'Prompt template is required')
      .max(10000, 'Prompt template must be 10,000 characters or less'),
    autoCommit: z.boolean().optional(),
    condenseOnComplete: z.boolean().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuth: z
      .object({
        header: z.string().trim().min(1, 'Webhook auth header is required'),
        secret: z.string().trim().min(1, 'Webhook auth secret is required'),
      })
      .optional(),
    // Activation mode: 'webhook' (default) or 'scheduled' (cron-based). Immutable after creation.
    activationMode: z.enum(['webhook', 'scheduled']).default('webhook'),
    cronExpression: z.string().max(100).optional(),
    cronTimezone: z.string().max(50).optional().default('UTC'),
  })
  .superRefine((data, ctx) => {
    if (
      data.bodySchema != null &&
      (data.targetType === 'kiloclaw_chat' || data.activationMode !== 'webhook')
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'Body validation is only available for Cloud Agent webhooks',
        path: ['bodySchema'],
      });
    }
    if (data.runAsCreator) {
      if (!data.organizationId || data.targetType === 'kiloclaw_chat') {
        ctx.addIssue({
          code: 'custom',
          message: 'Run as creator is only available for organization Cloud Agent triggers',
          path: ['runAsCreator'],
        });
      }
      if (data.activationMode === 'webhook' && !data.webhookAuth) {
        ctx.addIssue({
          code: 'custom',
          message: 'Webhook authentication is required when running as the creator',
          path: ['webhookAuth'],
        });
      }
    }
    if (data.webhookAuth && !meetsWebhookSecretStrength(data.webhookAuth.secret)) {
      ctx.addIssue({
        code: 'custom',
        message: WEBHOOK_SECRET_LENGTH_MESSAGE,
        path: ['webhookAuth', 'secret'],
      });
    }
    if (data.activationMode === 'scheduled') {
      if (!data.cronExpression) {
        ctx.addIssue({
          code: 'custom',
          message: 'Cron expression is required for scheduled triggers',
          path: ['cronExpression'],
        });
      } else {
        const validation = validateCronExpression(data.cronExpression);
        if (!validation.valid) {
          ctx.addIssue({
            code: 'custom',
            message: validation.error ?? 'Invalid cron expression',
            path: ['cronExpression'],
          });
        } else if (!enforcesMinimumInterval(data.cronExpression, data.cronTimezone ?? 'UTC')) {
          ctx.addIssue({
            code: 'custom',
            message: 'Schedule interval must be at least 1 minute',
            path: ['cronExpression'],
          });
        }
      }
      if (data.cronTimezone && !isValidTimezone(data.cronTimezone)) {
        ctx.addIssue({
          code: 'custom',
          message: 'Invalid timezone',
          path: ['cronTimezone'],
        });
      }
      if (data.webhookAuth) {
        ctx.addIssue({
          code: 'custom',
          message: 'Webhook auth is not applicable for scheduled triggers',
          path: ['webhookAuth'],
        });
      }
    }
    if (data.targetType === 'cloud_agent' && !data.githubRepo) {
      ctx.addIssue({ code: 'custom', message: 'GitHub repo is required', path: ['githubRepo'] });
    }
    if (data.targetType !== 'kiloclaw_chat') {
      if (!data.mode) ctx.addIssue({ code: 'custom', message: 'Mode is required', path: ['mode'] });
      if (!data.model)
        ctx.addIssue({ code: 'custom', message: 'Model is required', path: ['model'] });
    }
    if (data.targetType === 'cloud_agent_chat') {
      if (!data.cloudAgentSessionId) {
        ctx.addIssue({
          code: 'custom',
          message: triggerChatIdRequired,
          path: ['cloudAgentSessionId'],
        });
      }
      if (data.organizationId && !data.runAsCreator) {
        ctx.addIssue({
          code: 'custom',
          message: triggerChatRequiresCreator,
          path: ['runAsCreator'],
        });
      }
      if (hasExistingChatWorkspaceSettings(data)) {
        ctx.addIssue({ code: 'custom', message: existingChatWorkspaceSettingsError });
      }
    } else if (data.cloudAgentSessionId !== undefined) {
      ctx.addIssue({
        code: 'custom',
        message: 'A chat ID is only used for an existing chat target.',
        path: ['cloudAgentSessionId'],
      });
    }
    if (data.targetType === 'kiloclaw_chat') {
      if (!data.kiloclawInstanceId)
        ctx.addIssue({
          code: 'custom',
          message: 'KiloClaw instance is required',
          path: ['kiloclawInstanceId'],
        });
      if (data.sandboxAllocation !== undefined) {
        ctx.addIssue({
          code: 'custom',
          message: 'Sandbox allocation is not applicable for KiloClaw Chat triggers',
          path: ['sandboxAllocation'],
        });
      }
      if (data.environmentId != null) {
        ctx.addIssue({
          code: 'custom',
          message: 'Environment selection is not applicable for KiloClaw Chat triggers',
          path: ['environmentId'],
        });
      }
    }
  });

export const WebhookTriggerUpdateInput = z
  .object({
    triggerId: triggerIdSchema,
    organizationId: z.string().uuid().optional(),
    cloudAgentSessionId: z
      .never({
        error: 'The target chat cannot be changed. Create a new trigger to use a different chat.',
      })
      .optional(),
    mode: webhookTriggerModeSchema.optional(),
    model: z.string().min(1).optional(),
    variant: agentVariantSchema.nullable().optional(),
    sandboxAllocation: sandboxAllocationSchema.nullable().optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z.string().min(1).max(10000).optional(),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().nullable().optional(),
    condenseOnComplete: z.boolean().nullable().optional(),
    skipIfRunning: z.boolean().optional(),
    isActive: z.boolean().optional(),
    webhookAuth: z
      .object({
        header: z.string().trim().min(1).nullable().optional(),
        secret: z.string().trim().min(1).nullable().optional(),
      })
      .optional(),
    // activationMode is immutable — not included in update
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
      } else if (!enforcesMinimumInterval(data.cronExpression, data.cronTimezone ?? 'UTC')) {
        ctx.addIssue({
          code: 'custom',
          message: 'Schedule interval must be at least 1 minute',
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

export const WebhookTriggerInvokeInput = z
  .object({
    triggerId: triggerIdSchema,
    organizationId: z.string().uuid().optional(),
  })
  .strict();

/**
 * Helper to verify trigger ownership via PostgreSQL.
 * Returns the trigger record if found and owned by the user/org.
 * Throws NOT_FOUND if trigger doesn't exist or isn't owned.
 */
async function assertTriggerOwnership(
  userId: string,
  triggerId: string,
  organizationId?: string
): Promise<typeof cloud_agent_webhook_triggers.$inferSelect> {
  const whereClause = organizationId
    ? and(
        eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
        eq(cloud_agent_webhook_triggers.organization_id, organizationId)
      )
    : and(
        eq(cloud_agent_webhook_triggers.trigger_id, triggerId),
        eq(cloud_agent_webhook_triggers.user_id, userId),
        isNull(cloud_agent_webhook_triggers.organization_id)
      );

  const [trigger] = await db.select().from(cloud_agent_webhook_triggers).where(whereClause);

  if (!trigger) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Trigger not found',
    });
  }

  return trigger;
}

/**
 * Helper to clean up orphan DB record when worker returns 404.
 */
async function cleanupOrphanDbRecord(dbTriggerId: string, triggerId: string): Promise<void> {
  console.warn('Cleaning up orphan trigger from PostgreSQL', { triggerId });
  await db
    .delete(cloud_agent_webhook_triggers)
    .where(eq(cloud_agent_webhook_triggers.id, dbTriggerId));
}

type DbTriggerRow = typeof cloud_agent_webhook_triggers.$inferSelect;

/**
 * Build the worker-compatible trigger config from a canonical PostgreSQL row.
 * Legacy rows (prompt_template IS NULL) return null and keep reading from TriggerDO.
 */
export function webhookTriggerConfigFromRow(row: DbTriggerRow): TriggerConfigResponse | null {
  if (row.prompt_template == null) return null;
  const webhookAuthConfigured =
    row.webhook_auth_header != null && row.webhook_auth_secret_hash != null;
  return {
    triggerId: row.trigger_id,
    namespace: row.organization_id ? `org/${row.organization_id}` : `user/${row.user_id}`,
    userId: row.user_id,
    orgId: row.organization_id,
    executionUserId: row.execution_user_id,
    createdAt: row.created_at,
    isActive: row.is_active,
    targetType: webhookTriggerTargetSchema.parse(row.target_type),
    cloudAgentSessionId: row.cloud_agent_session_id,
    kiloclawInstanceId: row.kiloclaw_instance_id,
    githubRepo: row.github_repo,
    mode: row.mode,
    model: row.model,
    variant: row.variant ?? undefined,
    sandboxAllocation:
      row.sandbox_allocation == null
        ? undefined
        : sandboxAllocationSchema.parse(row.sandbox_allocation),
    environmentId: row.environment_id,
    promptTemplate: row.prompt_template,
    profileId: row.profile_id,
    bodySchema: row.body_schema ?? null,
    autoCommit: row.auto_commit ?? undefined,
    condenseOnComplete: row.condense_on_complete ?? undefined,
    skipIfRunning: row.skip_if_running ?? undefined,
    webhookAuthHeader: webhookAuthConfigured ? (row.webhook_auth_header ?? undefined) : undefined,
    webhookAuthConfigured,
    activationMode: row.activation_mode === 'scheduled' ? 'scheduled' : 'webhook',
    cronExpression: row.cron_expression,
    cronTimezone: row.cron_timezone ?? 'UTC',
  };
}

/**
 * The PostgreSQL row is canonical for configuration. These fields are projected
 * from an authoritative trigger config response (worker response or canonical row).
 */
function triggerRegistryProjection(
  config: TriggerConfigResponse,
  webhookAuthSecretHash: string | null
) {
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
    prompt_template: config.promptTemplate,
    body_schema: config.bodySchema ?? null,
    auto_commit: config.autoCommit ?? null,
    condense_on_complete: config.condenseOnComplete ?? null,
    skip_if_running: config.skipIfRunning ?? null,
    webhook_auth_header: config.webhookAuthConfigured ? (config.webhookAuthHeader ?? null) : null,
    webhook_auth_secret_hash: config.webhookAuthConfigured ? webhookAuthSecretHash : null,
  };
}

async function projectTriggerRegistry(
  dbTriggerId: string,
  config: TriggerConfigResponse,
  webhookAuthSecretHash: string | null
): Promise<void> {
  await db
    .update(cloud_agent_webhook_triggers)
    .set({
      ...triggerRegistryProjection(config, webhookAuthSecretHash),
      updated_at: new Date().toISOString(),
    })
    .where(eq(cloud_agent_webhook_triggers.id, dbTriggerId));
}

async function readLiveTriggerConfig(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  dbTrigger: DbTriggerRow
): Promise<TriggerConfigResponse> {
  const canonical = webhookTriggerConfigFromRow(dbTrigger);
  if (canonical) return canonical;
  const result = await getWorkerTrigger(userId, organizationId, triggerId);
  if (result.found === 'error') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Unable to verify trigger configuration',
    });
  }
  if (!result.found) {
    await cleanupOrphanDbRecord(dbTrigger.id, triggerId);
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
  }
  return result.config;
}

/** Compute the canonical secret hash for an update from input plus the existing row. */
async function resolveUpdatedWebhookSecretHash(
  dbTrigger: DbTriggerRow,
  input: { webhookAuth?: { header?: string | null; secret?: string | null } },
  config: TriggerConfigResponse
): Promise<string | null> {
  if (!config.webhookAuthConfigured) return null;
  if (input.webhookAuth?.secret === null || input.webhookAuth?.header === null) return null;
  if (typeof input.webhookAuth?.secret === 'string') {
    return await hashWebhookSecret(input.webhookAuth.secret.trim());
  }
  return dbTrigger.webhook_auth_secret_hash ?? null;
}

async function readProjectedTriggerConfig(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  dbTriggerId: string,
  config: TriggerConfigResponse | undefined
): Promise<TriggerConfigResponse> {
  if (config) return config;
  const result = await getWorkerTrigger(userId, organizationId, triggerId);
  if (result.found === 'error') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Failed to read trigger configuration',
    });
  }
  if (!result.found) {
    await cleanupOrphanDbRecord(dbTriggerId, triggerId);
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
  }
  return result.config;
}

function assertExecutionUserMatches(
  executionUserId: string | null | undefined,
  userId: string,
  message: string
): void {
  if (executionUserId && executionUserId !== userId) {
    throw new TRPCError({ code: 'FORBIDDEN', message });
  }
}

function assertCanRunAsExecutionUser(
  executionUserId: string | null | undefined,
  userId: string
): void {
  assertExecutionUserMatches(
    executionUserId,
    userId,
    'Only the creator can run a trigger that runs as its creator'
  );
}

function assertCanViewExecutionUserLogs(
  executionUserId: string | null | undefined,
  userId: string
): void {
  assertExecutionUserMatches(
    executionUserId,
    userId,
    'Only the creator can view logs for a trigger that runs as its creator'
  );
}

function assertCanEditExecutionUserTrigger(
  executionUserId: string | null | undefined,
  userId: string,
  actorRole: OrganizationRole | undefined,
  isDeactivationOnly: boolean
): void {
  if (!executionUserId || executionUserId === userId) {
    return;
  }
  // Owners and admins keep operational control to deactivate another member's
  // creator-run trigger, but changing anything that affects what runs as the
  // creator is reserved for the creator.
  if (isDeactivationOnly && actorRole && canManageOrganization(actorRole)) {
    return;
  }
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Only the creator can edit a trigger that runs as its creator',
  });
}

/**
 * Whether an organization viewer may write a trigger, and why not when they may
 * not — the same rule `assertCanEditExecutionUserTrigger` enforces on update and
 * `ensureOrganizationAccess` enforces on the router. A caller that renders a
 * write control needs the answer before the person taps it.
 */
function triggerEditability(
  actorRole: OrganizationRole | undefined,
  executionUserId: string | null,
  userId: string
): { canEdit: boolean; canEditReason: WebhookTriggerEditRestriction | null } {
  const canEdit =
    actorRole !== undefined &&
    TRIGGER_WRITE_ROLES.includes(actorRole) &&
    (!executionUserId || executionUserId === userId);
  // A creator-run trigger names its creator only when that is someone else.
  const creatorRunLock = executionUserId !== null && executionUserId !== userId;
  return { canEdit, canEditReason: canEdit ? null : creatorRunLock ? 'creator_run' : 'role' };
}

/**
 * The viewer's role for a trigger surface: the write role they hold when they
 * hold one, otherwise their highest-priority role for read access. `list` must
 * resolve this exactly as `get` does, or a row's write control disagrees with
 * the screen it opens — a child-org member who also inherits a parent-org
 * billing manager role resolves to `billing_manager` unfiltered, which no
 * trigger write accepts.
 */
async function resolveTriggerViewerRole(
  ctx: TRPCContext,
  organizationId: string
): Promise<OrganizationRole> {
  try {
    return await ensureOrganizationAccess(ctx, organizationId, TRIGGER_WRITE_ROLES);
  } catch (error) {
    if (!(error instanceof TRPCError) || error.code !== 'UNAUTHORIZED') {
      throw error;
    }
    return ensureOrganizationAccess(ctx, organizationId);
  }
}

/**
 * Resolve execution identities for organization trigger rows in one batched
 * worker call, degrading worker failures to role-based editability. When an
 * older worker lacks the batch endpoint, fall back to per-trigger reads with
 * bounded concurrency during the rolling deploy.
 */
async function readOrganizationExecutionUserIds(
  organizationId: string,
  triggerIds: readonly string[]
): Promise<Map<string, string | null>> {
  if (triggerIds.length === 0) {
    return new Map();
  }

  let batch: Awaited<ReturnType<typeof getOrgWorkerTriggerExecutionUserIds>>;
  try {
    batch = await getOrgWorkerTriggerExecutionUserIds(organizationId, triggerIds);
  } catch (error) {
    console.error('Worker batch request failed while reading list editability', {
      organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Map();
  }

  if (batch.supported) {
    return batch.executionUserIds;
  }

  const limit = pLimit(TRIGGER_EDITABILITY_CONCURRENCY);
  const entries = await Promise.all(
    triggerIds.map(triggerId =>
      limit(async () => {
        try {
          const workerResult = await getWorkerTrigger(undefined, organizationId, triggerId);
          return [
            triggerId,
            workerResult.found === true ? (workerResult.config.executionUserId ?? null) : null,
          ] as const;
        } catch (error) {
          console.error('Worker request failed while reading list editability', {
            triggerId,
            error: error instanceof Error ? error.message : String(error),
          });
          return [triggerId, null] as const;
        }
      })
    )
  );
  return new Map(entries);
}

async function getOrganizationTriggerExecutionUserId(
  organizationId: string,
  triggerId: string,
  dbTrigger: DbTriggerRow,
  options?: { cleanupOnMissing?: boolean }
): Promise<string | null> {
  if (dbTrigger.prompt_template != null) {
    return dbTrigger.execution_user_id ?? null;
  }
  const result = await getWorkerTrigger(undefined, organizationId, triggerId);
  if (result.found === 'error') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Unable to verify trigger execution identity',
    });
  }
  if (!result.found) {
    if (options?.cleanupOnMissing !== false) {
      await cleanupOrphanDbRecord(dbTrigger.id, triggerId);
    }
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
  }
  return result.config.executionUserId ?? null;
}

function assertCanDeleteExecutionUserTrigger(
  executionUserId: string | null | undefined,
  userId: string,
  actorRole: OrganizationRole | undefined
): void {
  if (!executionUserId || executionUserId === userId) {
    return;
  }
  if (actorRole && canManageOrganization(actorRole)) {
    return;
  }
  throw new TRPCError({
    code: 'FORBIDDEN',
    message:
      'Only the creator or an organization admin can delete a trigger that runs as its creator',
  });
}

function assertWebhookSecretStrength(secret: string): void {
  if (!meetsWebhookSecretStrength(secret)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: WEBHOOK_SECRET_LENGTH_MESSAGE });
  }
}

async function assertExistingChatTarget(
  cloudAgentSessionId: string | null | undefined,
  userId: string,
  organizationId: string | undefined
): Promise<void> {
  if (!cloudAgentSessionId) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: triggerChatIdRequired });
  }
  const failure = await checkWorkspaceChatTarget(db, {
    cloudAgentSessionId,
    userId,
    organizationId: organizationId ?? null,
  });
  if (failure) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Cloud Agent chat not found or not accessible',
    });
  }
}

/**
 * Helper to validate profile ownership.
 * Throws NOT_FOUND if the profile is missing or not accessible by the owner.
 */
async function assertProfileOwnership(
  userId: string,
  organizationId: string | undefined,
  profileId: string
): Promise<void> {
  const [profile] = await db
    .select({ id: agent_environment_profiles.id })
    .from(agent_environment_profiles)
    .where(
      organizationId
        ? and(
            eq(agent_environment_profiles.id, profileId),
            eq(agent_environment_profiles.owned_by_organization_id, organizationId)
          )
        : and(
            eq(agent_environment_profiles.id, profileId),
            eq(agent_environment_profiles.owned_by_user_id, userId)
          )
    );

  if (!profile) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Profile not found or not accessible',
    });
  }
}

function environmentOwner(userId: string, organizationId?: string): EnvironmentOwner {
  return organizationId
    ? { type: 'organization', id: organizationId }
    : { type: 'user', id: userId };
}

function environmentHasGithubRepository(
  environment: EnvironmentResponse,
  githubRepo: string
): boolean {
  const normalizedRepo = normalizeRepoFullName(githubRepo);
  if (environment.repositories !== undefined) {
    return environment.repositories.some(
      repository =>
        repository.platform === 'github' &&
        normalizeRepoFullName(repository.repoFullName) === normalizedRepo
    );
  }
  return (
    environment.platform === 'github' &&
    normalizeRepoFullName(environment.repoFullName) === normalizedRepo
  );
}

async function assertEnvironmentOwnershipAndRepository(
  userId: string,
  organizationId: string | undefined,
  environmentId: string,
  githubRepo: string
): Promise<void> {
  const environment = await getEnvironment(
    db,
    environmentId,
    environmentOwner(userId, organizationId)
  );

  if (!environmentHasGithubRepository(environment, githubRepo)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Environment does not include the selected repository',
    });
  }
}

function sandboxSelectionInput(organizationId: string, githubRepo?: string) {
  return {
    kilocodeOrganizationId: organizationId,
    ...(githubRepo ? { repositoryType: 'github' as const, repositoryFullName: githubRepo } : {}),
  };
}

async function resolveTriggerSandboxCapabilities(
  ctx: TRPCContext,
  organizationId: string,
  githubRepo?: string
): Promise<{
  canSetSandboxAllocation: boolean;
  sandboxSelection: SandboxSelectionCapabilities | undefined;
}> {
  if (ctx.scopedUtsBrowserSession === true) {
    const org = (await assertOrganizationExists(organizationId)).toLowerCase();
    const unavailable = () =>
      new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Sandbox selection unavailable' });
    const query = await createScopedOrganizationQuery(
      ctx,
      {
        scope: 'cloud-agent-next:allocation-offers.read',
        org,
      },
      unavailable
    );
    try {
      const capabilities = sandboxSelectionCapabilitiesSchema.safeParse(
        await query('getSandboxSelectionOptions', sandboxSelectionInput(org, githubRepo))
      );
      if (!capabilities.success) throw unavailable();
      return {
        canSetSandboxAllocation: capabilities.data.enabled,
        sandboxSelection: capabilities.data,
      };
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      throw unavailable();
    }
  }
  const sandboxSelection = await getSandboxSelection(ctx.user, organizationId, githubRepo);
  return {
    canSetSandboxAllocation: sandboxSelection?.enabled ?? false,
    sandboxSelection,
  };
}

async function getSandboxSelection(
  user: User,
  organizationId?: string,
  githubRepo?: string
): Promise<SandboxSelectionCapabilities | undefined> {
  if (!organizationId) return undefined;
  const workflowUser = await prepareCloudAgentWorkflowUser(user);
  const token = await generateCloudAgentWorkflowToken(workflowUser, {
    tokenSource: 'webhook-trigger',
    expiresIn: TOKEN_EXPIRY.oneHour,
  });
  return createCloudAgentNextClient(token).getSandboxSelectionOptions(
    sandboxSelectionInput(organizationId, githubRepo)
  );
}

async function assertOrganizationExists(organizationId: string | undefined): Promise<string> {
  if (!organizationId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Sandbox selection requires an organization',
    });
  }

  const [organization] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, organizationId), isNull(organizations.deleted_at)));

  if (!organization) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'Organization not found',
    });
  }

  return organizationId;
}

async function assertSandboxAllocationAvailable(
  user: User,
  organizationId: string | undefined,
  sandboxAllocation: SandboxAllocation,
  githubRepo: string | undefined
): Promise<void> {
  const selectedOrganizationId = await assertOrganizationExists(organizationId);
  const capabilities = await getSandboxSelection(user, selectedOrganizationId, githubRepo);

  if (!capabilities?.enabled) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Sandbox selection requires an enabled organization',
    });
  }

  if (isSandboxAllocationAvailable(capabilities, sandboxAllocation)) return;

  const option = capabilities.options.find(
    candidate => getSandboxAllocation(candidate.allocation) === sandboxAllocation
  );
  const unavailableReason = option?.unavailableReason ?? option?.repositoryUnavailableReason;

  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: unavailableReason ?? 'Sandbox allocation is not available',
  });
}

function assertSkipIfRunningTarget(target: string, skipIfRunning: boolean | undefined) {
  if (skipIfRunning && !supportsSkipIfRunning(target)) {
    console.warn({ event: 'webhook_trigger_skip_option_rejected' });
    throw new TRPCError({ code: 'BAD_REQUEST', message: skipIfRunningUnsupported });
  }
}

export const webhookTriggersRouter = createTRPCRouter({
  listChatTargets: baseProcedure
    .input(z.object({ organizationId: z.string().uuid().optional() }))
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) await ensureOrganizationAccess(ctx, input.organizationId);
      const userId = ctx.user.id;
      const chatScope = input.organizationId
        ? eq(cli_sessions_v2.organization_id, input.organizationId)
        : isNull(cli_sessions_v2.organization_id);
      const workspaceScope = input.organizationId
        ? eq(cloud_agent_worktrees.organization_id, input.organizationId)
        : isNull(cloud_agent_worktrees.organization_id);
      const chats = await db
        .select({
          id: cli_sessions_v2.cloud_agent_session_id,
          title: cli_sessions_v2.title,
          workspaceName: cloud_agent_worktrees.name,
        })
        .from(cli_sessions_v2)
        .innerJoin(
          cloud_agent_worktrees,
          eq(cli_sessions_v2.cloud_agent_worktree_id, cloud_agent_worktrees.worktree_id)
        )
        .where(
          and(
            eq(cli_sessions_v2.kilo_user_id, userId),
            eq(cloud_agent_worktrees.kilo_user_id, userId),
            chatScope,
            workspaceScope,
            isNotNull(cli_sessions_v2.cloud_agent_session_id),
            isNull(cloud_agent_worktrees.deletion_started_at)
          )
        )
        .orderBy(desc(cli_sessions_v2.updated_at))
        .limit(50);
      return chats.flatMap(chat => {
        const id = triggerChatIdSchema.safeParse(chat.id);
        return id.success ? [{ ...chat, id: id.data }] : [];
      });
    }),

  capabilities: baseProcedure
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        githubRepo: z.string().min(1).max(500).optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (!input.organizationId) {
        return { canSetSandboxAllocation: false, sandboxSelection: undefined };
      }
      await ensureOrganizationAccess(ctx, input.organizationId);
      return resolveTriggerSandboxCapabilities(ctx, input.organizationId, input.githubRepo);
    }),

  /**
   * List triggers for current user or organization.
   * Reads from PostgreSQL only (can't enumerate DOs).
   *
   * `withEditability` also answers, per organization row, whether this viewer
   * may write it — the question `get` answers for one trigger. That answer
   * depends on the execution identity the worker holds for a run-as-creator
   * trigger, so organization rows resolve identities in batched worker requests,
   * with per-trigger failure isolation and a bounded per-trigger fallback for
   * workers without the batch endpoint: a worker failure leaves that row at
   * what the viewer's role alone allows rather than failing a list the database
   * can serve. A surface that renders a write control per row asks for it and
   * the web list, which does not, keeps its single database read. Without the
   * flag an organization row reports `canEdit: null` (unknown), never a guessed
   * `false`.
   */
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksRead })
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        targetType: webhookTriggerTargetSchema.optional(),
        activationMode: z.enum(['webhook', 'scheduled']).optional(),
        withEditability: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      // Verify org membership if organizationId provided
      let actorRole: OrganizationRole | undefined;
      if (input.organizationId) {
        actorRole = await resolveTriggerViewerRole(ctx, input.organizationId);
      }

      const ownerFilter = input.organizationId
        ? eq(cloud_agent_webhook_triggers.organization_id, input.organizationId)
        : and(
            eq(cloud_agent_webhook_triggers.user_id, userId),
            isNull(cloud_agent_webhook_triggers.organization_id)
          );
      const filters = [ownerFilter];
      if (input.targetType) {
        filters.push(eq(cloud_agent_webhook_triggers.target_type, input.targetType));
      }
      if (input.activationMode)
        filters.push(eq(cloud_agent_webhook_triggers.activation_mode, input.activationMode));
      const whereClause = and(...filters);

      const triggers = await db
        .select({
          id: cloud_agent_webhook_triggers.id,
          triggerId: cloud_agent_webhook_triggers.trigger_id,
          targetType: cloud_agent_webhook_triggers.target_type,
          githubRepo: cloud_agent_webhook_triggers.github_repo,
          kiloclawInstanceId: cloud_agent_webhook_triggers.kiloclaw_instance_id,
          isActive: cloud_agent_webhook_triggers.is_active,
          activationMode: cloud_agent_webhook_triggers.activation_mode,
          cronExpression: cloud_agent_webhook_triggers.cron_expression,
          cronTimezone: cloud_agent_webhook_triggers.cron_timezone,
          promptTemplate: cloud_agent_webhook_triggers.prompt_template,
          executionUserId: cloud_agent_webhook_triggers.execution_user_id,
          createdAt: cloud_agent_webhook_triggers.created_at,
          updatedAt: cloud_agent_webhook_triggers.updated_at,
        })
        .from(cloud_agent_webhook_triggers)
        .where(whereClause)
        .orderBy(cloud_agent_webhook_triggers.created_at);

      const rows = triggers.map(trigger => ({
        ...trigger,
        inboundUrl: buildInboundUrl(
          input.organizationId ? undefined : userId,
          input.organizationId,
          trigger.triggerId
        ),
      }));

      // One row shape for every branch: a caller's type must not depend on the
      // scope or the flag, or a cache write of one list cannot accept another.
      type ProjectedTriggerListRow = (typeof rows)[number] & {
        canEdit: boolean | null;
        canEditReason: WebhookTriggerEditRestriction | null;
      };
      const projectRow = (
        row: (typeof rows)[number],
        canEdit: boolean | null,
        canEditReason: WebhookTriggerEditRestriction | null
      ): ProjectedTriggerListRow => ({ ...row, canEdit, canEditReason });

      const organizationId = input.organizationId;
      const readsEditability = organizationId !== undefined && input.withEditability === true;

      if (organizationId === undefined) {
        return rows.map(row => projectRow(row, true, null));
      }
      if (!readsEditability) {
        return rows.map(row => projectRow(row, null, null));
      }

      // Canonical rows expose execution_user_id directly; only legacy rows and
      // KiloClaw Chat rows (which cannot carry an identity) skip the worker.
      const executionUserIds = new Map<string, string | null>();
      const lookupTriggerIds: string[] = [];
      for (const row of rows) {
        if (row.promptTemplate != null) {
          executionUserIds.set(row.triggerId, row.executionUserId ?? null);
        } else if (row.targetType !== 'kiloclaw_chat') {
          lookupTriggerIds.push(row.triggerId);
        }
      }
      if (lookupTriggerIds.length > 0) {
        const legacyExecutionUserIds = await readOrganizationExecutionUserIds(
          organizationId,
          lookupTriggerIds
        );
        for (const [triggerId, executionUserId] of legacyExecutionUserIds) {
          executionUserIds.set(triggerId, executionUserId);
        }
      }

      return rows.map(row => {
        const executionUserId =
          row.targetType === 'kiloclaw_chat' ? null : (executionUserIds.get(row.triggerId) ?? null);
        const editability = triggerEditability(actorRole, executionUserId, userId);
        return projectRow(row, editability.canEdit, editability.canEditReason);
      });
    }),

  /**
   * Get a single trigger's configuration.
   * Worker is authoritative - PostgreSQL is used for ownership verification only.
   */
  get: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksRead })
    .input(
      z.object({
        triggerId: triggerIdSchema,
        organizationId: z.string().uuid().optional(),
        includeCapabilities: z.boolean().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      let actorRole: OrganizationRole | undefined;
      if (input.organizationId) {
        actorRole = await resolveTriggerViewerRole(ctx, input.organizationId);
      }

      // Verify ownership via PostgreSQL
      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);

      const readsCapabilities =
        input.includeCapabilities === true &&
        input.organizationId !== undefined &&
        dbTrigger.target_type === 'cloud_agent' &&
        actorRole !== undefined &&
        TRIGGER_WRITE_ROLES.includes(actorRole);

      const canonicalConfig = webhookTriggerConfigFromRow(dbTrigger);
      // Canonical webhook triggers need no TriggerDO round-trip. Scheduled
      // triggers still merge the DO-owned runtime schedule timestamps.
      const needsWorkerRuntime = canonicalConfig?.activationMode === 'scheduled';
      const workerRequest =
        canonicalConfig && !needsWorkerRuntime
          ? Promise.resolve(null)
          : getWorkerTrigger(
              input.organizationId ? undefined : userId,
              input.organizationId,
              input.triggerId
            );
      const capabilitiesRequest =
        readsCapabilities && input.organizationId
          ? resolveTriggerSandboxCapabilities(
              ctx,
              input.organizationId,
              dbTrigger.github_repo ?? undefined
            ).then(
              capabilities => ({ ok: true as const, capabilities }),
              error => {
                console.error('Failed to resolve trigger sandbox capabilities', {
                  triggerId: input.triggerId,
                  error: error instanceof Error ? error.message : String(error),
                });
                return { ok: false as const };
              }
            )
          : Promise.resolve(undefined);

      const [workerResult, capabilitiesResult] = await Promise.all([
        workerRequest,
        capabilitiesRequest,
      ]);

      let activeConfig: TriggerConfigResponse;
      if (canonicalConfig) {
        activeConfig = canonicalConfig;
        if (needsWorkerRuntime && workerResult?.found === true) {
          activeConfig = {
            ...canonicalConfig,
            lastScheduledAt: workerResult.config.lastScheduledAt,
            nextScheduledAt: workerResult.config.nextScheduledAt,
          };
        } else if (needsWorkerRuntime && workerResult?.found === 'error') {
          console.error('Worker returned error for schedule runtime fields', {
            triggerId: input.triggerId,
            error: workerResult.error,
            status: workerResult.status,
          });
        }
      } else {
        if (!workerResult || workerResult.found === false) {
          // Worker confirmed 404 - keep DB record for investigation
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Trigger not found',
          });
        }

        if (workerResult.found === 'error') {
          // Transient error - don't delete DB record, just fail the request
          console.error('Worker returned error for get', {
            triggerId: input.triggerId,
            error: workerResult.error,
            status: workerResult.status,
          });
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to fetch trigger configuration',
          });
        }
        activeConfig = workerResult.config;
      }

      const inboundUrl = buildInboundUrl(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      const executionUserId = activeConfig.executionUserId ?? null;
      // A trigger of the viewer's own is always theirs to change.
      const { canEdit, canEditReason } = input.organizationId
        ? triggerEditability(actorRole, executionUserId, userId)
        : { canEdit: true, canEditReason: null };
      const canRun = !input.organizationId
        ? !executionUserId || executionUserId === userId
        : actorRole !== undefined &&
          TRIGGER_WRITE_ROLES.includes(actorRole) &&
          (!executionUserId || executionUserId === userId);

      const result: TriggerConfigResponse & {
        inboundUrl: string;
        canEdit: boolean;
        canEditReason: WebhookTriggerEditRestriction | null;
        canRun: boolean;
        canSetSandboxAllocation?: boolean;
        sandboxSelection?: SandboxSelectionCapabilities;
        capabilitiesError?: boolean;
      } = {
        ...activeConfig,
        inboundUrl,
        canEdit,
        canEditReason,
        canRun,
      };
      if (input.includeCapabilities !== true) return result;
      if (!canEdit) {
        return {
          ...result,
          canSetSandboxAllocation: false,
          sandboxSelection: undefined,
          capabilitiesError: false,
        };
      }
      return {
        ...result,
        canSetSandboxAllocation:
          capabilitiesResult?.ok === true
            ? capabilitiesResult.capabilities.canSetSandboxAllocation
            : false,
        sandboxSelection:
          capabilitiesResult?.ok === true
            ? capabilitiesResult.capabilities.sandboxSelection
            : undefined,
        capabilitiesError: capabilitiesResult !== undefined && !capabilitiesResult.ok,
      };
    }),

  /**
   * Create a new trigger.
   * DB-first with unique conflict and ambiguous failure handling.
   * Profile is referenced by ID - resolved at runtime in the worker.
   */
  create: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksWrite })
    .input(WebhookTriggerCreateInput)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      assertSkipIfRunningTarget(input.targetType, input.skipIfRunning);
      const userId = ctx.user.id;

      // Verify org membership if organizationId provided
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, TRIGGER_WRITE_ROLES);
      }

      if (input.runAsCreator && input.organizationId) {
        const memberships = await db
          .select({ id: organization_memberships.id })
          .from(organization_memberships)
          .where(
            and(
              eq(organization_memberships.organization_id, input.organizationId),
              eq(organization_memberships.kilo_user_id, userId)
            )
          );
        if (!memberships.length) {
          throw new TRPCError({
            code: 'FORBIDDEN',
            message: 'Run as creator requires direct organization membership',
          });
        }
      }

      if (input.targetType === 'cloud_agent_chat') {
        await assertExistingChatTarget(input.cloudAgentSessionId, userId, input.organizationId);
      }

      if (input.sandboxAllocation !== undefined) {
        await assertSandboxAllocationAvailable(
          ctx.user,
          input.organizationId,
          input.sandboxAllocation,
          input.githubRepo
        );
      }

      // KiloClaw Chat triggers are personal only — org-scoped triggers would fail at delivery
      if (input.targetType === 'kiloclaw_chat' && input.organizationId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'KiloClaw Chat triggers are not supported for organizations',
        });
      }

      // Target-specific validation (superRefine guarantees required fields per target type)
      if (input.targetType === 'cloud_agent' && input.profileId) {
        await assertProfileOwnership(
          userId,
          input.runAsCreator ? undefined : input.organizationId,
          input.profileId
        );
      }
      if (input.environmentId != null) {
        if (!input.githubRepo) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Environment selection requires a GitHub repository',
          });
        }
        await assertEnvironmentOwnershipAndRepository(
          userId,
          input.organizationId,
          input.environmentId,
          input.githubRepo
        );
      }
      if (input.targetType === 'kiloclaw_chat') {
        if (!input.kiloclawInstanceId) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: 'KiloClaw instance is required' });
        }
        // Verify user owns the KiloClaw instance and it's not destroyed
        const [instance] = await db
          .select({ id: kiloclaw_instances.id })
          .from(kiloclaw_instances)
          .where(
            and(
              eq(kiloclaw_instances.id, input.kiloclawInstanceId),
              eq(kiloclaw_instances.user_id, userId),
              isNull(kiloclaw_instances.destroyed_at)
            )
          )
          .limit(1);
        if (!instance) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'KiloClaw instance not found or not accessible',
          });
        }
      }

      // Without a worker the insert below could only be rolled back, so nothing is written.
      if (!isWebhookAgentConfigured()) throw webhookTriggersUnavailable();

      const canonicalWebhookAuth = input.webhookAuth
        ? {
            header: normalizeAuthHeader(input.webhookAuth.header),
            secretHash: await hashWebhookSecret(input.webhookAuth.secret.trim()),
          }
        : null;

      // Insert into PostgreSQL first - unique constraint is source of truth.
      // The full canonical configuration is persisted alongside the registry fields.
      let dbRecord: typeof cloud_agent_webhook_triggers.$inferSelect;
      try {
        const [inserted] = await db
          .insert(cloud_agent_webhook_triggers)
          .values({
            trigger_id: input.triggerId,
            user_id: input.organizationId ? null : userId,
            organization_id: input.organizationId ?? null,
            target_type: input.targetType,
            cloud_agent_session_id: input.cloudAgentSessionId ?? null,
            activation_mode: input.activationMode,
            kiloclaw_instance_id: input.kiloclawInstanceId ?? null,
            github_repo: input.githubRepo ?? null,
            is_active: true,
            profile_id: input.profileId ?? null,
            cron_expression: input.cronExpression ?? null,
            cron_timezone: input.cronTimezone ?? 'UTC',
            execution_user_id: input.runAsCreator ? userId : null,
            mode: input.mode ?? null,
            model: input.model ?? null,
            variant: input.variant ?? null,
            sandbox_allocation: input.sandboxAllocation ?? null,
            environment_id: input.environmentId ?? null,
            prompt_template: input.promptTemplate,
            body_schema: input.bodySchema ?? null,
            auto_commit: input.autoCommit ?? null,
            condense_on_complete: input.condenseOnComplete ?? null,
            skip_if_running: input.skipIfRunning ?? null,
            webhook_auth_header: canonicalWebhookAuth?.header ?? null,
            webhook_auth_secret_hash: canonicalWebhookAuth?.secretHash ?? null,
          })
          .returning();
        dbRecord = inserted;
      } catch (error) {
        // Unique constraint violation = trigger already exists
        if (isUniqueViolation(error)) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `Trigger Name "${input.triggerId}" already exists`,
          });
        }
        throw error;
      }

      // Create in worker (only if DB insert succeeded)
      // Wrap in try/catch to handle network errors
      let workerResult: Awaited<ReturnType<typeof createWorkerTrigger>>;
      try {
        workerResult = await createWorkerTrigger(
          input.organizationId ? undefined : userId,
          input.organizationId,
          input.triggerId,
          {
            targetType: input.targetType,
            cloudAgentSessionId: input.cloudAgentSessionId,
            executionUserId: input.runAsCreator ? userId : undefined,
            kiloclawInstanceId: input.kiloclawInstanceId,
            githubRepo: input.githubRepo,
            mode: input.mode,
            model: input.model,
            variant: input.variant,
            sandboxAllocation: input.sandboxAllocation,
            environmentId: input.environmentId,
            promptTemplate: input.promptTemplate,
            profileId: input.profileId,
            bodySchema: input.bodySchema,
            autoCommit: input.autoCommit,
            condenseOnComplete: input.condenseOnComplete,
            skipIfRunning: input.skipIfRunning,
            webhookAuth: input.webhookAuth,
            activationMode: input.activationMode,
            cronExpression: input.cronExpression,
            cronTimezone: input.cronTimezone,
          }
        );
      } catch (error) {
        // Network error or JSON parse error - rollback DB
        console.error('Worker request failed with exception, rolling back DB', {
          triggerId: input.triggerId,
          error: error instanceof Error ? error.message : String(error),
        });
        await db
          .delete(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.id, dbRecord.id));
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create trigger - worker unavailable',
        });
      }

      if (!workerResult.success) {
        // Worker failed to create trigger - rollback DB
        console.error('Worker failed to create trigger, rolling back DB', {
          triggerId: input.triggerId,
          error: workerResult.error,
          status: workerResult.status,
        });
        await db
          .delete(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.id, dbRecord.id));
        if (workerResult.isConflict) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `Trigger Name "${input.triggerId}" already exists`,
          });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to create trigger',
        });
      }

      const authoritativeConfig = await readProjectedTriggerConfig(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        dbRecord.id,
        workerResult.config
      );
      await projectTriggerRegistry(
        dbRecord.id,
        authoritativeConfig,
        canonicalWebhookAuth?.secretHash ?? null
      );

      const inboundUrl = buildInboundUrl(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      return {
        id: dbRecord.id,
        triggerId: authoritativeConfig.triggerId,
        targetType: authoritativeConfig.targetType,
        activationMode: authoritativeConfig.activationMode,
        githubRepo: authoritativeConfig.githubRepo,
        isActive: authoritativeConfig.isActive,
        createdAt: dbRecord.created_at,
        inboundUrl,
      };
    }),

  /**
   * Update a trigger's configuration.
   * Worker-first, then DB.
   * Profile is referenced by ID - resolved at runtime in the worker.
   */
  update: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksWrite })
    .input(WebhookTriggerUpdateInput)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      let actorRole: OrganizationRole | undefined;
      if (input.organizationId) {
        actorRole = await ensureOrganizationAccess(ctx, input.organizationId, TRIGGER_WRITE_ROLES);
      }

      // Verify ownership via PostgreSQL, then read live validation state from the worker.
      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);
      const liveConfig = await readLiveTriggerConfig(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        dbTrigger
      );
      const liveTargetType = liveConfig.targetType;
      const liveActivationMode = liveConfig.activationMode;
      const liveGithubRepo = liveConfig.githubRepo;
      const liveCloudAgentSessionId = liveConfig.cloudAgentSessionId ?? null;
      assertSkipIfRunningTarget(liveTargetType, input.skipIfRunning);
      if (input.webhookAuth?.secret) assertWebhookSecretStrength(input.webhookAuth.secret);

      // Fail closed over every update field: anything other than the identity
      // and activation flag changes the trigger's configuration.
      const hasConfigurationUpdates = Object.entries(input).some(
        ([key, value]) =>
          key !== 'triggerId' &&
          key !== 'organizationId' &&
          key !== 'isActive' &&
          value !== undefined
      );
      const isDeactivationOnly = input.isActive === false && !hasConfigurationUpdates;

      const executionUserId = liveConfig.executionUserId ?? null;
      if (input.organizationId) {
        assertCanEditExecutionUserTrigger(executionUserId, userId, actorRole, isDeactivationOnly);
      }

      if (liveTargetType === 'cloud_agent_chat' && !isDeactivationOnly) {
        if (input.organizationId && !executionUserId) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: triggerChatRequiresCreator });
        }
        if (hasExistingChatWorkspaceSettings(input)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: existingChatWorkspaceSettingsError });
        }
        await assertExistingChatTarget(
          liveCloudAgentSessionId,
          executionUserId ?? userId,
          input.organizationId
        );
      }

      if (input.sandboxAllocation !== undefined && liveTargetType === 'kiloclaw_chat') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Sandbox allocation is not applicable for KiloClaw Chat triggers',
        });
      }

      if (input.environmentId != null && liveTargetType === 'kiloclaw_chat') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Environment selection is not applicable for KiloClaw Chat triggers',
        });
      }

      if (input.sandboxAllocation !== undefined && input.sandboxAllocation !== null) {
        await assertSandboxAllocationAvailable(
          ctx.user,
          input.organizationId,
          input.sandboxAllocation,
          liveGithubRepo ?? undefined
        );
      }

      if (
        input.bodySchema != null &&
        (liveTargetType === 'kiloclaw_chat' || liveActivationMode !== 'webhook')
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Body validation is only available for Cloud Agent webhooks',
        });
      }

      if (input.profileId) {
        await assertProfileOwnership(
          executionUserId ?? userId,
          executionUserId ? undefined : input.organizationId,
          input.profileId
        );
      }

      if (input.environmentId != null) {
        if (!liveGithubRepo) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Environment selection requires a GitHub repository',
          });
        }
        await assertEnvironmentOwnershipAndRepository(
          userId,
          input.organizationId,
          input.environmentId,
          liveGithubRepo
        );
      }

      if (!hasConfigurationUpdates && input.isActive === undefined) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No updates provided',
        });
      }

      // Use null to explicitly clear fields, undefined to leave unchanged
      // Cron fields only apply to scheduled triggers — ignore for webhook triggers
      const isScheduledTrigger = liveActivationMode === 'scheduled';
      const updatePayload: Parameters<typeof updateWorkerTrigger>[3] = {
        mode: input.mode,
        model: input.model,
        variant: input.variant,
        sandboxAllocation: input.sandboxAllocation,
        environmentId: input.environmentId,
        promptTemplate: input.promptTemplate,
        isActive: input.isActive,
        profileId: input.profileId,
        bodySchema: input.bodySchema,
        autoCommit: input.autoCommit,
        condenseOnComplete: input.condenseOnComplete,
        skipIfRunning: input.skipIfRunning,
        webhookAuth: input.webhookAuth,
        cronExpression: isScheduledTrigger ? input.cronExpression : undefined,
        cronTimezone: isScheduledTrigger ? input.cronTimezone : undefined,
      };

      const workerResult = await updateWorkerTrigger(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        updatePayload
      );

      if (!workerResult.success) {
        if (workerResult.isNotFound) {
          // Worker doesn't have this trigger - clean up DB and return NOT_FOUND
          await cleanupOrphanDbRecord(dbTrigger.id, input.triggerId);
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Trigger not found',
          });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to update trigger',
        });
      }

      const updatedConfig = await readProjectedTriggerConfig(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        dbTrigger.id,
        workerResult.config
      );
      await projectTriggerRegistry(
        dbTrigger.id,
        updatedConfig,
        await resolveUpdatedWebhookSecretHash(dbTrigger, input, updatedConfig)
      );

      if (input.organizationId && executionUserId && executionUserId !== userId) {
        await createAuditLog({
          action: 'organization.webhook_trigger.update',
          actor_email: ctx.user.google_user_email,
          actor_id: ctx.user.id,
          actor_name: ctx.user.google_user_name,
          details: { id: 'webhookTrigger.updated', trigger: input.triggerId },
          message: `Updated organization webhook trigger "${input.triggerId}", which runs as another member`,
          organization_id: input.organizationId,
        });
      }

      const inboundUrl = buildInboundUrl(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      return {
        ...updatedConfig,
        inboundUrl,
      };
    }),

  invoke: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksWrite })
    .input(WebhookTriggerInvokeInput)
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId, TRIGGER_WRITE_ROLES);
      }

      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);

      if (input.organizationId) {
        const executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger
        );
        assertCanRunAsExecutionUser(executionUserId, userId);
      }

      // Nothing is sent without a worker, so this is not the ambiguous "unable to confirm" failure.
      if (!isWebhookAgentConfigured()) throw webhookTriggersUnavailable();

      const result = await invokeWorkerScheduledTrigger(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      if (result.success) {
        return { requestId: result.requestId };
      }

      if (result.status === 404) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
      }
      if (result.status === 400) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Trigger is not scheduled' });
      }
      if (result.runInProgress) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'A previous run is still in progress',
        });
      }
      if (result.status === 409) {
        throw new TRPCError({ code: 'CONFLICT', message: 'Trigger is inactive' });
      }
      if (result.status === 429) {
        throw new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'Invocation limit reached' });
      }
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Unable to confirm invocation. Check captured requests before trying again.',
      });
    }),

  /**
   * Delete a trigger.
   * Worker-first, then DB.
   */
  delete: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksWrite })
    .input(
      z.object({
        triggerId: triggerIdSchema,
        organizationId: z.string().uuid().optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      // Verify org membership if organizationId provided
      let actorRole: OrganizationRole | undefined;
      if (input.organizationId) {
        actorRole = await ensureOrganizationAccess(ctx, input.organizationId, TRIGGER_WRITE_ROLES);
      }

      // Verify ownership via PostgreSQL
      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);

      if (input.organizationId) {
        const executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger
        );
        assertCanDeleteExecutionUserTrigger(executionUserId, userId, actorRole);
      }

      const workerResult = await deleteWorkerTrigger(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      if (!workerResult.success) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to delete trigger',
        });
      }

      await db
        .delete(cloud_agent_webhook_triggers)
        .where(eq(cloud_agent_webhook_triggers.id, dbTrigger.id));

      return { success: true };
    }),

  getRequestLogs: baseProcedure
    .input(
      z
        .object({
          triggerId: triggerIdSchema,
          requestId: z.string().uuid(),
          organizationId: z.string().uuid().optional(),
        })
        .strict()
    )
    .query(async ({ ctx, input }) => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const dbTrigger = await assertTriggerOwnership(
        ctx.user.id,
        input.triggerId,
        input.organizationId
      );
      let executionUserId: string | null = null;
      if (input.organizationId) {
        executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger,
          // A read-only query keeps the DB record for investigation on worker 404, like `get`.
          { cleanupOnMissing: false }
        );
        assertCanViewExecutionUserLogs(executionUserId, ctx.user.id);
      }
      const scopeUserId = input.organizationId ? undefined : ctx.user.id;
      return executionUserId
        ? getWebhookRequestLogs(
            scopeUserId,
            input.organizationId,
            input.triggerId,
            input.requestId,
            { executionUserId }
          )
        : getWebhookRequestLogs(
            scopeUserId,
            input.organizationId,
            input.triggerId,
            input.requestId
          );
    }),

  listRequests: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksRead })
    .input(
      z.object({
        triggerId: triggerIdSchema,
        organizationId: z.string().uuid().optional(),
        limit: z.number().min(1).max(100).default(50),
        includeLegacySessionIds: z.boolean().default(false),
      })
    )
    .query(async ({ ctx, input }): Promise<EnrichedCapturedRequest[]> => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      // Verify org membership if organizationId provided
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }

      // Verify ownership via PostgreSQL
      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);
      if (input.organizationId) {
        // Captured requests carry the headers and body the execution user's runs received, so
        // they follow the same rule as `getRequestLogs`.
        const executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger,
          { cleanupOnMissing: false }
        );
        assertCanViewExecutionUserLogs(executionUserId, userId);
      }

      const result = await listWorkerRequests(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        input.limit
      );

      if (!result.success) {
        if (result.isNotFound) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Trigger not found',
          });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to list requests',
        });
      }

      // The mobile app, which shares this procedure, can open only cli_sessions_v2
      // sessions; a viewer that also opens legacy v1 sessions passes includeLegacySessionIds.
      const cloudAgentSessionIds = result.requests
        .map(r => r.cloudAgentSessionId)
        .filter((id): id is string => id !== null);

      const sessionIdMap = await resolveCloudAgentSessionIds(cloudAgentSessionIds, {
        includeLegacyV1: input.includeLegacySessionIds,
      });

      return result.requests.map(request => ({
        ...request,
        kiloSessionId: request.cloudAgentSessionId
          ? (sessionIdMap.get(request.cloudAgentSessionId) ?? null)
          : null,
      }));
    }),

  listRequestSummaries: baseProcedure
    .input(
      z.object({
        triggerId: triggerIdSchema,
        organizationId: z.string().uuid().optional(),
        limit: z.number().min(1).max(100).default(50),
        includeLegacySessionIds: z.boolean().default(false),
      })
    )
    .query(async ({ ctx, input }): Promise<WebhookRequestSummary[]> => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      const userId = ctx.user.id;

      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }

      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);
      if (input.organizationId) {
        const executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger,
          { cleanupOnMissing: false }
        );
        assertCanViewExecutionUserLogs(executionUserId, userId);
      }

      const result = await listWorkerRequests(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        input.limit
      );

      if (!result.success) {
        if (result.isNotFound) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Trigger not found',
          });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to list requests',
        });
      }

      const cloudAgentSessionIds = result.requests
        .map(r => r.cloudAgentSessionId)
        .filter((id): id is string => id !== null);

      const sessionIdMap = await resolveCloudAgentSessionIds(cloudAgentSessionIds, {
        includeLegacyV1: input.includeLegacySessionIds,
      });

      return result.requests.map(request =>
        summarizeRequest({
          ...request,
          kiloSessionId: request.cloudAgentSessionId
            ? (sessionIdMap.get(request.cloudAgentSessionId) ?? null)
            : null,
        })
      );
    }),

  getRequestDetails: baseProcedure
    .input(
      z
        .object({
          triggerId: triggerIdSchema,
          requestId: z.string().uuid(),
          organizationId: z.string().uuid().optional(),
          includeLegacySessionIds: z.boolean().default(false),
        })
        .strict()
    )
    .query(async ({ ctx, input }): Promise<EnrichedCapturedRequest> => {
      assertSignedOrganizationScope(ctx, input.organizationId);
      if (input.organizationId) {
        await ensureOrganizationAccess(ctx, input.organizationId);
      }
      const dbTrigger = await assertTriggerOwnership(
        ctx.user.id,
        input.triggerId,
        input.organizationId
      );
      if (input.organizationId) {
        const executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger,
          { cleanupOnMissing: false }
        );
        assertCanViewExecutionUserLogs(executionUserId, ctx.user.id);
      }

      const result = await getWorkerRequestDetails(
        input.organizationId ? undefined : ctx.user.id,
        input.organizationId,
        input.triggerId,
        input.requestId
      );

      if (!result.success) {
        if (result.status === 404) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Request not found' });
        }
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to fetch request',
        });
      }

      const sessionIdMap = result.data.cloudAgentSessionId
        ? await resolveCloudAgentSessionIds([result.data.cloudAgentSessionId], {
            includeLegacyV1: input.includeLegacySessionIds,
          })
        : new Map<string, string>();

      return {
        ...result.data,
        kiloSessionId: result.data.cloudAgentSessionId
          ? (sessionIdMap.get(result.data.cloudAgentSessionId) ?? null)
          : null,
      };
    }),
});
