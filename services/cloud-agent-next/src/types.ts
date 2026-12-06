import type { PersonalRuntimeControlAuthority } from './personal-runtime-control.js';
import type { WorktreeChatAdmission } from './worktree-chat-admission.js';
import type { SessionId } from './types/ids.js';
import type { EnvironmentBuild } from './environment-build/environment-build-do.js';
import type { AwsStackProxy } from './aws-stack-proxy/aws-stack-proxy-do.js';
import type { PreviewTunnel } from './preview-tunnel/preview-tunnel-do.js';
import type { CloudAgentQueueReport } from '@kilocode/worker-utils/cloud-agent-queue-report';
import type { CloudAgentAuthority } from '@kilocode/worker-utils/cloud-agent-authority';
import type { BotWorkGrant } from './bot-work-grant.js';
import type { WebhookRuntimeAdmissionBinding } from '@kilocode/uts-contracts';
import type {
  GitHubBrokerRejectionProvenance,
  GitHubRepositoryAuthorizationFailureReason,
  GitHubRepositoryAuthorizationResult,
} from '@kilocode/worker-utils/github-authorization';
import type { AccessibleCloudAgentSession } from '@kilocode/worker-utils/cloud-agent-session-access';
import type { GitHubEgressResolution } from '@kilocode/worker-utils/github-egress-route';
import type { UserKiloFacade } from './kilo-facade/user-kilo-facade.js';
import type { SandboxControlV2 as SandboxControl } from './control-plane/sandbox/sandbox-do.js';
import type { SandboxSessionV2 as SandboxSession } from './control-plane/session/session-do.js';
import type { CloudAgentWorkspaceDO } from './control-plane/workspace/workspace-do.js';
import type { VercelSnapshotBuild } from './persistence/VercelSnapshotBuild.js';
import type { SandboxContainers } from './sandbox-containers/SandboxContainers.js';
import type { StreamTicketNonceDO } from './persistence/StreamTicketNonceDO.js';
// Type-only exception to "no reverse import from production code": erased at
// build time, so it cannot make the e2e sink reachable or ship e2e code.
import type { E2eCallbackSink } from './persistence/E2eCallbackSink.js';
import type { CallbackQueueJob } from './callbacks/types.js';
import { AGENT_SANDBOX_PROVIDERS, type AgentSandboxProvider } from './shared/sandbox-provider.js';
import type { NotificationsBinding } from './notifications-binding.js';
import type { SessionIngestBinding } from './session-ingest-binding.js';
import type {
  ContainerBillingStatusRpcMethods,
  ContainerUsageRpcMethods,
} from '@kilocode/container-usage';
import type { SecretBinding } from './auth.js';
import type { MintBinding } from '@kilocode/service-token-client';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import type { UtsFeedBinding } from '@kilocode/worker-uts-auth';
import type { UtsTicketRedeemerBinding } from '@kilocode/worker-uts-auth/ticket';
import * as z from 'zod';
import { Limits } from './schema.js';
import { SESSION_ID_RE } from './shared/protocol.js';
import { findReservedEnvVarName, RESERVED_ENV_VARS_MESSAGE } from './shared/runtime-environment.js';
import type { HostedTenant } from './hosted-tenant.js';

export const sessionIdSchema = z.string().regex(SESSION_ID_RE, 'Invalid session ID format');

export const githubRepoSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/, 'Invalid repository format');

export const gitUrlSchema = z
  .string()
  .url()
  .refine(url => url.startsWith('https://'), 'Only HTTPS URLs are supported');

export type CanonicalBitbucketRepository = {
  workspaceSlug: string;
  repositorySlug: string;
};

function canonicalBitbucketPathSegment(value: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  return /^[A-Za-z0-9_.-]+$/.test(decoded) && decoded !== '.' && decoded !== '..' ? decoded : null;
}

function parseBitbucketCloudCloneUrl(
  repositoryUrl: string,
  allowSsh: boolean
): CanonicalBitbucketRepository | null {
  let url: URL;
  try {
    url = new URL(repositoryUrl);
  } catch {
    return null;
  }

  if (url.hostname !== 'bitbucket.org' || url.port || url.search || url.hash) return null;
  if (url.protocol === 'https:') {
    if (url.username || url.password) return null;
  } else if (allowSsh && url.protocol === 'ssh:') {
    if (url.username !== 'git' || url.password) return null;
  } else {
    return null;
  }

  const pathSegments = url.pathname.split('/');
  if (pathSegments.length !== 3 || pathSegments[0] !== '') return null;
  const [workspaceSegment, repositorySegmentWithSuffix] = pathSegments.slice(1);
  if (!repositorySegmentWithSuffix?.endsWith('.git')) return null;

  const workspaceSlug = canonicalBitbucketPathSegment(workspaceSegment ?? '');
  const repositorySlug = canonicalBitbucketPathSegment(
    repositorySegmentWithSuffix.slice(0, -'.git'.length)
  );
  return workspaceSlug && repositorySlug ? { workspaceSlug, repositorySlug } : null;
}

