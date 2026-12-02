import { parseGitHubCapabilityRequest, decodePathnameIteratively } from './github-legacy-policy.js';
import { redeemLegacyGitHubCapability } from './github-legacy-authorization.js';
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
import {
  BITBUCKET_REPOSITORY_LIST_AUDIENCE,
  extractBearerToken,
  verifyKiloToken,
} from '@kilocode/worker-utils';
import { verifyKiloTokenForResource } from '@kilocode/worker-utils/kilo-token-policy';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import {
  GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE,
  type GitHubBrokerRejectionProvenance,
  type GitHubRepositoryAuthorizationFailureReason,
  type GitHubRepositoryAuthorizationResult,
} from '@kilocode/worker-utils/github-authorization';
import {
  BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE,
  BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE,
  BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE,
  GITLAB_CREDENTIAL_BROKER_AUDIENCE,
  GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
  GITHUB_USER_ACCESS_TOKEN_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import {
  createUtsUserGate,
  RESOURCE_METADATA_PATH,
  userBearerAcceptance,
  type UserBearerEnv,
  type UtsFeedBinding,
} from '@kilocode/worker-uts-auth';
import { signerOfTokenKid } from '@kilocode/uts-contracts';
import { decodeProtectedHeader } from 'jose';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { DrizzleQueryError } from 'drizzle-orm';
import {
  GitHubInstallationLoginRepairIncompleteError,
  GitHubRepositoryPermissionsUnavailableError,
  GitHubTokenGenerationError,
  GitHubTokenService,
  type GitHubAppType,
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
import { readGitTokenServiceSecret, secretsComparison } from './secrets';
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
  type GitHubSessionCapabilityFailureReason,
  type GitHubSessionIdentity,
} from './github-session-capability.js';
import {
  GitHubUserAuthorizationService,
  type GitAuthorConfig,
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
  BitbucketWorkspaceAccessTokenAuthorizationService,
  type BitbucketWorkspaceAccessTokenAuthorizationResult,
} from './bitbucket-workspace-access-token-authorization-service.js';
import {
  BITBUCKET_API_ORIGIN,
  BITBUCKET_GIT_ORIGIN,
} from '@kilocode/worker-utils/scm-capability-contract';

export type GetTokenForRepoParams = {
  githubRepo: string;
  userId: string;
  orgId?: string;
  expectedIntegrationId?: string;
};

export type GetTokenForRepoSuccess = {
  success: true;
  token: string;
  installationId: string;
  accountLogin: string;
  appType: GitHubAppType;
};

export type GetTokenForRepoFailure = {
  success: false;
  reason: GitHubRepositoryAuthorizationFailureReason;
  rejectionProvenance?: GitHubBrokerRejectionProvenance;
};

export type GetTokenForRepoResult = GetTokenForRepoSuccess | GetTokenForRepoFailure;

const GetTokenForIntegrationParamsSchema = z.object({
  integrationId: z.string().uuid(),
  userId: z.string().min(1),
  orgId: z.string().uuid().optional(),
});

export type GetTokenForIntegrationParams = z.infer<typeof GetTokenForIntegrationParamsSchema>;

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
  gitAuthor: GitAuthorConfig;
  commitCoAuthor?: GitAuthorConfig;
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

type PinnedGitHubUserAuthorization =
  | (GetCloudAgentAuthForRepoSuccess & { credentialSource: 'github_app' | 'provided_token' })
  | Exclude<GetCloudAgentAuthForRepoResult, { success: true }>;

export type IssueGitHubSessionCapabilityParams = GetCloudAgentAuthForRepoParams & {
  taskScope?: GitHubTaskScope;
  outboundContainerId: string;
};
export type IssueGitHubSessionCapabilitySuccess = Omit<
  GetCloudAgentAuthForRepoSuccess,
  'githubToken'
> & {
  capability: string;
  permissionScope?: 'repository';
  taskGrant?: GitHubTaskGrant;
};
export type IssueGitHubSessionCapabilityResult =
  | IssueGitHubSessionCapabilitySuccess
  | GetTokenForRepoFailure
  | {
      success: false;
      reason:
        | 'capability_configuration_error'
        | 'repository_permissions_unavailable'
        | GitHubUserAuthorizationFailure
        | GitHubTaskResourceFailure;
    };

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
};
export type RedeemGitHubSessionCapabilityFailureReason =
  | GitHubSessionCapabilityFailureReason
  | GitHubTaskPolicyFailure
  | GitHubTaskResourceFailure
  | 'container_mismatch'
  | 'invalid_upstream_url'
  | 'upstream_host_not_allowed'
  | 'repository_mismatch'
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
  | 'source_unavailable';
