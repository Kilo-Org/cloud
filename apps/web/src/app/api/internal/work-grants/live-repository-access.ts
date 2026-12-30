import { getBotUserId } from '@/lib/bot-users/bot-user-service';
import { getValidGitLabToken } from '@/lib/integrations/gitlab-service';
import { verifyGitHubInstallationRepository } from '@/lib/integrations/platforms/github/adapter';
import type { GitHubAppType } from '@/lib/integrations/platforms/github/app-selector';
import {
  fetchGitLabProjectAccessLevel,
  GITLAB_ACCESS_LEVELS,
  GitLabAuthenticationError,
} from '@/lib/integrations/platforms/gitlab/adapter';
import {
  buildGitLabPlatformRepositoryId,
  GitLabInstanceUrlError,
} from '@/lib/integrations/platforms/gitlab/instance-url';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

/**
 * Whether the GitHub App installation can read this exact repository right now. The stored
 * repository list only names the candidate; GitHub decides. A provider fault throws, so the
 * caller answers a retryable error instead of admitting the job.
 */
export async function hasLiveGitHubRepository(candidate: {
  integrationId: string;
  installationId: string | null;
  appType: GitHubAppType | null;
  repositoryId: unknown;
  repositoryFullName: string;
}): Promise<boolean> {
  const repositoryId = z.number().int().positive().safeParse(candidate.repositoryId);
  if (!repositoryId.success || !candidate.installationId || !candidate.appType) return false;
  return verifyGitHubInstallationRepository({
    integrationId: candidate.integrationId,
    installationId: candidate.installationId,
    appType: candidate.appType,
    repositoryId: repositoryId.data,
    repositoryFullName: candidate.repositoryFullName,
  });
}

/**
 * The admission deadline for live GitLab repository checks, matching the worker trigger lookup
 * budget in authorize-cloud-agent-automation.
 */
export const GITLAB_LIVE_REPOSITORY_TIMEOUT_MS = 3_000;

/**
 * Whether the integration's own GitLab credential still holds Reporter or above on the project
 * right now, and the project is the one the review recorded. A refused credential is a denial;
 * any other provider fault throws.
 */
export async function hasLiveGitLabProject(
  candidate: {
    integrationId: string;
    organizationId: string | null;
    ownerUserId: string | null;
    instanceUrl: string | null;
    projectId: number;
    providerRepositoryId: string | null;
  },
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted();
  const instanceUrl = candidate.instanceUrl ?? undefined;
  const checkSignal =
    signal === undefined
      ? AbortSignal.timeout(GITLAB_LIVE_REPOSITORY_TIMEOUT_MS)
      : AbortSignal.any([signal, AbortSignal.timeout(GITLAB_LIVE_REPOSITORY_TIMEOUT_MS)]);
  try {
    if (
      buildGitLabPlatformRepositoryId({ instanceUrl, projectId: candidate.projectId }) !==
      candidate.providerRepositoryId
    )
      return false;
    const userId =
      candidate.organizationId === null
        ? candidate.ownerUserId
        : await getBotUserId(candidate.organizationId, 'code-review');
    if (!userId) return false;
    const token = await getValidGitLabToken(
      {
        id: candidate.integrationId,
        metadata: instanceUrl === undefined ? {} : { gitlab_instance_url: instanceUrl },
      },
      {
        userId,
        ...(candidate.organizationId === null ? {} : { organizationId: candidate.organizationId }),
      },
      checkSignal
    );
    const access = await fetchGitLabProjectAccessLevel(
      token,
      String(candidate.projectId),
      instanceUrl,
      checkSignal
    );
    return access !== null && access >= GITLAB_ACCESS_LEVELS.REPORTER;
  } catch (error) {
    if (
      error instanceof GitLabInstanceUrlError ||
      error instanceof GitLabAuthenticationError ||
      (error instanceof TRPCError && (error.code === 'NOT_FOUND' || error.code === 'UNAUTHORIZED'))
    )
      return false;
    throw error;
  }
}