export function parseCanonicalBitbucketCloneUrl(
  repositoryUrl: string
): CanonicalBitbucketRepository | null {
  return parseBitbucketCloudCloneUrl(repositoryUrl, false);
}

export function parseManagedBitbucketCloneUrl(
  repositoryUrl: string
): CanonicalBitbucketRepository | null {
  return parseBitbucketCloudCloneUrl(repositoryUrl, true);
}

export const envVarsSchema = z
  .record(
    z.string().max(Limits.MAX_ENV_VAR_KEY_LENGTH),
    z.string().max(Limits.MAX_ENV_VAR_VALUE_LENGTH)
  )
  .refine(obj => Object.keys(obj).length <= Limits.MAX_ENV_VARS, {
    message: `Maximum ${Limits.MAX_ENV_VARS} environment variables allowed`,
  })
  .refine(obj => findReservedEnvVarName(Object.keys(obj)) === undefined, {
    message: RESERVED_ENV_VARS_MESSAGE,
  });

/** Unique identifier for a sandbox (container). Covers hash-based prefixes, per-session IDs, and legacy `__`-delimited formats. */
export type SandboxId =
  | `org-${string}`
  | `usr-${string}`
  | `bot-${string}`
  | `ubt-${string}`
  | `ses-${string}`
  | `istd-${string}`
  | `crv-${string}`
  | `dind-${string}`
  | `sbx-${string}`
  | `${string}__${string}`
  | `${string}__${string}__${string}`;

export const agentSandboxProviderSchema = z.enum(AGENT_SANDBOX_PROVIDERS);

export type { AgentSandboxProvider };

/** Unique identifier for a session within a sandbox */
export type { SessionId } from './types/ids.js';

export type SessionContext = {
  sandboxId: SandboxId;
  sessionId: SessionId;
  sessionHome: string;
  workspacePath: string;
  branchName: string;
  /** Upstream branch requested by the user (if any) */
  upstreamBranch?: string;
  orgId?: string;
  userId: string;
  botId?: string;
  githubRepo?: string;
  githubToken?: string;
  /** GitHub PR number a bound code review publishes its summary to. */
  githubPullRequestNumber?: number;
  /** Resolved GitHub App type for a bound code review. */
  githubAppType?: 'standard' | 'lite';
  /** Generic git URL (e.g., GitLab, Bitbucket) */
  gitUrl?: string;
  /** Token for generic git authentication (e.g., GitLab token) */
  gitToken?: string;
  /** Whether the GitLab token was resolved server-side and its remote should be refreshed. */
  gitlabTokenManaged?: boolean;
  /** Whether the Bitbucket token was resolved server-side and its remote should be refreshed. */
  bitbucketTokenManaged?: boolean;
  bitbucketWorkspaceUuid?: string;
  bitbucketRepositoryUuid?: string;
  /** Canonical self-managed GitLab instance URL used to configure glab. */
  gitlabInstanceUrl?: string;
  /** GitLab CLI bearer-mode instruction returned with a server-resolved credential. */
  glabIsOAuth2?: boolean;
  /** Git platform type for correct token/env var handling */
  platform?: 'github' | 'gitlab' | 'bitbucket';
  envVars?: Record<string, string>;
};
/** Result of interrupting a session's running processes */
export type InterruptResult = {
  success: boolean;
  message: string;
  /** Whether matching processes were found by pkill/sandbox API */
  processesFound: boolean;
};

type GetTokenForRepoResult =
  | {
      success: true;
      token: string;
      installationId: string;
      accountLogin: string;
      appType: 'standard' | 'lite';
    }
  | {
      success: false;
      reason: GitHubRepositoryAuthorizationFailureReason;
    };

export type ManagedGitHubFallbackReason =
  | 'no_user_authorization'
  | 'revoked'
  | 'refresh_failed'
  | 'insufficient_user_access'
  | 'lite_installation'
  | 'credential_unreadable'
  | 'credential_configuration_error';

export type GitAuthorConfig = {
  name: string;
  email: string;
};

type ManagedGitHubAuthParams = {
  accessPurpose?: 'workflow' | 'agent';
  githubRepo: string;
  userId: string;
  orgId?: string;
  expectedIntegrationId?: string;
  allowUserAuthorization: boolean;
};

type GetCloudAgentAuthForRepoResult =
  | {
      success: true;
      githubToken: string;
      installationId: string;
      accountLogin: string;
      appType: 'standard' | 'lite';
      source: 'user' | 'installation';
      /** The owner organization of the resolved installation; absent on an older broker. */
      ownedByOrganizationId?: string | null;
      gitAuthor: GitAuthorConfig;
      commitCoAuthor?: GitAuthorConfig;
      fallbackReason?: ManagedGitHubFallbackReason;
    }
  | {
      success: false;
      reason: GitHubRepositoryAuthorizationFailureReason | 'repository_permissions_unavailable';
    };