export type RedeemBitbucketSessionCapabilityResult =
  | { success: true; headers: { authorization: string } }
  | { success: false; reason: RedeemBitbucketSessionCapabilityFailureReason };

const DISCONNECT_PATH = '/internal/github-user-authorizations/disconnect';
const USER_ACCESS_TOKEN_PATH = '/internal/github-user-authorizations/token';
const BITBUCKET_REPOSITORIES_PATH = '/internal/bitbucket/repositories';
const BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH = '/internal/bitbucket/workspace-access-token';
const BITBUCKET_CODE_REVIEW_PULL_REQUEST_PATH = '/internal/bitbucket/code-review/pull-request';
const BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_PATH = '/internal/bitbucket/code-review/webhooks/ensure';
const BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_PATH = '/internal/bitbucket/code-review/webhooks/delete';
const GITLAB_CREDENTIAL_BROKER_PATH = '/internal/gitlab/credentials';
const INTERNAL_REQUEST_MAX_BYTES = 16_000;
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

const UserAccessTokenFetchRequestSchema = z.object({ op: z.literal('fetch') });
const UserAccessTokenRotateRequestSchema = z.object({
  op: z.literal('rotate'),
  staleAuthorizationId: z.string().min(1),
  staleCredentialVersion: z.number().int().nonnegative(),
});
const UserAccessTokenReportRejectedRequestSchema = z.object({
  op: z.literal('reportRejected'),
  authorizationId: z.string().min(1),
  credentialVersion: z.number().int().nonnegative(),
});
const UserAccessTokenRequestSchema = z.union([
  UserAccessTokenFetchRequestSchema,
  UserAccessTokenRotateRequestSchema,
  UserAccessTokenReportRejectedRequestSchema,
]);

const bitbucketCodeReviewAudiences = new Map([
  [BITBUCKET_CODE_REVIEW_PULL_REQUEST_PATH, BITBUCKET_CODE_REVIEW_PULL_REQUEST_AUDIENCE],
  [BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_PATH, BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_AUDIENCE],
  [BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_PATH, BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_AUDIENCE],
]);

type ServiceHttpEnv = CloudflareEnv & {
  GITHUB_USER_TOKEN_SOURCE_METADATA_ENABLED?: string;
  /** `USER_BEARER_ACCEPT`; unset or `legacy-only` keeps today's bounded HS256 tokens. */
  USER_BEARER_ACCEPT?: string;
  /** This deployment's UTS environment (`WORKER_ENV`, then `ENVIRONMENT`). */
  WORKER_ENV?: string;
  ENVIRONMENT?: string;
  /** The revocation feed binding; absent until this Worker accepts UTS tokens. */
  UTS_FEED?: UtsFeedBinding;
};

/**
 * The one UTS route of this Worker. The organization comes from the token; the handler re-reads
 * the organization's integration and workspace, so the token never replaces those checks.
 */
const bitbucketRepositoriesGate = createUtsUserGate({
  audience: 'git-token-service',
  routes: {
    bitbucketRepositories: {
      scope: 'git-token-service:bitbucket.repositories.read',
      requiresSession: true,
      org: 'required',
    },
  },
});

function utsUserBearerEnv(env: ServiceHttpEnv): UserBearerEnv {
  return {
    mode: env.USER_BEARER_ACCEPT,
    environment: env.WORKER_ENV ?? env.ENVIRONMENT,
    feed: env.UTS_FEED,
  };
}

/**
 * Whether a bearer names a UTS credential. STS tokens share the EdDSA `at+jwt` header, so the
 * signing key id decides: only a UTS signer's kid marks a token that must not reach a legacy route.
 */
function namesUtsCredential(token: string): boolean {
  try {
    const { kid } = decodeProtectedHeader(token);
    return typeof kid === 'string' && signerOfTokenKid(kid) !== null;
  } catch {
    return false;
  }
}

