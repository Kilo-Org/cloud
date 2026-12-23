import {
  parseGitHubCapabilityRequest,
  decodePathnameIteratively,
  validateReadOnlyGitHubRequest,
} from './github-legacy-policy.js';
import {
  redeemLegacyGitHubCapability,
  verifyLegacyGitHubRepositoryId,
} from './github-legacy-authorization.js';
import { createGitHubEgressRoutes, type GitHubEgressRoutes } from './github-egress.js';
import {
  GitHubIdentityPreconditionSchema,
  GitHubIdentityConflictError,
} from '@kilocode/db/github-identity';
import { authorizeGitHubTaskCredential } from './github-task-authorization.js';
import { authorizeGitHubTaskRequest } from './github-task-policy.js';
import {
  GitHubTaskResources,
  GitHubTaskResourceError,
  type GitHubTaskResourceFailure,
} from './github-task-resources.js';
import type {
  GitHubTaskGrant,
  GitHubTaskScope,
  GitHubTaskPolicyFailure,
} from '@kilocode/worker-utils/github-task-grant';
import { timingSafeEqual } from '@kilocode/encryption';
import { factoryRepositories } from './factory-repositories.js';
import { RESOURCE_METADATA_PATH } from '@kilocode/worker-uts-auth';
import {
  GIT_TOKEN_RPC_METHODS,
  GIT_TOKEN_RPC_SCOPES,
  STS_GIT_TOKEN_SERVICE_AUDIENCE,
  type GitTokenRpcMethod,
  type GitTokenRpcRoute,
} from '@kilocode/sts-contracts';
import {
  createInternalRpcReceiver,
  type InternalRpcRouteContract,
} from '@kilocode/worker-utils/internal-service-receiver';
import { extractBearerToken, verifyKiloToken } from '@kilocode/worker-utils';
import { verifyKiloTokenForResource } from '@kilocode/worker-utils/kilo-token-policy';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { logAuthorityReceipt } from '@kilocode/worker-utils/authority-receipt';
import {
  GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE,
  GITHUB_INSTALLATION_TOKEN_REJECTED,
  GITHUB_IP_ALLOW_LIST,
  GitHubUserAccessTokenOpSchema,
  GitHubUserAccessTokenResponseSchema,
  getTokenForIntegrationParamsSchema as GetTokenForIntegrationParamsSchema,
  type GetTokenForIntegrationParams,
  type GetTokenForIntegrationResult,
  type GetTokenForRepoFailure,
  type GetTokenForRepoParams,
  type GetTokenForRepoResult,
  type GetTokenForRepoSuccess,
  type GetTokenForRepositoryIdParams,
  type GitTokenReadService,
  type GitHubBrokerRejectionProvenance,
  type GitHubRepositoryAuthorizationResult,
} from '@kilocode/worker-utils/github-authorization';

export type {
  GetTokenForIntegrationParams,
  GetTokenForIntegrationResult,
  GetTokenForRepoFailure,
  GetTokenForRepoParams,
  GetTokenForRepoResult,
  GetTokenForRepoSuccess,
  GetTokenForRepositoryIdParams,
  GitTokenReadService,
};
import {
  GIT_TOKEN_LEGACY_AUDIENCES,
  GIT_TOKEN_REQUEST_MAX_BYTES,
  UNENROLLED_GIT_TOKEN_ROUTES,
  UNENROLLED_GIT_TOKEN_ROUTE_PREFIX,
  type GitAssertionActor,
  type GitTokenRoute,
} from '@kilocode/worker-utils/git-token-assertion';
import {
  admitGitAssertion,
  gitBrowserResourceMetadata,
  gitServiceReceiver,
  gitServiceResourceMetadata,
  type GitAssertionEnv,
} from './git-assertion-auth.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { DrizzleQueryError } from 'drizzle-orm';
import {
  GitHubInstallationLoginRepairIncompleteError,
  GitHubRepositoryPermissionsUnavailableError,
  GitHubTokenGenerationError,
  GitHubTokenService,
  narrowSessionRepositoryPermissions,
  type GitHubAppType,
  type SessionRepositoryPermissions,
} from './github-token-service.js';
import { GitLabLookupService, type GitLabLookupSuccess } from './gitlab-lookup-service.js';
import {
  resolveGitLabRuntimeToken,
  type GetGitLabTokenParams,
  type GetGitLabTokenFailure,
  type GetGitLabTokenResult,
} from './gitlab-runtime-token-resolver.js';
import { DEFAULT_GITLAB_INSTANCE_URL } from '@kilocode/worker-utils/gitlab-url';
import { readBoundedJsonBody } from './lib/bounded-read.js';
import { readGitTokenServiceSecret } from './secrets';
import { isGitHubDisconnectAssertion } from './github-disconnect-assertion.js';
import {
  GitLabSessionCapabilityCodec,
  GitLabSessionCapabilityError,
  validateGitLabSessionCapabilityPath,
  type GitLabAuthType,
  type GitLabCapabilityCredentialSource,
  type GitLabSessionCapabilityFailureReason,
  type GitLabSessionIdentity,
} from './gitlab-session-capability.js';
import {
  normalizeGitLabInstanceUrl,
  parseGitLabBaseUrl,
  parseGitLabCloneUrl,
  type GitLabCloneUrlFailureReason,
} from '@kilocode/worker-utils/gitlab-url';
import {
  GitLabCredentialBrokerRequestSchema,
  createGitLabCredentialBroker,
  handleGitLabCredentialBrokerRequest,
} from './gitlab-credential-broker-handler.js';
import type { GitLabCredentialBroker } from './gitlab-credential-broker.js';
import {
  GitHubInstallationAccessDeniedError,
  InstallationLookupService,
  type InstallationLookupFailure,
} from './installation-lookup-service.js';
import {
  HOSTED_GITHUB_REQUEST_TIMEOUT_MS,
  HostedWorkspaceGitHubRepositories,
  type ListHostedWorkspaceGitHubRepositoriesParams,
  type ListHostedWorkspaceGitHubRepositoriesResult,
  type ResolveHostedWorkspaceGitHubRepositoriesParams,
  type ResolveHostedWorkspaceGitHubRepositoriesResult,
} from './hosted-workspace-github-repositories.js';
import {
  GitHubSessionCapabilityCodec,
  GitHubSessionCapabilityError,
  normalizeGitHubRepository,
  type GitHubSessionCapabilityClaims,
  type GitHubSessionCapabilityFailureReason,
  type GitHubSessionIdentity,
} from './github-session-capability.js';
import {
  GitHubUserAuthorizationService,
  type GitAuthorConfig,
  type GitHubCommitSigningGrant,
  type GitHubCommitSigningFailureReason,
  type GitHubCommitSigningResult as UserCommitSigningResult,
  type ManagedGitHubFallbackReason as UserAuthorizationFallbackReason,
} from './github-user-authorization-service.js';
import {
  listBitbucketRepositories,
  resolveBitbucketCapabilitySubject,
  resolveBitbucketToken,
  type BitbucketRepositoryListResult,
  type GetBitbucketTokenParams,
  type GetBitbucketTokenResult,
} from './bitbucket-runtime-token-resolver.js';
import {
  BitbucketSessionCapabilityCodec,
  BitbucketSessionCapabilityError,
  type BitbucketReviewScope,
  type BitbucketSessionCapabilityFailureReason,
} from './bitbucket-session-capability.js';
import {
  BitbucketCodeReviewService,
  BitbucketDeleteWebhookRequestSchema,
  BitbucketEnsureWebhookRequestSchema,
  BitbucketPullRequestRequestSchema,
  BitbucketWorkspaceTargetSchema,
} from './bitbucket-code-review-service.js';
import {
  isLiveBitbucketCodeReviewGrant,
  isUnenrolledBitbucketCodeReviewAllowed,
} from './bitbucket-code-review-grant.js';
import {
  BitbucketWorkspaceAccessTokenAuthorizationService,
  type BitbucketWorkspaceAccessTokenAuthorizationResult,
} from './bitbucket-workspace-access-token-authorization-service.js';
import {
  BITBUCKET_API_ORIGIN,
  BITBUCKET_GIT_ORIGIN,
} from '@kilocode/worker-utils/scm-capability-contract';

export type {
  GetGitLabTokenParams,
  GetGitLabTokenSuccess,
  GetGitLabTokenFailure,
  GetGitLabTokenResult,
} from './gitlab-runtime-token-resolver.js';
export type {
  BitbucketRepositoryListResult,
  GetBitbucketTokenParams,
  GetBitbucketTokenResult,
} from './bitbucket-runtime-token-resolver.js';

export type ManagedGitHubFallbackReason = UserAuthorizationFallbackReason | 'lite_installation';

export type GetCloudAgentAuthForRepoParams = GetTokenForRepoParams & {
  accessPurpose?: 'workflow' | 'agent';
  allowUserAuthorization?: boolean;
  permissionScope?: 'repository';
};

export type GetCloudAgentAuthForRepoSuccess = {
  success: true;
  githubToken: string;
  installationId: string;
  accountLogin: string;
  appType: GitHubAppType;
  source: 'user' | 'installation';
  /**
   * The Kilo organization that owns the authorized installation; null when the installation is
   * personal. A shared egress needs this value to equal the organization the call acts for.
   */
  ownedByOrganizationId: string | null;
  gitAuthor: GitAuthorConfig;
  commitCoAuthor?: GitAuthorConfig;
  /** Present only for a personal, non-task-scoped grant with a stored signing key. */
  gitSigning?: GitHubCommitSigningGrant;
  fallbackReason?: ManagedGitHubFallbackReason;
};

export type GitHubUserAuthorizationFailure =
  | 'user_authorization_unavailable'
  | 'provided_token_not_supported';
export type GetCloudAgentAuthForRepoResult =
  | GetCloudAgentAuthForRepoSuccess
  | GetTokenForRepoFailure
  | { success: false; reason: 'repository_permissions_unavailable' }
  | { success: false; reason: GitHubUserAuthorizationFailure };

type InternalCloudAgentAuth =
  | Exclude<GetCloudAgentAuthForRepoResult, { success: true }>
  | (GetCloudAgentAuthForRepoSuccess & {
      installationPermissions?: Record<string, unknown> | null;
    });

export type PinnedGitHubUserAuthorization =
  | (GetCloudAgentAuthForRepoSuccess & {
      credentialSource: 'github_app' | 'provided_token';
      installationPermissions?: Record<string, unknown> | null;
    })
  | Exclude<GetCloudAgentAuthForRepoResult, { success: true }>;

export type IssueGitHubSessionCapabilityParams = GetCloudAgentAuthForRepoParams & {
  readOnly?: true;
  taskScope?: GitHubTaskScope;
  outboundContainerId: string;
  /**
   * Immutable GitHub repository ID from a trusted internal caller. When set, every issue and
   * redemption mints an installation token restricted to this ID, whatever the repository's
   * current name.
   */
  repositoryId?: number;
};
export type PublicGitHubCommitSigningGrant = Omit<GitHubCommitSigningGrant, 'githubUserId'>;

type ReadOnlyGitHubScope = { readOnly: true; integrationId: string; repositoryId: number };

export type IssueGitHubSessionCapabilitySuccess = Omit<
  GetCloudAgentAuthForRepoSuccess,
  'githubToken' | 'gitSigning'
> & {
  capability: string;
  permissionScope?: 'repository';
  taskGrant?: GitHubTaskGrant;
  /** Present only for a personal, non-task-scoped grant with a stored signing key. */
  gitSigning?: PublicGitHubCommitSigningGrant;
} & (ReadOnlyGitHubScope | { readOnly?: never; integrationId?: never; repositoryId?: never });
export type IssueGitHubSessionCapabilityResult =
  | IssueGitHubSessionCapabilitySuccess
  | GetTokenForRepoFailure
  | {
      success: false;
      reason:
        | 'capability_configuration_error'
        | 'repository_permissions_unavailable'
        | GitHubUserAuthorizationFailure
        | GitHubTaskResourceFailure
        | typeof GITHUB_INSTALLATION_TOKEN_REJECTED
        | typeof GITHUB_IP_ALLOW_LIST;
    };

export type GitCommitSigningRequest = {
  capability: string;
  outboundContainerId: string;
  commitBytes: Uint8Array;
};
export type GitCommitSigningFailureReason =
  | GitHubSessionCapabilityFailureReason
  | 'container_mismatch'
  | 'task_capability_not_signable'
  | 'not_a_personal_capability'
  | 'signing_not_granted'
  | 'signing_unavailable'
  | GitHubCommitSigningFailureReason;
export type GitCommitSigningResult =
  | { success: true; signature: string }
  | { success: false; reason: GitCommitSigningFailureReason };

