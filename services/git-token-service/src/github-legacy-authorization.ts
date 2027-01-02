import type { GitHubEgressFetch } from '@kilocode/github-egress-client';
import type { GitHubAppType } from '@kilocode/worker-utils/github-authorization';
import type {
  GitHubSessionCapabilityClaims,
  GitHubSessionIdentity,
} from './github-session-capability.js';

import type {
  GetCloudAgentAuthForRepoParams,
  GetCloudAgentAuthForRepoResult,
  GetCloudAgentAuthForRepoSuccess,
  PinnedGitHubUserAuthorization,
  RedeemGitHubSessionCapabilityFailureReason,
  RedeemGitHubSessionCapabilityParams,
  RedeemGitHubSessionCapabilityResult,
} from './index.js';
import { authorizeLegacyGitHubGraphql } from './github-legacy-graphql.js';
import { validateLegacyGitHubRequest } from './github-legacy-policy.js';
import { z } from 'zod';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { buildGitHubRepositoryApiUrl } from './lib/github-api-url.js';
import type { GitHubProbedRepositoryMetadata } from './github-user-authorization-service.js';
const GITHUB_REPOSITORY_METADATA_MAX_BYTES = 64 * 1024;
const GITHUB_REPOSITORY_METADATA_TIMEOUT_MS = 10_000;
const GitHubRepositoryMetadataSchema = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  full_name: z.string().min(1),
});

export async function verifyLegacyGitHubRepositoryId(
  owner: string,
  repo: string,
  expectedRepositoryId: number,
  token: string,
  githubFetch: GitHubEgressFetch | null = null,
  apiBaseUrl?: string
): Promise<'source_unavailable' | 'repository_mismatch' | null> {
  let response: Response;
  try {
    response = await (githubFetch ?? fetch)(buildGitHubRepositoryApiUrl(owner, repo, apiBaseUrl), {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'Kilo-Git-Token-Service',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(GITHUB_REPOSITORY_METADATA_TIMEOUT_MS),
    });
  } catch {
    return 'source_unavailable';
  }
  let body: unknown;
  try {
    if (response.status !== 200) {
      await response.body?.cancel();
      return 'source_unavailable';
    }
    if (!response.body) return 'source_unavailable';
    body = await readBoundedJsonBody(response.body, GITHUB_REPOSITORY_METADATA_MAX_BYTES);
  } catch {
    await response.body?.cancel().catch(() => undefined);
    return 'source_unavailable';
  }

  const parsed = GitHubRepositoryMetadataSchema.safeParse(body);
  if (!parsed.success) return 'source_unavailable';
  if (
    parsed.data.id !== expectedRepositoryId ||
    parsed.data.full_name.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
  ) {
    return 'repository_mismatch';
  }
  return null;
}

type ScopeLegacyUserTokenParams = {
  token: string;
  owner: string;
  repo: string;
  installationId: string;
  appType: GitHubAppType;
  installationPermissions?: Record<string, unknown> | null;
  expectedRepositoryId?: number;
  expectedRepositoryNodeIds?: readonly string[];
  /** Already validated repository identity from the push-permission probe. */
  repository?: GitHubProbedRepositoryMetadata;
};
type LegacyAuthorizationDeps = {
  resolveAuth: (params: GetCloudAgentAuthForRepoParams) => Promise<GetCloudAgentAuthForRepoResult>;
  resolveUserAuth: (
    params: GetCloudAgentAuthForRepoParams
  ) => Promise<PinnedGitHubUserAuthorization | null>;

  scopeUserToken: (
    params: ScopeLegacyUserTokenParams
  ) => Promise<
    | { success: true; token: string }
    | { success: false; reason: RedeemGitHubSessionCapabilityFailureReason }
  >;
  verifyRepositoryNodeIds: (params: {
    token: string;
    owner: string;
    repo: string;
    expectedRepositoryNodeIds: readonly string[];
    githubFetch: GitHubEgressFetch | null;
  }) => Promise<'source_unavailable' | 'repository_mismatch' | null>;
  /** The organization's GitHub egress for an installation, or `null` for the direct path. */
  installationFetch: (installationId: string) => Promise<GitHubEgressFetch | null>;
  matchesIdentity: (
    identity: GitHubSessionIdentity,
    auth: GetCloudAgentAuthForRepoSuccess
  ) => boolean;
  formatAuthorization: (url: string, token: string) => string;
};

