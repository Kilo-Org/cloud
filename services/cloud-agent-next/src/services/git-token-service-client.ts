import type { ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { GITHUB_REPOSITORY_AUTHORIZATION_FAILED_MESSAGE } from '@kilocode/app-shared/cloud-agent-error';
import { CURRENT_CAPABILITY_PREFIX } from '@kilocode/worker-utils/scm-capability-contract';
import type { GitLabAuthType } from '@kilocode/worker-utils/gitlab-credential';
import { z } from 'zod';
import { logger } from '../logger.js';
import { gitTokenRpcAuth, type GitTokenRpcAuthEnv } from './git-token-rpc-auth.js';
import {
  githubBrokerRejectionProvenanceSchema,
  type BitbucketTokenFailureReason,
  type GITHUB_INSTALLATION_TOKEN_REJECTED,
  type GITHUB_IP_ALLOW_LIST,
  type GetGitLabTokenFailureReason,
  type GitAuthorConfig,
  type GitHubBrokerRejectionProvenance,
  githubRepositoryAuthorizationResultSchema,
  type GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE,
  type GitHubCommitSigningGrant,
  type GitHubRepositoryAuthorizationFailureReason,
  type GitHubTaskResourceFailure,
  type GitHubUserAuthorizationFailure,
  type GitTokenService,
  type ManagedGitHubFallbackReason,
} from '@kilocode/worker-utils/github-authorization';

type GitTokenServiceEnv = GitTokenRpcAuthEnv & {
  GIT_TOKEN_SERVICE?: GitTokenService;
  GITHUB_APP_SLUG?: string;
  GITHUB_LITE_APP_SLUG?: string;
  GITHUB_APP_BOT_USER_ID?: string;
  GITHUB_LITE_APP_BOT_USER_ID?: string;
};

export type GitTokenServiceOperation =
  | 'getTokenForRepo'
  | 'getCloudAgentAuthForRepo'
  | 'authorizeCloudAgentGitHubRepo'
  | 'issueGitHubSessionCapability';

/** Error names the token service can throw across the binding. */
const GIT_TOKEN_SERVICE_ERROR_NAMES = new Set([
  'GitHubTokenGenerationError',
  'GitHubRepositoryPermissionsUnavailableError',
  'GitHubInstallationAccessDeniedError',
  'Error',
  'AbortError',
  'TimeoutError',
  'TypeError',
]);

/**
 * Bounded fields for a rejected service-binding call. The RPC error message can
 * carry caller data, so only an allowlisted error name and an HTTP-like status
 * are kept. Cloudflare's enhanced error serialization, enabled on both workers,
 * preserves these own properties across RPC.
 */
function gitTokenServiceRpcFailureFields(
  operation: GitTokenServiceOperation,
  error: unknown
): Record<string, string | number> {
  const fields: Record<string, string | number> = {
    diagnosticEvent: 'git_token_service_rpc_failed',
    operation,
  };
  if (typeof error !== 'object' || error === null) return fields;
  const record = error as { name?: unknown; status?: unknown };
  fields.errorName =
    typeof record.name === 'string' && GIT_TOKEN_SERVICE_ERROR_NAMES.has(record.name)
      ? record.name
      : 'other';
  if (
    typeof record.status === 'number' &&
    Number.isInteger(record.status) &&
    record.status >= 100 &&
    record.status <= 599
  ) {
    fields.errorCode = record.status;
  }
  return fields;
}

export function installationGitAuthorFromEnv(
  env: GitTokenServiceEnv,
  githubAppType: 'standard' | 'lite'
): GitAuthorConfig | undefined {
  const slug =
    githubAppType === 'lite'
      ? env.GITHUB_LITE_APP_SLUG || env.GITHUB_APP_SLUG
      : env.GITHUB_APP_SLUG;
  const userId =
    githubAppType === 'lite'
      ? env.GITHUB_LITE_APP_BOT_USER_ID || env.GITHUB_APP_BOT_USER_ID
      : env.GITHUB_APP_BOT_USER_ID;
  if (!slug || !userId) return undefined;
  return {
    name: `${slug}[bot]`,
    email: `${userId}+${slug}[bot]@users.noreply.github.com`,
  };
}

/**
 * Bot identity for the publication target. Unlike git author attribution, a
 * missing app-type-specific slug or user id fails closed: the session must not
 * publish through a fallback identity.
 */
export function installationBotIdentityFromEnv(
  env: GitTokenServiceEnv,
  githubAppType: 'standard' | 'lite'
): { slug: string; userId: string } | undefined {
  const slug = githubAppType === 'lite' ? env.GITHUB_LITE_APP_SLUG : env.GITHUB_APP_SLUG;
  const userId =
    githubAppType === 'lite' ? env.GITHUB_LITE_APP_BOT_USER_ID : env.GITHUB_APP_BOT_USER_ID;
  if (!slug || !userId) return undefined;
  return { slug, userId };
}

export type ResolvedGitHubToken = {
  token: string;
  installationId: string;
  appType: 'standard' | 'lite';
  accountLogin: string;
};

export type ResolveGitHubTokenError = {
  rejectionProvenance?: GitHubBrokerRejectionProvenance;
  reason:
    | GitHubRepositoryAuthorizationFailureReason
    | 'capability_configuration_error'
    | 'repository_permissions_unavailable'
    | 'invalid_targets'
    | 'invalid_capability'
    | 'expired_capability'
    | GitHubUserAuthorizationFailure
    | GitHubTaskResourceFailure
    | typeof GITHUB_INSTALLATION_LOGIN_REPAIR_INCOMPLETE
    | 'service_not_configured'
    | 'rpc_error';
  message: string;
};

export type ResolveGitHubTokenResult =
  | { success: true; value: ResolvedGitHubToken }
  | { success: false; error: ResolveGitHubTokenError };

export async function resolveGitHubTokenForRepo(
  env: GitTokenServiceEnv,
  params: { githubRepo: string; userId: string; orgId?: string; expectedIntegrationId?: string },
  ctx?: ServiceTokensExecutionContext
): Promise<ResolveGitHubTokenResult> {
  try {
    if (!env.GIT_TOKEN_SERVICE) {
      return {
        success: false,
        error: {
          reason: 'service_not_configured',
          message: 'git-token-service binding is not configured',
        },
      };
    }
    const auth = await gitTokenRpcAuth(env, 'getTokenForRepo', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.getTokenForRepo(params)
      : env.GIT_TOKEN_SERVICE.getTokenForRepo(params, auth));
    if (result.success) {
      logger
        .withFields({
          installationId: result.installationId,
          accountLogin: result.accountLogin,
          githubAppType: result.appType,
        })
        .info('Resolved GitHub token via git-token-service');
      return {
        success: true,
        value: {
          token: result.token,
          installationId: result.installationId,
          appType: result.appType,
          accountLogin: result.accountLogin,
        },
      };
    }
    logger
      .withFields({ reason: result.reason, githubRepo: params.githubRepo })
      .info('GitHub token lookup failed');
    return {
      success: false,
      error: {
        reason: result.reason,
        message: `GitHub token lookup failed (${result.reason})`,
      },
    };
  } catch (error) {
    logger
      .withFields(gitTokenServiceRpcFailureFields('getTokenForRepo', error))
      .error('Failed to call git-token-service getTokenForRepo');
    return {
      success: false,
      error: { reason: 'rpc_error', message: 'GitHub credential service is unavailable' },
    };
  }
}

export type ResolvedCloudAgentGitHubAuth = {
  githubToken: string;
  installationId: string;
  appType: 'standard' | 'lite';
  accountLogin: string;
  source: 'user' | 'installation';
  /** The owner organization of the resolved installation; null when personal or unproven. */
  ownedByOrganizationId: string | null;
  gitAuthor?: GitAuthorConfig;
  commitCoAuthor?: GitAuthorConfig;
  fallbackReason?: ManagedGitHubFallbackReason;
};

export type ResolvedCloudAgentGitHubCapability = {
  capability: string;
  installationId: string;
  appType: 'standard' | 'lite';
  accountLogin: string;
  source: 'user' | 'installation';
  gitAuthor: GitAuthorConfig;
  commitCoAuthor?: GitAuthorConfig;
  fallbackReason?: ManagedGitHubFallbackReason;
  /** The personal commit-signing identity the service sealed into the capability. */
  gitSigning?: GitHubCommitSigningGrant;
} & (ReadOnlyGitHubAuthority | { readOnly?: undefined });

const readOnlyGitHubAuthoritySchema = z.object({
  readOnly: z.literal(true),
  integrationId: z.uuid(),
  repositoryId: z.int().positive(),
});
type ReadOnlyGitHubAuthority = z.infer<typeof readOnlyGitHubAuthoritySchema>;

type IssueCloudAgentGitHubSessionCapabilityParams = {
  permissionScope?: 'repository';
  accessPurpose?: 'workflow' | 'agent';
  githubRepo: string;
  userId: string;
  outboundContainerId: string;
  orgId?: string;
  expectedIntegrationId?: string;
  allowUserAuthorization: boolean;
  readOnly?: true;
  /** Immutable GitHub repository ID; the broker then mints a token restricted to it. */
  repositoryId?: number;
};

type IssueGitHubSessionCapabilityError =
  | ResolveGitHubTokenError
  | { reason: typeof GITHUB_INSTALLATION_TOKEN_REJECTED; message: string }
  | { reason: typeof GITHUB_IP_ALLOW_LIST; message: string };

type IssueCloudAgentGitHubSessionCapabilityResult =
  | { success: true; value: ResolvedCloudAgentGitHubCapability }
  | { success: false; error: IssueGitHubSessionCapabilityError };

type CloudAgentGitHubAuthResult =
  | { success: true; value: ResolvedCloudAgentGitHubAuth }
  | { success: false; error: ResolveGitHubTokenError };

async function resolveLegacyInstallationAuthForRepo(
  env: GitTokenServiceEnv,
  params: { githubRepo: string; userId: string; orgId?: string; expectedIntegrationId?: string },
  ctx: ServiceTokensExecutionContext | undefined
): Promise<CloudAgentGitHubAuthResult> {
  const legacyParams = {
    githubRepo: params.githubRepo,
    userId: params.userId,
    ...(params.orgId !== undefined ? { orgId: params.orgId } : {}),
    ...(params.expectedIntegrationId !== undefined
      ? { expectedIntegrationId: params.expectedIntegrationId }
      : {}),
  };
  const result = await resolveGitHubTokenForRepo(env, legacyParams, ctx);
  if (!result.success) return result;
  return {
    success: true,
    value: {
      githubToken: result.value.token,
      installationId: result.value.installationId,
      appType: result.value.appType,
      accountLogin: result.value.accountLogin,
      source: 'installation',
      // The legacy listing never proves the installation owner.
      ownedByOrganizationId: null,
      gitAuthor: installationGitAuthorFromEnv(env, result.value.appType),
    },
  };
}

export async function resolveCloudAgentGitHubAuthForRepo(
  env: GitTokenServiceEnv,
  params: {
    accessPurpose?: 'workflow' | 'agent';
    githubRepo: string;
    userId: string;
    orgId?: string;
    expectedIntegrationId?: string;
    allowUserAuthorization: boolean;
  },
  ctx?: ServiceTokensExecutionContext
): Promise<CloudAgentGitHubAuthResult> {
  if (!env.GIT_TOKEN_SERVICE) {
    return {
      success: false,
      error: {
        reason: 'service_not_configured',
        message: 'git-token-service binding is not configured',
      },
    };
  }
  if (!env.GIT_TOKEN_SERVICE.getCloudAgentAuthForRepo) {
    if (params.accessPurpose === 'agent')
      return {
        success: false,
        error: {
          reason: 'service_not_configured',
          message: 'Managed GitHub authorization is unavailable',
        },
      };
    return resolveLegacyInstallationAuthForRepo(env, params, ctx);
  }

  try {
    const auth = await gitTokenRpcAuth(env, 'getCloudAgentAuthForRepo', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.getCloudAgentAuthForRepo(params)
      : env.GIT_TOKEN_SERVICE.getCloudAgentAuthForRepo(params, auth));
    if (!result.success) {
      const provenance = githubBrokerRejectionProvenanceSchema.safeParse(
        result.rejectionProvenance
      );
      return {
        success: false,
        error: {
          reason: result.reason,
          ...(provenance.success ? { rejectionProvenance: provenance.data } : {}),
          message: `GitHub managed auth lookup failed (${result.reason})`,
        },
      };
    }
    logger
      .withFields({
        installationId: result.installationId,
        accountLogin: result.accountLogin,
        githubAppType: result.appType,
        source: result.source,
        fallbackReason: result.fallbackReason,
      })
      .info('Resolved managed GitHub auth via git-token-service');
    return {
      success: true,
      value: {
        githubToken: result.githubToken,
        installationId: result.installationId,
        appType: result.appType,
        accountLogin: result.accountLogin,
        source: result.source,
        ownedByOrganizationId: result.ownedByOrganizationId ?? null,
        gitAuthor: result.gitAuthor,
        ...(result.commitCoAuthor ? { commitCoAuthor: result.commitCoAuthor } : {}),
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
      },
    };
  } catch (error) {
    logger
      .withFields(gitTokenServiceRpcFailureFields('getCloudAgentAuthForRepo', error))
      .error('Failed to call git-token-service getCloudAgentAuthForRepo');
    return {
      success: false,
      error: { reason: 'rpc_error', message: 'GitHub credential service is unavailable' },
    };
  }
}

export async function authorizeCloudAgentGitHubRepo(
  env: GitTokenServiceEnv,
  params: {
    githubRepo: string;
    userId: string;
    orgId?: string;
    /** Omitted for an environment member, which carries no integration pin. */
    expectedIntegrationId?: string;
    accessPurpose?: 'workflow' | 'agent';
  },
  ctx?: ServiceTokensExecutionContext
): Promise<{ success: true } | { success: false; error: ResolveGitHubTokenError }> {
  if (!env.GIT_TOKEN_SERVICE?.authorizeCloudAgentGitHubRepo) {
    return {
      success: false,
      error: {
        reason: 'service_not_configured',
        message: 'Managed GitHub authorization is unavailable',
      },
    };
  }
  try {
    const auth = await gitTokenRpcAuth(env, 'authorizeCloudAgentGitHubRepo', ctx);
    const response = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.authorizeCloudAgentGitHubRepo(params)
      : env.GIT_TOKEN_SERVICE.authorizeCloudAgentGitHubRepo(params, auth));
    const parsed = githubRepositoryAuthorizationResultSchema.safeParse(response);
    if (!parsed.success) {
      return {
        success: false,
        error: {
          reason: 'rpc_error',
          message: 'GitHub credential service returned an invalid authorization response',
        },
      };
    }
    const result = parsed.data;
    return result.success
      ? { success: true }
      : {
          success: false,
          error: {
            reason: result.reason,
            message: GITHUB_REPOSITORY_AUTHORIZATION_FAILED_MESSAGE,
          },
        };
  } catch (error) {
    logger
      .withFields(gitTokenServiceRpcFailureFields('authorizeCloudAgentGitHubRepo', error))
      .error('Failed to call git-token-service authorizeCloudAgentGitHubRepo');
    return {
      success: false,
      error: { reason: 'rpc_error', message: 'GitHub credential service is unavailable' },
    };
  }
}

