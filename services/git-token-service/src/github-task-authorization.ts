import type { GitHubTaskDecision, GitHubTaskGrant } from '@kilocode/worker-utils/github-task-grant';
import type { GetCloudAgentAuthForRepoSuccess } from './index.js';
import {
  narrowSessionRepositoryPermissions,
  type GitHubTokenService,
} from './github-token-service.js';
import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import { GitHubTaskResources } from './github-task-resources.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

type ResourceEnv = ConstructorParameters<typeof GitHubTaskResources>[1];

export async function authorizeGitHubTaskCredential(
  env: ResourceEnv,
  tokens: Pick<
    GitHubTokenService,
    'getToken' | 'getRepositoryOnlyTokenForRepositoryIds' | 'resolveSessionRepositoryPermissions'
  >,
  auth: GetCloudAgentAuthForRepoSuccess & {
    installationPermissions?: Record<string, unknown> | null;
  },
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
  const rawPermissions = auth.installationPermissions ?? null;
  const narrowedPermissions =
    auth.source === 'user' ? narrowSessionRepositoryPermissions(rawPermissions) : null;
  const foreignNonGraphqlRead =
    decision.operation === 'read' &&
    new URL(requestUrl).pathname !== '/graphql' &&
    decision.checks.some(
      check => check.kind === 'repository-read' && check.owner !== grant.repository.owner
    );
  const pendingPermissions =
    auth.source === 'user' && narrowedPermissions === null && !foreignNonGraphqlRead
      ? tokens
          .resolveSessionRepositoryPermissions(auth.installationId, auth.appType, rawPermissions)
          .then(
            permissions => ({ kind: 'resolved' as const, permissions }),
            (error: unknown) => ({ kind: 'rejected' as const, error })
          )
      : undefined;
  // Only trusted lookups may use an installation-wide token. The guest never receives it.
  const lookupToken = needsInstallationToken
    ? await tokens.getToken(auth.installationId, auth.appType)
    : auth.githubToken;
  const resources = new GitHubTaskResources(lookupToken, env, ctx, githubFetch);
  const scope = await resources.verify(grant, decision.checks);
  if (foreignNonGraphqlRead) {
    return null;
  }
  if (auth.source === 'user') {
    let permissions = narrowedPermissions;
    if (permissions === null) {
      if (pendingPermissions === undefined) {
        permissions = await tokens.resolveSessionRepositoryPermissions(
          auth.installationId,
          auth.appType,
          rawPermissions
        );
      } else {
        const outcome = await pendingPermissions;
        if (outcome.kind === 'rejected') throw outcome.error;
        permissions = outcome.permissions;
      }
    }
    return resources.scopeUserToken({ ...scope, permissions });
  }
  if (scope.repositoryIds.length === 1) return auth.githubToken;
  return tokens.getRepositoryOnlyTokenForRepositoryIds(
    auth.installationId,
    scope.repositoryIds,
    auth.appType,
    rawPermissions
  );
}
