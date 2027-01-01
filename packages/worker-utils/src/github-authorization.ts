import { z } from 'zod';
import type {
  GitHubTaskGrant,
  GitHubTaskPolicyFailure,
  GitHubTaskScope,
} from './github-task-grant';
import type { GitLabCloneUrlFailureReason } from './gitlab-url';
import type { GitLabAuthType } from './gitlab-credential';
import {
  formatGitHubRepositoryAuthorizationErrorMessage,
  GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS,
} from '@kilocode/app-shared/cloud-agent-error';
import { githubRepoPathSchema } from './cloud-agent-authority';

export const githubBrokerRejectionProvenanceSchema = z.enum([
  'managed_lookup_miss',
  'ambiguous_eligible_installations',
  'installation_token_http404',
]);
export type GitHubBrokerRejectionProvenance = z.infer<typeof githubBrokerRejectionProvenanceSchema>;

export const GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE = 'installation_login_repair_incomplete';
export const GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS = 15 * 60;
export const GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE =
  formatGitHubRepositoryAuthorizationErrorMessage(GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE);

export const githubRepositoryAuthorizationFailureReasonSchema = z.enum([
  'database_not_configured',
  'invalid_repo_format',
  ...GITHUB_REPOSITORY_ACCESS_DENIAL_REASONS,
  'invalid_org_id',
]);

/**
 * A capability-issuance result only, never a lookup or direct-token result:
 * GitHub answered an installation-token request with a 403 it did not name as
 * a known denial. Bounded and non-permanent: a later request may succeed.
 */
export const GITHUB_INSTALLATION_TOKEN_REJECTED = 'github_installation_token_rejected';

/**
 * A capability-issuance result only, never a lookup or direct-token result:
 * GitHub refused the installation token because the organization's IP allow
 * list excludes Kilo. The token service classifies the provider message once;
 * this reason carries that decision to the caller.
 */
export const GITHUB_IP_ALLOW_LIST = 'github_ip_allow_list';

export const githubRepositoryAuthorizationResultSchema = z.discriminatedUnion('success', [
  z.object({ success: z.literal(true) }),
  z.object({
    success: z.literal(false),
    reason: githubRepositoryAuthorizationFailureReasonSchema.or(
      z.literal(GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE)
    ),
  }),
]);

export type GitHubRepositoryAuthorizationFailureReason = z.infer<
  typeof githubRepositoryAuthorizationFailureReasonSchema
>;

export type GitHubRepositoryAuthorizationResult = z.infer<
  typeof githubRepositoryAuthorizationResultSchema
>;

/**
 * Supported GitHub App types.
 * - 'standard': Full-featured KiloConnect app with read/write permissions
 * - 'lite': Read-only KiloConnect-Lite app
 */
export const GITHUB_APP_TYPES = ['standard', 'lite'] as const;

export type GitHubAppType = (typeof GITHUB_APP_TYPES)[number];

export const GitHubAppTypeSchema = z.enum(GITHUB_APP_TYPES);

export function isGitHubAppType(value: unknown): value is GitHubAppType {
  return GITHUB_APP_TYPES.some(appType => appType === value);
}

export type GetTokenForRepoParams = {
  githubRepo: string;
  userId: string;
  orgId?: string;
  expectedIntegrationId?: string;
};

