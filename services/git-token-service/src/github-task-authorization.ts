import type { GitHubTaskDecision, GitHubTaskGrant } from '@kilocode/worker-utils/github-task-grant';
import type { GetCloudAgentAuthForRepoSuccess } from './index.js';
import {
  narrowSessionRepositoryPermissions,
  type GitHubTokenService,
} from './github-token-service.js';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { GitHubTaskResourceError, GitHubTaskResources } from './github-task-resources.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

type ResourceEnv = ConstructorParameters<typeof GitHubTaskResources>[1];
type TaskCredentialAuth = GetCloudAgentAuthForRepoSuccess & {
  installationPermissions?: Record<string, unknown> | null;
};

export async function authorizeGitHubTaskCredential(
  env: ResourceEnv,
  tokens: Pick<
    GitHubTokenService,
    'getToken' | 'getRepositoryOnlyTokenForRepositoryIds' | 'resolveSessionRepositoryPermissions'
  >,
  auth: TaskCredentialAuth,
  grant: GitHubTaskGrant,
  decision: Extract<GitHubTaskDecision, { allowed: true }>,
  requestUrl: string,
  ctx?: SecretsExecutionContext,
  /** The egress `fetch` for an installation credential; user credentials stay direct. */
  githubFetch: GitHubEgressFetch | null = null
): Promise<string | null> {
  const ownerRead =
    decision.operation === 'read' &&
    decision.checks.some(
      check =>
        check.kind === 'owner-read' ||
        (check.kind === 'repository-read' && check.owner === grant.repository.owner)
    );
  // Only trusted lookups may use an installation-wide token. The guest never receives it.
  const lookupToken =
    auth.source === 'installation' && ownerRead
      ? await tokens.getToken(auth.installationId, auth.appType)
      : auth.githubToken;
  const resources = new GitHubTaskResources(lookupToken, env, ctx, githubFetch);
  const scope = await resources.verify(grant, decision.checks);
  if (
    decision.operation === 'read' &&
    new URL(requestUrl).pathname !== '/graphql' &&
    decision.checks.some(
      check => check.kind === 'repository-read' && check.owner !== grant.repository.owner
    )
  ) {
    return null;
  }
  if (auth.source === 'user') {
    const permissions =
      narrowSessionRepositoryPermissions(auth.installationPermissions ?? null) ??
      (await tokens.resolveSessionRepositoryPermissions(auth.installationId, auth.appType, null));
    if (permissions.contents !== 'write' || permissions.pull_requests !== 'write') {
      throw new GitHubTaskResourceError('source_unavailable');
    }
    return resources.scopeUserToken({ ...scope, permissions });
  }
  if (scope.repositoryIds.length === 1) return auth.githubToken;
  return tokens.getRepositoryOnlyTokenForRepositoryIds(
    auth.installationId,
    scope.repositoryIds,
    auth.appType,
    auth.installationPermissions ?? null
  );
}