type IssueGitHubSessionCapabilityResult =
  | {
      success: true;
      capability: string;
      permissionScope?: 'repository';
      installationId: string;
      accountLogin: string;
      appType: 'standard' | 'lite';
      source: 'user' | 'installation';
      gitAuthor: GitAuthorConfig;
      commitCoAuthor?: GitAuthorConfig;
      fallbackReason?: ManagedGitHubFallbackReason;
    }
  | {
      success: false;
      rejectionProvenance?: GitHubBrokerRejectionProvenance;
      reason:
        | GitHubRepositoryAuthorizationFailureReason
        | 'capability_configuration_error'
        | 'repository_permissions_unavailable'
        | 'github_installation_token_rejected';
    };

type RedeemGitHubSessionCapabilityResult =
  | {
      success: true;
      /** Null means the request is forwarded anonymously. */
      authorization: string | null;
      installationId?: string;
      source?: 'user' | 'installation';
      appType?: 'standard' | 'lite';
      /**
       * Where the managed request travels: direct, or the shared egress with the enrolled
       * organization. The result comes from the verified capability claims; it is not read from
       * the request.
       */
      egress?: GitHubEgressResolution;
    }
  | {
      success: false;
      reason:
        | 'invalid_capability'
        | 'expired_capability'
        | 'capability_configuration_error'
        | 'container_mismatch'
        | 'invalid_upstream_url'
        | 'upstream_host_not_allowed'
        | 'repository_mismatch'
        | 'invalid_upstream_request'
        | 'source_unavailable'
        | 'repository_permissions_unavailable'
        | 'identity_mismatch'
        | 'integration_mismatch'
        | 'installation_unavailable';
    };

export type GetGitLabTokenFailureReason =
  | 'database_not_configured'
  | 'no_integration_found'
  | 'invalid_org_id'
  | 'no_token'
  | 'token_refresh_failed'
  | 'token_expired_no_refresh'
  | 'repository_url_required'
  | 'invalid_repository_url'
  | 'no_matching_integration'
  | 'ambiguous_integration'
  | 'project_lookup_failed'
  | 'no_project_token'
  | 'invalid_instance_url';

type GetGitLabTokenResult =
  | { success: true; token: string; instanceUrl: string; glabIsOAuth2: boolean }
  | { success: false; reason: GetGitLabTokenFailureReason };

type GitLabSessionIdentity = {
  accountId: string | null;
  accountLogin: string | null;
};

type GitLabCapabilityCredentialSource =
  | { type: 'integration' }
  | { type: 'project'; projectId: number; tokenDigest: string };

type IssueGitLabSessionCapabilityResult =
  | {
      success: true;
      capability: string;
      instanceOrigin: string;
      instanceHost: string;
      projectPath: string;
      integrationId: string;
      authType: 'oauth' | 'pat';
      identity: GitLabSessionIdentity;
      source: GitLabCapabilityCredentialSource;
      glabIsOAuth2: boolean;
    }
  | {
      success: false;
      reason:
        | GetGitLabTokenFailureReason
        | 'invalid_gitlab_url'
        | 'unsupported_gitlab_instance'
        | 'integration_identity_missing'
        | 'capability_configuration_error';
    };

type RedeemGitLabSessionCapabilityResult =
  | { success: true; headers: { authorization: string; 'PRIVATE-TOKEN'?: never } }
  | { success: true; headers: { authorization?: never; 'PRIVATE-TOKEN': string } }
  | {
      success: false;
      reason:
        | 'invalid_capability'
        | 'expired_capability'
        | 'capability_configuration_error'
        | 'container_mismatch'
        | 'invalid_upstream_url'
        | 'upstream_origin_not_allowed'
        | 'repository_mismatch'
        | 'invalid_upstream_request'
        | 'source_unavailable'
        | 'identity_mismatch';
    };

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

type GetBitbucketTokenResult =
  | { success: true; token: string }
  | { success: false; reason: BitbucketTokenFailureReason };

type IssueBitbucketSessionCapabilityResult =
  | { success: true; capability: string; gitUrl: string }
  | { success: false; reason: BitbucketTokenFailureReason | 'capability_configuration_error' };

type RedeemBitbucketSessionCapabilityResult =
  | { success: true; headers: { authorization: string } }
  | {
      success: false;
      reason:
        | 'invalid_capability'
        | 'expired_capability'
        | 'capability_configuration_error'
        | 'container_mismatch'
        | 'invalid_upstream_url'
        | 'upstream_origin_not_allowed'
        | 'repository_mismatch'
        | 'source_unavailable';
    };