/**
 * Older `git-token-service` builds include `githubUserId` on the returned
 * signing grant. The session credential grant schema is strict and stores
 * only the five public signing fields, so keep only those at the RPC boundary.
 */
function projectGitHubSigningGrant(grant: GitHubCommitSigningGrant): GitHubCommitSigningGrant {
  return {
    authorizationId: grant.authorizationId,
    connectionGeneration: grant.connectionGeneration,
    signingKeyVersion: grant.signingKeyVersion,
    publicKey: grant.publicKey,
    email: grant.email,
  };
}

export async function issueCloudAgentGitHubSessionCapability(
  env: GitTokenServiceEnv,
  params: IssueCloudAgentGitHubSessionCapabilityParams,
  ctx?: ServiceTokensExecutionContext
): Promise<IssueCloudAgentGitHubSessionCapabilityResult> {
  if (typeof env.GIT_TOKEN_SERVICE?.issueGitHubSessionCapability !== 'function') {
    return {
      success: false,
      error: {
        reason: 'service_not_configured',
        message: 'git-token-service capability issuance is not configured',
      },
    };
  }

  try {
    if (
      params.readOnly === true &&
      (await env.GIT_TOKEN_SERVICE.supportsReadOnlyGitHubSessionCapability?.()) !== true
    ) {
      return {
        success: false,
        error: {
          reason: 'service_not_configured',
          message: 'Read-only GitHub capability issuance is unavailable',
        },
      };
    }
    const auth = await gitTokenRpcAuth(env, 'issueGitHubSessionCapability', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.issueGitHubSessionCapability(params)
      : env.GIT_TOKEN_SERVICE.issueGitHubSessionCapability(params, auth));
    if (!result.success) {
      const provenance = githubBrokerRejectionProvenanceSchema.safeParse(
        result.rejectionProvenance
      );
      return {
        success: false,
        error: {
          reason: result.reason,
          ...(provenance.success ? { rejectionProvenance: provenance.data } : {}),
          message: `GitHub managed auth lookup failed (${result.reason})`,
        },
      };
    }
    if (
      params.permissionScope &&
      (result.permissionScope !== params.permissionScope || result.source !== 'installation')
    ) {
      return {
        success: false,
        error: {
          reason: 'capability_configuration_error',
          message: 'Repository-only GitHub authority is unavailable',
        },
      };
    }
    const readOnly =
      params.readOnly === true ? readOnlyGitHubAuthoritySchema.safeParse(result) : undefined;
    if (
      readOnly !== undefined &&
      (!readOnly.success ||
        !params.orgId ||
        result.ownedByOrganizationId !== params.orgId ||
        result.source !== 'installation' ||
        result.gitSigning !== undefined ||
        typeof result.capability !== 'string' ||
        !result.capability.startsWith(CURRENT_CAPABILITY_PREFIX.github) ||
        (params.expectedIntegrationId !== undefined &&
          readOnly.data.integrationId !== params.expectedIntegrationId) ||
        (params.repositoryId !== undefined && readOnly.data.repositoryId !== params.repositoryId))
    ) {
      return {
        success: false,
        error: {
          reason: 'capability_configuration_error',
          message: 'Read-only organization GitHub authority is unavailable',
        },
      };
    }
    logger
      .withFields({
        installationId: result.installationId,
        accountLogin: result.accountLogin,
        githubAppType: result.appType,
        source: result.source,
        fallbackReason: result.fallbackReason,
      })
      .info('Issued managed GitHub session capability via git-token-service');
    const value = {
      capability: result.capability,
      installationId: result.installationId,
      appType: result.appType,
      accountLogin: result.accountLogin,
      source: result.source,
      gitAuthor: result.gitAuthor,
      ...(result.commitCoAuthor ? { commitCoAuthor: result.commitCoAuthor } : {}),
      ...(result.gitSigning ? { gitSigning: projectGitHubSigningGrant(result.gitSigning) } : {}),
      ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    };
    return { success: true, value: readOnly?.success ? { ...value, ...readOnly.data } : value };
  } catch (error) {
    logger
      .withFields(gitTokenServiceRpcFailureFields('issueGitHubSessionCapability', error))
      .error('Failed to call git-token-service issueGitHubSessionCapability');
    return {
      success: false,
      error: { reason: 'rpc_error', message: 'GitHub credential service is unavailable' },
    };
  }
}

