import type { GitHubTaskDecision, GitHubTaskGrant } from '@kilocode/worker-utils/github-task-grant';
import type { GetCloudAgentAuthForRepoSuccess } from './index.js';
import {
  GitHubRepositoryPermissionsUnavailableError,
  narrowSessionRepositoryPermissions,
  type GitHubTokenService,
  type SessionRepositoryPermissions,
} from './github-token-service.js';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { GitHubTaskResources } from './github-task-resources.js';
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
  // GitHubTaskResources.verify skips owner-read and the granted repository itself, so only an
  // additional same-owner repository needs an installation-wide token.
  const needsInstallationToken =
    auth.source === 'installation' &&
    decision.operation === 'read' &&
    decision.checks.some(
      check =>
        check.kind === 'repository-read' &&
        check.owner === grant.repository.owner &&
        check.name !== grant.repository.name
    );
  let permissions: SessionRepositoryPermissions | null = null;
  if (auth.source === 'user') {
    const installationPermissions = auth.installationPermissions ?? null;
    permissions =
      narrowSessionRepositoryPermissions(installationPermissions) ??
      (await tokens.resolveSessionRepositoryPermissions(
        auth.installationId,
        auth.appType,
        installationPermissions
      ));
  }
  // Only trusted lookups may use an installation-wide token. The guest never receives it.
  const lookupToken = needsInstallationToken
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
    if (permissions === null) throw new GitHubRepositoryPermissionsUnavailableError();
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
