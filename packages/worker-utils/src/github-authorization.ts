import { z } from 'zod';

export const githubBrokerRejectionProvenanceSchema = z.enum([
  'managed_lookup_miss',
  'ambiguous_eligible_installations',
  'installation_token_http404',
]);
export type GitHubBrokerRejectionProvenance = z.infer<typeof githubBrokerRejectionProvenanceSchema>;

export const GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE = 'installation_login_repair_incomplete';
export const GITHUB_INSTALLATION_LOGIN_REPAIR_COOLDOWN_SECONDS = 15 * 60;
export const GITHUB_INSTALLATION_LOGIN_REPAIR_ERROR_MESSAGE = `GitHub repository authorization failed (${GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE})`;

export const githubRepositoryAuthorizationFailureReasonSchema = z.enum([
  'database_not_configured',
  'invalid_repo_format',
  'no_installation_found',
  'repository_not_installed',
  'integration_mismatch',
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

export type GitHubAppType = 'standard' | 'lite';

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
