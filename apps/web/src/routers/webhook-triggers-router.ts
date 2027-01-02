import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { webhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  buildTriggerConfigFromRow,
  formatTriggerConfigIssues,
  hasExistingChatWorkspaceSettings,
  isValidTimezone,
  sanitizeTriggerConfigForResponse,
  TRIGGER_CRON_EXPRESSION_MAX_LENGTH,
  TRIGGER_CRON_TIMEZONE_MAX_LENGTH,
  TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH,
  TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH_MESSAGE,
  triggerActivationModeSchema,
  triggerChatIdRequired,
  triggerChatIdSchema,
  triggerChatRequiresCreator,
  validateCronExpression,
  validateTriggerCreateCron,
  validateTriggerCreateExecution,
  validateTriggerTargetSettings,
  validateTriggerUpdateCrossFields,
  webhookAuthCreateSchema,
  webhookAuthUpdateSchema,
  webhookTriggerTargetSchema,
  webhookTriggerVariantSchema,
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
import { decodeWebhookTriggerCursor } from '@kilocode/app-shared/utils';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { createAuditLog } from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type { OrganizationRole } from '@kilocode/web-shared/lib/organizations/organization-types';
import {
  assertSignedOrganizationScope,
  ensureOrganizationAccess,
} from '@kilocode/web-shared/routers/organizations/utils';
import {
  environmentRepositoryMembers,
  getEnvironment,
  normalizeRepoFullName,
  type EnvironmentOwner,
  type EnvironmentResponse,
} from '@kilocode/cloud-agent-profile';
import { TRPCError } from '@trpc/server';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import * as z from 'zod';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { isUniqueViolation } from '@/lib/db-errors';
import {
  cloud_agent_webhook_triggers,
  cli_sessions_v2,
  cloud_agent_worktrees,
  external_side_effect_outbox,
  kilocode_users,
  organization_memberships,
  agent_environment_profiles,
  kiloclaw_instances,
  organizations,
  type User,
} from '@kilocode/db/schema';
import {
  enqueueWebhookTriggerErasure,
  webhookTriggerErasureOutboxId,
} from '@kilocode/db/external-side-effect-outbox';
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
import { getWebhookRequestLogs } from '@/lib/webhook-request-logs';
import {
  triggerIdSchema,
  triggerIdCreateSchema,
  webhookTriggerModeSchema,
  type WebhookTriggerEditRestriction,
} from '@/lib/webhook-trigger-validation';
import { createCron } from '@/lib/cron-validation';
import {
  createWorkerTrigger,
  getWorkerTrigger,
  getOrgWorkerTriggerExecutionUserIds,
  updateWorkerTrigger,
  deleteWorkerTrigger,
  invokeWorkerScheduledTrigger,
  listWorkerRequests,
  listWorkerRequestSummaries,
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

const TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/i;

function padTimestampPart(value: number, length: number): string {
  return String(value).padStart(length, '0');
}

/**
 * Parse a PostgreSQL timestamptz text value or ISO timestamp and return its
 * canonical UTC ISO representation with microsecond precision.
 */
function canonicalUtcTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = TIMESTAMP_PATTERN.exec(value.trim());
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;

  const zone = match[8];
  let offsetMinutes = 0;
  if (zone.toUpperCase() !== 'Z') {
    const sign = zone[0] === '-' ? -1 : 1;
    const digits = zone.slice(1).replace(':', '');
    const offsetHours = Number(digits.slice(0, 2));
    const offsetMins = digits.length === 4 ? Number(digits.slice(2, 4)) : 0;
    if (offsetHours > 23 || offsetMins > 59) return null;
    offsetMinutes = sign * (offsetHours * 60 + offsetMins);
  }

  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, 0);
  if (
    local.getUTCFullYear() !== year ||
    local.getUTCMonth() !== month - 1 ||
    local.getUTCDate() !== day ||
    local.getUTCHours() !== hour ||
    local.getUTCMinutes() !== minute ||
    local.getUTCSeconds() !== second
  ) {
    return null;
  }

  const utc = new Date(local.getTime() - offsetMinutes * 60_000);
  if (Number.isNaN(utc.getTime())) return null;
  const fraction = (match[7] ?? '').padEnd(6, '0');
  return `${padTimestampPart(utc.getUTCFullYear(), 4)}-${padTimestampPart(utc.getUTCMonth() + 1, 2)}-${padTimestampPart(utc.getUTCDate(), 2)}T${padTimestampPart(utc.getUTCHours(), 2)}:${padTimestampPart(utc.getUTCMinutes(), 2)}:${padTimestampPart(utc.getUTCSeconds(), 2)}.${fraction}Z`;
}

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
    variant: webhookTriggerVariantSchema.optional(),
    sandboxAllocation: sandboxAllocationSchema.optional(),
    environmentId: z.string().uuid().nullable().optional(),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    // Shared fields
    promptTemplate: z
      .string()
      .trim()
      .min(1, 'Prompt template is required')
      .max(TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH, TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH_MESSAGE),
    autoCommit: z.boolean().optional(),
    condenseOnComplete: z.boolean().optional(),
    skipIfRunning: z.boolean().optional(),
    webhookAuth: webhookAuthCreateSchema.optional(),
    // Activation mode: 'webhook' (default) or 'scheduled' (cron-based). Immutable after creation.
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
        executionUserId: data.runAsCreator ? 'creator' : undefined,
        hasWebhookAuth: data.webhookAuth !== undefined,
        isOrganization: data.organizationId !== undefined,
      }).map(issue =>
        issue.path[0] === 'executionUserId'
          ? { ...issue, path: ['runAsCreator', ...issue.path.slice(1)] }
          : issue
      ),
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

    for (const issue of issues) {
      ctx.addIssue({
        code: 'custom',
        message: issue.message,
        path: issue.path,
      });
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
    variant: webhookTriggerVariantSchema.nullable().optional(),
    sandboxAllocation: sandboxAllocationSchema.nullable().optional(),
    environmentId: z.string().uuid().nullable().optional(),
    promptTemplate: z
      .string()
      .trim()
      .min(1)
      .max(TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH, TRIGGER_PROMPT_TEMPLATE_MAX_LENGTH_MESSAGE)
      .optional(),
    profileId: z.string().uuid().nullable().optional(),
    bodySchema: webhookBodySchema.nullable().optional(),
    autoCommit: z.boolean().nullable().optional(),
    condenseOnComplete: z.boolean().nullable().optional(),
    skipIfRunning: z.boolean().optional(),
    isActive: z.boolean().optional(),
    expectedUpdatedAt: z.string().min(1).max(64).optional(),
    expectedIsActive: z.boolean().optional(),
    webhookAuth: webhookAuthUpdateSchema.optional(),
    // activationMode is immutable — not included in update
    cronExpression: z.string().max(TRIGGER_CRON_EXPRESSION_MAX_LENGTH).optional(),
    cronTimezone: z.string().max(TRIGGER_CRON_TIMEZONE_MAX_LENGTH).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.cronExpression !== undefined) {
      const validation = validateCronExpression(data.cronExpression, createCron);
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

/**
 * The PostgreSQL row mirrors the authoritative worker trigger config. Auth
 * columns are written only when the caller explicitly supplies `webhookAuth`.
 */
function triggerRegistryProjection(
  config: TriggerConfigResponse,
  options?: { preserveLegacy?: boolean }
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
    mode: config.mode ?? null,
    model: config.model ?? null,
    variant: config.variant ?? null,
    sandbox_allocation: config.sandboxAllocation ?? null,
    environment_id: config.environmentId ?? null,
    prompt_template: options?.preserveLegacy ? null : config.promptTemplate,
    body_schema: config.bodySchema ?? null,
    auto_commit: config.autoCommit ?? null,
    condense_on_complete: config.condenseOnComplete ?? null,
    skip_if_running: config.skipIfRunning ?? false,
  };
}