export type RedeemGitHubSessionCapabilityParams = {
  requestContentType?: string;
  requestBody?: Uint8Array;
  capability: string;
  outboundContainerId: string;
  requestMethod: string;
  requestUrl: string;
};
export type RedeemGitHubSessionCapabilitySuccess = {
  success: true;
  /** Null means the request is forwarded anonymously. */
  authorization: string | null;
  installationId: string;
  source: 'user' | 'installation';
  appType: GitHubAppType;
} & ({ readOnly: true; authorization: string; source: 'installation' } | { readOnly?: never });
export type RedeemGitHubSessionCapabilityFailureReason =
  | GitHubSessionCapabilityFailureReason
  | GitHubTaskPolicyFailure
  | GitHubTaskResourceFailure
  | 'container_mismatch'
  | 'invalid_upstream_url'
  | 'upstream_host_not_allowed'
  | 'repository_mismatch'
  | 'missing_graphql_body'
  | 'invalid_upstream_request'
  | 'source_unavailable'
  | 'repository_permissions_unavailable'
  | 'integration_mismatch'
  | 'identity_mismatch'
  | 'provided_token_not_supported';
export type RedeemGitHubSessionCapabilityResult =
  | RedeemGitHubSessionCapabilitySuccess
  | { success: false; reason: RedeemGitHubSessionCapabilityFailureReason };

export type IssueGitLabSessionCapabilityParams = GetGitLabTokenParams & {
  gitUrl: string;
  outboundContainerId: string;
};
export type IssueGitLabSessionCapabilitySuccess = {
  success: true;
  capability: string;
  instanceOrigin: string;
  instanceHost: string;
  projectPath: string;
  integrationId: string;
  authType: GitLabAuthType;
  identity: GitLabSessionIdentity;
  source: GitLabCapabilityCredentialSource;
  glabIsOAuth2: boolean;
};
export type IssueGitLabSessionCapabilityResult =
  | IssueGitLabSessionCapabilitySuccess
  | GetGitLabTokenFailure
  | {
      success: false;
      reason:
        | GitLabCloneUrlFailureReason
        | 'integration_identity_missing'
        | 'capability_configuration_error';
    };
export type RedeemGitLabSessionCapabilityParams = {
  capability: string;
  outboundContainerId: string;
  requestMethod: string;
  requestUrl: string;
};
export type RedeemGitLabSessionCapabilityFailureReason =
  | GitLabSessionCapabilityFailureReason
  | 'container_mismatch'
  | 'invalid_upstream_url'
  | 'upstream_origin_not_allowed'
  | 'repository_mismatch'
  | 'invalid_upstream_request'
  | 'source_unavailable'
  | 'identity_mismatch';
export type RedeemGitLabSessionCapabilityResult =
  | {
      success: true;
      headers:
        | { authorization: string; 'PRIVATE-TOKEN'?: never }
        | { authorization?: never; 'PRIVATE-TOKEN': string };
    }
  | { success: false; reason: RedeemGitLabSessionCapabilityFailureReason };

export type IssueBitbucketSessionCapabilityParams = {
  userId: string;
  orgId: string;
  outboundContainerId: string;
  expectedIntegrationId?: string;
  workspaceUuid: string;
  repositoryUuid: string;
  repositoryUrl: string;
  reviewScope?: BitbucketReviewScope;
};
type BitbucketTokenFailureReason = Extract<GetBitbucketTokenResult, { success: false }>['reason'];
export type IssueBitbucketSessionCapabilityResult =
  | { success: true; capability: string; gitUrl: string }
  | { success: false; reason: BitbucketTokenFailureReason | 'capability_configuration_error' };

export type RedeemBitbucketSessionCapabilityParams = {
  capability: string;
  outboundContainerId: string;
  requestMethod: string;
  requestUrl: string;
};
export type RedeemBitbucketSessionCapabilityFailureReason =
  | BitbucketSessionCapabilityFailureReason
  | 'container_mismatch'
  | 'invalid_upstream_url'
  | 'upstream_origin_not_allowed'
  | 'repository_mismatch'
  | 'invalid_upstream_request'
  | 'source_unavailable';
export type RedeemBitbucketSessionCapabilityResult =
  | { success: true; headers: { authorization: string } }
  | { success: false; reason: RedeemBitbucketSessionCapabilityFailureReason };

const DISCONNECT_PATH = '/internal/github-user-authorizations/disconnect';
const USER_ACCESS_TOKEN_PATH = '/internal/github-user-authorizations/token';
const BITBUCKET_REPOSITORIES_PATH = '/internal/bitbucket/repositories';
const BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH = '/internal/bitbucket/workspace-access-token';
const BITBUCKET_CODE_REVIEW_PULL_REQUEST_PATH = '/internal/bitbucket/code-review/pull-request';
const BITBUCKET_CODE_REVIEW_SUMMARY_PATH = '/internal/bitbucket/code-review/pull-request-summary';
const BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_PATH = '/internal/bitbucket/code-review/webhooks/ensure';
const BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_PATH = '/internal/bitbucket/code-review/webhooks/delete';
const GITLAB_CREDENTIAL_BROKER_PATH = '/internal/gitlab/credentials';
const BitbucketPullRequestHttpRequestSchema = BitbucketPullRequestRequestSchema.omit({
  owner: true,
});
const BitbucketEnsureWebhookHttpRequestSchema = BitbucketEnsureWebhookRequestSchema.omit({
  owner: true,
});
const BitbucketDeleteWebhookHttpRequestSchema = BitbucketDeleteWebhookRequestSchema.omit({
  owner: true,
});
const BitbucketWorkspaceAccessTokenHttpRequestSchema = BitbucketWorkspaceTargetSchema.omit({
  owner: true,
});

function isGitTokenRoute(path: string): path is GitTokenRoute {
  return Object.hasOwn(GIT_TOKEN_LEGACY_AUDIENCES, path);
}

type ServiceHttpEnv = CloudflareEnv &
  GitAssertionEnv & {
    GITHUB_USER_TOKEN_SOURCE_METADATA_ENABLED?: string;
  };

async function verifyLegacyGitAssertion(
  token: string,
  secret: string,
  route: GitTokenRoute
): Promise<GitAssertionActor> {
  const audience = GIT_TOKEN_LEGACY_AUDIENCES[route];
  if (route !== DISCONNECT_PATH) return verifyKiloToken(token, secret, { audience });

  const claims = await verifyKiloTokenForResource(token, secret, {
    audience,
    mode: 'allow-legacy',
  });
  if (!isGitHubDisconnectAssertion(token, Math.floor(Date.now() / 1000))) {
    throw new Error('Invalid disconnect assertion');
  }
  return claims;
}

async function readBoundedInternalJsonRequest(
  request: Request,
  verifiedBody?: Uint8Array<ArrayBuffer>
): Promise<unknown> {
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  const stream = request.body;
  if (contentType !== 'application/json' || !stream) throw new Error('invalid_request');

  const contentLength = request.headers.get('Content-Length');
  if (contentLength) {
    if (!/^[0-9]+$/.test(contentLength) || Number(contentLength) > GIT_TOKEN_REQUEST_MAX_BYTES) {
      throw new Error('invalid_request');
    }
  }

  try {
    if (verifiedBody !== undefined) {
      return JSON.parse(
        new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(verifiedBody)
      );
    }
    return await readBoundedJsonBody(stream, GIT_TOKEN_REQUEST_MAX_BYTES);
  } catch {
    throw new Error('invalid_request');
  }
}

