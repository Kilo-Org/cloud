import 'server-only';

import {
  CODE_REVIEW_CANCELLATION_MESSAGES,
  type CancelReviewTerminalReason,
} from '@kilocode/app-shared/code-review';
import { and, eq, isNull } from 'drizzle-orm';
import { agent_configs, organizations, platform_integrations } from '@kilocode/db/schema';
import { CodeReviewAgentConfigSchema } from '@kilocode/db/schema-types';
import {
  BitbucketWorkspaceSlugSchema,
  CachedBitbucketRepositoryListSchema,
} from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type { CancelledReviewRow } from '@/lib/code-reviews/db/code-reviews';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import { settleCodeReviewLedgerRow } from '@/lib/code-reviews/code-review-ledger';
import {
  getBitbucketWorkspaceIdentity,
  isEligibleBitbucketWorkspaceIntegration,
} from './workspace-integration-eligibility';

export type SelectedBitbucketRepository = {
  uuid: string;
  fullName: string;
};

export type CurrentBitbucketLifecycleSelection = {
  selectedRepository: SelectedBitbucketRepository;
  config: ReturnType<typeof CodeReviewAgentConfigSchema.parse>;
};

export type BitbucketLifecycleSelectionInput = {
  organizationId: string;
  integrationId: string;
  workspaceUuid: string;
  workspaceSlug: string;
  repositoryUuid: string;
  repositoryFullName: string;
};

export function selectedRepositoryFromParsedConfig(
  integrationRepositories: unknown,
  config: ReturnType<typeof CodeReviewAgentConfigSchema.parse>,
  workspaceSlug: string,
  repositoryUuid: string
): SelectedBitbucketRepository | null {
  if (
    config.repository_selection_mode !== 'selected' ||
    !config.selected_repository_ids?.includes(repositoryUuid)
  ) {
    return null;
  }

  const repositories = CachedBitbucketRepositoryListSchema.safeParse(integrationRepositories);
  if (!repositories.success) return null;
  const repository = repositories.data.find(candidate => candidate.id === repositoryUuid);
  if (!repository) return null;

  const [repositoryWorkspace, repositorySlug, extraSegment] = repository.full_name.split('/');
  if (
    repositoryWorkspace !== workspaceSlug ||
    !repositorySlug ||
    extraSegment !== undefined ||
    !BitbucketWorkspaceSlugSchema.safeParse(repositorySlug).success
  ) {
    return null;
  }

  return { uuid: repository.id, fullName: repository.full_name };
}

export function selectedRepositoryFromConfig(
  integrationRepositories: unknown,
  configValue: unknown,
  workspaceSlug: string,
  repositoryUuid: string
): SelectedBitbucketRepository | null {
  const config = CodeReviewAgentConfigSchema.safeParse(configValue);
  if (!config.success) return null;
  return selectedRepositoryFromParsedConfig(
    integrationRepositories,
    config.data,
    workspaceSlug,
    repositoryUuid
  );
}

export async function selectedRepositoryFromCurrentLifecycleState(
  tx: DrizzleTransaction,
  input: BitbucketLifecycleSelectionInput
): Promise<CurrentBitbucketLifecycleSelection | null> {
  const [organization] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(and(eq(organizations.id, input.organizationId), isNull(organizations.deleted_at)))
    .limit(1);
  if (!organization) return null;

  const [integration] = await tx
    .select()
    .from(platform_integrations)
    .where(eq(platform_integrations.id, input.integrationId))
    .limit(1);
  const currentWorkspace = getBitbucketWorkspaceIdentity(integration);
  if (
    !integration ||
    !currentWorkspace ||
    !isEligibleBitbucketWorkspaceIntegration(integration, input.organizationId) ||
    currentWorkspace.uuid !== input.workspaceUuid ||
    currentWorkspace.slug !== input.workspaceSlug
  ) {
    return null;
  }

  const [config] = await tx
    .select()
    .from(agent_configs)
    .where(
      and(
        eq(agent_configs.owned_by_organization_id, input.organizationId),
        eq(agent_configs.agent_type, 'code_review'),
        eq(agent_configs.platform, 'bitbucket')
      )
    )
    .limit(1);
  if (!config?.is_enabled) return null;

  const parsedConfig = CodeReviewAgentConfigSchema.safeParse(config.config);
  if (!parsedConfig.success) return null;

  const selectedRepository = selectedRepositoryFromParsedConfig(
    integration.repositories,
    parsedConfig.data,
    currentWorkspace.slug,
    input.repositoryUuid
  );
  if (selectedRepository?.fullName !== input.repositoryFullName) return null;
  return { selectedRepository, config: parsedConfig.data };
}

export function bitbucketPullRequestLockKey(input: {
  ownerType: 'org';
  ownerId: string;
  integrationId: string;
  repositoryUuid: string;
  pullRequestId: number;
}): string {
  return [
    'bitbucket-code-review',
    input.ownerType,
    input.ownerId,
    input.integrationId,
    input.repositoryUuid,
    input.pullRequestId,
  ].join(':');
}

export async function interruptCancelledReviews(
  cancelledReviews: CancelledReviewRow[],
  options?: {
    message?: string;
    terminalReason?: CancelReviewTerminalReason;
  }
): Promise<void> {
  const message = options?.message ?? CODE_REVIEW_CANCELLATION_MESSAGES.bitbucketPullRequestChanged;
  const terminalReason = options?.terminalReason ?? 'superseded';
  await Promise.allSettled(
    cancelledReviews
      .filter(review => review.prevStatus === 'queued' || review.prevStatus === 'running')
      .map(review =>
        codeReviewWorkerClient.cancelReview(
          review.id,
          message,
          review.latestActiveAttemptId ?? undefined,
          terminalReason
        )
      )
  );
}

export async function settleCancelledReviews(
  cancelledReviews: CancelledReviewRow[]
): Promise<void> {
  for (const review of cancelledReviews) {
    await settleCodeReviewLedgerRow({
      reviewId: review.id,
      status: 'cancelled',
      terminalReason: 'superseded',
      triggerSource: review.triggerSource,
    });
  }
}
