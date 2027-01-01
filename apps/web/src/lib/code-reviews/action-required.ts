import * as z from 'zod';
import { captureException } from '@sentry/nextjs';
import { and, eq, type SQL } from 'drizzle-orm';
import { agent_configs, cloud_agent_code_reviews } from '@kilocode/db/schema';
import { db, sql, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { sendCodeReviewDisabledEmail } from '@kilocode/web-shared/lib/email';
import { getOrganizationMembers } from '@kilocode/web-shared/lib/organizations/organizations';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import {
  GITLAB_FORGE_GRANT_METADATA_KEY,
  readGitLabForgeGrantBinding,
} from '@kilocode/worker-utils/gitlab-credential';
import { lockAgentConfigForOwner } from '@/lib/agent-config/db/agent-config-lock';
import { getIntegrationForOwner } from '@/lib/integrations/db/platform-integrations';
import {
  mutateGitLabMetadataInTransaction,
  readGitLabMetadataInTransaction,
} from '@/lib/integrations/platforms/gitlab/metadata-mutation';
import { cleanupManagedGitLabWebhooksForOwner } from '@/lib/integrations/platforms/gitlab/reconcile-stored-webhooks';
import type { Owner } from '@/lib/code-reviews/core';
import type { CodeReviewPlatform } from '@/lib/code-reviews/core/schemas';
import {
  parseGitLabManualRepositoryId,
  parseLegacyGitLabProjectId,
} from '@/lib/code-reviews/core/repository-selection';
import {
  classifyCodeReviewActionRequiredFailure,
  isRepositoryCloneTimeoutMessage,
} from '@kilocode/app-shared/code-review';
import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY,
  type CodeReviewActionRequiredProjectContext,
  type CodeReviewActionRequiredReason,
  type CodeReviewActionRequiredState,
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
  getGitLabProjectUrlFromReviewUrl,
  isCodeReviewActionRequiredReason,
} from './action-required-shared';

export type { CodeReviewActionRequiredReason, CodeReviewActionRequiredState };
export {
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
  isCodeReviewActionRequiredReason,
};
export { classifyCodeReviewActionRequiredFailure };

const CodeReviewActionRequiredStateSchema = z.object({
  reason: z.enum(CODE_REVIEW_ACTION_REQUIRED_REASONS),
  detectedAt: z.string(),
  lastSeenAt: z.string(),
  triggeringReviewId: z.string().optional(),
  lastErrorMessage: z.string(),
  emailSentAt: z.string().optional(),
  projectFullName: z.string().optional(),
  projectUrl: z.string().optional(),
});

type AgentConfigWithRuntimeState = {
  runtime_state?: Record<string, unknown> | null;
};

type DisableCodeReviewForActionRequiredFailureArgs = {
  owner: Owner;
  platform: CodeReviewPlatform;
  reviewId?: string;
  platformProjectId?: number | string | null;
  reason: CodeReviewActionRequiredReason;
  errorMessage: string;
};

type DisableCodeReviewForRepeatedCloneTimeoutsTodayArgs = {
  owner: Owner;
  platform: CodeReviewPlatform;
  reviewId: string;
  errorMessage?: string | null;
};

type MarkActionRequiredEmailSentArgs = {
  owner: Owner;
  platform: CodeReviewPlatform;
  reason: CodeReviewActionRequiredReason;
  sentAt: string;
};

type PersistActionRequiredDisableArgs = {
  owner: Owner;
  platform: CodeReviewPlatform;
  reviewId?: string;
  platformProjectId?: number | string | null;
  reason: CodeReviewActionRequiredReason;
  errorMessage?: string;
};

type ResolvedGitLabProjectInfo = {
  projectId: number | null;
  projectFullName?: string;
  projectUrl?: string;
};