function validateGitLabCapabilityUpstream(
  requestMethod: string,
  requestUrl: string,
  session: {
    instanceOrigin: string;
    projectPath: string;
    source: GitLabCapabilityCredentialSource;
  }
): { failure: RedeemGitLabSessionCapabilityFailureReason | null; authSurface: 'git' | 'api' } {
  if (/%5c/i.test(requestUrl) || /\/(?:(?:\.|%2e){1,2})(?:\/|$)/i.test(requestUrl)) {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  const base = parseGitLabBaseUrl(session.instanceOrigin);
  if (!base) return { failure: 'invalid_upstream_url', authSurface: 'git' };
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  if (url.origin !== base.origin) {
    return { failure: 'upstream_origin_not_allowed', authSurface: 'git' };
  }
  const decodedPathname = decodePathnameIteratively(url.pathname);
  if (
    decodedPathname === null ||
    decodedPathname.includes('\\') ||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(decodedPathname)
  ) {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  if (
    base.basePath !== '' &&
    url.pathname !== base.basePath &&
    !url.pathname.startsWith(`${base.basePath}/`)
  ) {
    return { failure: 'upstream_origin_not_allowed', authSurface: 'git' };
  }
  return validateGitLabSessionCapabilityPath(requestMethod, url.pathname, session, base.basePath);
}

function validateBitbucketCapabilityUpstream(
  requestMethod: string,
  requestUrl: string,
  repositoryFullName: string,
  reviewScope?: BitbucketReviewScope
): { failure: RedeemBitbucketSessionCapabilityFailureReason | null; authSurface: 'git' | 'api' } {
  // Bitbucket smart-HTTP repo paths are /<workspace>/<repo>.git with literal
  // slashes and never carry an encoded slash, so reject %2f outright. This guard
  // deliberately differs from validateGitLabCapabilityUpstream, which must allow
  // %2f because GitLab addresses projects by encoded path (e.g.
  // /api/v4/projects/group%2Fproject); do not "reconcile" the two.
  // Only the path is scanned: a query string may legitimately carry %2f data, such
  // as a branch name with a slash in `bb pr current`'s q= filter, and it cannot
  // change how the path resolves against the repository prefix checked below.
  const queryStart = requestUrl.search(/[?#]/);
  const requestPath = queryStart === -1 ? requestUrl : requestUrl.slice(0, queryStart);
  if (/%2f|%5c/i.test(requestPath) || /\/(?:(?:\.|%2e){1,2})(?:\/|$)/i.test(requestPath)) {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    return { failure: 'invalid_upstream_url', authSurface: 'git' };
  }
  if (url.origin !== BITBUCKET_GIT_ORIGIN && url.origin !== BITBUCKET_API_ORIGIN) {
    return { failure: 'upstream_origin_not_allowed', authSurface: 'git' };
  }
  const authSurface = url.origin === BITBUCKET_API_ORIGIN ? 'api' : 'git';
  // Defense in depth against nested percent-encoding: the raw check above only
  // catches single-encoded traversal (%2e/%2f). Decode the pathname iteratively
  // and re-check, so sequences like %252e%252e%252f — which survive the raw pass
  // and only resolve into ../ once Bitbucket decodes them — are rejected here.
  const decodedPathname = decodePathnameIteratively(url.pathname);
  if (
    decodedPathname === null ||
    decodedPathname.includes('\\') ||
    /(?:^|\/)\.{1,2}(?:\/|$)/.test(decodedPathname)
  ) {
    return { failure: 'invalid_upstream_url', authSurface };
  }
  // The full repository name was validated (single slash, no traversal) when the
  // capability decoded. The git surface is Bitbucket smart-HTTP under
  // /<workspace>/<repo>.git/...; the API surface is the REST API under
  // /2.0/repositories/<workspace>/<repo>/...
  const repoPath =
    authSurface === 'api'
      ? `/2.0/repositories/${repositoryFullName}`
      : `/${repositoryFullName}.git`;
  if (url.pathname !== repoPath && !url.pathname.startsWith(`${repoPath}/`)) {
    return { failure: 'repository_mismatch', authSurface };
  }
  if (reviewScope === undefined) {
    return { failure: null, authSurface };
  }
  const method = requestMethod.toUpperCase();
  if (authSurface === 'api') {
    if (method === 'GET' || method === 'HEAD') {
      return { failure: null, authSurface };
    }
    if (reviewScope.pullRequestId !== undefined) {
      const pullRequestPath = `${repoPath}/pullrequests/${reviewScope.pullRequestId}`;
      if (method === 'POST' && url.pathname === `${pullRequestPath}/comments`) {
        return { failure: null, authSurface };
      }
      if (method === 'PUT') {
        const commentPrefix = `${pullRequestPath}/comments/`;
        const commentId = url.pathname.startsWith(commentPrefix)
          ? url.pathname.slice(commentPrefix.length)
          : '';
        if (/^[0-9]+$/.test(commentId)) {
          return { failure: null, authSurface };
        }
      }
    }
    return { failure: 'invalid_upstream_request', authSurface };
  }
  if (method === 'GET' || method === 'HEAD') {
    if (
      url.searchParams
        .getAll('service')
        .some(service => service.toLowerCase() === 'git-receive-pack')
    ) {
      return { failure: 'invalid_upstream_request', authSurface };
    }
    return { failure: null, authSurface };
  }
  if (method === 'POST' && url.pathname === `${repoPath}/git-upload-pack`) {
    return { failure: null, authSurface };
  }
  return { failure: 'invalid_upstream_request', authSurface };
}

type GitTokenRpcOperation =
  | 'getTokenForRepo'
  | 'getTokenForRepositoryId'
  | 'authorizeCloudAgentGitHubRepo'
  | 'listHostedWorkspaceGitHubRepositories'
  | 'resolveHostedWorkspaceGitHubRepositories'
  | 'getCloudAgentAuthForRepo'
  | 'issueGitHubSessionCapability'
  | 'redeemGitHubSessionCapability'
  | 'getToken'
  | 'getRepositoryToken'
  | 'getTokenForIntegration'
  | 'getGitLabToken'
  | 'getBitbucketToken'
  | 'issueBitbucketSessionCapability'
  | 'redeemBitbucketSessionCapability'
  | 'issueGitLabSessionCapability'
  | 'redeemGitLabSessionCapability';

type UnexpectedRpcErrorClass =
  | 'AbortError'
  | 'DrizzleQueryError'
  | 'HttpError'
  | 'TimeoutError'
  | 'TypeError'
  | 'other';

function unexpectedRpcErrorClass(error: unknown): UnexpectedRpcErrorClass {
  if (error instanceof DrizzleQueryError) return 'DrizzleQueryError';
  if (!(error instanceof Error)) return 'other';
  const name = error.name;
  return name === 'AbortError' ||
    name === 'HttpError' ||
    name === 'TimeoutError' ||
    name === 'TypeError'
    ? name
    : 'other';
}

/**
 * RPC rejections reach callers with their message, and callers log it. Typed
 * errors with fixed messages keep their identity; any other error (database
 * queries carry their parameters) leaves as a fixed operation label.
 */
async function guardRpc<T>(operation: GitTokenRpcOperation, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (
      error instanceof GitHubInstallationAccessDeniedError ||
      error instanceof GitHubTokenGenerationError ||
      error instanceof GitHubRepositoryPermissionsUnavailableError
    ) {
      throw error;
    }
    console.error('[git-token-service] Unexpected RPC failure', {
      operation,
      errorClass: unexpectedRpcErrorClass(error),
    });
    throw new Error(`${operation} failed`);
  }
}

/**
 * Runs one authority operation and records its privacy-safe receipt: `allowed` when it returned,
 * `denied` when it returned its own failure result, `error` when it threw. Only the operation's
 * fixed reason code and with-shaped identifiers travel; the token, the repository name and any
 * provider message never do.
 */
async function receiptedOperation<T>(
  operation: GitTokenRpcOperation,
  details: { installationId?: string; repositoryId?: number; permissionScope?: string },
  run: () => Promise<T>
): Promise<T> {
  const startedAt = Date.now();
  const receipt = async (outcome: 'allowed' | 'denied' | 'error', result?: unknown) => {
    const reason =
      typeof result === 'object' &&
      result !== null &&
      'reason' in result &&
      typeof result.reason === 'string'
        ? result.reason
        : undefined;
    const installationId =
      typeof result === 'object' &&
      result !== null &&
      'installationId' in result &&
      typeof result.installationId === 'string'
        ? result.installationId
        : undefined;
    const scopedPermission =
      typeof result === 'object' &&
      result !== null &&
      'permissionScope' in result &&
      typeof result.permissionScope === 'string'
        ? result.permissionScope
        : undefined;
    const permissionScope = details.permissionScope ?? scopedPermission;
    await logAuthorityReceipt({
      operation,
      outcome,
      workload: 'git-token-service',
      caller: 'worker-binding',
      ...(details.repositoryId === undefined ? {} : { repositoryId: details.repositoryId }),
      ...(permissionScope === undefined ? {} : { permissionScope }),
      ...(reason === undefined ? {} : { reason }),
      ...(installationId === undefined && details.installationId === undefined
        ? {}
        : { installationId: details.installationId ?? installationId }),
      durationMs: Date.now() - startedAt,
    });
  };
  try {
    const result = await run();
    const denied =
      typeof result === 'object' &&
      result !== null &&
      'success' in result &&
      result.success === false;
    await receipt(denied ? 'denied' : 'allowed', result);
    return result;
  } catch (error) {
    await receipt('error');
    throw error;
  }
}

const gitTokenRpcReceiver = createInternalRpcReceiver({
  receiver: 'git-token-service',
  audience: STS_GIT_TOKEN_SERVICE_AUDIENCE,
});
const RPC_ROUTES: Record<GitTokenRpcRoute, InternalRpcRouteContract> = {
  'tokens.read': {
    label: 'rpc.tokens.read',
    scope: GIT_TOKEN_RPC_SCOPES['tokens.read'].scope,
    workloads: ['cloud-agent-next', 'security-auto-analysis', 'cloudflare-security-sync'],
  },
  'cloud-agent': {
    label: 'rpc.cloud-agent',
    scope: GIT_TOKEN_RPC_SCOPES['cloud-agent'].scope,
    workloads: ['cloud-agent-next'],
  },
};
const gitTokenRpcPropsSchema = z.object({ caller: z.string().min(1) });

export class GitTokenRPCEntrypoint
  extends WorkerEntrypoint<CloudflareEnv>
  implements GitTokenReadService
{
  private githubService: GitHubTokenService;
  private installationLookupService: InstallationLookupService;
  private hostedWorkspaceGitHubRepositories: HostedWorkspaceGitHubRepositories;
  private gitlabLookupService: GitLabLookupService;
  private gitlabCredentialResolver: GitLabCredentialBroker;
  private githubUserAuthorizationService: GitHubUserAuthorizationService;
  /** One route resolver for every GitHub call this entrypoint makes. */
  private readonly egress: GitHubEgressRoutes;
  /** The invocation context every secret read from this entrypoint runs under. */
  private readonly secretsCtx: ExecutionContext;

  constructor(ctx: ExecutionContext, env: CloudflareEnv) {
    super(ctx, env);
    this.secretsCtx = ctx;
    this.egress = createGitHubEgressRoutes(env, ctx);
    this.githubService = new GitHubTokenService(env, ctx, this.egress);
    this.installationLookupService = new InstallationLookupService(env);
    this.hostedWorkspaceGitHubRepositories = new HostedWorkspaceGitHubRepositories(
      params => this.#findHostedWorkspaceInstallationWithLoginRepair(params),
      this.githubService,
      this.egress
    );
    this.gitlabLookupService = new GitLabLookupService(env);
    this.gitlabCredentialResolver = createGitLabCredentialBroker(env, ctx);
    this.githubUserAuthorizationService = new GitHubUserAuthorizationService(env, ctx);
  }

  async #admitRpc(auth: unknown, method: GitTokenRpcMethod) {
    const route = RPC_ROUTES[GIT_TOKEN_RPC_METHODS[method].route];
    const { data } = gitTokenRpcPropsSchema.safeParse(this.secretsCtx.props);
    const admission = await gitTokenRpcReceiver.admit(auth, this.env, route, {
      waitUntil: promise => this.ctx.waitUntil(promise),
      mode: 'enforce',
      expectedCaller: data?.caller,
    });
    if (admission.status !== 'admitted') return admission.status;
    if (data?.caller === undefined) {
      console.warn(
        JSON.stringify({
          event: 'internal_rpc_sts_refused',
          receiver: 'git-token-service',
          route: route.label,
          reason: 'missing_caller_props',
        })
      );
      return 'refused';
    }
    return admission.status;
  }

  async #refreshGitHubInstallationLogins(
    params: GetCloudAgentAuthForRepoParams,
    authorizationMode: 'generic' | 'managed' = 'generic',
    requestTimeoutMs?: number
  ): Promise<void> {
    const candidates = await this.installationLookupService.findRefreshCandidates(
      params,
      authorizationMode
    );
    if (!candidates.success) {
      return;
    }

    for (const candidate of candidates.candidates) {
      const refreshedAccountLogin = await this.githubService.refreshInstallationAccountLoginIfDue(
        candidate.installationId,
        candidate.githubAppType,
        requestTimeoutMs
      );
      if (
        !refreshedAccountLogin ||
        refreshedAccountLogin.toLowerCase() === candidate.accountLogin?.toLowerCase()
      ) {
        continue;
      }

      const wasUpdated = await this.installationLookupService.updateAccountLogin(
        candidate.integrationId,
        refreshedAccountLogin
      );
      if (!wasUpdated) {
        console.warn(
          JSON.stringify({
            message: 'GitHub installation login repair found no integration row to update',
            integrationId: candidate.integrationId,
            installationId: candidate.installationId,
            appType: candidate.githubAppType,
          })
        );
        continue;
      }

      console.log(
        JSON.stringify({
          message: 'Repaired GitHub installation account login after token lookup miss',
          integrationId: candidate.integrationId,
          installationId: candidate.installationId,
          appType: candidate.githubAppType,
        })
      );
    }
  }

  #shouldRepairGitHubInstallationLogin(
    params: GetTokenForRepoParams,
    reason: InstallationLookupFailure['reason'] | 'repository_not_installed'
  ): boolean {
    return (
      reason === 'no_installation_found' ||
      (params.expectedIntegrationId !== undefined && reason === 'integration_mismatch')
    );
  }

  async #findInstallationIdWithLoginRepair(params: GetTokenForRepoParams) {
    let installation = await this.installationLookupService.findInstallationId(params);
    if (
      !installation.success &&
      this.#shouldRepairGitHubInstallationLogin(params, installation.reason)
    ) {
      await this.#refreshGitHubInstallationLogins(params);
      installation = await this.installationLookupService.findInstallationId(params);
    }
    return installation;
  }

  async #findManagedInstallationWithLoginRepair(params: GetCloudAgentAuthForRepoParams) {
    let installation = await this.installationLookupService.findManagedInstallationForRepo(params);
    if (
      !installation.success &&
      this.#shouldRepairGitHubInstallationLogin(params, installation.reason)
    ) {
      await this.#refreshGitHubInstallationLogins(params, 'managed');
      installation = await this.installationLookupService.findManagedInstallationForRepo(params);
    }
    return installation;
  }

  async #findHostedWorkspaceInstallationWithLoginRepair(
    params: Parameters<InstallationLookupService['findHostedWorkspaceInstallation']>[0]
  ) {
    const installation =
      await this.installationLookupService.findHostedWorkspaceInstallation(params);
    if (installation.success || installation.reason !== 'integration_mismatch') return installation;

    await this.#refreshGitHubInstallationLogins(
      { ...params, accessPurpose: 'workflow' },
      'managed',
      HOSTED_GITHUB_REQUEST_TIMEOUT_MS
    );
    return this.installationLookupService.findHostedWorkspaceInstallation(params);
  }

  /**
   * Get a GitHub token for a repository.
   *
   * This is the main entry point - it handles the full flow:
   * 1. Looks up the GitHub App installation for this repo/user
   * 2. Validates the user has access (via org membership if applicable)
   * 3. Generates an installation access token restricted to this repository
   *
   * @param params - The repo and user context
   * @returns Token and installation details, or a failure reason
   */
  async getTokenForRepo(
    params: GetTokenForRepoParams,
    auth?: unknown
  ): Promise<GetTokenForRepoResult> {
    const status = await this.#admitRpc(auth, 'getTokenForRepo');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'database_not_configured' : 'no_installation_found',
      };
    }
    return guardRpc('getTokenForRepo', async () => {
      const installation = await this.#findInstallationIdWithLoginRepair(params);
      if (!installation.success) {
        switch (installation.reason) {
          case 'ambiguous_installation':
            return { success: false, reason: 'no_installation_found' };
          case 'database_not_configured':
          case 'invalid_repo_format':
          case 'no_installation_found':
          case 'invalid_org_id':
          case 'integration_mismatch':
            return { success: false, reason: installation.reason };
        }
      }

      const [, repoName] = params.githubRepo.split('/');
      if (!repoName) {
        return { success: false, reason: 'invalid_repo_format' };
      }

      try {
        const token = await this.githubService.getTokenForRepo(
          installation.installationId,
          repoName,
          installation.githubAppType
        );

        return {
          success: true,
          token,
          installationId: installation.installationId,
          accountLogin: installation.accountLogin,
          appType: installation.githubAppType,
        };
      } catch (error) {
        if (error instanceof GitHubTokenGenerationError && error.reason !== undefined) {
          return { success: false, reason: error.reason };
        }
        throw error;
      }
    });
  }

  /**
   * Get a GitHub token for a repository identified by its immutable ID. The installation is the
   * expected integration for this owner, and the token is restricted to that repository ID, so a
   * stale or reused repository name can never select a different repository.
   */
  async getTokenForRepositoryId(
    params: GetTokenForRepositoryIdParams,
    auth?: unknown
  ): Promise<GetTokenForRepoResult> {
    return guardRpc('getTokenForRepositoryId', () =>
      receiptedOperation(
        'getTokenForRepositoryId',
        { repositoryId: params.repositoryId, permissionScope: 'repository' },
        async () => {
          const status = await this.#admitRpc(auth, 'getTokenForRepositoryId');
          if (status !== 'admitted') {
            return {
              success: false,
              reason:
                status === 'unavailable' ? 'database_not_configured' : 'no_installation_found',
            };
          }
          const installation =
            await this.installationLookupService.findInstallationForRepositoryId(params);
          if (!installation.success) {
            return {
              success: false,
              reason:
                installation.reason === 'ambiguous_installation'
                  ? 'no_installation_found'
                  : installation.reason,
            };
          }
          try {
            const token = await this.githubService.getTokenForRepositoryIds(
              installation.installationId,
              [params.repositoryId],
              installation.githubAppType
            );
            return {
              success: true,
              token,
              installationId: installation.installationId,
              accountLogin: installation.accountLogin,
              appType: installation.githubAppType,
            };
          } catch (error) {
            if (error instanceof GitHubTokenGenerationError && error.reason !== undefined) {
              return { success: false, reason: error.reason };
            }
            throw error;
          }
        }
      )
    );
  }

  async authorizeCloudAgentGitHubRepo(
    params: GetCloudAgentAuthForRepoParams,
    auth?: unknown
  ): Promise<GitHubRepositoryAuthorizationResult> {
    const status = await this.#admitRpc(auth, 'authorizeCloudAgentGitHubRepo');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'database_not_configured' : 'no_installation_found',
      };
    }
    return guardRpc('authorizeCloudAgentGitHubRepo', async () => {
      try {
        const installation = await this.#findManagedInstallationWithLoginRepair(params);
        if (installation.success) return { success: true };
        return {
          success: false,
          reason:
            installation.reason === 'ambiguous_installation'
              ? 'no_installation_found'
              : installation.reason,
        };
      } catch (error) {
        if (!(error instanceof GitHubInstallationLoginRepairIncompleteError)) throw error;
        return { success: false, reason: GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE };
      }
    });
  }

  async listHostedWorkspaceGitHubRepositories(
    params: ListHostedWorkspaceGitHubRepositoriesParams,
    auth?: unknown
  ): Promise<ListHostedWorkspaceGitHubRepositoriesResult> {
    const status = await this.#admitRpc(auth, 'listHostedWorkspaceGitHubRepositories');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'refused' ? 'access_denied' : 'temporarily_unavailable',
      };
    }
    return guardRpc('listHostedWorkspaceGitHubRepositories', () =>
      this.hostedWorkspaceGitHubRepositories.list(params)
    );
  }

  async resolveHostedWorkspaceGitHubRepositories(
    params: ResolveHostedWorkspaceGitHubRepositoriesParams,
    auth?: unknown
  ): Promise<ResolveHostedWorkspaceGitHubRepositoriesResult> {
    const status = await this.#admitRpc(auth, 'resolveHostedWorkspaceGitHubRepositories');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'refused' ? 'access_denied' : 'temporarily_unavailable',
      };
    }
    return guardRpc('resolveHostedWorkspaceGitHubRepositories', () =>
      this.hostedWorkspaceGitHubRepositories.resolve(params)
    );
  }

  async getCloudAgentAuthForRepo(
    params: GetCloudAgentAuthForRepoParams,
    auth?: unknown
  ): Promise<GetCloudAgentAuthForRepoResult> {
    const status = await this.#admitRpc(auth, 'getCloudAgentAuthForRepo');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'database_not_configured' : 'no_installation_found',
      };
    }
    return guardRpc('getCloudAgentAuthForRepo', () => this.#resolveCloudAgentAuthForRepo(params));
  }

  /**
   * Installation auth for a repository identified by its immutable ID: the expected integration
   * must belong to this owner and list the ID, and the token is restricted to that ID.
   */
  async #resolveRepositoryIdAuth(params: {
    userId: string;
    orgId?: string;
    expectedIntegrationId: string;
    repositoryId: number;
  }): Promise<GetCloudAgentAuthForRepoResult> {
    const installation =
      await this.installationLookupService.findInstallationForRepositoryId(params);
    if (!installation.success) {
      return {
        success: false,
        reason:
          installation.reason === 'ambiguous_installation'
            ? 'no_installation_found'
            : installation.reason,
      };
    }
    try {
      return {
        success: true,
        githubToken: await this.githubService.getRepositoryOnlyTokenForRepositoryIds(
          installation.installationId,
          [params.repositoryId],
          installation.githubAppType,
          installation.permissions ?? null
        ),
        installationId: installation.installationId,
        accountLogin: installation.accountLogin,
        appType: installation.githubAppType,
        source: 'installation',
        // The repository-ID lookup proves the integration belongs to this owner.
        ownedByOrganizationId: params.orgId ?? null,
        gitAuthor: this.#getInstallationAuthor(installation.githubAppType),
      };
    } catch (error) {
      if (error instanceof GitHubRepositoryPermissionsUnavailableError) {
        return { success: false, reason: 'repository_permissions_unavailable' };
      }
      if (error instanceof GitHubTokenGenerationError && error.reason !== undefined) {
        return { success: false, reason: error.reason };
      }
      throw error;
    }
  }

  async #resolveTaskInstallationPermissions(installation: {
    installationId: string;
    githubAppType: GitHubAppType;
    permissions: Record<string, unknown> | null;
  }): Promise<SessionRepositoryPermissions> {
    const stored = installation.permissions ?? null;
    const narrowed = narrowSessionRepositoryPermissions(stored);
    if (narrowed !== null) return narrowed;
    if (stored !== null && Object.keys(stored).length > 0) {
      throw new GitHubRepositoryPermissionsUnavailableError();
    }
    return this.githubService.resolveSessionRepositoryPermissions(
      installation.installationId,
      installation.githubAppType,
      null
    );
  }

  async #resolveCloudAgentAuthForRepo(
    params: GetCloudAgentAuthForRepoParams & { taskScope?: GitHubTaskScope },
    options?: { includeInstallationPermissions?: boolean }
  ): Promise<InternalCloudAgentAuth> {
    const installation = await this.#findManagedInstallationWithLoginRepair(params);
    if (!installation.success) {
      switch (installation.reason) {
        case 'ambiguous_installation':
          return {
            success: false,
            reason: 'no_installation_found',
            rejectionProvenance: 'ambiguous_eligible_installations',
          };
        case 'no_installation_found':
          return {
            success: false,
            reason: installation.reason,
            rejectionProvenance: 'managed_lookup_miss',
          };
        case 'database_not_configured':
        case 'invalid_repo_format':
        case 'repository_not_installed':
        case 'invalid_org_id':
        case 'integration_mismatch':
          return { success: false, reason: installation.reason };
      }
    }

    const installationAuthor = this.#getInstallationAuthor(installation.githubAppType);
    const installationAuth = async (
      fallbackReason?: ManagedGitHubFallbackReason
    ): Promise<InternalCloudAgentAuth> => {
      try {
        const installationPermissions =
          options?.includeInstallationPermissions === true
            ? await this.#resolveTaskInstallationPermissions(installation)
            : installation.permissions;
        return {
          success: true,
          githubToken: await this.githubService.getRepositoryOnlyToken(
            installation.installationId,
            installation.repoName,
            installation.githubAppType,
            installationPermissions
          ),
          installationId: installation.installationId,
          accountLogin: installation.accountLogin,
          appType: installation.githubAppType,
          source: 'installation',
          ownedByOrganizationId: installation.ownedByOrganizationId,
          gitAuthor: installationAuthor,
          ...(fallbackReason !== undefined ? { fallbackReason } : {}),
          ...(options?.includeInstallationPermissions ? { installationPermissions } : {}),
        };
      } catch (error) {
        if (error instanceof GitHubRepositoryPermissionsUnavailableError) {
          return { success: false, reason: 'repository_permissions_unavailable' };
        }
        if (error instanceof GitHubTokenGenerationError && error.reason !== undefined) {
          return {
            success: false,
            reason: error.reason,
            ...(error.rejectionProvenance !== undefined
              ? { rejectionProvenance: error.rejectionProvenance }
              : {}),
          };
        }
        throw error;
      }
    };

    if (params.permissionScope === 'repository' || params.allowUserAuthorization !== true)
      return installationAuth();
    if (installation.githubAppType === 'lite') return installationAuth('lite_installation');
    if (
      installation.permissions?.contents !== 'write' ||
      installation.permissions?.pull_requests !== 'write'
    ) {
      return installationAuth('insufficient_user_access');
    }

    const selection = await this.githubUserAuthorizationService.selectUserAuthorization({
      ...params,
      allowCommitSigning: params.taskScope === undefined,
    });
    if (!selection.selected) return installationAuth(selection.reason);
    if (params.taskScope && selection.credentialSource === 'provided_token')
      return { success: false, reason: 'provided_token_not_supported' };

    return {
      success: true,
      githubToken: selection.token,
      installationId: installation.installationId,
      accountLogin: installation.accountLogin,
      appType: installation.githubAppType,
      source: 'user',
      ownedByOrganizationId: installation.ownedByOrganizationId,
      gitAuthor: selection.gitAuthor,
      commitCoAuthor: installationAuthor,
      ...(params.taskScope === undefined && selection.gitSigning
        ? { gitSigning: selection.gitSigning }
        : {}),
      ...(options?.includeInstallationPermissions
        ? { installationPermissions: installation.permissions }
        : {}),
    };
  }

  async #resolveReadOnlyGitHubAuth(params: {
    userId: string;
    orgId: string;
    owner: string;
    repo: string;
    expectedIntegrationId?: string;
    repositoryId?: number;
    expectedIdentity?: GitHubSessionIdentity;
  }): Promise<
    | (GetCloudAgentAuthForRepoSuccess & ReadOnlyGitHubScope)
    | {
        success: false;
        reason:
          | Exclude<InstallationLookupFailure['reason'], 'ambiguous_installation'>
          | 'identity_mismatch'
          | 'repository_mismatch'
          | 'repository_not_installed'
          | 'source_unavailable';
        rejectionProvenance?: GitHubBrokerRejectionProvenance;
      }
  > {
    const installation = await this.installationLookupService.findManagedInstallationForRepo({
      userId: params.userId,
      orgId: params.orgId,
      accessPurpose: 'workflow',
      githubRepo: `${params.owner}/${params.repo}`,
      ...(params.expectedIntegrationId === undefined
        ? {}
        : { expectedIntegrationId: params.expectedIntegrationId }),
    });
    if (!installation.success) {
      return installation.reason === 'ambiguous_installation'
        ? {
            success: false,
            reason: 'no_installation_found',
            rejectionProvenance: 'ambiguous_eligible_installations',
          }
        : { success: false, reason: installation.reason };
    }
    if (
      installation.ownedByOrganizationId !== params.orgId ||
      installation.integrationId === undefined ||
      (params.expectedIntegrationId !== undefined &&
        installation.integrationId !== params.expectedIntegrationId)
    ) {
      return { success: false, reason: 'integration_mismatch' };
    }

    const identity = {
      installationId: installation.installationId,
      accountLogin: installation.accountLogin,
      appType: installation.githubAppType,
      gitAuthor: this.#getInstallationAuthor(installation.githubAppType),
    };
    if (
      params.expectedIdentity !== undefined &&
      JSON.stringify(params.expectedIdentity) !== JSON.stringify(identity)
    ) {
      return { success: false, reason: 'identity_mismatch' };
    }

    const { token, repositoryId } = await this.githubService.getReadOnlyRepositoryToken(
      installation.installationId,
      installation.githubAppType,
      {
        name: params.repo,
        ...(params.repositoryId === undefined ? {} : { id: params.repositoryId }),
      }
    );
    const failure = await verifyLegacyGitHubRepositoryId(
      params.owner,
      params.repo,
      repositoryId,
      token,
      await this.egress.forInstallation(installation.installationId)
    );
    if (failure) return { success: false, reason: failure };
    return {
      ...identity,
      success: true,
      readOnly: true,
      integrationId: installation.integrationId,
      repositoryId,
      githubToken: token,
      source: 'installation',
      ownedByOrganizationId: params.orgId,
    };
  }

  supportsReadOnlyGitHubSessionCapability(): true {
    return true;
  }

  async issueGitHubSessionCapability(
    params: IssueGitHubSessionCapabilityParams,
    rpcAuth?: unknown
  ): Promise<IssueGitHubSessionCapabilityResult> {
    return guardRpc('issueGitHubSessionCapability', () =>
      receiptedOperation(
        'issueGitHubSessionCapability',
        { ...(params.repositoryId === undefined ? {} : { repositoryId: params.repositoryId }) },
        async () => {
          const status = await this.#admitRpc(rpcAuth, 'issueGitHubSessionCapability');
          if (status !== 'admitted') {
            return {
              success: false,
              reason:
                status === 'unavailable' ? 'database_not_configured' : 'no_installation_found',
            };
          }
          const repository = normalizeGitHubRepository(params.githubRepo);
          if (!repository) return { success: false, reason: 'invalid_repo_format' };
          if (
            !params.outboundContainerId ||
            (params.permissionScope !== undefined && params.permissionScope !== 'repository') ||
            (params.taskScope && params.permissionScope !== undefined)
          )
            return { success: false, reason: 'capability_configuration_error' };

          const readOnly = params.readOnly === true;
          if (
            params.readOnly !== undefined &&
            (!readOnly ||
              params.orgId === undefined ||
              params.accessPurpose !== 'workflow' ||
              (params.allowUserAuthorization !== undefined &&
                params.allowUserAuthorization !== false) ||
              params.taskScope !== undefined ||
              (params.repositoryId !== undefined &&
                (!Number.isSafeInteger(params.repositoryId) || params.repositoryId <= 0)))
          )
            return { success: false, reason: 'capability_configuration_error' };

          if (
            !readOnly &&
            params.repositoryId !== undefined &&
            (params.expectedIntegrationId === undefined ||
              params.taskScope ||
              params.permissionScope !== undefined ||
              params.allowUserAuthorization === true)
          )
            return { success: false, reason: 'capability_configuration_error' };

          let auth: GetCloudAgentAuthForRepoResult;
          let readOnlyScope: ReadOnlyGitHubScope | undefined;
          try {
            if (readOnly && params.orgId !== undefined) {
              const scoped = await this.#resolveReadOnlyGitHubAuth({
                ...params,
                ...repository,
                orgId: params.orgId,
              });
              if (!scoped.success)
                return {
                  success: false,
                  reason:
                    scoped.reason === 'identity_mismatch' ? 'source_unavailable' : scoped.reason,
                  ...(scoped.rejectionProvenance === undefined
                    ? {}
                    : { rejectionProvenance: scoped.rejectionProvenance }),
                };
              auth = scoped;
              readOnlyScope = {
                readOnly: true,
                integrationId: scoped.integrationId,
                repositoryId: scoped.repositoryId,
              };
            } else {
              auth =
                params.repositoryId !== undefined && params.expectedIntegrationId !== undefined
                  ? await this.#resolveRepositoryIdAuth({
                      userId: params.userId,
                      ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
                      expectedIntegrationId: params.expectedIntegrationId,
                      repositoryId: params.repositoryId,
                    })
                  : await this.#resolveCloudAgentAuthForRepo({
                      ...params,
                      githubRepo: `${repository.owner}/${repository.repo}`,
                    });
            }
          } catch (error) {
            if (readOnly && error instanceof GitHubRepositoryPermissionsUnavailableError)
              return { success: false, reason: 'repository_permissions_unavailable' };
            if (
              readOnly &&
              error instanceof GitHubTokenGenerationError &&
              error.reason !== undefined
            )
              return {
                success: false,
                reason: error.reason,
                ...(error.rejectionProvenance === undefined
                  ? {}
                  : { rejectionProvenance: error.rejectionProvenance }),
              };
            // The provider answered the installation-token request, so this is a
            // bounded credential denial, not an RPC failure. The token service
            // already classified the provider message; only the capability result
            // carries the narrower IP allow-list decision. A named reason and a
            // non-403 status keep their existing handling.
            if (
              error instanceof GitHubTokenGenerationError &&
              error.status === 403 &&
              error.reason === undefined
            )
              return {
                success: false,
                reason:
                  error.causeCode === 'ip_allow_list'
                    ? GITHUB_IP_ALLOW_LIST
                    : GITHUB_INSTALLATION_TOKEN_REJECTED,
              };
            throw error;
          }
          if (!auth.success) return auth;

          let taskGrant: GitHubTaskGrant | undefined;
          if (params.taskScope) {
            try {
              const githubFetch =
                auth.source === 'installation'
                  ? await this.egress.forInstallation(auth.installationId)
                  : null;
              taskGrant = await new GitHubTaskResources(
                auth.githubToken,
                this.env,
                this.secretsCtx,
                githubFetch
              ).issue(repository.owner, repository.repo, params.taskScope);
            } catch (error) {
              return {
                success: false,
                reason:
                  error instanceof GitHubTaskResourceError ? error.reason : 'source_unavailable',
              };
            }
          }
          // The authorization service decides the rollout allowlist; a
          // task-scoped capability still never carries signing.
          const signing = params.taskScope === undefined ? auth.gitSigning : undefined;
          let capability: string;
          try {
            const encryptionKey = await readGitTokenServiceSecret(
              this.env,
              'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
              this.secretsCtx
            );
            capability = new GitHubSessionCapabilityCodec(encryptionKey).issue({
              userId: params.userId,
              accessPurpose: params.accessPurpose ?? 'workflow',
              outboundContainerId: params.outboundContainerId,
              ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
              ...(params.expectedIntegrationId !== undefined
                ? { integrationId: params.expectedIntegrationId }
                : {}),
              ...repository,
              ...(params.repositoryId !== undefined ? { repositoryId: params.repositoryId } : {}),
              ...(params.permissionScope ? { permissionScope: params.permissionScope } : {}),
              ...readOnlyScope,
              source: auth.source,
              identity: this.#getSessionIdentity(auth),
              ...(taskGrant ? { taskGrant } : {}),
              ...(signing
                ? {
                    signing: {
                      authorizationId: signing.authorizationId,
                      githubUserId: signing.githubUserId,
                      connectionGeneration: signing.connectionGeneration,
                      signingKeyVersion: signing.signingKeyVersion,
                    },
                  }
                : {}),
            });
          } catch {
            return { success: false, reason: 'capability_configuration_error' };
          }
          const success = {
            success: true as const,
            capability,
            ...(params.permissionScope ? { permissionScope: params.permissionScope } : {}),
            ...(taskGrant ? { taskGrant } : {}),
            installationId: auth.installationId,
            accountLogin: auth.accountLogin,
            appType: auth.appType,
            source: auth.source,
            ownedByOrganizationId: auth.ownedByOrganizationId,
            gitAuthor: auth.gitAuthor,
            ...(auth.commitCoAuthor !== undefined ? { commitCoAuthor: auth.commitCoAuthor } : {}),
            ...(signing !== undefined
              ? {
                  gitSigning: {
                    authorizationId: signing.authorizationId,
                    connectionGeneration: signing.connectionGeneration,
                    signingKeyVersion: signing.signingKeyVersion,
                    publicKey: signing.publicKey,
                    email: signing.email,
                  },
                }
              : {}),
            ...(auth.fallbackReason !== undefined ? { fallbackReason: auth.fallbackReason } : {}),
          };
          return readOnlyScope ? { ...success, ...readOnlyScope } : success;
        }
      )
    );
  }

  async redeemGitHubSessionCapability(
    params: RedeemGitHubSessionCapabilityParams,
    rpcAuth?: unknown
  ): Promise<RedeemGitHubSessionCapabilityResult> {
    return guardRpc('redeemGitHubSessionCapability', () =>
      receiptedOperation(
        'redeemGitHubSessionCapability',
        { permissionScope: 'session_capability' },
        async () => {
          const status = await this.#admitRpc(rpcAuth, 'redeemGitHubSessionCapability');
          if (status !== 'admitted') {
            return {
              success: false,
              reason: status === 'unavailable' ? 'source_unavailable' : 'invalid_capability',
            };
          }
          let claims;
          try {
            const encryptionKey = await readGitTokenServiceSecret(
              this.env,
              'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
              this.secretsCtx
            );
            claims = new GitHubSessionCapabilityCodec(encryptionKey).decode(params.capability);
          } catch (error) {
            if (error instanceof GitHubSessionCapabilityError) {
              return { success: false, reason: error.reason };
            }
            return { success: false, reason: 'capability_configuration_error' };
          }

          if (claims.outboundContainerId !== params.outboundContainerId) {
            return { success: false, reason: 'container_mismatch' };
          }

          if (claims.version === 2 && claims.readOnly) {
            return this.#redeemReadOnlyGitHubCapability(params, claims);
          }

          if (claims.version === 2) {
            const repositoryId = claims.repositoryId;
            const integrationId = claims.integrationId;
            return redeemLegacyGitHubCapability(params, claims, {
              // A capability bound to a repository ID is always redeemed by that ID.
              resolveAuth: params =>
                repositoryId !== undefined && integrationId !== undefined
                  ? this.#resolveRepositoryIdAuth({
                      userId: params.userId,
                      ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
                      expectedIntegrationId: integrationId,
                      repositoryId,
                    })
                  : this.#resolveCloudAgentAuthForRepo(params),
              resolveUserAuth: params => this.#redeemPinnedUserAuthorization(params),
              scopeUserToken: async ({
                token,
                owner,
                repo,
                installationId,
                appType,
                installationPermissions,
                expectedRepositoryId,
                expectedRepositoryNodeIds,
              }) => {
                try {
                  let rawPermissions = installationPermissions;
                  if (rawPermissions === undefined) {
                    const lookup = await this.#findManagedInstallationWithLoginRepair({
                      userId: claims.userId,
                      accessPurpose: claims.accessPurpose ?? 'workflow',
                      ...(claims.orgId !== undefined ? { orgId: claims.orgId } : {}),
                      ...(claims.integrationId !== undefined
                        ? { expectedIntegrationId: claims.integrationId }
                        : {}),
                      githubRepo: `${owner}/${repo}`,
                    });
                    rawPermissions = lookup.success ? lookup.permissions : null;
                  }
                  const permissions =
                    narrowSessionRepositoryPermissions(rawPermissions) ??
                    (await this.githubService.resolveSessionRepositoryPermissions(
                      installationId,
                      appType,
                      null
                    ));
                  if (permissions.contents !== 'write' || permissions.pull_requests !== 'write') {
                    return { success: false, reason: 'source_unavailable' };
                  }
                  const resources = new GitHubTaskResources(token, this.env, this.secretsCtx);
                  const repository = await resources.repository(owner, repo);
                  if (
                    expectedRepositoryId !== undefined &&
                    repository.id !== expectedRepositoryId
                  ) {
                    return { success: false, reason: 'repository_mismatch' };
                  }
                  if (expectedRepositoryNodeIds?.some(nodeId => nodeId !== repository.node_id)) {
                    return { success: false, reason: 'repository_mismatch' };
                  }
                  const scopedToken = await resources.scopeUserToken({
                    owner,
                    repositoryIds: [repository.id],
                    permissions,
                  });
                  return { success: true, token: scopedToken };
                } catch (error) {
                  if (error instanceof GitHubRepositoryPermissionsUnavailableError) {
                    return { success: false, reason: 'repository_permissions_unavailable' };
                  }
                  return {
                    success: false,
                    reason:
                      error instanceof GitHubTaskResourceError
                        ? error.reason
                        : 'source_unavailable',
                  };
                }
              },
              verifyRepositoryNodeIds: async ({
                token,
                owner,
                repo,
                expectedRepositoryNodeIds,
                githubFetch,
              }) => {
                try {
                  const repository = await new GitHubTaskResources(
                    token,
                    this.env,
                    this.secretsCtx,
                    githubFetch
                  ).repository(owner, repo);
                  return expectedRepositoryNodeIds.every(nodeId => nodeId === repository.node_id)
                    ? null
                    : 'repository_mismatch';
                } catch (error) {
                  return error instanceof GitHubTaskResourceError &&
                    error.reason === 'repository_mismatch'
                    ? 'repository_mismatch'
                    : 'source_unavailable';
                }
              },
              installationFetch: installationId => this.egress.forInstallation(installationId),
              matchesIdentity: (identity, auth) => this.#matchesSessionIdentity(identity, auth),
              formatAuthorization: (url, token) => this.#formatUpstreamAuthorization(url, token),
            });
          }

          // Validate the URL before evaluating the task request.
          const parsedRequest = parseGitHubCapabilityRequest(
            params.requestMethod,
            params.requestUrl
          );
          if (parsedRequest.failure) return { success: false, reason: parsedRequest.failure };

          const taskDecision = authorizeGitHubTaskRequest(
            {
              method: params.requestMethod,
              url: params.requestUrl,
              contentType: params.requestContentType,
              body: params.requestBody,
            },
            claims.taskGrant
          );
          if (!taskDecision.allowed) return { success: false, reason: taskDecision.reason };

          const authParams = {
            userId: claims.userId,
            accessPurpose: claims.accessPurpose ?? 'workflow',
            ...(claims.orgId !== undefined ? { orgId: claims.orgId } : {}),
            ...(claims.integrationId !== undefined
              ? { expectedIntegrationId: claims.integrationId }
              : {}),
            githubRepo: `${claims.owner}/${claims.repo}`,
          };
          let auth: InternalCloudAgentAuth | null;
          if (claims.source === 'user') {
            const selected = await this.#redeemPinnedUserAuthorization(authParams);
            if (selected?.success && selected.credentialSource === 'provided_token')
              return { success: false, reason: 'provided_token_not_supported' };
            auth = selected;
          } else {
            try {
              auth = await this.#resolveCloudAgentAuthForRepo(authParams, {
                includeInstallationPermissions: true,
              });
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
          if (!this.#matchesSessionIdentity(claims.identity, auth)) {
            return { success: false, reason: 'identity_mismatch' };
          }

          let authorization: string | null;
          try {
            const githubFetch =
              auth.source === 'installation'
                ? await this.egress.forInstallation(auth.installationId)
                : null;
            authorization = await authorizeGitHubTaskCredential(
              this.env,
              this.githubService,
              auth,
              claims.taskGrant,
              taskDecision,
              params.requestUrl,
              this.secretsCtx,
              githubFetch
            );
            if (authorization !== null) {
              authorization = this.#formatUpstreamAuthorization(params.requestUrl, authorization);
            }
          } catch (error) {
            return {
              success: false,
              reason:
                error instanceof GitHubRepositoryPermissionsUnavailableError
                  ? 'repository_permissions_unavailable'
                  : error instanceof GitHubTaskResourceError
                    ? error.reason
                    : 'source_unavailable',
            };
          }
          return {
            success: true,
            authorization,
            installationId: auth.installationId,
            source: auth.source,
            appType: auth.appType,
          };
        }
      )
    );
  }

  async #redeemReadOnlyGitHubCapability(
    params: RedeemGitHubSessionCapabilityParams,
    claims: Extract<GitHubSessionCapabilityClaims, { readOnly: true }>
  ): Promise<RedeemGitHubSessionCapabilityResult> {
    const denial = validateReadOnlyGitHubRequest(params.requestMethod, params.requestUrl, claims);
    if (denial) return { success: false, reason: denial };
    try {
      const scoped = await this.#resolveReadOnlyGitHubAuth({
        ...claims,
        expectedIntegrationId: claims.integrationId,
        expectedIdentity: claims.identity,
      });
      if (!scoped.success) {
        switch (scoped.reason) {
          case 'integration_mismatch':
          case 'identity_mismatch':
          case 'repository_mismatch':
            return { success: false, reason: scoped.reason };
          default:
            return { success: false, reason: 'source_unavailable' };
        }
      }
      return {
        success: true,
        readOnly: true,
        authorization: this.#formatUpstreamAuthorization(params.requestUrl, scoped.githubToken),
        appType: scoped.appType,
        installationId: scoped.installationId,
        source: 'installation',
      };
    } catch (error) {
      return {
        success: false,
        reason:
          error instanceof GitHubRepositoryPermissionsUnavailableError
            ? 'repository_permissions_unavailable'
            : 'source_unavailable',
      };
    }
  }

  #getSessionIdentity(auth: GetCloudAgentAuthForRepoSuccess): GitHubSessionIdentity {
    return {
      installationId: auth.installationId,
      accountLogin: auth.accountLogin,
      appType: auth.appType,
      gitAuthor: auth.gitAuthor,
      ...(auth.commitCoAuthor !== undefined ? { commitCoAuthor: auth.commitCoAuthor } : {}),
    };
  }

  #matchesSessionIdentity(
    issuedIdentity: GitHubSessionIdentity,
    auth: GetCloudAgentAuthForRepoSuccess
  ): boolean {
    return JSON.stringify(issuedIdentity) === JSON.stringify(this.#getSessionIdentity(auth));
  }

  #formatUpstreamAuthorization(requestUrl: string, token: string): string {
    return new URL(requestUrl).hostname === 'github.com'
      ? `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
      : `Bearer ${token}`;
  }

  async #redeemPinnedUserAuthorization(
    params: GetCloudAgentAuthForRepoParams & { strictRepositoryLookup?: true }
  ): Promise<PinnedGitHubUserAuthorization | null> {
    const installation = await this.#findManagedInstallationWithLoginRepair(params);
    if (!installation.success && installation.reason === 'integration_mismatch') {
      return { success: false, reason: 'integration_mismatch' };
    }
    if (!installation.success || installation.githubAppType === 'lite') return null;
    const installationPermissions = installation.permissions ?? null;
    const narrowedPermissions = narrowSessionRepositoryPermissions(installationPermissions);
    const hasStoredPermissions =
      installationPermissions !== null && Object.keys(installationPermissions).length > 0;
    const storedPermissionsAllowWrite =
      narrowedPermissions !== null &&
      narrowedPermissions.contents === 'write' &&
      narrowedPermissions.pull_requests === 'write';
    if (hasStoredPermissions && narrowedPermissions !== null && !storedPermissionsAllowWrite) {
      return null;
    }
    const selection = await this.githubUserAuthorizationService.selectUserAuthorization(params);
    if (!selection.selected) return null;
    if (!storedPermissionsAllowWrite && selection.credentialSource === 'provided_token') {
      return null;
    }
    return {
      success: true,
      githubToken: selection.token,
      installationId: installation.installationId,
      accountLogin: installation.accountLogin,
      appType: installation.githubAppType,
      source: 'user',
      ownedByOrganizationId: installation.ownedByOrganizationId,
      credentialSource: selection.credentialSource,
      installationPermissions,
      gitAuthor: selection.gitAuthor,
      commitCoAuthor: this.#getInstallationAuthor(installation.githubAppType),
    };
  }

  #getInstallationAuthor(appType: GitHubAppType): GitAuthorConfig {
    const slug =
      appType === 'lite'
        ? this.env.GITHUB_LITE_APP_SLUG || this.env.GITHUB_APP_SLUG
        : this.env.GITHUB_APP_SLUG;
    const userId =
      appType === 'lite'
        ? this.env.GITHUB_LITE_APP_BOT_USER_ID || this.env.GITHUB_APP_BOT_USER_ID
        : this.env.GITHUB_APP_BOT_USER_ID;
    if (!slug || !userId) {
      throw new Error(`GitHub ${appType} App bot identity is not configured`);
    }
    return {
      name: `${slug}[bot]`,
      email: `${userId}+${slug}[bot]@users.noreply.github.com`,
    };
  }

  /**
   * Get a GitHub installation access token by installation ID.
   *
   * Use this when you already have the installation ID (e.g., from a previous
   * getTokenForRepo call that was stored in session metadata).
   *
   * @param installationId - GitHub App installation ID
   * @param appType - 'standard' (read/write) or 'lite' (read-only)
   * @returns The installation access token
   */
  async getToken(
    installationId: string,
    appType: GitHubAppType = 'standard',
    expectedIntegrationId?: string,
    allowAuthenticationRecovery = false,
    auth?: unknown
  ): Promise<string> {
    return guardRpc('getToken', () =>
      receiptedOperation('getToken', { installationId }, async () => {
        const status = await this.#admitRpc(auth, 'getToken');
        if (status === 'unavailable') {
          throw new Error('Git token RPC authentication unavailable');
        }
        if (status !== 'admitted') {
          throw new GitHubInstallationAccessDeniedError();
        }
        await this.installationLookupService.assertActiveAssociationForInstallation(
          installationId,
          appType,
          expectedIntegrationId,
          allowAuthenticationRecovery
        );
        return this.githubService.getToken(
          installationId,
          appType,
          undefined,
          allowAuthenticationRecovery
        );
      })
    );
  }

  /**
   * Like getToken, but the token is restricted to one repository identified by its immutable
   * GitHub ID, so the caller can only act on that repository whatever its current name.
   */
  async getRepositoryToken(
    installationId: string,
    appType: GitHubAppType,
    expectedIntegrationId: string,
    repositoryId: number,
    auth?: unknown
  ): Promise<string> {
    const status = await this.#admitRpc(auth, 'getRepositoryToken');
    if (status === 'unavailable') {
      throw new Error('Git token RPC authentication unavailable');
    }
    if (status !== 'admitted') {
      throw new GitHubInstallationAccessDeniedError();
    }
    return guardRpc('getRepositoryToken', async () => {
      await this.installationLookupService.assertActiveAssociationForInstallation(
        installationId,
        appType,
        expectedIntegrationId
      );
      return this.githubService.getTokenForRepositoryIds(installationId, [repositoryId], appType);
    });
  }

  /**
   * Mint a token for a stored integration on behalf of its owner. Callers pass
   * the owning user (and org, for org-owned resources); an integration that
   * belongs to anyone else is reported as unavailable.
   */
  async getTokenForIntegration(
    params: GetTokenForIntegrationParams,
    auth?: unknown
  ): Promise<GetTokenForIntegrationResult> {
    if ((await this.#admitRpc(auth, 'getTokenForIntegration')) !== 'admitted') {
      return { success: false, reason: 'unavailable' };
    }
    return guardRpc('getTokenForIntegration', async () => {
      const parsed = GetTokenForIntegrationParamsSchema.safeParse(params);
      if (!parsed.success) return { success: false, reason: 'unavailable' };
      const { integrationId, userId, orgId } = parsed.data;
      const association = await this.installationLookupService.findActiveAssociationById(
        integrationId,
        orgId === undefined ? { userId } : { userId, orgId }
      );
      if (!association.success) return { success: false, reason: 'unavailable' };
      const token = await this.githubService.getToken(
        association.installationId,
        association.githubAppType
      );
      return { success: true, token };
    });
  }

  /**
   * Get the runtime GitLab credential for the user/org and generic session context.
   * Review-origin repository sessions resolve their exact stored project token;
   * ordinary sessions preserve the existing integration-token path.
   */
  async getGitLabToken(
    params: GetGitLabTokenParams,
    auth?: unknown
  ): Promise<GetGitLabTokenResult> {
    const status = await this.#admitRpc(auth, 'getGitLabToken');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'database_not_configured' : 'no_token',
      };
    }
    return guardRpc('getGitLabToken', () =>
      resolveGitLabRuntimeToken(params, {
        lookupService: this.gitlabLookupService,
        credentialResolver: this.gitlabCredentialResolver,
      })
    );
  }

  async getBitbucketToken(
    params: GetBitbucketTokenParams,
    auth?: unknown
  ): Promise<GetBitbucketTokenResult> {
    const status = await this.#admitRpc(auth, 'getBitbucketToken');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'refused' ? 'insufficient_permissions' : 'temporarily_unavailable',
      };
    }
    return guardRpc('getBitbucketToken', async () => {
      if (!params.orgId) return { success: false, reason: 'invalid_request' };
      const result = await resolveBitbucketToken(this.env, params, undefined, this.secretsCtx);
      return result.success ? { success: true, token: result.token } : result;
    });
  }

  async issueBitbucketSessionCapability(
    params: IssueBitbucketSessionCapabilityParams,
    auth?: unknown
  ): Promise<IssueBitbucketSessionCapabilityResult> {
    const status = await this.#admitRpc(auth, 'issueBitbucketSessionCapability');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'refused' ? 'insufficient_permissions' : 'temporarily_unavailable',
      };
    }
    return guardRpc('issueBitbucketSessionCapability', async () => {
      const resolved = await resolveBitbucketCapabilitySubject(
        this.env,
        {
          userId: params.userId,
          orgId: params.orgId,
          ...(params.expectedIntegrationId !== undefined
            ? { expectedIntegrationId: params.expectedIntegrationId }
            : {}),
          workspaceUuid: params.workspaceUuid,
          repositoryUuid: params.repositoryUuid,
          repositoryUrl: params.repositoryUrl,
        },
        undefined,
        this.secretsCtx
      );
      if (!resolved.success) return resolved;
      const { subject } = resolved;
      try {
        const encryptionKey = await readGitTokenServiceSecret(
          this.env,
          'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
          this.secretsCtx
        );
        const capability = new BitbucketSessionCapabilityCodec(encryptionKey).issue({
          userId: params.userId,
          orgId: params.orgId,
          integrationId: subject.integrationId,
          workspaceUuid: subject.workspaceUuid,
          workspaceSlug: subject.workspaceSlug,
          repositoryUuid: subject.repositoryUuid,
          repositoryFullName: subject.repositoryFullName,
          tokenDigest: await sha256Hex(subject.token),
          oauthCredentialId: subject.oauthCredentialId,
          ...(params.reviewScope === undefined ? {} : { reviewScope: params.reviewScope }),
          outboundContainerId: params.outboundContainerId,
        });
        return {
          success: true,
          capability,
          gitUrl: `https://bitbucket.org/${subject.repositoryFullName}.git`,
        };
      } catch {
        return { success: false, reason: 'capability_configuration_error' };
      }
    });
  }

  async redeemBitbucketSessionCapability(
    params: RedeemBitbucketSessionCapabilityParams,
    auth?: unknown
  ): Promise<RedeemBitbucketSessionCapabilityResult> {
    const status = await this.#admitRpc(auth, 'redeemBitbucketSessionCapability');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'source_unavailable' : 'invalid_capability',
      };
    }
    return guardRpc('redeemBitbucketSessionCapability', async () => {
      let claims;
      try {
        const encryptionKey = await readGitTokenServiceSecret(
          this.env,
          'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
          this.secretsCtx
        );
        claims = new BitbucketSessionCapabilityCodec(encryptionKey).decode(params.capability);
      } catch (error) {
        if (error instanceof BitbucketSessionCapabilityError) {
          return { success: false, reason: error.reason };
        }
        return { success: false, reason: 'capability_configuration_error' };
      }

      if (claims.outboundContainerId !== params.outboundContainerId) {
        return { success: false, reason: 'container_mismatch' };
      }
      const upstream = validateBitbucketCapabilityUpstream(
        params.requestMethod,
        params.requestUrl,
        claims.repositoryFullName,
        claims.reviewScope
      );
      if (upstream.failure) return { success: false, reason: upstream.failure };

      const resolved = await resolveBitbucketCapabilitySubject(
        this.env,
        {
          userId: claims.userId,
          orgId: claims.orgId,
          expectedIntegrationId: claims.integrationId,
          workspaceUuid: claims.workspaceUuid,
          repositoryUuid: claims.repositoryUuid,
          repositoryUrl: `https://bitbucket.org/${claims.repositoryFullName}.git`,
        },
        undefined,
        this.secretsCtx
      );
      if (!resolved.success) return { success: false, reason: 'source_unavailable' };
      const { subject } = resolved;
      if (
        subject.integrationId !== claims.integrationId ||
        subject.workspaceUuid !== claims.workspaceUuid ||
        subject.repositoryUuid !== claims.repositoryUuid ||
        subject.repositoryFullName !== claims.repositoryFullName
      ) {
        return { success: false, reason: 'source_unavailable' };
      }
      if (claims.oauthCredentialId !== undefined) {
        if (subject.oauthCredentialId !== claims.oauthCredentialId) {
          return { success: false, reason: 'source_unavailable' };
        }
      } else {
        const currentDigest = await sha256Hex(subject.token);
        if (!timingSafeEqual(currentDigest, claims.tokenDigest)) {
          return { success: false, reason: 'source_unavailable' };
        }
      }
      if (upstream.authSurface === 'api') {
        return {
          success: true,
          headers: { authorization: `Bearer ${subject.token}` },
        };
      }
      return {
        success: true,
        headers: {
          authorization: `Basic ${Buffer.from(`x-token-auth:${subject.token}`).toString('base64')}`,
        },
      };
    });
  }

  async issueGitLabSessionCapability(
    params: IssueGitLabSessionCapabilityParams,
    auth?: unknown
  ): Promise<IssueGitLabSessionCapabilityResult> {
    const status = await this.#admitRpc(auth, 'issueGitLabSessionCapability');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'database_not_configured' : 'no_token',
      };
    }
    return guardRpc('issueGitLabSessionCapability', async () => {
      if (!params.outboundContainerId) {
        return { success: false, reason: 'capability_configuration_error' };
      }
      const runtimeToken = await resolveGitLabRuntimeToken(
        { ...params, repositoryUrl: params.gitUrl },
        {
          lookupService: this.gitlabLookupService,
          credentialResolver: this.gitlabCredentialResolver,
        }
      );
      if (!runtimeToken.success) return runtimeToken;

      const integration = await this.gitlabLookupService.findGitLabIntegration(
        params,
        runtimeToken.integrationId
      );
      if (!integration.success) return integration;
      const authType = this.#getGitLabAuthType(integration);
      if (!authType) return { success: false, reason: 'no_token' };
      const instanceOrigin = normalizeGitLabInstanceUrl(runtimeToken.instanceUrl);
      if (!instanceOrigin) return { success: false, reason: 'unsupported_gitlab_instance' };
      const repository = parseGitLabCloneUrl(params.gitUrl, instanceOrigin);
      if (!repository.success) return repository;
      const identity = this.#getGitLabSessionIdentity(integration);
      if (!identity) return { success: false, reason: 'integration_identity_missing' };

      let capability: string;
      try {
        const encryptionKey = await readGitTokenServiceSecret(
          this.env,
          'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
          this.secretsCtx
        );
        capability = new GitLabSessionCapabilityCodec(encryptionKey).issue({
          userId: params.userId,
          outboundContainerId: params.outboundContainerId,
          ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
          integrationId: integration.integrationId,
          instanceOrigin: repository.instanceOrigin,
          projectPath: repository.projectPath,
          authType,
          identity,
          source: runtimeToken.source,
        });
      } catch {
        return { success: false, reason: 'capability_configuration_error' };
      }
      return {
        success: true,
        capability,
        instanceOrigin: repository.instanceOrigin,
        instanceHost: repository.instanceHost,
        projectPath: repository.projectPath,
        integrationId: integration.integrationId,
        authType,
        identity,
        source: runtimeToken.source,
        glabIsOAuth2: runtimeToken.glabIsOAuth2,
      };
    });
  }

  async redeemGitLabSessionCapability(
    params: RedeemGitLabSessionCapabilityParams,
    auth?: unknown
  ): Promise<RedeemGitLabSessionCapabilityResult> {
    const status = await this.#admitRpc(auth, 'redeemGitLabSessionCapability');
    if (status !== 'admitted') {
      return {
        success: false,
        reason: status === 'unavailable' ? 'source_unavailable' : 'invalid_capability',
      };
    }
    return guardRpc('redeemGitLabSessionCapability', async () => {
      let claims;
      try {
        const encryptionKey = await readGitTokenServiceSecret(
          this.env,
          'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
          this.secretsCtx
        );
        claims = new GitLabSessionCapabilityCodec(encryptionKey).decode(params.capability);
      } catch (error) {
        if (error instanceof GitLabSessionCapabilityError) {
          return { success: false, reason: error.reason };
        }
        return { success: false, reason: 'capability_configuration_error' };
      }

      if (claims.outboundContainerId !== params.outboundContainerId) {
        return { success: false, reason: 'container_mismatch' };
      }

      const upstream = validateGitLabCapabilityUpstream(
        params.requestMethod,
        params.requestUrl,
        claims
      );
      if (upstream.failure) return { success: false, reason: upstream.failure };
      const context = {
        userId: claims.userId,
        ...(claims.orgId !== undefined ? { orgId: claims.orgId } : {}),
      };
      const integration = await this.gitlabLookupService.findGitLabIntegration(
        context,
        claims.integrationId
      );
      if (!integration.success) return { success: false, reason: 'source_unavailable' };
      const authType = this.#getGitLabAuthType(integration);
      const identity = this.#getGitLabSessionIdentity(integration);
      if (
        authType !== claims.authType ||
        !identity ||
        JSON.stringify(identity) !== JSON.stringify(claims.identity)
      ) {
        return { success: false, reason: 'identity_mismatch' };
      }
      const currentInstanceOrigin = normalizeGitLabInstanceUrl(
        integration.metadata.gitlab_instance_url ?? DEFAULT_GITLAB_INSTANCE_URL
      );
      if (currentInstanceOrigin !== claims.instanceOrigin) {
        return { success: false, reason: 'identity_mismatch' };
      }

      const selector =
        claims.source.type === 'integration'
          ? ({ credential: 'integration', integrationId: claims.integrationId } as const)
          : ({
              credential: 'project-exact',
              integrationId: claims.integrationId,
              projectId: String(claims.source.projectId),
            } as const);
      const credential = await this.gitlabCredentialResolver.resolveCredential(context, selector);
      if (
        credential.status !== 'available' ||
        credential.source.type !== claims.source.type ||
        ('credentialId' in claims.source &&
          credential.credentialId !== claims.source.credentialId) ||
        ('credentialVersion' in claims.source &&
          credential.credentialVersion !== claims.source.credentialVersion)
      ) {
        return { success: false, reason: 'source_unavailable' };
      }
      if ('tokenDigest' in claims.source) {
        const currentTokenDigest = await sha256Hex(credential.token);
        if (!timingSafeEqual(currentTokenDigest, claims.source.tokenDigest)) {
          return { success: false, reason: 'source_unavailable' };
        }
      }
      const token = credential.token;

      if (upstream.authSurface === 'git') {
        return {
          success: true,
          headers: { authorization: `Basic ${Buffer.from(`oauth2:${token}`).toString('base64')}` },
        };
      }
      if (claims.source.type === 'project') {
        return { success: true, headers: { 'PRIVATE-TOKEN': token } };
      }
      return { success: true, headers: { authorization: `Bearer ${token}` } };
    });
  }

  #getGitLabAuthType(integration: GitLabLookupSuccess): GitLabAuthType | null {
    if (integration.integrationType === 'oauth' || integration.integrationType === 'pat') {
      return integration.integrationType;
    }
    return integration.metadata.auth_type ?? null;
  }

  #getGitLabSessionIdentity(integration: GitLabLookupSuccess): GitLabSessionIdentity | null {
    if (integration.accountId === null && integration.accountLogin === null) return null;
    return { accountId: integration.accountId, accountLogin: integration.accountLogin };
  }
}

