import { KILO_API_UTS_SCOPES } from '@kilocode/uts-contracts';
import { webhookBodySchema } from '@kilocode/worker-utils/webhook-body-validation';
import {
  existingChatWorkspaceSettingsError,
  hasExistingChatWorkspaceSettings,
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
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { isUniqueViolation } from '@/lib/db-errors';
import { isBrowserSessionCredential } from '@kilocode/web-shared/lib/admin/privileged-access';
import { isWebSessionCurrent } from '@kilocode/web-shared/lib/web-session-revocation';
import {
  cloud_agent_webhook_triggers,
  cli_sessions_v2,
  cloud_agent_worktrees,
  kilocode_users,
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
  CREATOR_WEBHOOK_SECRET_LENGTH_MESSAGE,
  type WebhookTriggerEditRestriction,
} from '@/lib/webhook-trigger-validation';
import { meetsCreatorWebhookSecretStrength } from '@kilocode/app-shared/utils';
import {
  validateCronExpression,
  enforcesMinimumInterval,
  isValidTimezone,
} from '@/lib/cron-validation';
import {
  createWorkerTrigger,
  getWorkerTrigger,
  updateWorkerTrigger,
  deleteWorkerTrigger,
  invokeWorkerScheduledTrigger,
  listWorkerRequests,
  buildInboundUrl,
  isWebhookAgentConfigured,
  webhookTriggersUnavailable,
  type EnrichedCapturedRequest,
} from '@/lib/webhook-agent/webhook-agent-client';
import { runAfterResponse } from '@/lib/after-response';
import {
  dispatchQueuedWebhookTriggerCleanups,
  enqueueTriggerCleanupForRow,
} from '@/lib/webhook-agent/trigger-cleanup-outbox';

const TRIGGER_WRITE_ROLES: readonly OrganizationRole[] = ORGANIZATION_SESSION_ACCESS_ROLES;

// `list` reads the worker once per row to answer editability. The cap keeps a
// large organization's list from turning one query into an unbounded burst.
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
      if (data.webhookAuth && !meetsCreatorWebhookSecretStrength(data.webhookAuth.secret)) {
        ctx.addIssue({
          code: 'custom',
          message: CREATOR_WEBHOOK_SECRET_LENGTH_MESSAGE,
          path: ['webhookAuth', 'secret'],
        });
      }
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

/**
 * Locks the account row and confirms the request still matches it. Account
 * recovery rotates the row's peppers under the same lock, so a trigger write
 * serializes with recovery: either it commits before recovery and recovery
 * deactivates it, or recovery commits first and this refuses the stale
 * request before it can create or reactivate a trigger.
 */
async function assertTriggerAccountCurrent(
  tx: DrizzleTransaction,
  ctx: TRPCContext
): Promise<void> {
  const [account] = await tx
    .select({
      web_session_pepper: kilocode_users.web_session_pepper,
      api_token_pepper: kilocode_users.api_token_pepper,
      blocked_at: kilocode_users.blocked_at,
      blocked_reason: kilocode_users.blocked_reason,
    })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, ctx.user.id))
    .for('no key update');
  if (!account) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Your session is no longer active. Sign in again.',
    });
  }
  const browserSession =
    isBrowserSessionCredential(ctx.credential) || ctx.browserSessionFamily === 'uts';
  const current = browserSession
    ? isWebSessionCurrent(ctx.webSessionPepper, account)
    : (ctx.user.api_token_pepper ?? null) === (account.api_token_pepper ?? null);
  if (!current) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Your session is no longer active. Sign in again.',
    });
  }
  if (account.blocked_at || account.blocked_reason) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Account access is blocked' });
  }
}

async function withCurrentTriggerAccount<T>(
  ctx: TRPCContext,
  work: (tx: DrizzleTransaction) => Promise<T>
): Promise<T> {
  return db.transaction(async tx => {
    await assertTriggerAccountCurrent(tx, ctx);
    return work(tx);
  });
}

function scheduleTriggerCleanup(triggerRowId: string): Promise<void> {
  return runAfterResponse(
    async () => {
      await dispatchQueuedWebhookTriggerCleanups({
        limit: 1,
        deadlineMs: 15_000,
        invitationIds: [triggerRowId],
      });
    },
    error => {
      console.error('[webhook-trigger-cleanup] failed to schedule trigger cleanup', { error });
    }
  );
}

async function cleanupTriggerAfterRace(input: {
  triggerRowId: string;
  triggerId: string;
  userId: string | null;
  organizationId: string | null;
}): Promise<void> {
  try {
    await enqueueTriggerCleanupForRow(input);
    await scheduleTriggerCleanup(input.triggerRowId);
  } catch (error) {
    console.error('[webhook-trigger-cleanup] failed to queue trigger cleanup', { error });
    try {
      if (input.organizationId) {
        await updateWorkerTrigger(undefined, input.organizationId, input.triggerId, {
          isActive: false,
        });
      } else if (input.userId) {
        await deleteWorkerTrigger(input.userId, undefined, input.triggerId);
      }
    } catch (fallbackError) {
      console.error('[webhook-trigger-cleanup] failed to clean up trigger after race', {
        error: fallbackError,
      });
    }
  }
}