export type ResolvedCloudAgentGitLabCapability = {
  capability: string;
  gitUrl: string;
  instanceOrigin: string;
  instanceHost: string;
  projectPath: string;
  integrationId: string;
  authType: GitLabAuthType;
  identity: { accountId: string | null; accountLogin: string | null };
  glabIsOAuth2: boolean;
};

export type ManagedGitLabTokenFailureReason =
  | GetGitLabTokenFailureReason
  | 'service_not_configured'
  | 'rpc_error';

export type ResolveManagedGitLabTokenResult =
  | { success: true; token: string; instanceUrl: string; glabIsOAuth2: boolean }
  | { success: false; reason: ManagedGitLabTokenFailureReason };

/**
 * A failure the token service reports about its own state, not about the
 * caller's access: the credential cannot be resolved until the service or the
 * provider credential recovers.
 */
export function isServiceSideManagedGitLabTokenFailure(
  reason: ManagedGitLabTokenFailureReason
): boolean {
  return (
    reason === 'service_not_configured' ||
    reason === 'rpc_error' ||
    reason === 'database_not_configured' ||
    reason === 'token_refresh_failed'
  );
}

export type ManagedBitbucketTokenFailureReason =
  | BitbucketTokenFailureReason
  | 'service_not_configured'
  | 'rpc_error';

