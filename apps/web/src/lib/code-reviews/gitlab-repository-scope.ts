import 'server-only';

import { TRPCError } from '@trpc/server';
import type { DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { CodeReviewAgentConfigSchema } from '@/lib/agent-config/core/types';
import {
  configSelectedGitLabProjectIds,
  parseGitLabManualRepositoryId,
  parseLegacyGitLabProjectId,
  repositorySelectionKey,
} from '@/lib/code-reviews/core/repository-selection';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { isPlatformIntegrationHealthy } from '@/lib/integrations/core/health';
import type { Owner } from '@/lib/integrations/core/types';
import {
  getIntegrationForOrganization,
  getIntegrationForOwner,
} from '@/lib/integrations/db/platform-integrations';

async function loadActiveGitLabIntegration(owner: Owner, connection?: DrizzleConnection) {
  const integration = connection
    ? owner.type === 'org'
      ? await getIntegrationForOrganization(owner.id, PLATFORM.GITLAB, 'workflow', connection)
      : await getIntegrationForOwner(owner, PLATFORM.GITLAB, 'active', connection)
    : owner.type === 'org'
      ? await getIntegrationForOrganization(owner.id, PLATFORM.GITLAB)
      : await getIntegrationForOwner(owner, PLATFORM.GITLAB, 'active');

  if (!integration || !isPlatformIntegrationHealthy(integration)) {
    return null;
  }
  return integration;
}

/**
 * Validates that every effective GitLab project ID (the union of
 * `selectedRepositoryIds` and `manuallyAddedRepositories[].id`, accepting both
 * numeric and canonical decimal-string IDs) exists in the owner's active
 * GitLab integration repository cache. Fails closed when non-empty project IDs
 * are requested without an active integration or populated repository cache.
 */
export async function requireGitLabRepositorySelection(
  owner: Owner,
  selection: {
    selectedRepositoryIds?: readonly unknown[];
    manuallyAddedRepositories?: readonly unknown[];
    extraProjectIds?: readonly number[];
  },
  connection?: DrizzleConnection
): Promise<void> {
  const rawSelected = selection.selectedRepositoryIds ?? [];
  const rawManuallyAdded = selection.manuallyAddedRepositories ?? [];
  const parsedSelected = rawSelected.map(parseLegacyGitLabProjectId);
  const parsedManuallyAdded = rawManuallyAdded.map(parseGitLabManualRepositoryId);

  if (parsedSelected.some(id => id === null) || parsedManuallyAdded.some(id => id === null)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Every selected GitLab repository ID must be a positive integer',
    });
  }

  const effectiveProjectIds = [
    ...new Set([
      ...parsedSelected.filter((id): id is number => id !== null),
      ...parsedManuallyAdded.filter((id): id is number => id !== null),
      ...(selection.extraProjectIds ?? []),
    ]),
  ];
  if (effectiveProjectIds.length === 0) return;

  const integration = await loadActiveGitLabIntegration(owner, connection);
  if (!integration) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Connect an active GitLab integration before configuring Code Reviewer',
    });
  }

  if (!integration.repositories) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Refresh the GitLab repository cache before configuring Code Reviewer',
    });
  }

  const cachedRepositoryKeys = new Set(
    integration.repositories.flatMap(repo => {
      if (typeof repo !== 'object' || repo === null || !('id' in repo)) return [];
      const key = repositorySelectionKey(PLATFORM.GITLAB, repo.id);
      return key === null ? [] : [key];
    })
  );

  if (
    effectiveProjectIds.some(projectId => {
      const key = repositorySelectionKey(PLATFORM.GITLAB, projectId);
      return key === null || !cachedRepositoryKeys.has(key);
    })
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Every selected GitLab repository must exactly match the current repository cache',
    });
  }
}

/**
 * Validates a stored GitLab Code Reviewer config row before enabling it or
 * reconciling webhooks. Never silently skips an unparseable config row, and
 * validates the full union of `selected_repository_ids` and
 * `manually_added_repositories` (`configSelectedGitLabProjectIds`).
 */
export async function requireStoredGitLabReviewConfigScope(
  owner: Owner,
  storedConfig: unknown,
  connection?: DrizzleConnection
): Promise<void> {
  const parsedConfig = CodeReviewAgentConfigSchema.safeParse(storedConfig);
  if (!parsedConfig.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Save a valid GitLab Code Reviewer configuration before enabling it',
    });
  }

  await requireGitLabRepositorySelection(
    owner,
    {
      selectedRepositoryIds: parsedConfig.data.selected_repository_ids,
      manuallyAddedRepositories: parsedConfig.data.manually_added_repositories,
      extraProjectIds: configSelectedGitLabProjectIds(storedConfig),
    },
    connection
  );
}