type WebhookAuthColumns = {
  webhook_auth_header: string | null;
  webhook_auth_secret_hash: string | null;
};

function normalizeWebhookAuthHeader(header: string): string {
  return header.trim().toLowerCase();
}

async function resolveWebhookAuthColumnsOnUpdate(
  existing: Pick<
    typeof cloud_agent_webhook_triggers.$inferSelect,
    'webhook_auth_header' | 'webhook_auth_secret_hash'
  >,
  input: { header?: string | null; secret?: string | null } | undefined
): Promise<WebhookAuthColumns | undefined> {
  if (input === undefined) return undefined;
  if (input.header === null || input.secret === null) {
    return { webhook_auth_header: null, webhook_auth_secret_hash: null };
  }
  const header =
    input.header === undefined
      ? existing.webhook_auth_header
      : normalizeWebhookAuthHeader(input.header);
  const secretHash =
    input.secret === undefined
      ? existing.webhook_auth_secret_hash
      : await sha256Hex(input.secret.trim());
  return {
    webhook_auth_header: header ?? null,
    webhook_auth_secret_hash: secretHash ?? null,
  };
}

async function projectTriggerRegistry(
  dbTriggerId: string,
  config: TriggerConfigResponse,
  webhookAuth?: WebhookAuthColumns,
  options?: { preserveLegacy?: boolean }
): Promise<void> {
  await db
    .update(cloud_agent_webhook_triggers)
    .set({
      ...triggerRegistryProjection(config, options),
      ...(webhookAuth ?? {}),
      updated_at: new Date().toISOString(),
    })
    .where(eq(cloud_agent_webhook_triggers.id, dbTriggerId));
}

