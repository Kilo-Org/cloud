import type { GitHubTaskDecision, GitHubTaskGrant } from '@kilocode/worker-utils/github-task-grant';
import type { WorkspaceGitHubRepositoryAccess } from '@kilocode/worker-utils/workspace-repository-access';
import type { GetCloudAgentAuthForRepoSuccess } from './index.js';
import type { GitHubTokenService } from './github-token-service.js';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { GitHubTaskResources } from './github-task-resources.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

type ResourceEnv = ConstructorParameters<typeof GitHubTaskResources>[1];

export async function authorizeGitHubTaskCredential(
  env: ResourceEnv,
  tokens: Pick<GitHubTokenService, 'getTokenForRepositoryIds'>,
  auth: GetCloudAgentAuthForRepoSuccess,
  grant: GitHubTaskGrant,
  decision: Extract<GitHubTaskDecision, { allowed: true }>,
  requestUrl: string,
  approved: readonly WorkspaceGitHubRepositoryAccess[] = [],
  ctx?: SecretsExecutionContext,
  /** The egress `fetch` for an installation credential; user credentials stay direct. */
  githubFetch: GitHubEgressFetch | null = null
): Promise<string | null> {
  const requestedNames = new Set(
    decision.checks.flatMap(check =>
      check.kind === 'repository-read' ? [`${check.owner}/${check.name}`] : []
    )
  );
  requestedNames.add(`${grant.repository.owner}/${grant.repository.name}`);
  const sameIdentityRepositories = approved.filter(
    repo =>
      requestedNames.has(`${repo.owner}/${repo.name}`) &&
      repo.owner === grant.repository.owner &&
      repo.identity.source === auth.source &&
      repo.identity.appType === auth.appType &&
      (auth.source !== 'installation' || repo.identity.providerSubjectId === auth.installationId)
  );
  const lookupToken =
    auth.source === 'installation' && sameIdentityRepositories.length > 1
      ? await tokens.getTokenForRepositoryIds(
          auth.installationId,
          sameIdentityRepositories.map(repo => repo.repositoryId),
          auth.appType,
          'read'
        )
      : auth.githubToken;
  const resources = new GitHubTaskResources(lookupToken, env, ctx, githubFetch);
  const scope = await resources.verify(grant, decision.checks, approved);
  if (
    decision.operation === 'read' &&
    new URL(requestUrl).pathname !== '/graphql' &&
    decision.checks.some(
      check =>
        check.kind === 'repository-read' &&
        !approved.some(repo => repo.owner === check.owner && repo.name === check.name)
    )
  )
    return null;
  const mode = decision.operation === 'read' ? 'read' : 'contribute';
  if (auth.source === 'user') return resources.scopeUserToken(scope, mode);
  return tokens.getTokenForRepositoryIds(
    auth.installationId,
    scope.repositoryIds,
    auth.appType,
    mode
  );
}
