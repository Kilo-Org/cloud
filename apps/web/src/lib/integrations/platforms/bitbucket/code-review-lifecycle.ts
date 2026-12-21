import 'server-only';

import { z } from 'zod';
import { and, eq } from 'drizzle-orm';
import { agent_configs, platform_integrations } from '@kilocode/db/schema';
import { CodeReviewAgentConfigSchema } from '@kilocode/db/schema-types';
import { BITBUCKET_MAX_REPOSITORY_ITEMS } from '@kilocode/worker-utils/bitbucket-workspace-access-token';
import { type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { type CancelledReviewRow } from '@/lib/code-reviews/db/code-reviews';
import { codeReviewWorkerClient } from '@/lib/code-reviews/client/code-review-worker-client';
import { settleCodeReviewLedgerRow } from '@/lib/code-reviews/code-review-ledger';

export const CanonicalUuidSchema = z
  .string()
  .uuid()
  .refine(value => value === value.toLowerCase());
export const WorkspaceSlugSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[a-z0-9][a-z0-9_.-]*$/);
const CachedRepositorySchema = z
  .object({
    id: CanonicalUuidSchema,
    full_name: z.string().min(3).max(511),
  })
  .passthrough();

export type SelectedRepository = {
  uuid: string;
  fullName: string;
};

export type CurrentLifecycleSelection = {
  selectedRepository: SelectedRepository;
  config: z.infer<typeof CodeReviewAgentConfigSchema>;
};

export function normalizeBitbucketUuid(value: string | null): string | null {
  if (!value) return null;
  const withoutBraces = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
  const parsed = CanonicalUuidSchema.safeParse(withoutBraces.toLowerCase());
  return parsed.success ? parsed.data : null;
}

function selectedRepositoryFromParsedConfig(
  integrationRepositories: unknown,
  config: z.infer<typeof CodeReviewAgentConfigSchema>,
  workspaceSlug: string,
  repositoryUuid: string
): SelectedRepository | null {
  if (
    config.repository_selection_mode !== 'selected' ||
    !config.selected_repository_ids?.includes(repositoryUuid)
  ) {
    return null;
  }

  const repositories = z
    .array(CachedRepositorySchema)
    .max(BITBUCKET_MAX_REPOSITORY_ITEMS)
    .safeParse(integrationRepositories);
  if (!repositories.success) return null;
  const repository = repositories.data.find(candidate => candidate.id === repositoryUuid);
  if (!repository) return null;
  const [repositoryWorkspace, repositorySlug, extraSegment] = repository.full_name.split('/');
  if (
    repositoryWorkspace !== workspaceSlug ||
    !repositorySlug ||
    extraSegment !== undefined ||
    !WorkspaceSlugSchema.safeParse(repositorySlug).success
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
): SelectedRepository | null {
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
  input: {
    organizationId: string;
    integrationId: string;
    workspaceUuid: string;
    workspaceSlug: string;
    repositoryUuid: string;
    repositoryFullName: string;
  }
): Promise<CurrentLifecycleSelection | null> {
  const [integration] = await tx
    .select()
    .from(platform_integrations)
    .where(eq(platform_integrations.id, input.integrationId))
    .limit(1);
  const currentWorkspaceUuid = normalizeBitbucketUuid(integration?.platform_account_id ?? null);
  const currentWorkspaceSlug = WorkspaceSlugSchema.safeParse(integration?.platform_account_login);
  if (
    !integration ||
    integration.owned_by_organization_id !== input.organizationId ||
    integration.owned_by_user_id !== null ||
    integration.platform !== 'bitbucket' ||
    integration.integration_type !== 'workspace_access_token' ||
    integration.integration_status !== 'active' ||
    integration.suspended_at !== null ||
    integration.auth_invalid_at !== null ||
    integration.platform_installation_id !== null ||
    currentWorkspaceUuid !== input.workspaceUuid ||
    !currentWorkspaceSlug.success ||
    currentWorkspaceSlug.data !== input.workspaceSlug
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
    currentWorkspaceSlug.data,
    input.repositoryUuid
  );
  if (selectedRepository?.fullName !== input.repositoryFullName) return null;
  return { selectedRepository, config: parsedConfig.data };
}

export async function interruptCancelledReviews(
  cancelledReviews: CancelledReviewRow[]
): Promise<void> {
  await Promise.allSettled(
    cancelledReviews
      .filter(review => review.prevStatus === 'queued' || review.prevStatus === 'running')
      .map(review =>
        codeReviewWorkerClient.cancelReview(
          review.id,
          'Bitbucket pull request state superseded this review',
          review.latestActiveAttemptId ?? undefined,
          'superseded'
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