type HostedGitHubRepositoryScope = {
  userId: string;
  organizationId: string;
  integrationId: string;
  primaryRepo: string;
};

type HostedGitHubRepositoryIdentity = { id: number; fullName: string };

type HostedGitHubRepositoryFailure = {
  success: false;
  reason: HostedGitHubRepositoryFailureReason;
};

export type HostedGitHubRepositoryFailureReason =
  | 'access_denied'
  | 'repository_unavailable'
  | 'temporarily_unavailable';

export type GitTokenService = {
  listHostedWorkspaceGitHubRepositories?(
    params: HostedGitHubRepositoryScope & { page: number }
  ): Promise<
    | {
        success: true;
        repositories: (HostedGitHubRepositoryIdentity & { private: boolean })[];
        nextPage?: number;
      }
    | HostedGitHubRepositoryFailure
  >;
  resolveHostedWorkspaceGitHubRepositories?(
    params: HostedGitHubRepositoryScope & { additionalRepositoryIds: number[] }
  ): Promise<
    | {
        success: true;
        primary: HostedGitHubRepositoryIdentity;
        additional: HostedGitHubRepositoryIdentity[];
      }
    | HostedGitHubRepositoryFailure
  >;
  authorizeCloudAgentGitHubRepo?(
    params: Omit<ManagedGitHubAuthParams, 'allowUserAuthorization'>
  ): Promise<GitHubRepositoryAuthorizationResult>;
  getTokenForRepo(params: {
    githubRepo: string;
    userId: string;
    orgId?: string;
    expectedIntegrationId?: string;
  }): Promise<GetTokenForRepoResult>;
  getToken(installationId: string, appType?: 'standard' | 'lite'): Promise<string>;
  getCloudAgentAuthForRepo?(
    params: ManagedGitHubAuthParams
  ): Promise<GetCloudAgentAuthForRepoResult>;
  issueGitHubSessionCapability(
    params: ManagedGitHubAuthParams & {
      outboundContainerId: string;
      permissionScope?: 'repository';
      repositoryId?: number;
    }
  ): Promise<IssueGitHubSessionCapabilityResult>;
  redeemGitHubSessionCapability(params: {
    capability: string;
    outboundContainerId: string;
    requestMethod: string;
    requestUrl: string;
    requestContentType?: string;
    requestBody?: Uint8Array;
  }): Promise<RedeemGitHubSessionCapabilityResult>;
  getGitLabToken(params: {
    userId: string;
    orgId?: string;
    repositoryUrl?: string;
    createdOnPlatform?: string;
  }): Promise<GetGitLabTokenResult>;
  getBitbucketToken?(params: {
    userId: string;
    orgId: string;
    expectedIntegrationId?: string;
    workspaceUuid: string;
    repositoryUuid: string;
    repositoryUrl: string;
  }): Promise<GetBitbucketTokenResult>;
  issueGitLabSessionCapability(params: {
    gitUrl: string;
    userId: string;
    outboundContainerId: string;
    orgId?: string;
    createdOnPlatform?: string;
  }): Promise<IssueGitLabSessionCapabilityResult>;
  redeemGitLabSessionCapability(params: {
    capability: string;
    outboundContainerId: string;
    requestMethod: string;
    requestUrl: string;
  }): Promise<RedeemGitLabSessionCapabilityResult>;
  issueBitbucketSessionCapability?(params: {
    userId: string;
    orgId: string;
    outboundContainerId: string;
    expectedIntegrationId?: string;
    workspaceUuid: string;
    repositoryUuid: string;
    repositoryUrl: string;
  }): Promise<IssueBitbucketSessionCapabilityResult>;
  redeemBitbucketSessionCapability?(params: {
    capability: string;
    outboundContainerId: string;
    requestMethod: string;
    requestUrl: string;
  }): Promise<RedeemBitbucketSessionCapabilityResult>;
};