export type GetTokenForRepositoryIdParams = {
  repositoryId: number;
  userId: string;
  orgId?: string;
  expectedIntegrationId: string;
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

export const getTokenForIntegrationParamsSchema = z.object({
  integrationId: z.string().uuid(),
  userId: z.string().min(1),
  orgId: z.string().uuid().optional(),
});

export type GetTokenForIntegrationParams = z.infer<typeof getTokenForIntegrationParamsSchema>;

export type GetTokenForIntegrationResult =
  | { success: true; token: string }
  | { success: false; reason: 'unavailable' };

/**
 * The full `git-token-service:rpc.tokens.read` session entrypoint contract. Every method takes the
 * `git-token-service:rpc.tokens.read` STS token as its trailing `auth`.
 */
export type GitTokenReadService = {
  getTokenForRepo(params: GetTokenForRepoParams, auth?: string): Promise<GetTokenForRepoResult>;
  getTokenForRepositoryId(
    params: GetTokenForRepositoryIdParams,
    auth?: string
  ): Promise<GetTokenForRepoResult>;
  getToken(
    installationId: string,
    appType?: GitHubAppType,
    expectedIntegrationId?: string,
    allowAuthenticationRecovery?: boolean,
    auth?: string
  ): Promise<string>;
  getRepositoryToken(
    installationId: string,
    appType: GitHubAppType,
    expectedIntegrationId: string,
    repositoryId: number,
    auth?: string
  ): Promise<string>;
  getTokenForIntegration(
    params: GetTokenForIntegrationParams,
    auth?: string
  ): Promise<GetTokenForIntegrationResult>;
};

export type GitAuthorConfig = {
  name: string;
  email: string;
};

/**
 * The public half of a personal commit-signing grant. The private key and GitHub user id stay in
 * git-token-service, which projects the public RPC result down to these five fields; older service
 * builds may include a `githubUserId` property at runtime.
 */
export type GitHubCommitSigningGrant = {
  authorizationId: string;
  connectionGeneration: string;
  signingKeyVersion: number;
  publicKey: string;
  email: string;
};

export type ManagedGitHubFallbackReason =
  | 'no_user_authorization'
  | 'revoked'
  | 'refresh_failed'
  | 'insufficient_user_access'
  | 'lite_installation'
  | 'credential_unreadable'
  | 'credential_configuration_error';

export type GitHubUserAuthorizationFailure =
  | 'user_authorization_unavailable'
  | 'provided_token_not_supported';

export type GitHubTaskResourceFailure =
  | 'repository_mismatch'
  | 'ref_not_allowed'
  | 'operation_not_allowed'
  | 'source_unavailable'
  | 'invalid_task_scope';

export type GitHubSessionCapabilityFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';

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
   * personal. Optional because older git-token-service deployments may omit it.
   */
  ownedByOrganizationId?: string | null;
  gitAuthor: GitAuthorConfig;
  commitCoAuthor?: GitAuthorConfig;
  /** Present only for a personal, non-task-scoped grant with a stored signing key. */
  gitSigning?: GitHubCommitSigningGrant;
  fallbackReason?: ManagedGitHubFallbackReason;
};

export type GetCloudAgentAuthForRepoResult =
  | GetCloudAgentAuthForRepoSuccess
  | {
      success: false;
      rejectionProvenance?: GitHubBrokerRejectionProvenance;
      reason:
        | GitHubRepositoryAuthorizationFailureReason
        | 'repository_permissions_unavailable'
        | GitHubUserAuthorizationFailure;
    };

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

export type IssueGitHubSessionCapabilitySuccess = Omit<
  GetCloudAgentAuthForRepoSuccess,
  'githubToken' | 'gitSigning'
> & {
  capability: string;
  permissionScope?: 'repository';
  taskGrant?: GitHubTaskGrant;
  /** Present only for a personal, non-task-scoped grant with a stored signing key. */
  gitSigning?: GitHubCommitSigningGrant;
} & (
    | { readOnly: true; integrationId: string; repositoryId: number }
    | { readOnly?: never; integrationId?: never; repositoryId?: never }
  );

export type IssueGitHubSessionCapabilityResult =
  | IssueGitHubSessionCapabilitySuccess
  | {
      success: false;
      rejectionProvenance?: GitHubBrokerRejectionProvenance;
      reason:
        | GitHubRepositoryAuthorizationFailureReason
        | 'capability_configuration_error'
        | 'repository_permissions_unavailable'
        | GitHubUserAuthorizationFailure
        | GitHubTaskResourceFailure
        | typeof GITHUB_INSTALLATION_TOKEN_REJECTED
        | typeof GITHUB_IP_ALLOW_LIST;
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
  /** Older git-token-service deployments may omit the session identity fields below. */
  readOnly?: true;
  installationId?: string;
  source?: 'user' | 'installation';
  appType?: GitHubAppType;
};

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

export type GetGitLabTokenParams = {
  userId: string;
  orgId?: string;
  repositoryUrl?: string;
  createdOnPlatform?: string;
};

export type GetGitLabTokenFailureReason =
  | 'database_not_configured'
  | 'no_integration_found'
  | 'invalid_org_id'
  | 'no_token'
  | 'token_refresh_failed'
  | 'token_expired_no_refresh'
  | 'invalid_instance_url'
  | 'repository_url_required'
  | 'invalid_repository_url'
  | 'no_matching_integration'
  | 'ambiguous_integration'
  | 'project_lookup_failed'
  | 'no_project_token';

export const GitLabSessionIdentitySchema = z
  .object({
    accountId: z.string().min(1).nullable(),
    accountLogin: z.string().min(1).nullable(),
  })
  .strict()
  .refine(identity => identity.accountId !== null || identity.accountLogin !== null);
export type GitLabSessionIdentity = z.infer<typeof GitLabSessionIdentitySchema>;

const GitLabProjectTokenDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const GitLabCredentialIdSchema = z.object({ credentialId: z.uuid() });
const GitLabCredentialFenceSchema = GitLabCredentialIdSchema.extend({
  credentialVersion: z.number().int().positive(),
});
export const GitLabCapabilityCredentialSourceSchema = z.union([
  z.object({ type: z.literal('integration') }).strict(),
  GitLabCredentialIdSchema.extend({ type: z.literal('integration') }).strict(),
  GitLabCredentialFenceSchema.extend({ type: z.literal('integration') }).strict(),
  z
    .object({
      type: z.literal('project'),
      projectId: z.number().int().positive(),
      tokenDigest: GitLabProjectTokenDigestSchema,
    })
    .strict(),
  GitLabCredentialFenceSchema.extend({
    type: z.literal('project'),
    projectId: z.number().int().positive(),
  }).strict(),
]);
export type GitLabCapabilityCredentialSource = z.infer<
  typeof GitLabCapabilityCredentialSourceSchema
>;

export type GetGitLabTokenSuccess = {
  success: true;
  token: string;
  instanceUrl: string;
  glabIsOAuth2: boolean;
  /** Present on newer git-token-service deployments; older ones may omit them. */
  integrationId?: string;
  source?: GitLabCapabilityCredentialSource;
};

export type GetGitLabTokenFailure = {
  success: false;
  reason: GetGitLabTokenFailureReason;
};

export type GetGitLabTokenResult = GetGitLabTokenSuccess | GetGitLabTokenFailure;

export type GitLabSessionCapabilityFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';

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
  source?: GitLabCapabilityCredentialSource;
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

export type BitbucketTokenFailureReason =
  | 'invalid_request'
  | 'not_connected'
  | 'reconnect_required'
  | 'temporarily_unavailable'
  | 'insufficient_permissions'
  | 'integration_mismatch'
  | 'workspace_mismatch'
  | 'repository_not_found'
  | 'repository_mismatch';

export type GetBitbucketTokenParams = {
  userId: string;
  orgId?: string;
  expectedIntegrationId?: string;
  workspaceUuid: string;
  repositoryUuid: string;
  repositoryUrl: string;
};

export type GetBitbucketTokenResult =
  | { success: true; token: string }
  | { success: false; reason: BitbucketTokenFailureReason };

export type BitbucketReviewScope = { pullRequestId?: number };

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

export type IssueBitbucketSessionCapabilityResult =
  | { success: true; capability: string; gitUrl: string }
  | { success: false; reason: BitbucketTokenFailureReason | 'capability_configuration_error' };

export type RedeemBitbucketSessionCapabilityParams = {
  capability: string;
  outboundContainerId: string;
  requestMethod: string;
  requestUrl: string;
};

export type BitbucketSessionCapabilityFailureReason =
  | 'invalid_capability'
  | 'expired_capability'
  | 'capability_configuration_error';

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

export const hostedGitHubRepositoryFullNameSchema = githubRepoPathSchema;

export const hostedGitHubRepositoryScopeSchema = z.object({
  userId: z.string().min(1),
  organizationId: z.uuid().transform(value => value.toLowerCase()),
  integrationId: z.uuid(),
  primaryRepo: hostedGitHubRepositoryFullNameSchema,
});
export type HostedGitHubRepositoryScope = z.infer<typeof hostedGitHubRepositoryScopeSchema>;

export const hostedGitHubRepositoryIdentitySchema = z
  .object({
    id: z.int().positive(),
    fullName: hostedGitHubRepositoryFullNameSchema,
  })
  .strict();
export type HostedGitHubRepositoryIdentity = z.infer<typeof hostedGitHubRepositoryIdentitySchema>;

export type HostedGitHubRepositoryFailureReason =
  | 'access_denied'
  | 'repository_unavailable'
  | 'temporarily_unavailable';

export type ListHostedWorkspaceGitHubRepositoriesParams = HostedGitHubRepositoryScope & {
  page: number;
};

export type ListHostedWorkspaceGitHubRepositoriesResult =
  | {
      success: true;
      repositories: Array<HostedGitHubRepositoryIdentity & { private: boolean }>;
      nextPage?: number;
    }
  | { success: false; reason: HostedGitHubRepositoryFailureReason };

export type ResolveHostedWorkspaceGitHubRepositoriesParams = HostedGitHubRepositoryScope & {
  additionalRepositoryIds: number[];
};

export type ResolveHostedWorkspaceGitHubRepositoriesResult =
  | {
      success: true;
      primary: HostedGitHubRepositoryIdentity;
      additional: HostedGitHubRepositoryIdentity[];
    }
  | { success: false; reason: HostedGitHubRepositoryFailureReason };

/**
 * The full `git-token-service` RPC binding. Every method takes the caller's STS service token as
 * its trailing `auth` argument (see `git-token-rpc-auth.ts`); a deployment that cannot mint omits
 * it. Methods callers probe before calling stay optional so rolling deployments remain compatible.
 */