type PersistActionRequiredDisableResult = {
  shouldSendEmail: boolean;
  projectContext?: CodeReviewActionRequiredProjectContext;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function removeProjectFromGitLabSelection(
  config: unknown,
  projectId: number
): { nextConfig: Record<string, unknown>; removed: boolean } | null {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return null;
  const record = config as Record<string, unknown>;
  const selected = Array.isArray(record.selected_repository_ids)
    ? record.selected_repository_ids
    : null;
  const manuallyAdded = Array.isArray(record.manually_added_repositories)
    ? record.manually_added_repositories
    : null;

  const remainingProjectIds = new Set<number>();
  let removed = false;

  const nextSelected = selected?.filter(entry => {
    const id = parseLegacyGitLabProjectId(entry);
    if (id === projectId) {
      removed = true;
      return false;
    }
    if (id !== null) remainingProjectIds.add(id);
    return true;
  });

  const nextManuallyAdded = manuallyAdded?.filter(entry => {
    const id = parseGitLabManualRepositoryId(entry);
    if (id === projectId) {
      removed = true;
      return false;
    }
    if (id !== null) remainingProjectIds.add(id);
    return true;
  });

  if (remainingProjectIds.size === 0) return null;

  return {
    nextConfig: {
      ...record,
      ...(nextSelected ? { selected_repository_ids: nextSelected } : {}),
      ...(nextManuallyAdded ? { manually_added_repositories: nextManuallyAdded } : {}),
    },
    removed,
  };
}

async function updateGitLabForgeGrantBindingForProjectRemoval(
  tx: DrizzleTransaction,
  owner: Owner,
  input: {
    configId: string;
    previousRevision: number;
    nextRevision: number;
    removedProjectId: number;
  }
): Promise<void> {
  const integration = await getIntegrationForOwner(owner, 'gitlab', 'active', tx);
  if (!integration) return;
  const metadata = await readGitLabMetadataInTransaction(tx, integration.id);
  const binding = readGitLabForgeGrantBinding(metadata);
  if (
    !binding ||
    binding.config_id !== input.configId ||
    binding.config_revision !== input.previousRevision
  ) {
    return;
  }
  const projects = { ...binding.projects };
  delete projects[String(input.removedProjectId)];
  await mutateGitLabMetadataInTransaction(tx, integration.id, {
    set: {
      [GITLAB_FORGE_GRANT_METADATA_KEY]: {
        ...binding,
        config_revision: input.nextRevision,
        projects,
      },
    },
  });
}

type RemovedGitLabProjectCleanup = {
  projectId: number;
  agentConfigId: string;
  configRevision: number;
};

function normalizeGitLabProjectFullName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function getGitLabProjectFullNameFromErrorMessage(errorMessage?: string): string | undefined {
  if (!errorMessage) return undefined;
  const patterns = [
    /GitLab code review on ([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)/,
    /Maintainer role or higher on project ([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(errorMessage);
    const fullName = normalizeGitLabProjectFullName(match?.[1]?.replace(/\.+$/, ''));
    if (fullName) return fullName;
  }
  return undefined;
}

function getGitLabProjectFullNameFromSelection(
  config: unknown,
  projectId: number | null
): string | undefined {
  if (typeof config !== 'object' || config === null || Array.isArray(config)) return undefined;
  const record = config as Record<string, unknown>;
  const entries = [
    ...(Array.isArray(record.selected_repository_ids) ? record.selected_repository_ids : []),
    ...(Array.isArray(record.manually_added_repositories)
      ? record.manually_added_repositories
      : []),
  ];
  const projects = new Map<string, string | undefined>();
  for (const entry of entries) {
    const isObject = typeof entry === 'object' && entry !== null && !Array.isArray(entry);
    const id = isObject
      ? parseLegacyGitLabProjectId(Reflect.get(entry, 'id'))
      : parseLegacyGitLabProjectId(entry);
    const fullName = isObject
      ? normalizeGitLabProjectFullName(Reflect.get(entry, 'full_name'))
      : undefined;
    if (projectId !== null) {
      if (id === projectId && fullName) return fullName;
      continue;
    }
    const key = id !== null ? `id:${id}` : fullName ? `name:${fullName.toLowerCase()}` : null;
    if (!key) continue;
    if (!projects.has(key) || (!projects.get(key) && fullName)) {
      projects.set(key, fullName);
    }
  }
  if (projectId !== null || projects.size !== 1) return undefined;
  return [...projects.values()][0];
}

async function resolveGitLabProjectInfo(
  args: Pick<
    PersistActionRequiredDisableArgs,
    'owner' | 'platform' | 'reason' | 'reviewId' | 'platformProjectId'
  >
): Promise<ResolvedGitLabProjectInfo> {
  if (args.platform !== 'gitlab' || args.reason !== 'gitlab_project_access_required') {
    return { projectId: null };
  }

  let review: {
    platformProjectId: number | null;
    repoFullName: string;
    prUrl: string;
  } | null = null;
  const reviewId = args.reviewId;
  if (reviewId && UUID_PATTERN.test(reviewId)) {
    const [row] = await db
      .select({
        platformProjectId: cloud_agent_code_reviews.platform_project_id,
        repoFullName: cloud_agent_code_reviews.repo_full_name,
        prUrl: cloud_agent_code_reviews.pr_url,
      })
      .from(cloud_agent_code_reviews)
      .where(
        and(
          eq(cloud_agent_code_reviews.id, reviewId),
          eq(cloud_agent_code_reviews.platform, args.platform),
          args.owner.type === 'org'
            ? eq(cloud_agent_code_reviews.owned_by_organization_id, args.owner.id)
            : eq(cloud_agent_code_reviews.owned_by_user_id, args.owner.id)
        )
      )
      .limit(1);
    review = row ?? null;
  }

  const projectId =
    args.platformProjectId !== undefined && args.platformProjectId !== null
      ? parseLegacyGitLabProjectId(args.platformProjectId)
      : parseLegacyGitLabProjectId(review?.platformProjectId);

  return {
    projectId,
    projectFullName: normalizeGitLabProjectFullName(review?.repoFullName),
    projectUrl: getGitLabProjectUrlFromReviewUrl(review?.prUrl),
  };
}

export function getCodeReviewActionRequiredState(
  config: AgentConfigWithRuntimeState | null | undefined
): CodeReviewActionRequiredState | null {
  const runtimeState = config?.runtime_state;
  if (!runtimeState) return null;

  const parsed = CodeReviewActionRequiredStateSchema.safeParse(
    runtimeState[CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY]
  );

  return parsed.success ? parsed.data : null;
}

function ownerConditions(owner: Pick<Owner, 'type' | 'id'>, platform: CodeReviewPlatform): SQL[] {
  return [
    eq(agent_configs.agent_type, 'code_review'),
    eq(agent_configs.platform, platform),
    owner.type === 'org'
      ? eq(agent_configs.owned_by_organization_id, owner.id)
      : eq(agent_configs.owned_by_user_id, owner.id),
  ];
}

async function updateActionRequiredRuntimeState(
  tx: DrizzleTransaction,
  conditions: SQL[],
  state: CodeReviewActionRequiredState
): Promise<void> {
  await tx
    .update(agent_configs)
    .set({
      is_enabled: false,
      runtime_state: sql`jsonb_set(COALESCE(${agent_configs.runtime_state}, '{}'::jsonb), '{${sql.raw(CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY)}}', ${JSON.stringify(state)}::jsonb, true)`,
      updated_at: new Date().toISOString(),
    })
    .where(and(...conditions));
}

async function getRecipientEmails(owner: Owner): Promise<string[]> {
  if (owner.type === 'user') {
    const user = await findUserById(owner.id);
    return user?.google_user_email ? [user.google_user_email] : [];
  }

  const members = await getOrganizationMembers(owner.id);
  return [
    ...new Set(
      members
        .filter(member => member.status === 'active' && member.role === 'owner')
        .map(member => member.email)
    ),
  ];
}

function toEmailRecoveryUrl(href: string): string {
  if (href.startsWith('mailto:') || /^https?:\/\//i.test(href)) return href;
  return `${NEXTAUTH_URL}${href}`;
}

async function sendActionRequiredEmailNotifications(
  owner: Owner,
  platform: CodeReviewPlatform,
  reason: CodeReviewActionRequiredReason,
  projectContext?: CodeReviewActionRequiredProjectContext
): Promise<boolean> {
  const recipients = await getRecipientEmails(owner);
  if (recipients.length === 0) {
    logExceptInTest('[code-review-action-required] No notification recipients found', {
      ownerType: owner.type,
      ownerId: owner.id,
      platform,
      reason,
    });
    return false;
  }

  const copy = getCodeReviewActionRequiredCopy(reason, projectContext);
  const recoveryHref = getCodeReviewActionRequiredRecoveryHref(
    reason,
    owner.type === 'org' ? owner.id : undefined,
    undefined,
    projectContext
  );
  const recoveryUrl = toEmailRecoveryUrl(recoveryHref);

  const results = await Promise.all(
    recipients.map(recipient =>
      sendCodeReviewDisabledEmail(recipient, {
        reason: copy.emailReason,
        recoveryUrl,
        recoveryLabel: copy.recoveryLabel,
      })
    )
  );

  const failedCount = results.filter(result => !result.sent).length;
  if (failedCount > 0) {
    const error = new Error('Failed to send Code Reviewer disabled email');
    logExceptInTest('[code-review-action-required] Email notification failed', {
      ownerType: owner.type,
      ownerId: owner.id,
      platform,
      reason,
      failedCount,
      recipientCount: recipients.length,
    });
    captureException(error, {
      tags: { source: 'code-review-action-required-email' },
      extra: {
        ownerType: owner.type,
        ownerId: owner.id,
        platform,
        reason,
        failedCount,
        recipientCount: recipients.length,
      },
    });
    return false;
  }

  return true;
}

async function markActionRequiredEmailSent(args: MarkActionRequiredEmailSentArgs): Promise<void> {
  await db.transaction(async tx => {
    await lockAgentConfigForOwner(tx, args.owner, 'code_review', args.platform);

    const conditions = ownerConditions(args.owner, args.platform);
    const [config] = await tx
      .select()
      .from(agent_configs)
      .where(and(...conditions))
      .for('update')
      .limit(1);

    if (!config) {
      throw new Error(
        `Code Review agent config not found for owner ${args.owner.type}:${args.owner.id} on ${args.platform}`
      );
    }

    const existingState = getCodeReviewActionRequiredState(config);
    if (!existingState || existingState.reason !== args.reason || existingState.emailSentAt) return;

    await updateActionRequiredRuntimeState(tx, conditions, {
      ...existingState,
      emailSentAt: args.sentAt,
    });
  });
}

async function persistActionRequiredDisable(
  args: PersistActionRequiredDisableArgs
): Promise<PersistActionRequiredDisableResult> {
  const gitLabProjectInfo = await resolveGitLabProjectInfo(args);
  const gitLabProjectId = gitLabProjectInfo.projectId;
  const removedGitLabProjectCleanups: RemovedGitLabProjectCleanup[] = [];

  const result = await db.transaction(async (tx): Promise<PersistActionRequiredDisableResult> => {
    await lockAgentConfigForOwner(tx, args.owner, 'code_review', args.platform);

    const conditions = ownerConditions(args.owner, args.platform);
    const [config] = await tx
      .select()
      .from(agent_configs)
      .where(and(...conditions))
      .for('update')
      .limit(1);

    if (!config) {
      logExceptInTest('[code-review-action-required] Agent config not found', {
        ownerType: args.owner.type,
        ownerId: args.owner.id,
        platform: args.platform,
        reason: args.reason,
        reviewId: args.reviewId,
      });
      throw new Error(
        `Code Review agent config not found for owner ${args.owner.type}:${args.owner.id} on ${args.platform}`
      );
    }

    if (
      args.platform === 'gitlab' &&
      args.reason === 'gitlab_project_access_required' &&
      gitLabProjectId !== null
    ) {
      const scopedSelection = removeProjectFromGitLabSelection(config.config, gitLabProjectId);
      if (scopedSelection) {
        if (scopedSelection.removed) {
          const nextRevision = config.config_revision + 1;
          await tx
            .update(agent_configs)
            .set({
              config: scopedSelection.nextConfig,
              config_revision: nextRevision,
              updated_at: new Date().toISOString(),
            })
            .where(and(...conditions));
          await updateGitLabForgeGrantBindingForProjectRemoval(tx, args.owner, {
            configId: config.id,
            previousRevision: config.config_revision,
            nextRevision,
            removedProjectId: gitLabProjectId,
          });
          removedGitLabProjectCleanups.push({
            projectId: gitLabProjectId,
            agentConfigId: config.id,
            configRevision: nextRevision,
          });
        }
        return { shouldSendEmail: false };
      }
    }

    const now = new Date().toISOString();
    const existingState = getCodeReviewActionRequiredState(config);
    const shouldSendEmail =
      !existingState || existingState.reason !== args.reason || !existingState.emailSentAt;
    const isGitLabProjectAccessFailure =
      args.platform === 'gitlab' && args.reason === 'gitlab_project_access_required';
    const freshProjectFullName = isGitLabProjectAccessFailure
      ? (gitLabProjectInfo.projectFullName ??
        getGitLabProjectFullNameFromErrorMessage(args.errorMessage) ??
        getGitLabProjectFullNameFromSelection(config.config, gitLabProjectId))
      : undefined;
    const projectFullName =
      freshProjectFullName ??
      (isGitLabProjectAccessFailure && existingState?.reason === args.reason
        ? existingState.projectFullName
        : undefined);
    const canReuseExistingProjectUrl =
      existingState?.reason === args.reason &&
      (freshProjectFullName === undefined ||
        (existingState.projectFullName !== undefined &&
          existingState.projectFullName === freshProjectFullName));
    const projectUrl = isGitLabProjectAccessFailure
      ? (gitLabProjectInfo.projectUrl ??
        (canReuseExistingProjectUrl ? existingState.projectUrl : undefined))
      : undefined;
    const projectContext: CodeReviewActionRequiredProjectContext | undefined =
      projectFullName || projectUrl
        ? {
            ...(projectFullName ? { projectFullName } : {}),
            ...(projectUrl ? { projectUrl } : {}),
          }
        : undefined;

    const nextState: CodeReviewActionRequiredState = {
      reason: args.reason,
      detectedAt:
        existingState?.reason === args.reason && existingState.detectedAt
          ? existingState.detectedAt
          : now,
      lastSeenAt: now,
      ...(args.reviewId ? { triggeringReviewId: args.reviewId } : {}),
      lastErrorMessage: getCodeReviewActionRequiredCopy(args.reason, projectContext).description,
      ...(!shouldSendEmail && existingState?.emailSentAt
        ? { emailSentAt: existingState.emailSentAt }
        : {}),
      ...(projectFullName ? { projectFullName } : {}),
      ...(projectUrl ? { projectUrl } : {}),
    };

    await updateActionRequiredRuntimeState(tx, conditions, nextState);

    return { shouldSendEmail, projectContext };
  });

  for (const cleanup of removedGitLabProjectCleanups) {
    try {
      await cleanupManagedGitLabWebhooksForOwner({
        owner: args.owner,
        userId: args.owner.userId,
        agentConfigId: cleanup.agentConfigId,
        expectedConfigRevision: cleanup.configRevision,
        projectIds: [cleanup.projectId],
      });
    } catch (error) {
      logExceptInTest('[code-review-action-required] Failed to clean up removed GitLab webhook', {
        ownerType: args.owner.type,
        ownerId: args.owner.id,
        projectId: cleanup.projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return result;
}

async function sendAndMarkActionRequiredEmailNotifications(
  args: PersistActionRequiredDisableArgs,
  result: PersistActionRequiredDisableResult
): Promise<void> {
  if (!result.shouldSendEmail) return;

  try {
    const sent = await sendActionRequiredEmailNotifications(
      args.owner,
      args.platform,
      args.reason,
      result.projectContext
    );
    if (sent) {
      await markActionRequiredEmailSent({
        owner: args.owner,
        platform: args.platform,
        reason: args.reason,
        sentAt: new Date().toISOString(),
      });
    }
  } catch (error) {
    logExceptInTest('[code-review-action-required] Failed to send notification email', {
      ownerType: args.owner.type,
      ownerId: args.owner.id,
      platform: args.platform,
      reason: args.reason,
      reviewId: args.reviewId,
    });
    captureException(error, {
      tags: { source: 'code-review-action-required-email' },
      extra: {
        ownerType: args.owner.type,
        ownerId: args.owner.id,
        platform: args.platform,
        reason: args.reason,
        reviewId: args.reviewId,
      },
    });
  }
}

export async function disableCodeReviewForActionRequiredFailure(
  args: DisableCodeReviewForActionRequiredFailureArgs
): Promise<void> {
  const result = await persistActionRequiredDisable(args);
  await sendAndMarkActionRequiredEmailNotifications(args, result);
}

export async function disableCodeReviewForRepeatedCloneTimeoutsToday(
  args: DisableCodeReviewForRepeatedCloneTimeoutsTodayArgs
): Promise<CodeReviewActionRequiredReason | null> {
  if (!isRepositoryCloneTimeoutMessage(args.errorMessage)) return null;

  // Temporarily disabled until after focus week: this is too sensitive to
  // GitHub clone outages and could disable many cloud reviews at once.
  return null;
}