export type ResolveManagedBitbucketTokenResult =
  | { success: true; token: string }
  | { success: false; reason: ManagedBitbucketTokenFailureReason };

export function isTemporaryManagedBitbucketTokenFailure(
  reason: ManagedBitbucketTokenFailureReason
): boolean {
  return (
    reason === 'temporarily_unavailable' ||
    reason === 'service_not_configured' ||
    reason === 'rpc_error'
  );
}

export async function resolveManagedBitbucketToken(
  env: GitTokenServiceEnv,
  params: {
    userId: string;
    orgId: string;
    expectedIntegrationId?: string;
    workspaceUuid: string;
    repositoryUuid: string;
    repositoryUrl: string;
  },
  ctx?: ServiceTokensExecutionContext
): Promise<ResolveManagedBitbucketTokenResult> {
  if (!params.orgId) {
    return { success: false, reason: 'invalid_request' };
  }

  try {
    if (!env.GIT_TOKEN_SERVICE?.getBitbucketToken) {
      logger.warn('Bitbucket git-token-service binding is not configured');
      return { success: false, reason: 'service_not_configured' };
    }
    const auth = await gitTokenRpcAuth(env, 'getBitbucketToken', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.getBitbucketToken(params)
      : env.GIT_TOKEN_SERVICE.getBitbucketToken(params, auth));
    if (result.success) {
      logger.info('Resolved Bitbucket token via git-token-service');
      return { success: true, token: result.token };
    }
    logger.withFields({ reason: result.reason }).info('Bitbucket token lookup failed');
    return { success: false, reason: result.reason };
  } catch {
    logger.error('Failed to call git-token-service getBitbucketToken');
    return { success: false, reason: 'rpc_error' };
  }
}