export type Env = {
  AI?: Ai;
  /**
   * Deployment environment for runtime-token admission checks; the web app
   * mints control tokens with the same value (`process.env.NODE_ENV`),
   * production with the top-level config and development with `env.dev`.
   */
  ENVIRONMENT?: string;
  /** Unset is legacy-only; UTS session reads need the matching environment's feed. */
  USER_BEARER_ACCEPT?: string;
  /** Opts the two personal environment-build reads into the user bearer policy; unset is off. */
  UTS_ENVIRONMENT_BUILD_READ_ACCEPT?: string;
  /** Enable only after the Web UTS write admission endpoint is deployed and verified. */
  UTS_KILO_API_WRITE_ACCEPT?: string;
  /** Opts only GET /trpc/getPreparationAttempts into the existing user bearer policy. */
  UTS_PREPARATION_READ_ACCEPT?: string;
  UTS_PENDING_INTERACTIONS_READ_ACCEPT?: string;
  /** Opts only GET /trpc/getMessageResult into the personal message-result read. */
  UTS_MESSAGE_RESULT_READ_ACCEPT?: string;
  /** Opts only GET /trpc/getSessionMessagesPage into the personal history read and hydration. */
  UTS_SESSION_HISTORY_HYDRATE_ACCEPT?: string;
  UTS_ORG_PENDING_INTERACTIONS_READ_ACCEPT?: string;
  UTS_PREVIEW_OPTIONS_READ_ACCEPT?: string;
  /** Opts only GET /trpc/getSandboxSelectionOptions into the organization-scoped offers read. */
  UTS_ALLOCATION_OFFERS_READ_ACCEPT?: string;
  UTS_ORG_MESSAGE_RESULT_READ_ACCEPT?: string;
  UTS_SOLE_WORKTREE_DELETE_ACCEPT?: string;
  UTS_BOT_WORK_GRANT_ACCEPT?: string;
  UTS_AUTOMATION_WORK_GRANT_ACCEPT?: string;
  WEBHOOK_RUNTIME_ADMISSION?: WebhookRuntimeAdmissionBinding;
  UTS_DISCORD_RUN_STREAM_ACCEPT?: string;
  /**
   * `on`: a session whose runtime lease recorded a Session Ingest parent
   * (session-ingest-runtime-token.ts) gets its `session-ingest` token from UTS, never from the
   * backing session token. Unset or anything else changes nothing.
   */
  CLOUD_AGENT_SESSION_INGEST_RUNTIME_TOKEN?: string;
  UTS_PERSONAL_RUNTIME_CONTROL_ACCEPT?: string;
  UTS_SESSION_DELETE_ACCEPT?: string;
  UTS_HOSTED_WORKSPACE_DELETE_ACCEPT?: string;
  UTS_WORKSPACE_SIDEBAR_ACCEPT?: string;
  /** Opts only `POST /trpc/createWorktreeChat` into the exact browser worktree-chat scope. */
  UTS_WORKTREE_CHAT_ACCEPT?: string;
  UTS_FEED?: UtsFeedBinding;
  /** `true` redeems UTS one-use stream and terminal tickets beside the legacy ones; unset is off. */
  UTS_ENTRY_TICKET_ACCEPT?: string;
  /** UTS `TicketRedeemer` entrypoint, `props.caller` = this Worker's name. */
  UTS_TICKET_REDEEMER?: UtsTicketRedeemerBinding;
  /**
   * Where every runtime secret read goes outside production: `secrets-store` (the bindings below)
   * or `sts` (the bundle over the `STS` binding). Absent means `secrets-store`. Production ignores
   * it and always reads STS; see secrets.ts. Never read the credential fields below directly.
   */
  SECRETS_SOURCE?: string;
  /**
   * STS `SecretsBroker` binding (services/sts/policy/cloud-agent-next.yaml): serves the runtime
   * secret bundle (secrets.ts) and mints the outbound service tokens (web-internal-auth.ts,
   * callbacks/callback-auth.ts). Absent until the deployment binds it.
   */
  STS?: BundleBinding & MintBinding;
  RUNTIME_HANDLE_ISSUER?: string;
  PREVIEW_SESSION_ISSUER?: string;
  /** `uts` serves sandbox-scoped destinations from a UTS sandbox grant (contract C5). */
  SANDBOX_GRANT_ISSUER?: string;
  /**
   * Sentry DSN, a client-side public key. Its consumers are synchronous (the Sentry SDK's
   * options callbacks and the egress envelope hostname check), so it stays on `secrets-store` and
   * is not routed through the STS reader; see secrets.ts.
   */
  CLOUD_AGENT_SENTRY_DSN?: string;
  CLOUD_AGENT_SENTRY_ENVIRONMENT?: string;
  CF_VERSION_METADATA?: { id: string };
  CONTAINER_BILLING_HEARTBEAT_SECONDS?: string;
  /** Durable Object namespace for sandbox-scoped wrapper call-home control */
  SANDBOX_CONTROL: DurableObjectNamespace<SandboxControl>;
  /** Durable Object namespace for organization-scoped BYOC runtime snapshot builds. */
  VERCEL_SNAPSHOT_BUILD?: DurableObjectNamespace<VercelSnapshotBuild>;
  /** Durable Object namespace for control-plane sessions */
  SANDBOX_SESSION: DurableObjectNamespace<SandboxSession>;
  /** One Cloud Agent authority and child registry per workspace (`ownerId:workspace_<uuid>`). */
  CLOUD_AGENT_WORKSPACE: DurableObjectNamespace<CloudAgentWorkspaceDO>;
  /** Durable Object namespace for DO-managed Cloudflare containers (control-plane only) */
  SANDBOX_CONTAINERS: DurableObjectNamespace<SandboxContainers>;
  /** One environment build coordinator per repository environment id. */
  ENVIRONMENT_BUILD: DurableObjectNamespace<EnvironmentBuild>;
  /** One preview tunnel per sandbox allocation, named `<sandboxId>:<allocationId>`. */
  PREVIEW_TUNNEL: DurableObjectNamespace<PreviewTunnel>;
  /** One egress authority per AWS stack, named by its installation ID. */
  AWS_STACK_PROXY: DurableObjectNamespace<AwsStackProxy>;
  /** Durable Object namespace for per-user Kilo SDK facade coordination */
  USER_KILO_FACADE: DurableObjectNamespace<UserKiloFacade>;
  /** Durable Object namespace for one-time stream/terminal ticket nonce consumption */
  STREAM_TICKET_NONCE_DO: DurableObjectNamespace<StreamTicketNonceDO>;
  /** e2e-only callback sink; bound only by the rendered e2e configs. */
  E2E_CALLBACK_SINK?: DurableObjectNamespace<E2eCallbackSink>;
  /** Service binding for the session ingest worker */
  SESSION_INGEST: SessionIngestBinding;
  SESSION_SYNC?: Fetcher;
  SECURITY_AUTO_ANALYSIS?: Fetcher;
  CONTAINER_USAGE_METER: ContainerUsageRpcMethods & ContainerBillingStatusRpcMethods;
  /** Outbound internal-auth secret; read through readCloudAgentNextStoreSecret (secrets.ts). */
  INTERNAL_API_SECRET_PROD: SecretsStoreSecret;
  /** R2 bucket for storing session logs */
  R2_BUCKET: R2Bucket;
  /** Private R2 bucket for workspace artifacts synchronized from `/artifacts`. */
  WORKSPACE_ARTIFACTS_BUCKET: R2Bucket;
  /** Bucket name used as the S3 bucket in presigned artifact download URLs. */
  WORKSPACE_ARTIFACTS_BUCKET_NAME?: string;
  /**
   * Outbound credential switches (`@kilocode/worker-utils/sts-sender`, ENVIRONMENT.md): unset,
   * empty or `legacy` sends the shared credential, `sts` only an STS token for the receiver.
   * `BYOC_LOOKUP_SENDER_AUTH` covers the web BYOC routes and `PR_REFRESH_SENDER_AUTH` the
   * hosted-workspace pull request refresh; production always sends STS for both
   * (web-internal-auth.ts), so their values apply only outside production. Each
   * `CALLBACK_SENDER_AUTH_*` switches one callback receiver (callbacks/callback-auth.ts).
   */
  BYOC_LOOKUP_SENDER_AUTH?: string;
  PR_REFRESH_SENDER_AUTH?: string;
  CALLBACK_SENDER_AUTH_WEB?: string;
  CALLBACK_SENDER_AUTH_CODE_REVIEW?: string;
  CALLBACK_SENDER_AUTH_WEBHOOK_AGENT_INGEST?: string;
  CALLBACK_SENDER_AUTH_SECURITY_AUTO_ANALYSIS?: string;
  /** Runtime startup requires this private artifact bucket; missing configuration fails preflight. */
  RUNTIME_RELEASE_BUCKET?: R2Bucket;
  RUNTIME_STARTUP_MODE?: string;
  NATIVE_RUNTIME_IMAGE?: string;
  /** Retired rollout setting, retained only to reject stale deployment configuration. */
  RUNTIME_INTERACTIVE_ORG_IDS?: string;
  /** SHA-256 of the private R2 descriptor; existing allocations can retain inline JSON. */
  RUNTIME_RELEASE_DESCRIPTOR?: string;
  /** Comma-separated org UUIDs, or `*` for all accounts' new cloud-agent-web sandboxes. */
  RUNTIME_KILO2_ORG_IDS?: string;
  /** Comma-separated org UUIDs, or `*`, that select Kilo v2 from every session origin. */
  RUNTIME_KILO2_ALL_SESSION_ORG_IDS?: string;
  /** The v2 release for `RUNTIME_KILO2_ORG_IDS`, in the same form as `RUNTIME_RELEASE_DESCRIPTOR`. */
  RUNTIME_RELEASE_DESCRIPTOR_KILO2?: string;
  /** Queue for callback messages (optional - supports incremental rollout) */
  CALLBACK_QUEUE?: Queue<CallbackQueueJob>;
  /** Dedicated best-effort Cloud Agent reporting queue. */
  CLOUD_AGENT_REPORT_QUEUE: Queue<CloudAgentQueueReport>;
  /** Service binding for centralized git token generation */
  GIT_TOKEN_SERVICE: GitTokenService;
  /** Service binding for dispatching push notifications */
  NOTIFICATIONS: NotificationsBinding;
  /** GitHub Lite App slug for git commit attribution (e.g., 'kiloconnect-lite') */
  GITHUB_LITE_APP_SLUG?: string;
  /** GitHub Lite App bot user ID for git commit email */
  GITHUB_LITE_APP_BOT_USER_ID?: string;
  /** Shared secret for JWT token validation; read through readCloudAgentNextSecret (secrets.ts). */
  NEXTAUTH_SECRET: SecretBinding;
  /** Comma-separated allowed Origins for the /stream and /terminal WebSocket connections */
  WS_ALLOWED_ORIGINS?: string;
  /** Backend base URL (used for balance checks before session spin-up) */
  KILOCODE_BACKEND_BASE_URL?: string;
  /** Optional organization context for model catalog validation. */
  KILOCODE_ORG_ID_OVERRIDE?: string;
  /** Base URL override for OpenRouter-compatible Kilo API */
  KILO_OPENROUTER_BASE?: string;
  /** Local-dev override for the scoped subagent-launch MCP endpoint; never set in deployed config */
  CLOUD_AGENT_MCP_URL_OVERRIDE?: string;
  /** Kilocode CLI timeout override (seconds) */
  CLI_TIMEOUT_SECONDS?: string;
  /** Experimental default shell-tool timeout (ms) forwarded to the Kilo server */
  KILO_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS?: string;
  /** Reaper interval override (ms) */
  REAPER_INTERVAL_MS?: string;
  /** Kilo server idle timeout override (ms) - defaults to 15 minutes */
  KILO_SERVER_IDLE_TIMEOUT_MS?: string;
  /**
   * Inbound `x-internal-api-key` secret (prepareSession/updateSession); read through
   * readCloudAgentNextSecret (secrets.ts). Distinct from the outbound store copy above.
   */
  INTERNAL_API_SECRET?: string;
  /** Native Code Review admission on its tRPC edges; unset retains header credentials only. */
  INTERNAL_API_CALLER_ACCEPT?: string;
  /**
   * Credentials the tRPC internal guard and both balance bypasses accept (internal-service-auth.ts):
   * `disabled`, `legacy-only` (unset), `legacy-and-sts` or `sts-only`.
   */
  INTERNAL_CREDENTIAL_ACCEPT?: string;
  /** Credential mode for the Hono `/internal/*` routes outside production. */
  INTERNAL_ROUTES_CREDENTIAL_ACCEPT?: string;
  /** The one STS environment (`env` claim and issuer) service tokens must carry. */
  STS_ENVIRONMENT?: string;
  /** This deployment's STS issuer; absent, `STS_ISSUERS` of the environment. */
  STS_ISSUER?: string;
  /** Worker base URL for building WebSocket ingest endpoint */
  WORKER_URL?: string;
  /** Sandbox control transport; local dev uses RPC for streaming backup restores */
  SANDBOX_TRANSPORT?: 'http' | 'websocket' | 'rpc';
  /**
   * RSA private key for decrypting encrypted secrets from agent environment profiles.
   * Required when using encryptedSecrets feature. PEM format (base64-encoded).
   * Read through readCloudAgentNextSecret (secrets.ts).
   */
  AGENT_ENV_VARS_PRIVATE_KEY?: string;
  /** GitHub App slug for git commit attribution (e.g., 'kiloconnect') */
  GITHUB_APP_SLUG?: string;
  /** GitHub App bot user ID for git commit email (e.g., '240665456') */
  GITHUB_APP_BOT_USER_ID?: string;
  /** Comma-separated organization UUIDs enrolled in the shared GitHub egress. Unset keeps every organization direct. */
  GITHUB_EGRESS_ORG_IDS?: string;
  /** The shared GitHub egress HTTPS origin; required once an organization is enrolled. */
  GITHUB_EGRESS_ORIGIN?: string;
  /** 'true' skips blocked-account admission and the meter's concurrent-container cap marker. Disposable e2e Workers only. */
  CLOUD_AGENT_CONTAINER_CONCURRENCY_DISABLED?: string;
  /** User or organization IDs enrolled in customer-paid Vercel compute. */
  BYOC_VERCEL_IDS?: string;
  /** User or organization IDs enrolled in the AWS BYOC MVP. */
  BYOC_AWS_IDS?: string;
  /** Bootstrap principal credentials. Its only permission is assuming the fixed Kilo role. */
  AWS_BYOC_CREDENTIALS?: string;
  AWS_BYOC_KILO_ROLE_ARN?: string;
  /** Pinned operator release and preauthorized customer accounts for AWS onboarding. */
  AWS_EC2_BYOC_RELEASE?: string;
  /** Approved Kilo EC2 host images in the AWS BYOC region. */
  AWS_EC2_HOST_AMI_IDS?: string;
  /** Comma-separated user or org IDs allowed to pick a sandbox destination. `*` includes personal. */
  SANDBOX_SELECTION_IDS?: string;
  /**
   * Wrapper-side tool/server memory cgroup partition configuration. See
   * MEMORY_CGROUPS_PLAN.md (W4).
   */
  TOOL_CGROUP_RESERVE_MB?: string;
  TOOL_CGROUP_SERVER_LIMIT_MB?: string;
  TOOL_CGROUP_SWEEP_INTERVAL_MS?: string;
  TOOL_CGROUP_OOM_GROUP?: string;
  TOOL_CGROUP_CPU_WEIGHT?: string;
  TOOL_CGROUP_SERVER_CPU_WEIGHT?: string;
  VERCEL_SANDBOX_RUNTIME?: string;
  VERCEL_SANDBOX_INITIAL_TIMEOUT_MS?: string;
  VERCEL_SANDBOX_EXTEND_DURATION_MS?: string;
  /** Comma-separated user or organization IDs allowed workspace snapshots; `*` includes everyone. */
  WORKSPACE_SNAPSHOT_IDS?: string;
  /**
   * Comma-separated user or paying organization IDs whose sandboxes require the runtime proxy
   * origin proof. `*` includes all owners on providers whose egress adds the proof.
   * Empty or unset enforces nothing.
   */
  RUNTIME_PROXY_ORIGIN_ENFORCE_IDS?: string;
  /** R2 endpoint for S3-compatible API access (presigned URL generation) */
  R2_ENDPOINT?: string;
  /** R2 read-only access key ID for downloading image attachments */
  R2_ATTACHMENTS_READONLY_ACCESS_KEY_ID?: string;
  /** R2 read-only secret access key; read through readCloudAgentNextSecret (secrets.ts). */
  R2_ATTACHMENTS_READONLY_SECRET_ACCESS_KEY?: string;
  /** R2 bucket name for image attachments */
  R2_ATTACHMENTS_BUCKET?: string;
  /**
   * Hyperdrive binding for reading Postgres (agent environment profiles).
   * The `connectionString` is proxied through Hyperdrive so the worker
   * authenticates against Hyperdrive, not directly against Postgres.
   */
  HYPERDRIVE: Hyperdrive;
  /**
   * Wildcard suffix for hostname-dispatched previews (for example `localhost`
   * locally or a dedicated zone in production). Unset disables the feature.
   */
  PREVIEW_HOST_SUFFIX?: string;
};