/**
 * Signs personal GitHub commit bytes for Cloud Agent. It is a separate entrypoint
 * so only the service binding that names it can call it; `security-sync` and
 * `security-auto-analysis` bind `GitTokenRPCEntrypoint` and therefore cannot.
 * The caller supplies no identity values: every one comes from the sealed
 * capability and is re-checked against the database row before a key is used.
 */
export class GitCommitSigningRPCEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
  private githubUserAuthorizationService: GitHubUserAuthorizationService;
  /** The invocation context every secret read from this entrypoint runs under. */
  private readonly secretsCtx: ExecutionContext;

  constructor(ctx: ExecutionContext, env: CloudflareEnv) {
    super(ctx, env);
    this.secretsCtx = ctx;
    this.githubUserAuthorizationService = new GitHubUserAuthorizationService(env, ctx);
  }

  async signGitCommit(params: GitCommitSigningRequest): Promise<GitCommitSigningResult> {
    const deny = (reason: GitCommitSigningFailureReason): GitCommitSigningResult => {
      console.warn(JSON.stringify({ logTag: 'github_user_commit_sign_denied', reason }));
      return { success: false, reason };
    };

    let claims;
    try {
      const encryptionKey = await readGitTokenServiceSecret(
        this.env,
        'SCM_SESSION_CAPABILITY_ENCRYPTION_KEY',
        this.secretsCtx
      );
      claims = new GitHubSessionCapabilityCodec(encryptionKey).decode(params.capability);
    } catch (error) {
      return deny(
        error instanceof GitHubSessionCapabilityError
          ? error.reason
          : 'capability_configuration_error'
      );
    }

    if (claims.outboundContainerId !== params.outboundContainerId)
      return deny('container_mismatch');
    // Version 3 is a task-scoped capability. Its grant can act through a user's
    // OAuth authorization, but it must never carry or obtain a signing key.
    if (claims.version !== 2) return deny('task_capability_not_signable');
    if (claims.source !== 'user') return deny('not_a_personal_capability');
    const signing = claims.signing;
    if (!signing) return deny('signing_not_granted');

    let result: UserCommitSigningResult;
    try {
      result = await this.githubUserAuthorizationService.signCommitForUser({
        kiloUserId: claims.userId,
        githubUserId: signing.githubUserId,
        authorizationId: signing.authorizationId,
        connectionGeneration: signing.connectionGeneration,
        signingKeyVersion: signing.signingKeyVersion,
        commitBytes: params.commitBytes,
      });
    } catch {
      // A storage or crypto failure can carry the query and its identity
      // parameters. The caller gets a fixed reason; the log gets the same one.
      return deny('signing_unavailable');
    }
    return result.ok
      ? { success: true, signature: result.signature }
      : { success: false, reason: result.reason };
  }
}