export type ResolvedCloudAgentBitbucketCapability = {
  capability: string;
  gitUrl: string;
};

export async function issueCloudAgentBitbucketSessionCapability(
  env: GitTokenServiceEnv,
  params: {
    userId: string;
    orgId: string;
    outboundContainerId: string;
    expectedIntegrationId?: string;
    workspaceUuid: string;
    repositoryUuid: string;
    repositoryUrl: string;
    reviewScope?: { pullRequestId?: number };
  },
  ctx?: ServiceTokensExecutionContext
): Promise<
  | { success: true; value: ResolvedCloudAgentBitbucketCapability }
  | {
      success: false;
      reason: ManagedBitbucketTokenFailureReason | 'capability_configuration_error';
    }
> {
  if (!env.GIT_TOKEN_SERVICE?.issueBitbucketSessionCapability) {
    return { success: false, reason: 'service_not_configured' };
  }
  try {
    const auth = await gitTokenRpcAuth(env, 'issueBitbucketSessionCapability', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.issueBitbucketSessionCapability(params)
      : env.GIT_TOKEN_SERVICE.issueBitbucketSessionCapability(params, auth));
    if (!result.success) return { success: false, reason: result.reason };
    logger.info('Issued Bitbucket session capability via git-token-service');
    return { success: true, value: { capability: result.capability, gitUrl: result.gitUrl } };
  } catch {
    logger.error('Failed to issue Bitbucket session capability');
    return { success: false, reason: 'rpc_error' };
  }
}