export type GitTokenService = GitTokenReadService & {
  listHostedWorkspaceGitHubRepositories?(
    params: ListHostedWorkspaceGitHubRepositoriesParams,
    auth?: string
  ): Promise<ListHostedWorkspaceGitHubRepositoriesResult>;
  resolveHostedWorkspaceGitHubRepositories?(
    params: ResolveHostedWorkspaceGitHubRepositoriesParams,
    auth?: string
  ): Promise<ResolveHostedWorkspaceGitHubRepositoriesResult>;
  authorizeCloudAgentGitHubRepo?(
    params: GetCloudAgentAuthForRepoParams,
    auth?: string
  ): Promise<GitHubRepositoryAuthorizationResult>;
  getCloudAgentAuthForRepo?(
    params: GetCloudAgentAuthForRepoParams,
    auth?: string
  ): Promise<GetCloudAgentAuthForRepoResult>;
  supportsReadOnlyGitHubSessionCapability?(): Promise<true> | true;
  issueGitHubSessionCapability(
    params: IssueGitHubSessionCapabilityParams,
    auth?: string
  ): Promise<IssueGitHubSessionCapabilityResult>;
  redeemGitHubSessionCapability(
    params: RedeemGitHubSessionCapabilityParams,
    auth?: string
  ): Promise<RedeemGitHubSessionCapabilityResult>;
  getGitLabToken(params: GetGitLabTokenParams, auth?: string): Promise<GetGitLabTokenResult>;
  getBitbucketToken?(
    params: GetBitbucketTokenParams,
    auth?: string
  ): Promise<GetBitbucketTokenResult>;
  issueGitLabSessionCapability(
    params: IssueGitLabSessionCapabilityParams,
    auth?: string
  ): Promise<IssueGitLabSessionCapabilityResult>;
  redeemGitLabSessionCapability(
    params: RedeemGitLabSessionCapabilityParams,
    auth?: string
  ): Promise<RedeemGitLabSessionCapabilityResult>;
  issueBitbucketSessionCapability?(
    params: IssueBitbucketSessionCapabilityParams,
    auth?: string
  ): Promise<IssueBitbucketSessionCapabilityResult>;
  redeemBitbucketSessionCapability?(
    params: RedeemBitbucketSessionCapabilityParams,
    auth?: string
  ): Promise<RedeemBitbucketSessionCapabilityResult>;
};

/**
 * The user access token wire contract. Unknown request fields are stripped
 * rather than rejected so callers can keep sending legacy extras (for example a
 * body userId that the service derives from the verified token instead).
 */
export const GitHubUserAccessTokenOpSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('fetch') }),
  z.object({
    op: z.literal('rotate'),
    staleAuthorizationId: z.string().min(1),
    staleCredentialVersion: z.number().int().nonnegative(),
  }),
  z.object({
    op: z.literal('reportRejected'),
    authorizationId: z.string().min(1),
    credentialVersion: z.number().int().nonnegative(),
  }),
]);
export type GitHubUserAccessTokenOp = z.infer<typeof GitHubUserAccessTokenOpSchema>;

const GitHubUserAccessTokenConnectedSchema = z
  .object({
    connected: z.literal(true),
    token: z.string().min(1),
    expiresAtEpochMs: z.number().int().positive().nullable(),
    credentialSource: z.enum(['github_app', 'provided_token']).optional(),
    refreshSupported: z.boolean().optional(),
    githubLogin: z.string().min(1),
    authorizationId: z.string().min(1),
    credentialVersion: z.number().int().nonnegative(),
  })
  .strict()
  .refine(value => {
    if (value.credentialSource === undefined && value.refreshSupported === undefined) {
      return value.expiresAtEpochMs !== null;
    }
    return value.credentialSource === 'provided_token'
      ? value.refreshSupported === false
      : value.credentialSource === 'github_app' &&
          value.refreshSupported === true &&
          value.expiresAtEpochMs !== null;
  });

const GitHubUserAccessTokenDisconnectedSchema = z
  .object({
    connected: z.literal(false),
    reason: z.enum(['not_connected', 'revoked']),
  })
  .strict();

export const GitHubUserAccessTokenResponseSchema = z.union([
  GitHubUserAccessTokenConnectedSchema,
  GitHubUserAccessTokenDisconnectedSchema,
]);
export type GitHubUserAccessTokenResponse = z.infer<typeof GitHubUserAccessTokenResponseSchema>;

export type GitHubUserAccessTokenConnected = z.infer<typeof GitHubUserAccessTokenConnectedSchema>;
