import { TRPCError } from '@trpc/server';
import {
  bitbucketCloneUrl,
  sameRepositoryIdentity,
  type EnvironmentReferenceRepository,
} from '@kilocode/cloud-agent-profile';
import { parseGitLabCloneUrl } from '@kilocode/worker-utils/gitlab-url';
import {
  GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE,
  GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE,
} from '@kilocode/worker-utils/github-authorization';
import type { WorkerDb } from '@kilocode/db/client';
import type { PersistenceEnv } from '../persistence/types.js';
import {
  assertDelegatedReviewRepositoryAssigned,
  DelegatedReviewRepositoryUnavailableError,
  REVIEW_REPOSITORY_NOT_ASSIGNED,
} from './review-repository-assignment.js';
import {
  isServiceSideManagedGitLabTokenFailure,
  isTemporaryManagedBitbucketTokenFailure,
  authorizeCloudAgentGitHubRepo,
  resolveManagedBitbucketToken,
  resolveManagedGitLabToken,
} from '../services/git-token-service-client.js';
import { isMultiRepositoryEnvironment } from '../environment-build/reference.js';
import { launchRepositoryIdentity, memberGitHubAccess } from './environment-launch.js';
import type { SessionRepositoryRequest } from './session-requests.js';

type AccessContext = {
  env: PersistenceEnv;
  userId: string;
  orgId?: string;
  /**
   * Set only for a code-review origin admitted by the authenticated Code Reviewer
   * caller or by the verified local-development legacy caller. Every GitHub access
   * it makes to a shared association must also hold a current review repository
   * assignment; a missing one fails the session instead of falling back to
   * ordinary agent access.
   */
  delegatedCodeReview?: boolean;
  /** The caller's database client, required for the delegated-review check. */
  db?: WorkerDb;
};

export async function assertRepositoryAccessBeforeSessionCreation(
  input: AccessContext & { createdOnPlatform?: string; repository: SessionRepositoryRequest }
): Promise<void> {
  if (input.repository.type === 'github') {
    const accessPurpose = input.repository.githubAccessPurpose ?? 'workflow';
    await assertGitHubAccess(input, {
      repo: input.repository.repo,
      ...(input.repository.githubIntegrationId
        ? { expectedIntegrationId: input.repository.githubIntegrationId }
        : {}),
      accessPurpose,
    });
    if (input.delegatedCodeReview === true && accessPurpose === 'agent') {
      await assertDelegatedReviewRepositoryAssignedForSession(input);
    }
    return;
  }

  if (input.repository.type === 'gitlab') {
    await assertGitLabAccess(input, input.repository.url);
    return;
  }

  if (input.repository.type !== 'bitbucket') return;
  await assertBitbucketAccess(input, input.repository);
}

async function assertDelegatedReviewRepositoryAssignedForSession(
  input: AccessContext & { repository: SessionRepositoryRequest }
): Promise<void> {
  const { repository } = input;
  if (repository.type !== 'github') return;
  try {
    if (input.db === undefined) {
      throw new DelegatedReviewRepositoryUnavailableError('assignment_unverifiable');
    }
    await assertDelegatedReviewRepositoryAssigned(input.db, {
      organizationId: input.orgId,
      expectedIntegrationId: repository.githubIntegrationId,
      repositoryId: repository.githubRepositoryId,
    });
  } catch (error) {
    if (!(error instanceof DelegatedReviewRepositoryUnavailableError)) throw error;
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `GitHub repository authorization failed (${REVIEW_REPOSITORY_NOT_ASSIGNED})`,
    });
  }
}

async function assertGitHubAccess(
  input: AccessContext,
  repository: { repo: string; expectedIntegrationId?: string; accessPurpose: 'workflow' | 'agent' }
): Promise<void> {
  const result = await authorizeCloudAgentGitHubRepo(input.env, {
    githubRepo: repository.repo,
    userId: input.userId,
    ...(input.orgId ? { orgId: input.orgId } : {}),
    ...(repository.expectedIntegrationId
      ? { expectedIntegrationId: repository.expectedIntegrationId }
      : {}),
    accessPurpose: repository.accessPurpose,
  });
  if (!result.success) {
    const { reason } = result.error;
    if (reason === GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE) {
      throw new TRPCError({
        code: 'SERVICE_UNAVAILABLE',
        message: GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE,
      });
    }
    throw new TRPCError({
      code:
        reason === 'service_not_configured' ||
        reason === 'database_not_configured' ||
        reason === 'rpc_error'
          ? 'SERVICE_UNAVAILABLE'
          : 'BAD_REQUEST',
      message: `GitHub repository authorization failed (${reason})`,
    });
  }
}