export async function issueCloudAgentGitLabSessionCapability(
  env: GitTokenServiceEnv,
  params: {
    gitUrl: string;
    userId: string;
    outboundContainerId: string;
    orgId?: string;
    createdOnPlatform?: string;
  },
  ctx?: ServiceTokensExecutionContext
): Promise<
  { success: true; value: ResolvedCloudAgentGitLabCapability } | { success: false; reason: string }
> {
  if (!env.GIT_TOKEN_SERVICE) {
    return { success: false, reason: 'service_not_configured' };
  }

  try {
    const auth = await gitTokenRpcAuth(env, 'issueGitLabSessionCapability', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.issueGitLabSessionCapability(params)
      : env.GIT_TOKEN_SERVICE.issueGitLabSessionCapability(params, auth));
    if (!result.success) return result;
    logger
      .withFields({
        instanceHost: result.instanceHost,
        projectPath: result.projectPath,
        authType: result.authType,
      })
      .info('Issued managed GitLab session capability via git-token-service');
    return {
      success: true,
      value: {
        capability: result.capability,
        gitUrl: `${result.instanceOrigin}/${result.projectPath}.git`,
        instanceOrigin: result.instanceOrigin,
        instanceHost: result.instanceHost,
        projectPath: result.projectPath,
        integrationId: result.integrationId,
        authType: result.authType,
        identity: result.identity,
        glabIsOAuth2: result.glabIsOAuth2,
      },
    };
  } catch {
    logger.error('Failed to issue managed GitLab session capability');
    return { success: false, reason: 'rpc_error' };
  }
}

export async function resolveManagedGitLabToken(
  env: GitTokenServiceEnv,
  params: {
    userId: string;
    orgId?: string;
    repositoryUrl?: string;
    createdOnPlatform?: string;
  },
  ctx?: ServiceTokensExecutionContext
): Promise<ResolveManagedGitLabTokenResult> {
  try {
    if (!env.GIT_TOKEN_SERVICE) {
      return { success: false, reason: 'service_not_configured' };
    }
    const auth = await gitTokenRpcAuth(env, 'getGitLabToken', ctx);
    const result = await (auth === undefined
      ? env.GIT_TOKEN_SERVICE.getGitLabToken(params)
      : env.GIT_TOKEN_SERVICE.getGitLabToken(params, auth));
    if (result.success) {
      logger.info('Resolved GitLab token via git-token-service');
      return {
        success: true,
        token: result.token,
        instanceUrl: result.instanceUrl,
        glabIsOAuth2: result.glabIsOAuth2,
      };
    }
    logger.withFields({ reason: result.reason }).info('GitLab token lookup failed');
    return { success: false, reason: result.reason };
  } catch {
    logger.error('Failed to call git-token-service getGitLabToken');
    return { success: false, reason: 'rpc_error' };
  }
}