export type ValidatedSessionAccess = AccessibleCloudAgentSession & {
  kiloUserId: string;
  cloudAgentSessionId: string;
};

/** tRPC context passed to all procedures */
export type TRPCContext = {
  cloudAgentAuthority?: CloudAgentAuthority;
  botWorkGrant?: BotWorkGrant;
  utsSessionReaderUserId?: string;
  /** The organization a scoped UTS read named; absent for a personal read. */
  utsSessionReaderOrganizationId?: string;
  utsOrgPendingInteractionsOrganizationId?: string;
  /** The verified write grant for the UTS-only billing endpoint, never a runtime token. */
  utsWriteBearer?: string;
  /** The verified write grant that prepared a session whose runtime custody is being established. */
  utsPrepareBearer?: string;
  utsAdmittedModelId?: string;
  /** The scoped browser-session actor of a personal environment-build read. */
  utsEnvironmentBuildReadUserId?: string;
  /** Set only by the opted-in organization-scoped allocation-offers read. */
  utsAllocationOffersUserId?: string;
  /** The organization that scope names; `null` never reaches this procedure. */
  utsAllocationOffersOrganizationId?: string;
  utsSoleWorktreeDeleteUserId?: string;
  /** The in-process browser admission of one worktree chat create; it carries no credential. */
  worktreeChatAdmission?: WorktreeChatAdmission;
  personalRuntimeControl?: PersonalRuntimeControlAuthority;
  utsSessionDeleteUserId?: string;
  utsHostedWorkspaceDeleteUserId?: string;
  env: Env;
  /**
   * The invocation's context, so a secret read can hand a bundle revalidation to `waitUntil`
   * (see secrets.ts). Absent only where a test calls the router outside a Worker invocation.
   */
  executionCtx?: SecretsExecutionContext;
  /** Set only for a tRPC action admitted by the native Code Review binding gate. */
  codeReviewBindingAction?: 'prepareSession' | 'updateSession';
  userId: string;
  request: Request;
  authToken: string;
  /** The organization a verified legacy Kilo bearer is bound to; absent for a personal one. */
  legacyTokenOrganizationId?: string;
  botId?: string;
  /** Set only for a hosted CLI token; handlers enforce it against inputs and resources. */
  hostedTenant?: HostedTenant;
  validatedSessionAccess?: ValidatedSessionAccess;
  /**
   * The verified STS workload whose service token admitted this internal procedure; set only by
   * `internalApiProtectedProcedure`, never from `Authorization` and never a user identity.
   */
  internalServiceWorkload?: string;
};

export type SystemSandboxUsageEvent = {
  streamEventType: 'sandbox-usage';
  availableMB: number;
  totalMB: number;
  isLow: boolean;
  timestamp: string;
  sessionId?: string;
};