/**
 * An account reset can commit between the create's database insert and the
 * worker call, leaving cleanup to observe no worker trigger before this one
 * creates it. Re-read the row after the worker succeeds and undo the worker
 * object through the durable cleanup path if recovery won the race.
 */
async function ensureCreatedTriggerStillActive(input: {
  rowId: string;
  triggerId: string;
  userId: string | null;
  organizationId: string | null;
}): Promise<void> {
  const [current] = await db.transaction(async tx =>
    tx
      .select({ is_active: cloud_agent_webhook_triggers.is_active })
      .from(cloud_agent_webhook_triggers)
      .where(eq(cloud_agent_webhook_triggers.id, input.rowId))
      .limit(1)
  );
  if (current && current.is_active !== false) return;
  await cleanupTriggerAfterRace({
    triggerRowId: input.rowId,
    triggerId: input.triggerId,
    userId: input.organizationId ? null : input.userId,
    organizationId: input.organizationId,
  });
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'The trigger changed while it was being created. Please try again.',
  });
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

function assertCreatorWebhookSecretStrength(secret: string): void {
  if (!meetsCreatorWebhookSecretStrength(secret)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: CREATOR_WEBHOOK_SECRET_LENGTH_MESSAGE });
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
      if (ctx.scopedUtsBrowserSession === true) {
        const org = (await assertOrganizationExists(input.organizationId)).toLowerCase();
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
            await query('getSandboxSelectionOptions', sandboxSelectionInput(org, input.githubRepo))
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
      const sandboxSelection = await getSandboxSelection(
        ctx.user,
        input.organizationId,
        input.githubRepo
      );
      return {
        canSetSandboxAllocation: sandboxSelection?.enabled ?? false,
        sandboxSelection,
      };
    }),

  /**
   * List triggers for current user or organization.
   * Reads from PostgreSQL only (can't enumerate DOs).
   *
   * `withEditability` also answers, per organization row, whether this viewer
   * may write it — the question `get` answers for one trigger. That answer
   * depends on the execution identity the worker holds for a run-as-creator
   * trigger, so it costs one worker read per row, capped and isolated per row:
   * a worker failure leaves that row at what the viewer's role alone allows
   * rather than failing a list the database can serve. A surface that renders a
   * write control per row asks for it and the web list, which does not, keeps
   * its single database read. Without the flag an organization row reports
   * `canEdit: null` (unknown), never a guessed `false`.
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
      const limit = pLimit(TRIGGER_EDITABILITY_CONCURRENCY);
      const projectedRows: Promise<ProjectedTriggerListRow[]> = Promise.all(
        rows.map(row =>
          limit(async (): Promise<ProjectedTriggerListRow> => {
            if (organizationId === undefined) {
              return projectRow(row, true, null);
            }
            if (!readsEditability) {
              return projectRow(row, null, null);
            }
            // The worker client throws on a transient error. That is one row's
            // unknown execution identity, not a reason to fail a list the
            // database can serve, so it degrades exactly like `found: 'error'`
            // and keeps what the viewer's role alone allows.
            let executionUserId: string | null = null;
            try {
              const workerResult = await getWorkerTrigger(undefined, organizationId, row.triggerId);
              executionUserId =
                workerResult.found === true ? (workerResult.config.executionUserId ?? null) : null;
            } catch (error) {
              console.error('Worker request failed while reading list editability', {
                triggerId: row.triggerId,
                error: error instanceof Error ? error.message : String(error),
              });
            }
            const editability = triggerEditability(actorRole, executionUserId, userId);
            return projectRow(row, editability.canEdit, editability.canEditReason);
          })
        )
      );
      return projectedRows;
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
      await assertTriggerOwnership(userId, input.triggerId, input.organizationId);

      const workerResult = await getWorkerTrigger(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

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

      const executionUserId = workerResult.config.executionUserId ?? null;
      // A trigger of the viewer's own is always theirs to change.
      const { canEdit, canEditReason } = input.organizationId
        ? triggerEditability(actorRole, executionUserId, userId)
        : { canEdit: true, canEditReason: null };
      const canRun = !input.organizationId
        ? !executionUserId || executionUserId === userId
        : actorRole !== undefined &&
          TRIGGER_WRITE_ROLES.includes(actorRole) &&
          (!executionUserId || executionUserId === userId);

      return {
        ...workerResult.config,
        inboundUrl,
        canEdit,
        canEditReason,
        canRun,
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

      // Insert into PostgreSQL first - unique constraint is source of truth
      let dbRecord: typeof cloud_agent_webhook_triggers.$inferSelect;
      try {
        dbRecord = await withCurrentTriggerAccount(ctx, async tx => {
          const [inserted] = await tx
            .insert(cloud_agent_webhook_triggers)
            .values({
              trigger_id: input.triggerId,
              user_id: input.organizationId ? null : userId,
              organization_id: input.organizationId ?? null,
              execution_user_id: input.organizationId && input.runAsCreator ? userId : null,
              target_type: input.targetType,
              cloud_agent_session_id: input.cloudAgentSessionId ?? null,
              activation_mode: input.activationMode,
              kiloclaw_instance_id: input.kiloclawInstanceId ?? null,
              github_repo: input.githubRepo ?? null,
              is_active: true,
              profile_id: input.profileId ?? null,
              cron_expression: input.cronExpression ?? null,
              cron_timezone: input.cronTimezone ?? 'UTC',
            })
            .returning();
          if (!inserted) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR' });
          return inserted;
        });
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

      await ensureCreatedTriggerStillActive({
        rowId: dbRecord.id,
        triggerId: input.triggerId,
        userId: input.organizationId ? null : userId,
        organizationId: input.organizationId ?? null,
      });

      const inboundUrl = buildInboundUrl(
        input.organizationId ? undefined : userId,
        input.organizationId,
        input.triggerId
      );

      return {
        id: dbRecord.id,
        triggerId: input.triggerId,
        targetType: input.targetType,
        activationMode: input.activationMode,
        githubRepo: input.githubRepo ?? null,
        isActive: true,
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

      // Verify ownership via PostgreSQL
      const dbTrigger = await assertTriggerOwnership(userId, input.triggerId, input.organizationId);
      assertSkipIfRunningTarget(dbTrigger.target_type, input.skipIfRunning);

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

      let executionUserId: string | null = null;
      if (input.organizationId) {
        executionUserId = await getOrganizationTriggerExecutionUserId(
          input.organizationId,
          input.triggerId,
          dbTrigger.id
        );
        assertCanEditExecutionUserTrigger(executionUserId, userId, actorRole, isDeactivationOnly);
        if (executionUserId && input.webhookAuth?.secret) {
          assertCreatorWebhookSecretStrength(input.webhookAuth.secret);
        }
      }

      if (dbTrigger.target_type === 'cloud_agent_chat' && !isDeactivationOnly) {
        if (input.organizationId && !executionUserId) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: triggerChatRequiresCreator });
        }
        if (hasExistingChatWorkspaceSettings(input)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: existingChatWorkspaceSettingsError });
        }
        await assertExistingChatTarget(
          dbTrigger.cloud_agent_session_id,
          executionUserId ?? userId,
          input.organizationId
        );
      }

      if (input.sandboxAllocation !== undefined && dbTrigger.target_type === 'kiloclaw_chat') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Sandbox allocation is not applicable for KiloClaw Chat triggers',
        });
      }

      if (input.environmentId != null && dbTrigger.target_type === 'kiloclaw_chat') {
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
          dbTrigger.github_repo ?? undefined
        );
      }

      if (
        input.bodySchema != null &&
        (dbTrigger.target_type === 'kiloclaw_chat' || dbTrigger.activation_mode !== 'webhook')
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
        if (!dbTrigger.github_repo) {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Environment selection requires a GitHub repository',
          });
        }
        await assertEnvironmentOwnershipAndRepository(
          userId,
          input.organizationId,
          input.environmentId,
          dbTrigger.github_repo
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
      const isScheduledTrigger = dbTrigger.activation_mode === 'scheduled';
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

      await db.transaction(async tx => {
        await assertTriggerAccountCurrent(tx, ctx);
      });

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

      try {
        await withCurrentTriggerAccount(ctx, async tx => {
          await tx
            .update(cloud_agent_webhook_triggers)
            .set({
              ...(input.isActive !== undefined ? { is_active: input.isActive } : {}),
              ...(input.organizationId ? { execution_user_id: executionUserId } : {}),
              ...(input.profileId !== undefined ? { profile_id: input.profileId } : {}),
              ...(isScheduledTrigger && input.cronExpression !== undefined
                ? { cron_expression: input.cronExpression }
                : {}),
              ...(isScheduledTrigger && input.cronTimezone !== undefined
                ? { cron_timezone: input.cronTimezone }
                : {}),
              updated_at: new Date().toISOString(),
            })
            .where(eq(cloud_agent_webhook_triggers.id, dbTrigger.id));
        });
      } catch (error) {
        if (
          error instanceof TRPCError &&
          error.code === 'UNAUTHORIZED' &&
          (dbTrigger.organization_id === null || executionUserId === userId)
        ) {
          await cleanupTriggerAfterRace({
            triggerRowId: dbTrigger.id,
            triggerId: input.triggerId,
            userId: dbTrigger.organization_id ? null : dbTrigger.user_id,
            organizationId: dbTrigger.organization_id,
          });
        }
        throw error;
      }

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
        ...workerResult.config,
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
      await assertTriggerOwnership(userId, input.triggerId, input.organizationId);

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
});