async function assertBitbucketAccess(
  input: AccessContext,
  repository: {
    url: string;
    workspaceUuid: string;
    repositoryUuid: string;
    bitbucketIntegrationId?: string;
  }
): Promise<void> {
  if (!input.orgId) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Bitbucket repositories require an organization',
    });
  }

  const result = await resolveManagedBitbucketToken(input.env, {
    userId: input.userId,
    orgId: input.orgId,
    ...(repository.bitbucketIntegrationId
      ? { expectedIntegrationId: repository.bitbucketIntegrationId }
      : {}),
    workspaceUuid: repository.workspaceUuid,
    repositoryUuid: repository.repositoryUuid,
    repositoryUrl: repository.url,
  });
  if (!result.success) {
    throw new TRPCError({
      code: isTemporaryManagedBitbucketTokenFailure(result.reason)
        ? 'SERVICE_UNAVAILABLE'
        : 'BAD_REQUEST',
      message: `Bitbucket repository authorization failed (${result.reason})`,
    });
  }
}

/**
 * Ordinary GitLab sessions check integration access here. Capability issuance
 * validates the instance and binds the project path; GitLab enforces project
 * access when the token is used. Code-review sessions require a project-exact token.
 *
 * The token for an ordinary origin comes from the caller's integration, which
 * resolves without matching the clone URL. The URL is matched against the
 * resolved instance here, so the request is answered with the reason the
 * credential attachment requires.
 */
async function assertGitLabAccess(
  input: AccessContext & { createdOnPlatform?: string },
  cloneUrl: string
): Promise<void> {
  const result = await resolveManagedGitLabToken(input.env, {
    userId: input.userId,
    ...(input.orgId ? { orgId: input.orgId } : {}),
    repositoryUrl: cloneUrl,
    ...(input.createdOnPlatform ? { createdOnPlatform: input.createdOnPlatform } : {}),
  });
  if (!result.success) {
    throw new TRPCError({
      code: isServiceSideManagedGitLabTokenFailure(result.reason)
        ? 'SERVICE_UNAVAILABLE'
        : 'BAD_REQUEST',
      message: `GitLab repository authorization failed (${result.reason})`,
    });
  }

  const repository = parseGitLabCloneUrl(cloneUrl, result.instanceUrl);
  if (!repository.success) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `GitLab repository authorization failed (${repository.reason})`,
    });
  }
}

async function assertMemberAccess(
  input: AccessContext & { createdOnPlatform?: string },
  member: EnvironmentReferenceRepository,
  launch: SessionRepositoryRequest
): Promise<void> {
  const identity = member.identity;
  switch (identity.platform) {
    case 'github': {
      // The same access as the grant gives the member, and never a pin.
      const access = memberGitHubAccess(launch);
      return assertGitHubAccess(input, {
        repo: member.repoFullName,
        accessPurpose: access.githubAccessPurpose ?? 'workflow',
      });
    }
    case 'gitlab':
      return assertGitLabAccess(input, identity.cloneUrl);
    case 'bitbucket':
      return assertBitbucketAccess(input, {
        url: bitbucketCloneUrl(member.repoFullName),
        workspaceUuid: identity.workspaceUuid,
        repositoryUuid: identity.repositoryUuid,
      });
  }
}

/**
 * Authorizes every repository of a V2 environment before the session registers.
 * The first failure in environment order fails the start, and the error names
 * that repository. A V1 environment has no members to check.
 */
export async function assertEnvironmentRepositoriesAccess(
  input: AccessContext & {
    createdOnPlatform?: string;
    /** The launch repository of the session. */
    repository: SessionRepositoryRequest;
    environment:
      | { repositories?: readonly EnvironmentReferenceRepository[] | undefined }
      | undefined;
  }
): Promise<void> {
  // Session create authorizes a GitHub, GitLab or Bitbucket launch repository
  // before this check, so the member with the launch identity is not checked again.
  const authorized = launchRepositoryIdentity(input.repository);
  const members = (
    isMultiRepositoryEnvironment(input.environment) ? input.environment.repositories : []
  ).filter(
    member => authorized === undefined || !sameRepositoryIdentity(member.identity, authorized)
  );
  const failures = await Promise.all(
    members.map(member =>
      assertMemberAccess(input, member, input.repository).then(
        () => undefined,
        (error: unknown) => ({ member, error })
      )
    )
  );
  const failure = failures.find(result => result !== undefined);
  if (failure === undefined) return;
  const { member, error } = failure;
  throw new TRPCError({
    code: error instanceof TRPCError ? error.code : 'INTERNAL_SERVER_ERROR',
    message: `Repository ${member.repoFullName}: ${error instanceof TRPCError ? error.message : 'authorization failed'}`,
  });
}