async function readBoundedInternalJsonRequest(request: Request): Promise<unknown> {
  const contentType = request.headers.get('Content-Type')?.split(';', 1)[0].trim().toLowerCase();
  const stream = request.body;
  if (contentType !== 'application/json' || !stream) throw new Error('invalid_request');

  const contentLength = request.headers.get('Content-Length');
  if (contentLength) {
    if (!/^[0-9]+$/.test(contentLength) || Number(contentLength) > INTERNAL_REQUEST_MAX_BYTES) {
      throw new Error('invalid_request');
    }
  }

  try {
    return await readBoundedJsonBody(stream, INTERNAL_REQUEST_MAX_BYTES);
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
  requestUrl: string,
  repositoryFullName: string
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
  return { failure: null, authSurface };
}

type GitTokenRpcOperation =
  | 'getTokenForRepo'
  | 'authorizeCloudAgentGitHubRepo'
  | 'listHostedWorkspaceGitHubRepositories'
  | 'resolveHostedWorkspaceGitHubRepositories'
  | 'getCloudAgentAuthForRepo'
  | 'issueGitHubSessionCapability'
  | 'redeemGitHubSessionCapability'
  | 'getToken'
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

export class GitTokenRPCEntrypoint extends WorkerEntrypoint<CloudflareEnv> {
  private githubService: GitHubTokenService;
  private installationLookupService: InstallationLookupService;
  private hostedWorkspaceGitHubRepositories: HostedWorkspaceGitHubRepositories;
  private gitlabLookupService: GitLabLookupService;
  private gitlabCredentialResolver: GitLabCredentialBroker;
  private githubUserAuthorizationService: GitHubUserAuthorizationService;
  /** The invocation context every secret read from this entrypoint runs under. */
  private readonly secretsCtx: ExecutionContext;

  constructor(ctx: ExecutionContext, env: CloudflareEnv) {
    super(ctx, env);
    this.secretsCtx = ctx;
    this.githubService = new GitHubTokenService(env, ctx);
    this.installationLookupService = new InstallationLookupService(env);
    this.hostedWorkspaceGitHubRepositories = new HostedWorkspaceGitHubRepositories(
      params => this.findHostedWorkspaceInstallationWithLoginRepair(params),
      this.githubService
    );
    this.gitlabLookupService = new GitLabLookupService(env);
    this.gitlabCredentialResolver = createGitLabCredentialBroker(env, ctx);
    this.githubUserAuthorizationService = new GitHubUserAuthorizationService(env, ctx);
    secretsComparison.admitted(env, ctx, 'rpc');
  }

  private async refreshGitHubInstallationLogins(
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

  private shouldRepairGitHubInstallationLogin(
    params: GetTokenForRepoParams,
    reason: InstallationLookupFailure['reason'] | 'repository_not_installed'
  ): boolean {
    return (
      reason === 'no_installation_found' ||
      (params.expectedIntegrationId !== undefined && reason === 'integration_mismatch')
    );
  }

  private async findInstallationIdWithLoginRepair(params: GetTokenForRepoParams) {
    let installation = await this.installationLookupService.findInstallationId(params);
    if (
      !installation.success &&
      this.shouldRepairGitHubInstallationLogin(params, installation.reason)
    ) {
      await this.refreshGitHubInstallationLogins(params);
      installation = await this.installationLookupService.findInstallationId(params);
    }
    return installation;
  }

  private async findManagedInstallationWithLoginRepair(params: GetCloudAgentAuthForRepoParams) {
    let installation = await this.installationLookupService.findManagedInstallationForRepo(params);
    if (
      !installation.success &&
      this.shouldRepairGitHubInstallationLogin(params, installation.reason)
    ) {
      await this.refreshGitHubInstallationLogins(params, 'managed');
      installation = await this.installationLookupService.findManagedInstallationForRepo(params);
    }
    return installation;
  }

  private async findHostedWorkspaceInstallationWithLoginRepair(
    params: Parameters<InstallationLookupService['findHostedWorkspaceInstallation']>[0]
  ) {
    const installation =
      await this.installationLookupService.findHostedWorkspaceInstallation(params);
    if (installation.success || installation.reason !== 'integration_mismatch') return installation;

    await this.refreshGitHubInstallationLogins(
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
  async getTokenForRepo(params: GetTokenForRepoParams): Promise<GetTokenForRepoResult> {
    return guardRpc('getTokenForRepo', async () => {
      const installation = await this.findInstallationIdWithLoginRepair(params);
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

  async authorizeCloudAgentGitHubRepo(
    params: GetCloudAgentAuthForRepoParams
  ): Promise<GitHubRepositoryAuthorizationResult> {
    return guardRpc('authorizeCloudAgentGitHubRepo', async () => {
      try {
        const installation = await this.findManagedInstallationWithLoginRepair(params);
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
    params: ListHostedWorkspaceGitHubRepositoriesParams
  ): Promise<ListHostedWorkspaceGitHubRepositoriesResult> {
    return guardRpc('listHostedWorkspaceGitHubRepositories', () =>
      this.hostedWorkspaceGitHubRepositories.list(params)
    );
  }

  async resolveHostedWorkspaceGitHubRepositories(
    params: ResolveHostedWorkspaceGitHubRepositoriesParams
  ): Promise<ResolveHostedWorkspaceGitHubRepositoriesResult> {
    return guardRpc('resolveHostedWorkspaceGitHubRepositories', () =>
      this.hostedWorkspaceGitHubRepositories.resolve(params)
    );
  }

  async getCloudAgentAuthForRepo(
    params: GetCloudAgentAuthForRepoParams
  ): Promise<GetCloudAgentAuthForRepoResult> {
    return guardRpc('getCloudAgentAuthForRepo', () => this.resolveCloudAgentAuthForRepo(params));
  }

  private async resolveCloudAgentAuthForRepo(
    params: GetCloudAgentAuthForRepoParams & { taskScope?: GitHubTaskScope }
  ): Promise<GetCloudAgentAuthForRepoResult> {
    const installation = await this.findManagedInstallationWithLoginRepair(params);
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

    const installationAuthor = this.getInstallationAuthor(installation.githubAppType);
    const installationAuth = async (
      fallbackReason?: ManagedGitHubFallbackReason
    ): Promise<GetCloudAgentAuthForRepoResult> => {
      try {
        return {
          success: true,
          githubToken:
            params.permissionScope === 'repository'
              ? await this.githubService.getRepositoryOnlyToken(
                  installation.installationId,
                  installation.repoName,
                  installation.githubAppType,
                  installation.permissions
                )
              : await this.githubService.getTokenForRepo(
                  installation.installationId,
                  installation.repoName,
                  installation.githubAppType
                ),
          installationId: installation.installationId,
          accountLogin: installation.accountLogin,
          appType: installation.githubAppType,
          source: 'installation',
          gitAuthor: installationAuthor,
          ...(fallbackReason !== undefined ? { fallbackReason } : {}),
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

    const selection = await this.githubUserAuthorizationService.selectUserAuthorization(params);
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
      gitAuthor: selection.gitAuthor,
      commitCoAuthor: installationAuthor,
    };
  }

  async issueGitHubSessionCapability(
    params: IssueGitHubSessionCapabilityParams
  ): Promise<IssueGitHubSessionCapabilityResult> {
    return guardRpc('issueGitHubSessionCapability', async () => {
      const repository = normalizeGitHubRepository(params.githubRepo);
      if (!repository) return { success: false, reason: 'invalid_repo_format' };
      if (
        !params.outboundContainerId ||
        (params.permissionScope !== undefined && params.permissionScope !== 'repository') ||
        (params.taskScope && params.permissionScope !== undefined)
      )
        return { success: false, reason: 'capability_configuration_error' };

      const auth = await this.resolveCloudAgentAuthForRepo({
        ...params,
        githubRepo: `${repository.owner}/${repository.repo}`,
      });
      if (!auth.success) return auth;

      let taskGrant: GitHubTaskGrant | undefined;
      if (params.taskScope) {
        try {
          taskGrant = await new GitHubTaskResources(
            auth.githubToken,
            this.env,
            this.secretsCtx
          ).issue(repository.owner, repository.repo, params.taskScope);
        } catch (error) {
          return {
            success: false,
            reason: error instanceof GitHubTaskResourceError ? error.reason : 'source_unavailable',
          };
        }
      }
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
          ...(params.permissionScope ? { permissionScope: params.permissionScope } : {}),
          source: auth.source,
          identity: this.getSessionIdentity(auth),
          ...(taskGrant ? { taskGrant } : {}),
        });
      } catch {
        return { success: false, reason: 'capability_configuration_error' };
      }
      return {
        success: true,
        capability,
        ...(params.permissionScope ? { permissionScope: params.permissionScope } : {}),
        ...(taskGrant ? { taskGrant } : {}),
        installationId: auth.installationId,
        accountLogin: auth.accountLogin,
        appType: auth.appType,
        source: auth.source,
        gitAuthor: auth.gitAuthor,
        ...(auth.commitCoAuthor !== undefined ? { commitCoAuthor: auth.commitCoAuthor } : {}),
        ...(auth.fallbackReason !== undefined ? { fallbackReason: auth.fallbackReason } : {}),
      };
    });
  }

  async redeemGitHubSessionCapability(
    params: RedeemGitHubSessionCapabilityParams
  ): Promise<RedeemGitHubSessionCapabilityResult> {
    return guardRpc('redeemGitHubSessionCapability', async () => {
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

      if (claims.version === 2)
        return redeemLegacyGitHubCapability(params, claims, {
          resolveAuth: params => this.resolveCloudAgentAuthForRepo(params),
          resolveUserAuth: params => this.redeemPinnedUserAuthorization(params),
          selectUserAuthorization: params =>
            this.githubUserAuthorizationService.selectUserAuthorization(params),
          matchesIdentity: (identity, auth) => this.matchesSessionIdentity(identity, auth),
          formatAuthorization: (url, token) => this.formatUpstreamAuthorization(url, token),
        });

      // Validate the URL before evaluating the task request.
      const parsedRequest = parseGitHubCapabilityRequest(params.requestMethod, params.requestUrl);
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
      let auth: GetCloudAgentAuthForRepoResult | null;
      if (claims.source === 'user') {
        const selected = await this.redeemPinnedUserAuthorization(authParams);
        if (selected?.success && selected.credentialSource === 'provided_token')
          return { success: false, reason: 'provided_token_not_supported' };
        auth = selected;
      } else {
        try {
          auth = await this.resolveCloudAgentAuthForRepo(authParams);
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
      if (!this.matchesSessionIdentity(claims.identity, auth)) {
        return { success: false, reason: 'identity_mismatch' };
      }

      let authorization: string | null;
      try {
        authorization = await authorizeGitHubTaskCredential(
          this.env,
          this.githubService,
          auth,
          claims.taskGrant,
          taskDecision,
          params.requestUrl,
          this.secretsCtx
        );
        if (authorization !== null) {
          authorization = this.formatUpstreamAuthorization(params.requestUrl, authorization);
        }
      } catch (error) {
        return {
          success: false,
          reason: error instanceof GitHubTaskResourceError ? error.reason : 'source_unavailable',
        };
      }
      return {
        success: true,
        authorization,
        installationId: auth.installationId,
        source: auth.source,
        appType: auth.appType,
      };
    });
  }

  private getSessionIdentity(auth: GetCloudAgentAuthForRepoSuccess): GitHubSessionIdentity {
    return {
      installationId: auth.installationId,
      accountLogin: auth.accountLogin,
      appType: auth.appType,
      gitAuthor: auth.gitAuthor,
      ...(auth.commitCoAuthor !== undefined ? { commitCoAuthor: auth.commitCoAuthor } : {}),
    };
  }

  private matchesSessionIdentity(
    issuedIdentity: GitHubSessionIdentity,
    auth: GetCloudAgentAuthForRepoSuccess
  ): boolean {
    return JSON.stringify(issuedIdentity) === JSON.stringify(this.getSessionIdentity(auth));
  }

  private formatUpstreamAuthorization(requestUrl: string, token: string): string {
    return new URL(requestUrl).hostname === 'github.com'
      ? `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`
      : `Bearer ${token}`;
  }

  private async redeemPinnedUserAuthorization(
    params: GetCloudAgentAuthForRepoParams & { strictRepositoryLookup?: true }
  ): Promise<PinnedGitHubUserAuthorization | null> {
    const installation = await this.findManagedInstallationWithLoginRepair(params);
    if (!installation.success && installation.reason === 'integration_mismatch') {
      return { success: false, reason: 'integration_mismatch' };
    }
    if (!installation.success || installation.githubAppType === 'lite') return null;
    if (
      installation.permissions?.contents !== 'write' ||
      installation.permissions?.pull_requests !== 'write'
    ) {
      return null;
    }
    const selection = await this.githubUserAuthorizationService.selectUserAuthorization(params);
    if (!selection.selected) return null;
    return {
      success: true,
      githubToken: selection.token,
      installationId: installation.installationId,
      accountLogin: installation.accountLogin,
      appType: installation.githubAppType,
      source: 'user',
      credentialSource: selection.credentialSource,
      gitAuthor: selection.gitAuthor,
      commitCoAuthor: this.getInstallationAuthor(installation.githubAppType),
    };
  }

  private getInstallationAuthor(appType: GitHubAppType): GitAuthorConfig {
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
    allowAuthenticationRecovery = false
  ): Promise<string> {
    return guardRpc('getToken', async () => {
      await this.installationLookupService.assertActiveAssociationForInstallation(
        installationId,
        appType,
        expectedIntegrationId,
        allowAuthenticationRecovery
      );
      return this.githubService.getToken(installationId, appType);
    });
  }

  /**
   * Mint a token for a stored integration on behalf of its owner. Callers pass
   * the owning user (and org, for org-owned resources); an integration that
   * belongs to anyone else is reported as unavailable.
   */
  async getTokenForIntegration(
    params: GetTokenForIntegrationParams
  ): Promise<{ success: true; token: string } | { success: false; reason: 'unavailable' }> {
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
  async getGitLabToken(params: GetGitLabTokenParams): Promise<GetGitLabTokenResult> {
    return guardRpc('getGitLabToken', () =>
      resolveGitLabRuntimeToken(params, {
        lookupService: this.gitlabLookupService,
        credentialResolver: this.gitlabCredentialResolver,
      })
    );
  }

  async getBitbucketToken(params: GetBitbucketTokenParams): Promise<GetBitbucketTokenResult> {
    return guardRpc('getBitbucketToken', async () => {
      if (!params.orgId) return { success: false, reason: 'invalid_request' };
      const result = await resolveBitbucketToken(this.env, params, undefined, this.secretsCtx);
      return result.success ? { success: true, token: result.token } : result;
    });
  }

  async issueBitbucketSessionCapability(
    params: IssueBitbucketSessionCapabilityParams
  ): Promise<IssueBitbucketSessionCapabilityResult> {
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
    params: RedeemBitbucketSessionCapabilityParams
  ): Promise<RedeemBitbucketSessionCapabilityResult> {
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
        params.requestUrl,
        claims.repositoryFullName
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
    params: IssueGitLabSessionCapabilityParams
  ): Promise<IssueGitLabSessionCapabilityResult> {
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
      const authType = this.getGitLabAuthType(integration);
      if (!authType) return { success: false, reason: 'no_token' };
      const instanceOrigin = normalizeGitLabInstanceUrl(runtimeToken.instanceUrl);
      if (!instanceOrigin) return { success: false, reason: 'unsupported_gitlab_instance' };
      const repository = parseGitLabCloneUrl(params.gitUrl, instanceOrigin);
      if (!repository.success) return repository;
      const identity = this.getGitLabSessionIdentity(integration);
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
    params: RedeemGitLabSessionCapabilityParams
  ): Promise<RedeemGitLabSessionCapabilityResult> {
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
      const authType = this.getGitLabAuthType(integration);
      const identity = this.getGitLabSessionIdentity(integration);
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

  private getGitLabAuthType(integration: GitLabLookupSuccess): GitLabAuthType | null {
    if (integration.integrationType === 'oauth' || integration.integrationType === 'pat') {
      return integration.integrationType;
    }
    return integration.metadata.auth_type ?? null;
  }

  private getGitLabSessionIdentity(integration: GitLabLookupSuccess): GitLabSessionIdentity | null {
    if (integration.accountId === null && integration.accountLogin === null) return null;
    return { accountId: integration.accountId, accountLogin: integration.accountLogin };
  }
}

export default {
  async fetch(request: Request, env: ServiceHttpEnv, ctx?: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    // RFC 9728 metadata that every UTS challenge names; 404 while this Worker accepts no UTS token.
    if (url.pathname === RESOURCE_METADATA_PATH) {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
      }
      return bitbucketRepositoriesGate.metadata(utsUserBearerEnv(env));
    }
    const isGitLabCredentialBroker = url.pathname === GITLAB_CREDENTIAL_BROKER_PATH;
    // Credential-bearing endpoints must never be cached, including on their
    // shared early-return error paths (405/401/503). The GitHub user-access
    // token endpoint joins the GitLab private endpoints here, and the
    // Bitbucket workspace access-token release endpoint with them.
    const privateNoStoreHeaders =
      isGitLabCredentialBroker ||
      url.pathname === USER_ACCESS_TOKEN_PATH ||
      url.pathname === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH
        ? { 'Cache-Control': 'no-store' }
        : undefined;
    const codeReviewAudience = bitbucketCodeReviewAudiences.get(url.pathname);
    if (
      url.pathname !== DISCONNECT_PATH &&
      url.pathname !== USER_ACCESS_TOKEN_PATH &&
      url.pathname !== BITBUCKET_REPOSITORIES_PATH &&
      url.pathname !== BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH &&
      url.pathname !== GITLAB_CREDENTIAL_BROKER_PATH &&
      !codeReviewAudience
    ) {
      return new Response(null, { status: 404 });
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 405, headers: privateNoStoreHeaders });
    }

    const token = extractBearerToken(request.headers.get('Authorization'));
    if (!token) {
      return Response.json(
        { error: 'unauthorized' },
        { status: 401, headers: privateNoStoreHeaders }
      );
    }

    // The shared gate decides the listing route for every configured mode: unset and
    // `legacy-only` answer the unchanged legacy arm, `disabled` and an unknown value refuse,
    // `legacy-and-uts`/`uts-only` admit the UTS token. Another route refuses a UTS bearer rather
    // than letting it fall through to the HS256 verifier.
    if (url.pathname === BITBUCKET_REPOSITORIES_PATH) {
      const decision = await bitbucketRepositoriesGate.decide(
        token,
        utsUserBearerEnv(env),
        'bitbucketRepositories',
        promise => ctx?.waitUntil(promise)
      );
      if (decision.kind === 'refused') return decision.response;
      if (decision.kind === 'uts') {
        // The organization comes from the verified token, never from the request. The lookup
        // still re-reads that organization's own integration and workspace.
        if (!decision.caller.org) {
          return Response.json(
            { error: 'organization_required' },
            { status: 403, headers: { 'Cache-Control': 'no-store' } }
          );
        }
        try {
          const result: BitbucketRepositoryListResult = await listBitbucketRepositories(
            env,
            { userId: decision.caller.userId, orgId: decision.caller.org },
            undefined,
            ctx
          );
          return Response.json(result);
        } catch {
          return Response.json({ status: 'temporarily_unavailable' });
        }
      }
    } else if (
      userBearerAcceptance(env.USER_BEARER_ACCEPT)?.uts === true &&
      namesUtsCredential(token)
    ) {
      return Response.json(
        { error: 'unauthorized' },
        { status: 401, headers: { 'Cache-Control': 'no-store' } }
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

    let authorization: Awaited<ReturnType<typeof verifyKiloToken>>;
    try {
      const audience =
        url.pathname === BITBUCKET_REPOSITORIES_PATH
          ? BITBUCKET_REPOSITORY_LIST_AUDIENCE
          : url.pathname === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH
            ? BITBUCKET_WORKSPACE_ACCESS_TOKEN_AUDIENCE
            : url.pathname === GITLAB_CREDENTIAL_BROKER_PATH
              ? GITLAB_CREDENTIAL_BROKER_AUDIENCE
              : url.pathname === USER_ACCESS_TOKEN_PATH
                ? GITHUB_USER_ACCESS_TOKEN_AUDIENCE
                : codeReviewAudience;
      authorization =
        url.pathname === DISCONNECT_PATH
          ? await verifyKiloTokenForResource(token, secret, {
              audience: GITHUB_USER_AUTHORIZATION_DISCONNECT_AUDIENCE,
              mode: 'allow-legacy',
            })
          : await verifyKiloToken(token, secret, audience ? { audience } : undefined);
    } catch {
      return Response.json(
        { error: 'unauthorized' },
        { status: 401, headers: privateNoStoreHeaders }
      );
    }
    if (
      url.pathname === DISCONNECT_PATH &&
      !isGitHubDisconnectAssertion(token, Math.floor(Date.now() / 1000))
    ) {
      return Response.json(
        { error: 'unauthorized' },
        { status: 401, headers: privateNoStoreHeaders }
      );
    }

    secretsComparison.admitted(env, ctx, 'http');

    if (url.pathname === BITBUCKET_REPOSITORIES_PATH) {
      if (!authorization.organizationId) {
        return Response.json({ error: 'organization_required' }, { status: 403 });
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

    if (url.pathname === BITBUCKET_WORKSPACE_ACCESS_TOKEN_PATH) {
      if (!authorization.organizationId) {
        return Response.json(
          { error: 'organization_required' },
          { status: 403, headers: privateNoStoreHeaders }
        );
      }
      let body: unknown;
      try {
        body = await readBoundedInternalJsonRequest(request);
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
        const authorizationService = new BitbucketWorkspaceAccessTokenAuthorizationService(
          env,
          {},
          ctx
        );
        const workspaceAuthorization: BitbucketWorkspaceAccessTokenAuthorizationResult =
          await authorizationService.getAuthorization({
            userId: authorization.kiloUserId,
            orgId: authorization.organizationId,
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

    if (url.pathname === GITLAB_CREDENTIAL_BROKER_PATH) {
      let body: unknown;
      try {
        body = await readBoundedInternalJsonRequest(request);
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
      try {
        const result = await handleGitLabCredentialBrokerRequest(
          env,
          {
            userId: authorization.kiloUserId,
            ...(authorization.organizationId ? { orgId: authorization.organizationId } : {}),
          },
          parsed.data,
          ctx
        );
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
      } catch {
        return Response.json(
          { status: 'temporarily_unavailable' },
          { headers: { 'Cache-Control': 'no-store' } }
        );
      }
    }

    if (codeReviewAudience) {
      if (!authorization.organizationId) {
        return Response.json({ error: 'organization_required' }, { status: 403 });
      }
      let body: unknown;
      try {
        body = await readBoundedInternalJsonRequest(request);
      } catch {
        return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
      }
      const owner = {
        userId: authorization.kiloUserId,
        orgId: authorization.organizationId,
      };
      const service = new BitbucketCodeReviewService(env, {}, ctx);

      try {
        switch (url.pathname) {
          case BITBUCKET_CODE_REVIEW_PULL_REQUEST_PATH: {
            const parsed = BitbucketPullRequestHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return Response.json(await service.getPullRequest({ owner, ...parsed.data }));
          }
          case BITBUCKET_CODE_REVIEW_WEBHOOK_ENSURE_PATH: {
            const parsed = BitbucketEnsureWebhookHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return Response.json(await service.ensureWorkspaceWebhook({ owner, ...parsed.data }));
          }
          case BITBUCKET_CODE_REVIEW_WEBHOOK_DELETE_PATH: {
            const parsed = BitbucketDeleteWebhookHttpRequestSchema.safeParse(body);
            if (!parsed.success) {
              return Response.json({ success: false, reason: 'invalid_request' }, { status: 400 });
            }
            return Response.json(await service.deleteWorkspaceWebhooks({ owner, ...parsed.data }));
          }
          default:
            return new Response(null, { status: 404 });
        }
      } catch {
        return Response.json({ success: false, reason: 'temporarily_unavailable' });
      }
    }

    if (url.pathname === USER_ACCESS_TOKEN_PATH) {
      let body: unknown;
      try {
        body = await readBoundedInternalJsonRequest(request);
      } catch {
        return Response.json(
          { error: 'invalid_request' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      const parsed = UserAccessTokenRequestSchema.safeParse(body);
      if (!parsed.success) {
        return Response.json(
          { error: 'invalid_request' },
          { status: 400, headers: { 'Cache-Control': 'no-store' } }
        );
      }
      try {
        const service = new GitHubUserAuthorizationService(env, ctx);
        const result = await service.getUserAccessToken(authorization.kiloUserId, parsed.data);
        if (
          result.connected &&
          result.credentialSource === 'github_app' &&
          env.GITHUB_USER_TOKEN_SOURCE_METADATA_ENABLED !== 'true'
        ) {
          const { credentialSource: _source, refreshSupported: _refresh, ...legacy } = result;
          return Response.json(legacy, { headers: { 'Cache-Control': 'no-store' } });
        }
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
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
      disconnectBody = await readBoundedInternalJsonRequest(request);
    } catch {
      return Response.json({ error: 'invalid_request' }, { status: 400 });
    }
    const expected = GitHubIdentityPreconditionSchema.safeParse(disconnectBody);
    if (!expected.success) return Response.json({ error: 'invalid_request' }, { status: 400 });
    try {
      const service = new GitHubUserAuthorizationService(env, ctx);
      await service.disconnectUserAuthorization(authorization.kiloUserId, expected.data);
      return Response.json({ disconnected: true });
    } catch (error) {
      if (error instanceof GitHubIdentityConflictError)
        return Response.json({ error: 'connection_conflict' }, { status: 409 });
      return Response.json({ error: 'disconnect_failed' }, { status: 502 });
    }
  },
} satisfies ExportedHandler<ServiceHttpEnv>;