export default {
  async fetch(request: Request, env: ServiceHttpEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const requestPath = url.pathname;
    if (requestPath === '/factory/repositories' || requestPath === '/factory/repositories/ready') {
      return factoryRepositories(request, url, env);
    }
    if (
      requestPath === RESOURCE_METADATA_PATH &&
      (request.method === 'GET' || request.method === 'HEAD')
    ) {
      return gitBrowserResourceMetadata(env);
    }
    if (request.method === 'GET' && requestPath === gitServiceReceiver.metadataPath) {
      return gitServiceResourceMetadata(env) ?? new Response(null, { status: 404 });
    }
    // The runtime fallback twin of a route: an old worker has no prefix handling, so it answers
    // 404 before admission and before any database read or provider mutation.
    const isUnenrolledFallbackRoute = requestPath.startsWith(
      `${UNENROLLED_GIT_TOKEN_ROUTE_PREFIX}/`
    );
    const path = isUnenrolledFallbackRoute
      ? `/internal/${requestPath.slice(UNENROLLED_GIT_TOKEN_ROUTE_PREFIX.length + 1)}`
      : requestPath;
    if (!isGitTokenRoute(path)) return new Response(null, { status: 404 });
    if (isUnenrolledFallbackRoute && UNENROLLED_GIT_TOKEN_ROUTES[path] !== true) {
      return new Response(null, { status: 404 });
    }
    const isGitLabCredentialBroker = path === GITLAB_CREDENTIAL_BROKER_PATH;
    // Credential-bearing endpoints must never be cached, including on their
    // shared early-return error paths (405/401/503). The GitHub user-access
    // token endpoint joins the GitLab private endpoints here, and the
    // Bitbucket workspace access-token release endpoint with them.
    const privateNoStoreHeaders =
      isGitLabCredentialBroker ||
      path === USER_ACCESS_TOKEN_PATH ||
      path === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH
        ? { 'Cache-Control': 'no-store' }
        : undefined;
    const isBitbucketCodeReview =
      path === BITBUCKET_CODE_REVIEW_PULL_REQUEST_PATH ||
      path === BITBUCKET_CODE_REVIEW_SUMMARY_PATH ||
      path === BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_PATH ||
      path === BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_PATH;
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: privateNoStoreHeaders });
    }

    const admission = await admitGitAssertion(request, env, path, ctx, {
      unenrolledFallback: isUnenrolledFallbackRoute,
    });
    if (admission.kind === 'refused') {
      if (path === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH) {
        admission.response.headers.set('Cache-Control', 'no-store');
      }
      return admission.response;
    }
    if (isUnenrolledFallbackRoute && admission.kind !== 'sts') {
      return Response.json(
        { error: 'unauthorized' },
        { status: 403, headers: privateNoStoreHeaders }
      );
    }
    let authorization: GitAssertionActor;
    if (admission.kind === 'sts' || admission.kind === 'uts') {
      authorization = admission.actor;
    } else {
      // The legacy shared-key arm is only for local development.
      const token = extractBearerToken(request.headers.get('Authorization'));
      if (!token) {
        return Response.json(
          { error: 'unauthorized' },
          { status: 401, headers: privateNoStoreHeaders }
        );
      }
      let secret: string;
      try {
        secret = await readGitTokenServiceSecret(env, 'NEXTAUTH_SECRET', ctx);
      } catch {
        return Response.json(
          { error: 'authentication_unavailable' },
          { status: 503, headers: privateNoStoreHeaders }
        );
      }
      if (!secret) {
        return Response.json(
          { error: 'authentication_unavailable' },
          { status: 503, headers: privateNoStoreHeaders }
        );
      }
      try {
        authorization = await verifyLegacyGitAssertion(token, secret, path);
      } catch {
        return Response.json(
          { error: 'unauthorized' },
          { status: 401, headers: privateNoStoreHeaders }
        );
      }
    }
    const readRequest = () =>
      readBoundedInternalJsonRequest(
        request,
        admission.kind === 'sts' ? admission.bytes : undefined
      );

    if (path === BITBUCKET_REPOSITORIES_PATH) {
      if (!authorization.organizationId) {
        return Response.json({ error: 'organization_required' }, { status: 403 });
      }
      if (admission.kind === 'uts' && admission.expiresAt <= Math.floor(Date.now() / 1000)) {
        return Response.json(
          { error: 'unauthorized' },
          { status: 401, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      try {
        const result: BitbucketRepositoryListResult = await listBitbucketRepositories(
          env,
          {
            userId: authorization.kiloUserId,
            orgId: authorization.organizationId,
          },
          undefined,
          ctx
        );
        return Response.json(result);
      } catch {
        return Response.json({ status: 'temporarily_unavailable' });
      }
    }

    if (path === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH) {
      if (!authorization.organizationId) {
        return Response.json(
          { error: 'organization_required' },
          { status: 403, headers: privateNoStoreHeaders }
        );
      }
      let body: unknown;
      try {
        body = await readRequest();
      } catch {
        return Response.json(
          { status: 'invalid_request' },
          { status: 400, headers: privateNoStoreHeaders }
        );
      }
      const parsed = BitbucketWorkspaceAccessTokenHttpRequestSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { status: 'invalid_request' },
          { status: 400, headers: privateNoStoreHeaders }
        );
      }

      // The owner comes from the verified token claims, never from the body:
      // the release re-resolves the org integration and decrypts the
      // credential, then answers only when the requested workspace identity
      // matches the integration the token belongs to.
      const requested = parsed.data;
      try {
        const authorizationService = new BitbucketWorkspaceAccessTokenAuthorizationService(env);
        const workspaceAuthorization: BitbucketWorkspaceAccessTokenAuthorizationResult =
          await authorizationService.getAuthorization({
            userId: authorization.kiloUserId,
            orgId: authorization.organizationId,
            // Only the HTTP token release is the unenrolled fallback; internal service callers
            // pass no workspace workflow and must keep releasing grant-bearing workspaces.
            ...(admission.kind === 'uts'
              ? { workflow: { ...requested, grantId: admission.grantId } }
              : { requireUnenrolled: true }),
          });
        if (workspaceAuthorization.status !== 'available') {
          return Response.json(
            { status: workspaceAuthorization.status },
            { headers: privateNoStoreHeaders }
          );
        }
        if (
          workspaceAuthorization.integrationId !== requested.integrationId ||
          workspaceAuthorization.workspace.uuid !== requested.workspaceUuid ||
          workspaceAuthorization.workspace.slug !== requested.workspaceSlug
        ) {
          return Response.json(
            { status: 'reconnect_required' },
            { headers: privateNoStoreHeaders }
          );
        }
        if (admission.kind === 'uts' && admission.expiresAt <= Math.floor(Date.now() / 1000)) {
          return Response.json(
            { error: 'unauthorized' },
            { status: 401, headers: privateNoStoreHeaders }
          );
        }
        return Response.json(
          {
            status: 'available',
            token: workspaceAuthorization.token,
            workspace: {
              uuid: workspaceAuthorization.workspace.uuid,
              slug: workspaceAuthorization.workspace.slug,
            },
          },
          { headers: privateNoStoreHeaders }
        );
      } catch {
        return Response.json(
          { status: 'temporarily_unavailable' },
          { headers: privateNoStoreHeaders }
        );
      }
    }

    if (isGitLabCredentialBroker) {
      let body: unknown;
      try {
        body = await readRequest();
      } catch {
        return Response.json(
          { status: 'invalid_request' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const parsed = GitLabCredentialBrokerRequestSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { status: 'invalid_request' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      // A UTS read must name its workflow grant; the handler matches it to the integration's.
      if (
        admission.kind === 'uts' &&
        (admission.grantId === null || admission.expiresAt <= Math.floor(Date.now() / 1000))
      ) {
        return Response.json(
          { error: 'unauthorized' },
          { status: 401, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const unenrolledFallback = isUnenrolledFallbackRoute;
      try {
        const result = await handleGitLabCredentialBrokerRequest(
          env,
          {
            userId: authorization.kiloUserId,
            ...(authorization.organizationId ? { orgId: authorization.organizationId } : {}),
          },
          parsed.data,
          ctx,
          admission.kind === 'uts' ? (admission.grantId ?? undefined) : undefined,
          {
            includeIdentity: request.headers.get('x-kilo-include-credential-identity') === '1',
            unenrolledFallback,
          }
        );
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
      } catch {
        return Response.json(
          { status: 'temporarily_unavailable' },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    if (isBitbucketCodeReview) {
      if (!authorization.organizationId) {
        return Response.json({ error: 'organization_required' }, { status: 403 });
      }
      let body: unknown;
      try {
        body = await readRequest();
      } catch {
        return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
      }
      const owner = {
        userId: authorization.kiloUserId,
        orgId: authorization.organizationId,
      };
      const service = new BitbucketCodeReviewService(env);
      // A UTS token acts only through the live Code Reviewer grant stored for the integration and
      // workspace the request names; the legacy STS caller is admitted only while the integration
      // has never carried a grant (and, for a repository read, still admits the repository). The
      // check runs before any provider request.
      const inactiveGrant = async (
        target: { integrationId: string; workspaceUuid: string; workspaceSlug: string },
        repository?: { repositoryUuid: string; repositoryFullName: string }
      ) => {
        const inactive =
          admission.kind === 'uts'
            ? admission.grantId === null ||
              !(await isLiveBitbucketCodeReviewGrant(env, {
                grantId: admission.grantId,
                organizationId: owner.orgId,
                kiloUserId: owner.userId,
                integrationId: target.integrationId,
                workspaceUuid: target.workspaceUuid,
                workspaceSlug: target.workspaceSlug,
                ...(repository === undefined ? {} : { repository }),
              }))
            : !(await isUnenrolledBitbucketCodeReviewAllowed(env, {
                organizationId: owner.orgId,
                integrationId: target.integrationId,
                workspaceUuid: target.workspaceUuid,
                workspaceSlug: target.workspaceSlug,
                ...(repository === undefined ? {} : { repository }),
              }));
        // The body read and the stored-grant lookup above can outlive a
        // short assertion: recheck its expiry immediately before dispatch,
        // exactly as the GitLab broker does.
        if (admission.kind === 'uts' && admission.expiresAt <= Math.floor(Date.now() / 1000)) {
          return Response.json({ error: 'unauthorized' }, { status: 401 });
        }
        return inactive ? Response.json({ error: 'grant_inactive' }, { status: 403 }) : null;
      };

      try {
        switch (path) {
          case BITBUCKET_CODE_REVIEW_PULL_REQUEST_PATH: {
            const parsed = BitbucketPullRequestHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return (
              (await inactiveGrant(parsed.data, parsed.data)) ??
              Response.json(await service.getPullRequest({ owner, ...parsed.data }))
            );
          }
          case BITBUCKET_CODE_REVIEW_SUMMARY_PATH: {
            const parsed = BitbucketPullRequestHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return (
              (await inactiveGrant(parsed.data, parsed.data)) ??
              Response.json(await service.getCodeReviewSummary({ owner, ...parsed.data }))
            );
          }
          case BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_PATH: {
            const parsed = BitbucketEnsureWebhookHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return (
              (await inactiveGrant(parsed.data)) ??
              Response.json(await service.ensureWorkspaceWebhook({ owner, ...parsed.data }))
            );
          }
          case BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_PATH: {
            const parsed = BitbucketDeleteWebhookHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return (
              (await inactiveGrant(parsed.data)) ??
              Response.json(await service.deleteWorkspaceWebhooks({ owner, ...parsed.data }))
            );
          }
          default:
            return new Response(null, { status: 404 });
        }
      } catch {
        return Response.json({ success: false, reason: 'temporarily_unavailable' });
      }
    }

    if (path === USER_ACCESS_TOKEN_PATH) {
      let body: unknown;
      try {
        body = await readRequest();
      } catch {
        return Response.json(
          { error: 'invalid_request' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const parsed = GitHubUserAccessTokenOpSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'invalid_request' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      if (admission.kind === 'uts' && admission.expiresAt <= Math.floor(Date.now() / 1000)) {
        return Response.json(
          { error: 'unauthorized' },
          { status: 401, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      try {
        const service = new GitHubUserAuthorizationService(env, ctx);
        const result =
          admission.kind === 'uts'
            ? await service.getUserAccessToken(authorization.kiloUserId, parsed.data, {
                grantId: admission.grantId,
              })
            : await service.getUserAccessToken(authorization.kiloUserId, parsed.data);
        if (result === 'grant_not_bound') {
          return Response.json(
            { error: 'grant_not_bound' },
            { status: 403, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        const payload =
          result.connected &&
          result.credentialSource === 'github_app' &&
          env.GITHUB_USER_TOKEN_SOURCE_METADATA_ENABLED !== 'true'
            ? (() => {
                const { credentialSource: _source, refreshSupported: _refresh, ...legacy } = result;
                return GitHubUserAccessTokenResponseSchema.parse(legacy);
              })()
            : GitHubUserAccessTokenResponseSchema.parse(result);
        return Response.json(payload, { headers: { 'Cache-Control': 'no-store' } });
      } catch (error) {
        if (error instanceof Error && error.message === 'temporarily_unavailable') {
          return Response.json(
            { error: 'temporarily_unavailable' },
            { status: 503, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        return Response.json(
          { error: 'temporarily_unavailable' },
          { status: 503, headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    let disconnectBody: unknown;
    try {
      disconnectBody = await readRequest();
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const expected = GitHubIdentityPreconditionSchema.safeParse(disconnectBody);
    if (!expected.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
    try {
      const service = new GitHubUserAuthorizationService(env, ctx);
      if (admission.kind === 'uts' && admission.expiresAt <= Math.floor(Date.now() / 1000)) {
        return Response.json(
          { error: 'unauthorized' },
          { status: 401, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      await service.disconnectUserAuthorization(authorization.kiloUserId, expected.data);
      return Response.json({ disconnected: true });
    } catch (error) {
      if (error instanceof GitHubIdentityConflictError)
        return Response.json({ error: 'connection_conflict' }, { status: 409 });
      return Response.json({ error: 'disconnect_failed' }, { status: 502 });
    }
  },
} satisfies ExportedHandler<ServiceHttpEnv>;