/** Authorizes container-bound kgh2 capabilities with repository-scoped credentials and GraphQL filtering. */
export async function redeemLegacyGitHubCapability(
  params: RedeemGitHubSessionCapabilityParams,
  claims: Extract<GitHubSessionCapabilityClaims, { version: 2 }>,
  deps: LegacyAuthorizationDeps,
  apiBaseUrl?: string
): Promise<RedeemGitHubSessionCapabilityResult> {
  const upstream = validateLegacyGitHubRequest(params.requestMethod, params.requestUrl, claims);
  if (upstream.failure) return { success: false, reason: upstream.failure };

  const authParams = {
    userId: claims.userId,
    ...(claims.permissionScope ? { permissionScope: claims.permissionScope } : {}),
    accessPurpose: claims.accessPurpose ?? 'workflow',
    ...(claims.orgId !== undefined ? { orgId: claims.orgId } : {}),
    ...(claims.integrationId !== undefined ? { expectedIntegrationId: claims.integrationId } : {}),
    githubRepo: `${claims.owner}/${claims.repo}`,
  };
  if (upstream.credential === 'none') {
    return {
      success: true,
      authorization: null,
      installationId: claims.identity.installationId,
      source: claims.source,
      appType: claims.identity.appType,
    };
  }

  let auth: PinnedGitHubUserAuthorization | GetCloudAgentAuthForRepoResult | null;
  if (claims.source === 'user') {
    try {
      auth = await deps.resolveUserAuth(authParams);
    } catch {
      return { success: false, reason: 'source_unavailable' };
    }
  } else {
    try {
      auth = await deps.resolveAuth(authParams);
    } catch {
      return { success: false, reason: 'source_unavailable' };
    }
  }
  if (auth && !auth.success && auth.reason === 'integration_mismatch') {
    return { success: false, reason: 'integration_mismatch' };
  }
  if (auth && !auth.success && auth.reason === 'repository_permissions_unavailable') {
    return { success: false, reason: 'repository_permissions_unavailable' };
  }
  if (!auth || !auth.success || auth.source !== claims.source) {
    return { success: false, reason: 'source_unavailable' };
  }
  if (!deps.matchesIdentity(claims.identity, auth)) {
    return { success: false, reason: 'identity_mismatch' };
  }

  let token = auth.githubToken;
  const source = auth.source;
  const credentialSource: 'github_app' | 'provided_token' | undefined =
    'credentialSource' in auth ? auth.credentialSource : undefined;
  const probedRepository: GitHubProbedRepositoryMetadata | undefined =
    'repository' in auth ? auth.repository : undefined;
  // GitHub user attachments reject installation tokens, even with repository write access.
  // Never escalate an installation-source capability to a personal user OAuth token.
  if (upstream.credential === 'user' && source !== 'user') {
    return { success: false, reason: 'invalid_upstream_request' };
  }

  // Provided tokens (ghp_/gho_/github_pat_) cannot be exchanged for a repository-scoped token.
  // Deny every request that cannot rely on a single-repository URL fence.
  if (
    source === 'user' &&
    credentialSource === 'provided_token' &&
    upstream.requiresScopedExchange
  ) {
    return { success: false, reason: 'provided_token_not_supported' };
  }

  let repositoryNodeIds: string[] = [];
  if (upstream.isGraphql) {
    const decision = authorizeLegacyGitHubGraphql(
      { contentType: params.requestContentType, body: params.requestBody },
      claims
    );
    if (!decision.allowed) return { success: false, reason: decision.reason };
    repositoryNodeIds = decision.repositoryNodeIds;
  }

  if (
    source === 'user' &&
    probedRepository !== undefined &&
    ((upstream.repositoryId !== undefined && probedRepository.id !== upstream.repositoryId) ||
      repositoryNodeIds.some(nodeId => nodeId !== probedRepository.nodeId))
  ) {
    return { success: false, reason: 'repository_mismatch' };
  }

  if (source === 'user' && credentialSource !== 'provided_token') {
    const installationPermissions =
      'installationPermissions' in auth ? auth.installationPermissions : undefined;
    const scoped = await deps.scopeUserToken({
      token,
      owner: claims.owner,
      repo: claims.repo,
      installationId: auth.installationId,
      appType: auth.appType,
      ...(installationPermissions !== undefined ? { installationPermissions } : {}),
      ...(upstream.repositoryId !== undefined
        ? { expectedRepositoryId: upstream.repositoryId }
        : {}),
      ...(repositoryNodeIds.length > 0 ? { expectedRepositoryNodeIds: repositoryNodeIds } : {}),
      ...(probedRepository !== undefined ? { repository: probedRepository } : {}),
    });
    if (!scoped.success) return scoped;
    token = scoped.token;
  } else if (
    (upstream.repositoryId !== undefined || repositoryNodeIds.length > 0) &&
    !(source === 'user' && probedRepository !== undefined)
  ) {
    // Installation tokens must reach GitHub through the organization's egress when enrolled.
    let githubFetch: GitHubEgressFetch | null = null;
    if (source === 'installation') {
      try {
        githubFetch = await deps.installationFetch(auth.installationId);
      } catch {
        return { success: false, reason: 'source_unavailable' };
      }
    }
    if (upstream.repositoryId !== undefined) {
      const repositoryFailure = await verifyLegacyGitHubRepositoryId(
        claims.owner,
        claims.repo,
        upstream.repositoryId,
        token,
        githubFetch,
        apiBaseUrl
      );
      if (repositoryFailure !== null) return { success: false, reason: repositoryFailure };
    }
    if (repositoryNodeIds.length > 0) {
      const nodeFailure = await deps.verifyRepositoryNodeIds({
        token,
        owner: claims.owner,
        repo: claims.repo,
        expectedRepositoryNodeIds: repositoryNodeIds,
        githubFetch,
      });
      if (nodeFailure !== null) return { success: false, reason: nodeFailure };
    }
  }

  return {
    success: true,
    authorization: deps.formatAuthorization(params.requestUrl, token),
    installationId: auth.installationId,
    source,
    appType: auth.appType,
  };
}
