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
  gitLabSelectionEntries,
  parseGitLabManualRepositoryId,
  parseLegacyGitLabProjectId,
} from '@/lib/code-reviews/core/repository-selection';
import {
  classifyCodeReviewActionRequiredFailure,
  isRepositoryCloneTimeoutMessage,
  normalizeGitLabProjectPath,
} from '@kilocode/app-shared/code-review';
import { readGitLabInstanceUrlFromMetadata } from '@/lib/integrations/platforms/gitlab/instance-url';
import {
  CODE_REVIEW_ACTION_REQUIRED_REASONS,
  CODE_REVIEW_ACTION_REQUIRED_RUNTIME_STATE_KEY,
  type CodeReviewActionRequiredReason,
  type CodeReviewActionRequiredState,
  buildGitLabProjectAccessTokenSettingsUrl,
  getCodeReviewActionRequiredCopy,
  getCodeReviewActionRequiredRecoveryHref,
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
  projectPath: z.string().optional(),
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

type PersistActionRequiredDisableResult = {
  shouldSendEmail: boolean;
  projectPath?: string;
  projectUrl?: string;
};

type GitLabProjectResolution = {
  projectId: number | null;
  reviewRepoFullName?: string;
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

async function resolveGitLabProject(
  args: Pick<
    PersistActionRequiredDisableArgs,
    'platform' | 'reason' | 'reviewId' | 'platformProjectId'
  >
): Promise<GitLabProjectResolution> {
  if (args.platform !== 'gitlab' || args.reason !== 'gitlab_project_access_required') {
    return { projectId: null };
  }

  let projectId =
    args.platformProjectId !== undefined && args.platformProjectId !== null
      ? parseLegacyGitLabProjectId(args.platformProjectId)
      : null;
  let reviewRepoFullName: string | undefined;

  const reviewId = args.reviewId;
  if (reviewId && UUID_PATTERN.test(reviewId)) {
    const [review] = await db
      .select({
        platformProjectId: cloud_agent_code_reviews.platform_project_id,
        repoFullName: cloud_agent_code_reviews.repo_full_name,
      })
      .from(cloud_agent_code_reviews)
      .where(eq(cloud_agent_code_reviews.id, reviewId))
      .limit(1);

    if (projectId === null) {
      projectId = parseLegacyGitLabProjectId(review?.platformProjectId);
    }
    reviewRepoFullName = review?.repoFullName;
  }

  return { projectId, reviewRepoFullName };
}

function readGitLabProjectPathFromConfig(config: unknown, projectId: number): string | undefined {
  const { manuallyAdded } = gitLabSelectionEntries(config);
  for (const entry of manuallyAdded) {
    if (parseGitLabManualRepositoryId(entry) !== projectId) continue;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue;
    const projectPath = normalizeGitLabProjectPath(Reflect.get(entry, 'full_name'));
    if (projectPath) return projectPath;
  }
  return undefined;
}

function parseGitLabProjectPathFromErrorMessage(errorMessage?: string): string | undefined {
  if (!errorMessage) return undefined;
  const patterns = [
    /\bon\s+project\s+([A-Za-z0-9][A-Za-z0-9._/-]*)/i,
    /\bon\s+([A-Za-z0-9][A-Za-z0-9._/-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)/i,
    /\bfor\s+project\s+([A-Za-z0-9][A-Za-z0-9._/-]*\/[A-Za-z0-9][A-Za-z0-9._-]*)/i,
  ];
  for (const pattern of patterns) {
    const match = errorMessage.match(pattern);
    const projectPath = normalizeGitLabProjectPath(match?.[1]?.replace(/[.,;:]+$/, ''));
    if (projectPath) return projectPath;
  }
  return undefined;
}

async function resolveGitLabProjectAccessTokenUrl(
  owner: Owner,
  projectPath: string,
  tx: DrizzleTransaction
): Promise<string | undefined> {
  try {
    const integration = await getIntegrationForOwner(owner, 'gitlab', undefined, tx);
    const instanceUrl = readGitLabInstanceUrlFromMetadata(integration?.metadata);
    return buildGitLabProjectAccessTokenSettingsUrl(instanceUrl, projectPath);
  } catch {
    return undefined;
  }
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
  if (href.startsWith('mailto:')) return href;
  try {
    const url = new URL(href);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      return href;
    }
  } catch {
    // Internal recovery routes are relative paths.
  }
  return `${NEXTAUTH_URL}${href}`;
}

async function sendActionRequiredEmailNotifications(
  owner: Owner,
  platform: CodeReviewPlatform,
  reason: CodeReviewActionRequiredReason,
  project?: { projectPath?: string; projectUrl?: string }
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

  const copy = getCodeReviewActionRequiredCopy(reason, project?.projectPath);
  const recoveryHref = getCodeReviewActionRequiredRecoveryHref(
    reason,
    owner.type === 'org' ? owner.id : undefined,
    undefined,
    project?.projectUrl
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
  const copy = getCodeReviewActionRequiredCopy(args.reason);
  const gitLabProject = await resolveGitLabProject(args);
  const gitLabProjectId = gitLabProject.projectId;
  const removedGitLabProjectCleanups: RemovedGitLabProjectCleanup[] = [];

  const result = await db.transaction(async tx => {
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

    const resolvedProjectPath =
      args.platform === 'gitlab' && args.reason === 'gitlab_project_access_required'
        ? ((gitLabProjectId !== null
            ? readGitLabProjectPathFromConfig(config.config, gitLabProjectId)
            : undefined) ??
          normalizeGitLabProjectPath(gitLabProject.reviewRepoFullName) ??
          parseGitLabProjectPathFromErrorMessage(args.errorMessage))
        : undefined;
    const existingProjectPath =
      existingState?.reason === args.reason ? existingState.projectPath : undefined;
    const projectPath =
      resolvedProjectPath ??
      (existingProjectPath ? normalizeGitLabProjectPath(existingProjectPath) : undefined);
    const projectUrl =
      (projectPath
        ? await resolveGitLabProjectAccessTokenUrl(args.owner, projectPath, tx)
        : undefined) ??
      (existingState?.reason === args.reason ? existingState.projectUrl : undefined);
    const stateCopy = projectPath
      ? getCodeReviewActionRequiredCopy(args.reason, projectPath)
      : copy;

    const nextState: CodeReviewActionRequiredState = {
      reason: args.reason,
      detectedAt:
        existingState?.reason === args.reason && existingState.detectedAt
          ? existingState.detectedAt
          : now,
      lastSeenAt: now,
      ...(args.reviewId ? { triggeringReviewId: args.reviewId } : {}),
      lastErrorMessage: stateCopy.description,
      ...(projectPath ? { projectPath } : {}),
      ...(projectUrl ? { projectUrl } : {}),
      ...(!shouldSendEmail && existingState?.emailSentAt
        ? { emailSentAt: existingState.emailSentAt }
        : {}),
    };

    await updateActionRequiredRuntimeState(tx, conditions, nextState);

    return { shouldSendEmail, projectPath, projectUrl };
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
      { projectPath: result.projectPath, projectUrl: result.projectUrl }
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