async function readLiveTriggerConfig(
  userId: string | undefined,
  organizationId: string | undefined,
  triggerId: string,
  dbTriggerId: string
): Promise<TriggerConfigResponse> {
  const result = await getWorkerTrigger(userId, organizationId, triggerId);
  if (result.found === 'error') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Unable to verify trigger configuration',
    });
  }
  if (!result.found) {
    await cleanupOrphanDbRecord(dbTriggerId, triggerId);
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Trigger not found' });
  }
  return result.config;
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
): {
  canEdit: boolean;
  canEditReason: WebhookTriggerEditRestriction | null;
  canRun: boolean;
} {
  const canEdit =
    actorRole !== undefined &&
    TRIGGER_WRITE_ROLES.includes(actorRole) &&
    (!executionUserId || executionUserId === userId);
  // A creator-run trigger names its creator only when that is someone else.
  const creatorRunLock = executionUserId !== null && executionUserId !== userId;
  const canEditReason = canEdit ? null : creatorRunLock ? 'creator_run' : 'role';
  return { canEdit, canEditReason, canRun: canEdit };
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
  dbTriggerId: string,
  options?: { cleanupOnMissing?: boolean }
): Promise<string | null> {
  const result = await getWorkerTrigger(undefined, organizationId, triggerId);
  if (result.found === 'error') {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Unable to verify trigger execution identity',
    });
  }
  if (!result.found) {
    if (options?.cleanupOnMissing !== false) {
      await cleanupOrphanDbRecord(dbTriggerId, triggerId);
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
  return environmentRepositoryMembers(environment).some(
    repository =>
      repository.platform === 'github' &&
      normalizeRepoFullName(repository.repoFullName) === normalizedRepo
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

type TriggerSessionPeppers = {
  web_session_pepper: string | null;
  api_token_pepper: string | null;
};

function triggerSessionPeppersMatch(
  user: User,
  current: TriggerSessionPeppers | undefined
): boolean {
  return (
    current !== undefined &&
    current.web_session_pepper === (user.web_session_pepper ?? null) &&
    current.api_token_pepper === (user.api_token_pepper ?? null)
  );
}

function pendingTriggerCleanupBlocks(
  cleanupData: unknown,
  triggerId: string,
  organizationId?: string
): boolean {
  if (typeof cleanupData !== 'object' || cleanupData === null) return false;
  const candidate = cleanupData as Record<string, unknown>;
  if (!organizationId) {
    return (
      Array.isArray(candidate.personalTriggerIds) &&
      candidate.personalTriggerIds.includes(triggerId)
    );
  }
  if (!Array.isArray(candidate.organizationTriggers)) return false;
  return candidate.organizationTriggers.some(entry => {
    if (typeof entry !== 'object' || entry === null) return false;
    const trigger = entry as Record<string, unknown>;
    return (
      trigger.triggerId === triggerId &&
      trigger.organizationId === organizationId &&
      trigger.deleteTrigger === true
    );
  });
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
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksRead })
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
   *
   * Callers may page with `limit` and `cursor`, and choose `order` (`asc` by
   * default, `desc` for newest-first lists). Rows are ordered by
   * `(created_at, id)` and a cursor encodes the last row's immutable
   * `(created_at, id)` keyset position with the timestamp kept as full-precision
   * text. The cursor therefore does not depend on its anchor row still existing,
   * and the row-value comparison runs entirely in PostgreSQL so same-timestamp
   * ties advance by id. The owner scope stays on the outer query, so a cursor
   * from another user's or organization's trigger cannot widen this list. An
   * unpaginated call still returns every matching row, as before.
   */
  list: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksRead })
    .input(
      z.object({
        organizationId: z.string().uuid().optional(),
        targetType: webhookTriggerTargetSchema.optional(),
        activationMode: z.enum(['webhook', 'scheduled']).optional(),
        withEditability: z.boolean().optional(),
        limit: z.number().int().min(1).max(100).optional(),
        cursor: z.string().max(256).optional(),
        order: z.enum(['asc', 'desc']).optional(),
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

      const cursor = input.cursor === undefined ? null : decodeWebhookTriggerCursor(input.cursor);
      if (input.cursor !== undefined && cursor === null) {
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Invalid cursor' });
      }
      const descending = input.order === 'desc';
      const pageWhere =
        cursor === null
          ? whereClause
          : and(
              whereClause,
              descending
                ? sql`(${cloud_agent_webhook_triggers.created_at}, ${cloud_agent_webhook_triggers.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
                : sql`(${cloud_agent_webhook_triggers.created_at}, ${cloud_agent_webhook_triggers.id}) > (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            );

      const pageQuery = db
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
        .where(pageWhere)
        .orderBy(
          descending
            ? desc(cloud_agent_webhook_triggers.created_at)
            : asc(cloud_agent_webhook_triggers.created_at),
          descending ? desc(cloud_agent_webhook_triggers.id) : asc(cloud_agent_webhook_triggers.id)
        );

      const triggers =
        input.limit === undefined ? await pageQuery : await pageQuery.limit(input.limit);

      const rowMeta = new Map<string, { canonical: boolean; executionUserId: string | null }>();
      const rows = triggers.map(trigger => {
        const { promptTemplate, executionUserId, ...row } = trigger;
        rowMeta.set(row.id, {
          canonical: promptTemplate != null,
          executionUserId: executionUserId ?? null,
        });
        return {
          ...row,
          inboundUrl: buildInboundUrl(
            input.organizationId ? undefined : userId,
            input.organizationId,
            trigger.triggerId
          ),
        };
      });

      // One row shape for every branch: a caller's type must not depend on the
      // scope or the flag, or a cache write of one list cannot accept another.
      type ProjectedTriggerListRow = (typeof rows)[number] & {
        canEdit: boolean | null;
        canEditReason: WebhookTriggerEditRestriction | null;
        canRun: boolean | null;
      };
      const projectRow = (
        row: (typeof rows)[number],
        canEdit: boolean | null,
        canEditReason: WebhookTriggerEditRestriction | null,
        canRun: boolean | null
      ): ProjectedTriggerListRow => ({ ...row, canEdit, canEditReason, canRun });

      const organizationId = input.organizationId;
      const readsEditability = organizationId !== undefined && input.withEditability === true;

      if (organizationId === undefined) {
        return rows.map(row => projectRow(row, true, null, true));
      }
      if (!readsEditability) {
        return rows.map(row => projectRow(row, null, null, null));
      }

      // KiloClaw Chat triggers cannot carry a creator execution identity, so
      // only the remaining rows need a worker lookup.
      const lookupTriggerIds = rows
        .filter(row => row.targetType !== 'kiloclaw_chat' && !rowMeta.get(row.id)?.canonical)
        .map(row => row.triggerId);
      const executionUserIds = await readOrganizationExecutionUserIds(
        organizationId,
        lookupTriggerIds
      );

      return rows.map(row => {
        const meta = rowMeta.get(row.id);
        const executionUserId =
          row.targetType === 'kiloclaw_chat'
            ? null
            : meta?.canonical
              ? meta.executionUserId
              : (executionUserIds.get(row.triggerId) ?? null);
        const editability = triggerEditability(actorRole, executionUserId, userId);
        return projectRow(row, editability.canEdit, editability.canEditReason, editability.canRun);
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

      const workerRequest = getWorkerTrigger(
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

      if (workerResult.found === false) {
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

      const inboundUrl = buildInboundUrl(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      const canonicalConfig = buildTriggerConfigFromRow(dbTrigger, {
        lastScheduledAt: workerResult.config.lastScheduledAt,
        nextScheduledAt: workerResult.config.nextScheduledAt,
      });
      const config = sanitizeTriggerConfigForResponse(canonicalConfig) ?? workerResult.config;

      const executionUserId = config.executionUserId ?? null;
      // A trigger of the viewer's own is always theirs to change.
      const { canEdit, canEditReason, canRun } = input.organizationId
        ? triggerEditability(actorRole, executionUserId, userId)
        : {
            canEdit: true,
            canEditReason: null,
            canRun: !executionUserId || executionUserId === userId,
          };

      const result: typeof config & {
        inboundUrl: string;
        updatedAt?: string;
        canEdit: boolean;
        canEditReason: WebhookTriggerEditRestriction | null;
        canRun: boolean;
        canSetSandboxAllocation?: boolean;
        sandboxSelection?: SandboxSelectionCapabilities;
        capabilitiesError?: boolean;
      } = {
        ...config,
        inboundUrl,
        updatedAt: canonicalUtcTimestamp(dbTrigger.updated_at) ?? dbTrigger.updated_at,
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

      const webhookAuth = input.webhookAuth
        ? {
            header: normalizeWebhookAuthHeader(input.webhookAuth.header),
            secretHash: await sha256Hex(input.webhookAuth.secret.trim()),
          }
        : undefined;

      // Insert into PostgreSQL first - unique constraint is source of truth.
      // The user row lock orders this write with account recovery, and the
      // pepper comparison rejects a request authenticated before a reset that
      // committed while this request waited for the lock.
      let dbRecord: typeof cloud_agent_webhook_triggers.$inferSelect;
      try {
        dbRecord = await db.transaction(async tx => {
          const [currentPeppers] = await tx
            .select({
              web_session_pepper: kilocode_users.web_session_pepper,
              api_token_pepper: kilocode_users.api_token_pepper,
            })
            .from(kilocode_users)
            .where(eq(kilocode_users.id, userId))
            .for('share');
          if (!triggerSessionPeppersMatch(ctx.user, currentPeppers)) {
            throw new TRPCError({
              code: 'UNAUTHORIZED',
              message: 'Sign-in credentials changed during trigger creation',
            });
          }
          const [pendingCleanup] = await tx
            .select({ payload: external_side_effect_outbox.payload })
            .from(external_side_effect_outbox)
            .where(
              and(
                eq(external_side_effect_outbox.operation, 'purge_webhook_triggers'),
                eq(
                  external_side_effect_outbox.invitation_id,
                  webhookTriggerErasureOutboxId(userId)
                ),
                inArray(external_side_effect_outbox.status, ['pending', 'sending', 'failed'])
              )
            )
            .limit(1);
          if (
            pendingCleanup &&
            pendingTriggerCleanupBlocks(
              pendingCleanup.payload,
              input.triggerId,
              input.organizationId
            )
          ) {
            throw new TRPCError({
              code: 'CONFLICT',
              message: `Trigger Name "${input.triggerId}" is still being removed`,
            });
          }
          const [inserted] = await tx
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
              skip_if_running: input.skipIfRunning ?? false,
              webhook_auth_header: webhookAuth?.header ?? null,
              webhook_auth_secret_hash: webhookAuth?.secretHash ?? null,
              cron_expression: input.cronExpression ?? null,
              cron_timezone: input.cronTimezone ?? 'UTC',
            })
            .returning();
          return inserted;
        });
      } catch (error) {
        if (error instanceof TRPCError) throw error;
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
            registryRowId: dbRecord.id,
            registryCreatedAtMs: new Date(dbRecord.created_at).getTime(),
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

      // A reset that committed while the worker call was in flight rotates the
      // account peppers; discard the trigger created with the earlier session.
      const [currentPeppersAfterWorker] = await db
        .select({
          web_session_pepper: kilocode_users.web_session_pepper,
          api_token_pepper: kilocode_users.api_token_pepper,
        })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, userId));
      if (!triggerSessionPeppersMatch(ctx.user, currentPeppersAfterWorker)) {
        await db
          .delete(cloud_agent_webhook_triggers)
          .where(eq(cloud_agent_webhook_triggers.id, dbRecord.id));
        let workerRemoved = false;
        try {
          const deleted = await deleteWorkerTrigger(
            input.organizationId ? undefined : userId,
            input.organizationId,
            input.triggerId,
            { registryRowId: dbRecord.id }
          );
          workerRemoved = deleted.success;
        } catch (error) {
          console.error('Failed to remove trigger created by an earlier sign-in', {
            triggerId: input.triggerId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
        if (!workerRemoved) {
          await enqueueWebhookTriggerErasure(db, {
            userId,
            personalTriggerIds: input.organizationId ? [] : [input.triggerId],
            ...(input.organizationId
              ? {}
              : { personalTriggerRowIds: { [input.triggerId]: dbRecord.id } }),
            organizationTriggers: input.organizationId
              ? [
                  {
                    triggerId: input.triggerId,
                    organizationId: input.organizationId,
                    rowId: dbRecord.id,
                    deleteTrigger: true,
                  },
                ]
              : [],
          });
        }
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'Sign-in credentials changed during trigger creation',
        });
      }

      const authoritativeConfig = await readProjectedTriggerConfig(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId,
        dbRecord.id,
        workerResult.config
      );
      await projectTriggerRegistry(dbRecord.id, authoritativeConfig);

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
        dbTrigger.id
      );
      const liveTargetType = liveConfig.targetType;
      const liveActivationMode = liveConfig.activationMode;
      const liveGithubRepo = liveConfig.githubRepo;
      const liveCloudAgentSessionId = liveConfig.cloudAgentSessionId ?? null;

      // Fail closed over every update field: anything other than the identity
      // and activation flag changes the trigger's configuration.
      const hasConfigurationUpdates = Object.entries(input).some(
        ([key, value]) =>
          key !== 'triggerId' &&
          key !== 'organizationId' &&
          key !== 'isActive' &&
          key !== 'expectedUpdatedAt' &&
          key !== 'expectedIsActive' &&
          value !== undefined
      );
      const isDeactivationOnly = input.isActive === false && !hasConfigurationUpdates;

      const executionUserId = liveConfig.executionUserId ?? null;
      if (input.organizationId) {
        assertCanEditExecutionUserTrigger(executionUserId, userId, actorRole, isDeactivationOnly);
      }

      const actualUpdatedAt = canonicalUtcTimestamp(dbTrigger.updated_at);
      const expectedUpdatedAt =
        input.expectedUpdatedAt === undefined
          ? null
          : canonicalUtcTimestamp(input.expectedUpdatedAt);
      const updatedAtChanged =
        input.expectedUpdatedAt !== undefined &&
        (actualUpdatedAt === null ||
          expectedUpdatedAt === null ||
          actualUpdatedAt !== expectedUpdatedAt);
      const activeStateChanged =
        input.expectedIsActive !== undefined && liveConfig.isActive !== input.expectedIsActive;
      if (updatedAtChanged || activeStateChanged) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'Trigger changed since it was loaded. Reload and try again.',
        });
      }

      if (!isDeactivationOnly) {
        const crossFieldIssues = validateTriggerUpdateCrossFields(
          input,
          {
            targetType: liveTargetType,
            activationMode: liveActivationMode,
            executionUserId,
            sandboxAllocation: liveConfig.sandboxAllocation,
            environmentId: liveConfig.environmentId,
            bodySchema: liveConfig.bodySchema,
            cronExpression: liveConfig.cronExpression,
            cronTimezone: liveConfig.cronTimezone,
            webhookAuthHeader: liveConfig.webhookAuthHeader,
            webhookAuthConfigured: liveConfig.webhookAuthConfigured,
          },
          createCron
        );
        if (crossFieldIssues.length > 0) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: formatTriggerConfigIssues(crossFieldIssues),
          });
        }
      }

      if (liveTargetType === 'cloud_agent_chat' && !isDeactivationOnly) {
        if (input.organizationId && !executionUserId) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: triggerChatRequiresCreator });
        }
        await assertExistingChatTarget(
          liveCloudAgentSessionId,
          executionUserId ?? userId,
          input.organizationId
        );
      }

      if (input.sandboxAllocation !== undefined && input.sandboxAllocation !== null) {
        await assertSandboxAllocationAvailable(
          ctx.user,
          input.organizationId,
          input.sandboxAllocation,
          liveGithubRepo ?? undefined
        );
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
      const existingWebhookAuth = {
        webhook_auth_header: dbTrigger.webhook_auth_header ?? liveConfig.webhookAuthHeader ?? null,
        webhook_auth_secret_hash: dbTrigger.webhook_auth_secret_hash ?? null,
      };
      const webhookAuthColumns = await resolveWebhookAuthColumnsOnUpdate(
        existingWebhookAuth,
        input.webhookAuth
      );
      const canonicalWebhookAuth = webhookAuthColumns ?? existingWebhookAuth;
      // Promoting a legacy row to Postgres canonical requires the full auth pair.
      // When the TriggerDO still owns part of the auth config, keep the row legacy
      // so fallback reads continue to see the DO's auth until a complete update arrives.
      const preserveLegacy =
        dbTrigger.prompt_template == null &&
        updatedConfig.webhookAuthConfigured &&
        !(
          canonicalWebhookAuth.webhook_auth_header && canonicalWebhookAuth.webhook_auth_secret_hash
        );
      await projectTriggerRegistry(
        dbTrigger.id,
        updatedConfig,
        preserveLegacy ? undefined : webhookAuthColumns,
        preserveLegacy ? { preserveLegacy } : undefined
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
          dbTrigger.id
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
          dbTrigger.id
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
          cursor: z.string().optional(),
          errorsOnly: z.boolean().optional(),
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
          dbTrigger.id,
          // A read-only query keeps the DB record for investigation on worker 404, like `get`.
          { cleanupOnMissing: false }
        );
        assertCanViewExecutionUserLogs(executionUserId, ctx.user.id);
      }
      const scopeUserId = input.organizationId ? undefined : ctx.user.id;
      const logOptions: {
        executionUserId?: string;
        cursor?: string;
        errorsOnly?: boolean;
      } = {};
      if (executionUserId) logOptions.executionUserId = executionUserId;
      if (input.cursor !== undefined) logOptions.cursor = input.cursor;
      if (input.errorsOnly !== undefined) logOptions.errorsOnly = input.errorsOnly;
      if (Object.keys(logOptions).length === 0) {
        return getWebhookRequestLogs(
          scopeUserId,
          input.organizationId,
          input.triggerId,
          input.requestId
        );
      }
      return getWebhookRequestLogs(
        scopeUserId,
        input.organizationId,
        input.triggerId,
        input.requestId,
        logOptions
      );
    }),

  listRequests: baseProcedure
    .meta({ uts: KILO_API_UTS_SCOPES.webhooksRead })
    .input(
      z.object({
        triggerId: triggerIdSchema,
        organizationId: z.string().uuid().optional(),
        limit: z.number().int().min(1).max(100).default(50),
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
          dbTrigger.id,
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
        limit: z.number().int().min(1).max(100).default(50),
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
          dbTrigger.id,
          { cleanupOnMissing: false }
        );
        assertCanViewExecutionUserLogs(executionUserId, userId);
      }

      const result = await listWorkerRequestSummaries(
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
          dbTrigger.id,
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
