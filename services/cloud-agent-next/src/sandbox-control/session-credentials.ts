import { githubUserAuthorizationAllowed } from '../session/environment-launch.js';
import { REPOSITORY_ACCESS_PROTOCOL_VERSION } from '@kilocode/worker-utils/workspace-repository-access';
import { githubTaskGrantSchema, isGitHubTaskRef } from '@kilocode/worker-utils/github-task-grant';
import { ScmCapabilityIssueError } from '../scm-broker/failure.js';
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import { assertAwsScmRepositories } from '../scm-broker/aws-policy.js';
import { containedKiloSessionIdSchema } from '@kilocode/session-ingest-contracts';
import { withTimeout } from '@kilocode/worker-utils';
import jwt from 'jsonwebtoken';
import {
  networkSecretGrantsSchema,
  networkSecretEnvironment,
  type NetworkSecretGrant,
} from '../network-secrets/grants.js';
import { z } from 'zod';
import type { VercelSandboxNetworkPolicy } from '../agent-sandbox/vercel/vercel-sandbox-rest-client.js';
import { deriveKiloSandboxTargets, type KiloTargetEnv } from '../kilo/kilo-targets.js';
import { readCloudAgentNextSecret } from '../secrets.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  getSandboxProvider,
  requiresContainmentSandbox,
  type SessionMetadata,
} from '../persistence/session-metadata.js';
import {
  hostedGitHubRepositoriesSchema,
  type HostedGitHubRepositories,
} from '../persistence/hosted-github-repositories.js';
import {
  PROVIDER_DESCRIPTORS,
  providerUsesOutboundCredentialProxy,
} from '../shared/sandbox-provider.js';
import { addVercelScmForwarding } from '../scm-broker/vercel-policy.js';
import { isValidSandboxId } from '../sandbox-id.js';
import { buildSessionAttachPayload } from '../sandbox-session/attach-payload.js';
import {
  issueCloudAgentBitbucketSessionCapability,
  issueCloudAgentGitHubSessionCapability,
  issueCloudAgentGitLabSessionCapability,
  authorizeCloudAgentGitHubRepo,
  installationBotIdentityFromEnv,
} from '../services/git-token-service-client.js';
import { readProfileBundle } from '../session-profile.js';
import {
  isLocalFacadeUrl,
  runtimeCredentialProxyFacadeBaseUrl,
} from '../runtime-credential-proxy.js';
import { CONTROL_RUNTIME_RESERVED_ENV_VARS } from '../shared/runtime-environment.js';
import { BITBUCKET_REVIEW_TARGET_ENV } from '../shared/bitbucket-review-target.js';
import { SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE } from '../shared/credential-upgrade.js';
import type { GitHubReviewTarget } from '../shared/github-review-target.js';
import {
  hostedGitHubRepositoryIdentitySchema,
  type ControlPlaneCredentialRepository,
  type ControlPlaneCredentialSource,
  type ControlPlaneReviewPublicationTarget,
} from '../shared/control-plane-protocol.js';
import type { SessionAttachPayload } from '../shared/sandbox-control-protocol.js';
import { gitAuthorSchema } from '../shared/sandbox-control-protocol.js';
import {
  agentSandboxProviderSchema,
  parseCanonicalBitbucketCloneUrl,
  sessionIdSchema,
  type AgentSandboxProvider,
  type Env,
} from '../types.js';
import {
  brokerGrantFailure,
  createGrantDiagnostic,
  type GrantDiagnostic,
} from './grant-diagnostic.js';
import { createControlPlaneCredential, parseControlPlaneCredential } from './managed-credential.js';
import {
  additionalCredentialReplacements,
  additionalEnvironmentMembers,
  additionalGitCredentials,
  EnvironmentMemberCredentialError,
  memberCredentialRepository,
  resolveAdditionalMembers,
  selectScmEntry,
  withEntryScm,
  type CredentialEnvironment,
} from './session-credential-members.js';
import {
  buildVercelCredentialNetworkPolicy,
  buildVercelTransformNetworkPolicy,
  openVercelEgress,
} from './vercel-network-policy.js';
import {
  CAPABILITY_FAMILY_PATTERN_SOURCE,
  CURRENT_CAPABILITY_PREFIX,
  GITHUB_TASK_CAPABILITY_PREFIX,
  GITHUB_WORKSPACE_CAPABILITY_PREFIX,
  hasCurrentCapabilityPrefix,
  LEGACY_CAPABILITY_PREFIX,
} from '@kilocode/worker-utils/scm-capability-contract';

/** Existing scopes retain the authorization policy recorded when they were created. */
export function hasTaskGitHubAuthorization(grant: {
  githubTaskRef?: string;
  scm?: ScmGrant;
  additionalRepositories?: readonly { scm: ScmGrant }[];
}): boolean {
  const entries = [grant.scm, ...(grant.additionalRepositories ?? []).map(entry => entry.scm)];
  return (
    grant.githubTaskRef !== undefined ||
    entries.some(
      scm =>
        scm?.githubTaskGrant !== undefined ||
        scm?.capability?.credential.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX) === true
    )
  );
}

const WORKTREE_LEASE_MS = 4 * 60 * 60 * 1000;
const CAPABILITY_CACHE_MS = 3 * 60 * 60 * 1000;
const HOSTED_REPOSITORY_AUTHORIZATION_TTL_MS = 30_000;
const HOSTED_REPOSITORY_AUTHORIZATION_FAST_FAILURE_MS = 2_000;
// Leave room for up to five 4 s GitHub calls, including a possible login repair.
const HOSTED_REPOSITORY_AUTHORIZATION_TIMEOUT_MS = { manifest: 23_000, repository: 15_000 };
const timestampSchema = z.number().int().nonnegative();
const tokenSchema = z
  .string()
  .min(1)
  .max(64 * 1024)
  .regex(/^\S+$/)
  .refine(value => !hasControlCharacters(value));
const RAW_CREDENTIAL_FAMILY = new RegExp(`^(?:kcp\\d+\\.|${CAPABILITY_FAMILY_PATTERN_SOURCE})`);
const realTokenSchema = tokenSchema.refine(token => !RAW_CREDENTIAL_FAMILY.test(token));
const scopeIdSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const organizationIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const memberSchema = z
  .object({
    sessionId: sessionIdSchema.refine(id => id.startsWith('workspace_')),
    kiloSessionId: containedKiloSessionIdSchema,
  })
  .strict();
const targetsSchema = z
  .object({
    backendBaseUrl: z.string().url(),
    providerBaseUrl: z.string().url(),
    sessionIngestBaseUrl: z.string().url(),
  })
  .strict();
const runtimeProxySchema = z
  .object({
    targets: targetsSchema,
    members: z
      .array(
        memberSchema.extend({
          handle: tokenSchema.max(4096),
        })
      )
      .default([]),
  })
  .strict();
function cachedCapabilitySchema(hasExpectedPrefix: (credential: string) => boolean) {
  return z
    .object({
      credential: tokenSchema.refine(hasExpectedPrefix),
      outboundContainerId: z.string().min(1),
      issuedAt: timestampSchema,
      expiresAt: timestampSchema,
    })
    .strict()
    .refine(value => value.expiresAt > value.issuedAt)
    .refine(value => value.expiresAt - value.issuedAt <= CAPABILITY_CACHE_MS);
}
const capabilitySchema = cachedCapabilitySchema(hasCurrentCapabilityPrefix);
const legacyKiloCapabilitySchema = cachedCapabilitySchema(credential =>
  credential.startsWith(LEGACY_CAPABILITY_PREFIX.kilo)
);
export const repositorySchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('github'),
      repo: z.string().min(1),
      authentication: z.enum(['managed', 'explicit']),
      expectedIntegrationId: z.string().uuid().optional(),
      hostedRepositoryId: hostedGitHubRepositoryIdentitySchema.shape.id.optional(),
      /** Immutable repository ID from the Security Agent; every credential is minted for it. */
      githubRepositoryId: z.number().int().positive().safe().optional(),
      accessPurpose: z.enum(['workflow', 'agent']).optional(),
      allowUserAuthorization: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal('gitlab'),
      url: z.string().url(),
      createdOnPlatform: z.string().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('bitbucket'),
      url: z.string().url(),
      workspaceUuid: z.string().uuid(),
      repositoryUuid: z.string().uuid(),
      expectedIntegrationId: z.string().uuid().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('git'),
      url: z.string().url(),
      platform: z.enum(['github', 'gitlab']).optional(),
    })
    .strict(),
]);
export const scmSchema = z
  .object({
    purpose: z.enum(['github', 'gitlab', 'bitbucket']),
    alias: tokenSchema.optional(),
    gitUrl: z.string().url(),
    author: gitAuthorSchema.optional(),
    githubAppType: z.enum(['standard', 'lite']).optional(),
    hostedRepositoryVerifiedAt: timestampSchema.optional(),
    githubAuthSource: z.enum(['user', 'installation']).optional(),
    githubTaskGrant: githubTaskGrantSchema.optional(),
    capability: capabilitySchema.optional(),
    nativeToken: realTokenSchema.optional(),
    gitlab: z
      .object({
        instanceOrigin: z.string().url(),
        instanceHost: z.string().min(1),
        projectPath: z.string().min(1).optional(),
        integrationId: z.string().min(1).optional(),
        authType: z.enum(['oauth', 'pat']).optional(),
        identity: z
          .object({ accountId: z.string().nullable(), accountLogin: z.string().nullable() })
          .strict()
          .optional(),
        glabIsOAuth2: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

/**
 * One additional member of a V2 environment: its repository and the capability
 * that serves it. The launch repository stays in the grant's scalar `repository`
 * and `scm`.
 */
const additionalScmRepositorySchema = z
  .object({
    repository: repositorySchema.refine(repository => repository.type !== 'git'),
    scm: scmSchema,
  })
  .strict();
export type AdditionalScmRepository = z.infer<typeof additionalScmRepositorySchema>;

const sessionCredentialGrantShape = z
  .object({
    version: z.literal(1),
    containmentEnabled: z.boolean().optional(),
    scopeId: scopeIdSchema,
    githubTaskRef: z.string().refine(isGitHubTaskRef).optional(),
    sandboxId: z
      .string()
      .refine(isValidSandboxId)
      .refine(id => !id.startsWith('dind-')),
    directory: z
      .string()
      .min(1)
      .max(1024)
      .refine(
        directory =>
          directory.startsWith('/') &&
          !directory.includes('\\') &&
          !hasControlCharacters(directory) &&
          directory
            .split('/')
            .slice(1)
            .every(part => part !== '' && part !== '.' && part !== '..')
      ),
    userId: z.string().min(1),
    orgId: organizationIdSchema.optional(),
    provider: agentSandboxProviderSchema,
    outboundContainerId: z.string().min(1).optional(),
    members: z.array(memberSchema).min(1),
    repository: repositorySchema.optional(),
    additionalRepositories: z.array(additionalScmRepositorySchema).min(1).optional(),
    kilo: z
      .object({
        alias: tokenSchema.optional(),
        token: realTokenSchema.optional(),
        runtimeCredentialKind: z.literal('uts-inference').optional(),
        tokenSelectedAt: timestampSchema.optional(),
        targets: targetsSchema,
        runtimeProxy: runtimeProxySchema.optional(),
        capabilities: z.record(z.string(), legacyKiloCapabilitySchema),
      })
      .strict(),
    scm: scmSchema.optional(),
    networkSecrets: networkSecretGrantsSchema.optional(),
    preparedAt: timestampSchema,
    expiresAt: timestampSchema,
  })
  .strict();

function refinePersistedSessionCredentialGrant(
  grant: z.infer<typeof sessionCredentialGrantShape>,
  context: z.RefinementCtx,
  options?: { allowStaleCapabilityBinding?: boolean }
): void {
  const reject = () => context.addIssue({ code: 'custom', message: 'Invalid credential grant' });
  if (
    (grant.kilo.token === undefined) !== (grant.kilo.runtimeCredentialKind === 'uts-inference') ||
    (grant.kilo.runtimeCredentialKind === 'uts-inference' &&
      (grant.members.length !== 1 || Object.keys(grant.kilo.capabilities).length !== 0)) ||
    grant.expiresAt <= grant.preparedAt ||
    grant.expiresAt - grant.preparedAt > WORKTREE_LEASE_MS ||
    (grant.kilo.tokenSelectedAt !== undefined && grant.kilo.tokenSelectedAt > grant.preparedAt) ||
    new Set(grant.members.map(member => member.sessionId)).size !== grant.members.length ||
    new Set(grant.members.map(member => member.kiloSessionId)).size !== grant.members.length ||
    (grant.containmentEnabled !== false &&
      providerUsesOutboundCredentialProxy(grant.provider) &&
      !grant.outboundContainerId)
  ) {
    reject();
  }
  if (grant.containmentEnabled === false) {
    // A direct grant may only carry the session-bound runtime proxy. Without
    // containment there is no outbound broker boundary for a Kilo capability,
    // and a native user token must never be projected into a sandbox.
    const legacyDirect =
      grant.kilo.alias === undefined &&
      grant.kilo.runtimeProxy === undefined &&
      Object.keys(grant.kilo.capabilities).length === 0;
    if (
      !legacyDirect &&
      (grant.kilo.alias === undefined ||
        grant.kilo.runtimeProxy === undefined ||
        Object.keys(grant.kilo.capabilities).length > 0)
    )
      reject();
  }
  if (grant.containmentEnabled !== false || grant.kilo.runtimeProxy !== undefined) {
    const kiloAlias = grant.kilo.alias && parseControlPlaneCredential(grant.kilo.alias);
    if (!kiloAlias || kiloAlias.sandboxId !== grant.sandboxId || kiloAlias.purpose !== 'kilo') {
      reject();
    }
  }
  const targets = deriveKiloSandboxTargets(
    {
      KILOCODE_BACKEND_BASE_URL: grant.kilo.targets.backendBaseUrl,
      KILO_OPENROUTER_BASE: grant.kilo.targets.providerBaseUrl,
      KILO_SESSION_INGEST_URL: grant.kilo.targets.sessionIngestBaseUrl,
    },
    grant.kilo.token ?? ''
  );
  if (!targets.success || JSON.stringify(targets.targets) !== JSON.stringify(grant.kilo.targets)) {
    reject();
  }
  for (const sessionId of Object.keys(grant.kilo.capabilities)) {
    if (
      !grant.members.some(member => member.sessionId === sessionId) ||
      !providerUsesOutboundCredentialProxy(grant.provider)
    ) {
      reject();
    }
  }
  if (grant.kilo.runtimeProxy) {
    const members = grant.kilo.runtimeProxy.members;
    if (
      !deriveRuntimeProxyTargets(grant.kilo.runtimeProxy.targets) ||
      Object.keys(grant.kilo.capabilities).length > 0 ||
      new Set(members.map(member => member.sessionId)).size !== members.length ||
      new Set(members.map(member => member.kiloSessionId)).size !== members.length ||
      members.some(
        member =>
          !grant.members.some(
            expected =>
              expected.sessionId === member.sessionId &&
              expected.kiloSessionId === member.kiloSessionId
          )
      )
    ) {
      reject();
    }
  }
  const contained = grant.containmentEnabled !== false;
  if (
    grant.networkSecrets?.length &&
    (!contained ||
      networkSecretProviderError(grant.provider, grant.networkSecrets) !== null ||
      grant.networkSecrets.some(
        secret => parseControlPlaneCredential(secret.alias)?.sandboxId !== grant.sandboxId
      ) ||
      new Set(grant.networkSecrets.map(secret => secret.key)).size !==
        grant.networkSecrets.length ||
      new Set(grant.networkSecrets.map(secret => secret.alias)).size !==
        grant.networkSecrets.length)
  )
    reject();
  if (grant.repository && grant.repository.type !== 'git') {
    if (grant.scm?.purpose !== grant.repository.type) reject();
  } else if (grant.scm) {
    reject();
  }
  if (!grant.scm) {
    if (grant.additionalRepositories) reject();
    return;
  }
  if (!grant.repository || grant.repository.type === 'git') {
    reject();
    return;
  }
  const scmContext = {
    contained,
    sandboxId: grant.sandboxId,
    outboundContainerId: grant.outboundContainerId,
    orgId: grant.orgId,
    scopeId: grant.scopeId,
  };
  assertScmGrantValid(
    grant.scm,
    grant.repository,
    { ...scmContext, githubTaskRef: grant.githubTaskRef },
    reject,
    options
  );
  const hostedPrimary =
    grant.repository.type === 'github' && grant.repository.hostedRepositoryId !== undefined
      ? grant.repository
      : undefined;
  if (hostedPrimary && !grant.additionalRepositories) reject();
  if (grant.additionalRepositories) {
    // Only a contained grant can hold several repositories: the proxy selects
    // each one's capability from the request URL.
    if (!contained) reject();
    const aliasByPurpose = new Map([[grant.scm.purpose, grant.scm.alias]]);
    for (const { repository, scm } of grant.additionalRepositories) {
      if (scm.purpose !== repository.type) reject();
      if (
        hostedPrimary
          ? repository.type !== 'github' ||
            repository.hostedRepositoryId === undefined ||
            repository.expectedIntegrationId !== hostedPrimary.expectedIntegrationId
          : repository.type === 'github' && repository.hostedRepositoryId !== undefined
      )
        reject();
      assertScmGrantValid(scm, repository, scmContext, reject, {
        allowStaleCapabilityBinding: true,
      });
      // One alias for each purpose, and a different alias for each other purpose.
      if (aliasByPurpose.has(scm.purpose) && aliasByPurpose.get(scm.purpose) !== scm.alias) {
        reject();
      }
      aliasByPurpose.set(scm.purpose, scm.alias);
    }
    const aliases = [...aliasByPurpose.values()];
    if (new Set(aliases).size !== aliases.length) reject();
  }
}

/**
 * The containment-mode rules for one repository credential, shared by the
 * launch `scm` and each additional repository. `reject` records the refinement
 * failure.
 */
function assertScmGrantValid(
  scm: ScmGrant,
  repository: CredentialRepository,
  context: {
    contained: boolean;
    sandboxId: string;
    outboundContainerId: string | undefined;
    orgId: string | undefined;
    scopeId: string;
    /** The launch repository's task ref. An additional repository carries its own. */
    githubTaskRef?: string | undefined;
  },
  reject: () => void,
  options?: { allowStaleCapabilityBinding?: boolean }
): void {
  if ((scm.author || scm.githubAppType) && scm.purpose !== 'github') reject();
  if (
    scm.hostedRepositoryVerifiedAt !== undefined &&
    (repository.type !== 'github' || repository.hostedRepositoryId === undefined)
  ) {
    reject();
  }
  if (
    repository.type === 'github' &&
    repository.hostedRepositoryId !== undefined &&
    (!context.contained ||
      !context.orgId ||
      !repository.expectedIntegrationId ||
      repository.accessPurpose !== 'workflow' ||
      repository.allowUserAuthorization)
  )
    reject();
  const taskGrant = scm.githubTaskGrant;
  if (
    taskGrant &&
    (scm.purpose !== 'github' ||
      repository.type !== 'github' ||
      taskGrant.scopeId !== context.scopeId ||
      (context.githubTaskRef !== undefined && taskGrant.taskRef !== context.githubTaskRef) ||
      `${taskGrant.repository.owner}/${taskGrant.repository.name}` !==
        repository.repo.toLowerCase())
  ) {
    reject();
  }
  const capabilityPrefix =
    scm.purpose === 'github' &&
    scm.capability?.credential.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX)
      ? GITHUB_WORKSPACE_CAPABILITY_PREFIX
      : taskGrant
        ? GITHUB_TASK_CAPABILITY_PREFIX
        : CURRENT_CAPABILITY_PREFIX[scm.purpose];
  if (!context.contained) {
    if (
      scm.alias !== undefined ||
      scm.capability !== undefined ||
      !scm.nativeToken ||
      (scm.purpose === 'gitlab') !== (scm.gitlab !== undefined)
    ) {
      reject();
    }
    return;
  }
  const alias = scm.alias && parseControlPlaneCredential(scm.alias);
  if (
    !alias ||
    alias.sandboxId !== context.sandboxId ||
    alias.purpose !== scm.purpose ||
    scm.nativeToken ||
    !scm.capability?.credential.startsWith(capabilityPrefix) ||
    !context.outboundContainerId ||
    (!options?.allowStaleCapabilityBinding &&
      scm.capability?.outboundContainerId !== context.outboundContainerId) ||
    (repository.type === 'github' && repository.authentication !== 'managed') ||
    (scm.purpose === 'bitbucket' && !context.orgId) ||
    (scm.purpose === 'gitlab') !== (scm.gitlab !== undefined) ||
    (scm.gitlab !== undefined &&
      (!scm.gitlab.projectPath ||
        !scm.gitlab.integrationId ||
        !scm.gitlab.authType ||
        !scm.gitlab.identity ||
        (!scm.gitlab.identity.accountId && !scm.gitlab.identity.accountLogin)))
  ) {
    reject();
  }
}

/** Old grants remain readable for session inspection and cleanup. */
export const persistedSessionCredentialGrantSchema = sessionCredentialGrantShape.superRefine(
  refinePersistedSessionCredentialGrant
);

export const sessionCredentialGrantSchema = persistedSessionCredentialGrantSchema.superRefine(
  (grant, context) => {
    if (!hasRuntimeCredentialProxy(grant)) {
      context.addIssue({ code: 'custom', message: 'Runtime credential proxy required' });
    }
    // A readable grant may carry a stale member binding until redeem refreshes it.
    if (
      grant.additionalRepositories?.some(
        entry => entry.scm.capability?.outboundContainerId !== grant.outboundContainerId
      )
    ) {
      context.addIssue({ code: 'custom', message: 'Invalid credential grant' });
    }
  }
);

/** A stored grant may name a previous container so redeem can re-issue that capability. */
const refreshableSessionCredentialGrantSchema = sessionCredentialGrantShape.superRefine(
  (grant, context) => {
    refinePersistedSessionCredentialGrant(grant, context, { allowStaleCapabilityBinding: true });
    if (!hasRuntimeCredentialProxy(grant)) {
      context.addIssue({ code: 'custom', message: 'Runtime credential proxy required' });
    }
  }
);

export type SessionCredentialGrant = z.infer<typeof sessionCredentialGrantSchema>;
export type CredentialRepository = z.infer<typeof repositorySchema>;
export type ScmGrant = z.infer<typeof scmSchema>;
type CachedCapability = z.infer<typeof capabilitySchema>;
type ContainedSessionCredentialGrant = SessionCredentialGrant & {
  kilo: SessionCredentialGrant['kilo'] & { alias: string };
  scm?: ScmGrant & { alias: string };
};

export function isContainedSessionCredentialGrant(
  grant: SessionCredentialGrant
): grant is ContainedSessionCredentialGrant {
  return grant.containmentEnabled !== false;
}

/** Only modern grants can authorize execution; old grants are cleanup-only. */
export function hasRuntimeCredentialProxy(grant: SessionCredentialGrant): boolean {
  return (
    grant.containmentEnabled !== false &&
    grant.kilo.runtimeProxy !== undefined &&
    (grant.kilo.runtimeCredentialKind === 'uts-inference' ||
      kiloTokenHasRuntimeAuthorization(grant.kilo.token))
  );
}

type CredentialEnv = Pick<Env, 'SANDBOX_CONTAINERS'> &
  Partial<
    Pick<
      Env,
      | 'GIT_TOKEN_SERVICE'
      | 'NEXTAUTH_SECRET'
      | 'WORKER_URL'
      | 'GITHUB_APP_SLUG'
      | 'GITHUB_LITE_APP_SLUG'
      | 'GITHUB_APP_BOT_USER_ID'
      | 'GITHUB_LITE_APP_BOT_USER_ID'
      | 'AGENT_ENV_VARS_PRIVATE_KEY'
    >
  > &
  KiloTargetEnv;

type PreparedSessionAttachPayload = SessionAttachPayload & {
  kilo: NonNullable<SessionAttachPayload['kilo']>;
  githubReviewTarget?: GitHubReviewTarget;
  reviewPublicationTarget?: ControlPlaneReviewPublicationTarget;
};

function invalidCredentials(): never {
  throw new Error('Invalid contained worktree credentials');
}

/**
 * The session has no modern runtime authorization. Execution requires a new
 * session; persisted metadata and grants remain available for cleanup.
 */
export { SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE };

export class SessionCredentialUpgradeRequiredError extends Error {
  constructor() {
    super(SESSION_CREDENTIAL_UPGRADE_REQUIRED_MESSAGE);
    this.name = 'SessionCredentialUpgradeRequiredError';
  }
}

function validateGrant(value: unknown, diagnostic?: GrantDiagnostic): SessionCredentialGrant {
  const parsed = sessionCredentialGrantSchema.safeParse(value);
  if (!parsed.success) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'invalid_grant' });
    invalidCredentials();
  }
  return parsed.data;
}

/**
 * Persisted grants may predate the direct containment-off removal. Accept the
 * readable legacy shape here; callers still deny it before projecting anything
 * into a sandbox.
 */
function validatePersistedGrant(
  value: unknown,
  diagnostic?: GrantDiagnostic
): SessionCredentialGrant {
  const parsed = persistedSessionCredentialGrantSchema.safeParse(value);
  if (!parsed.success) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'invalid_grant' });
    invalidCredentials();
  }
  return parsed.data;
}

function hasControlCharacters(value: string): boolean {
  return [...value].some(character => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
}

function safeUrl(value: string): URL | null {
  if (value.includes('\\') || /\s/.test(value) || hasControlCharacters(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.hash || /^\w+:\/\/[^/]*@/.test(value)) return null;
    return url;
  } catch {
    return null;
  }
}

function isFacadeTarget(url: URL): boolean {
  if (isLocalFacadeUrl(url)) return url.protocol === 'http:' || url.protocol === 'https:';
  return url.protocol === 'https:' && url.port === '';
}

function deriveRuntimeProxyTargets(targets: z.infer<typeof targetsSchema>): { facade: URL } | null {
  const parsed = [
    targets.backendBaseUrl,
    targets.providerBaseUrl,
    targets.sessionIngestBaseUrl,
  ].map(safeUrl);
  const [backend, provider, ingest] = parsed;
  if (
    !backend ||
    !provider ||
    !ingest ||
    !isFacadeTarget(backend) ||
    !isFacadeTarget(provider) ||
    !isFacadeTarget(ingest) ||
    backend.toString().replace(/\/+$/, '') !== provider.toString().replace(/\/+$/, '') ||
    backend.toString().replace(/\/+$/, '') !== ingest.toString().replace(/\/+$/, '') ||
    backend.search ||
    provider.search ||
    ingest.search ||
    runtimeCredentialProxyFacadeBaseUrl(backend.toString()) !==
      backend.toString().replace(/\/+$/, '')
  ) {
    return null;
  }
  return { facade: backend };
}

function runtimeProxyTargets(env: CredentialEnv): z.infer<typeof targetsSchema> | null {
  if (!env.WORKER_URL) return null;
  const base = runtimeCredentialProxyFacadeBaseUrl(env.WORKER_URL);
  if (!base) return null;
  const targets = {
    backendBaseUrl: base,
    providerBaseUrl: base,
    sessionIngestBaseUrl: base,
  };
  return deriveRuntimeProxyTargets(targets) ? targets : null;
}

function canonicalRepositoryUrl(
  value: string,
  managed = false,
  diagnostic?: GrantDiagnostic
): string {
  const url = safeUrl(value);
  if (!url || url.protocol !== 'https:' || url.search) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'repository_url' });
    invalidCredentials();
  }
  if (managed) {
    const rawPath = /^https:\/\/[^/]+(\/.*)?$/i.exec(value)?.[1] ?? '/';
    if (/%|\/\.{1,2}(?:\/|$)|\/\//.test(rawPath)) {
      diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'repository_url' });
      invalidCredentials();
    }
    const path = url.pathname.replace(/\.git$/, '').slice(1);
    if (
      path.split('/').length < 2 ||
      path.split('/').some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')
    ) {
      diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'repository_url' });
      invalidCredentials();
    }
    url.pathname = `/${path}.git`;
  }
  return url.toString();
}

function isKnownScmCredential(token: string | undefined, scm: ScmGrant | undefined): boolean {
  return (
    token !== undefined &&
    scm !== undefined &&
    (token === scm.alias || token === scm.capability?.credential || token === scm.nativeToken)
  );
}

function repositoryFromSource(
  repository: ControlPlaneCredentialRepository | undefined,
  existing: SessionCredentialGrant | undefined,
  context: { orgId?: string; createdOnPlatform?: string },
  diagnostic?: GrantDiagnostic
): CredentialRepository | undefined {
  if (!repository) return undefined;
  if (repository.type === 'github') {
    if (
      repository.repo.split('/').length !== 2 ||
      repository.repo
        .split('/')
        .some(part => !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..')
    ) {
      diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'github_repo_shape' });
      invalidCredentials();
    }
    const explicit =
      Boolean(repository.token) && !isKnownScmCredential(repository.token, existing?.scm);
    if (explicit) {
      diagnostic?.record({
        grantPhase: 'validation',
        grantFailureReason: 'explicit_repository_token',
      });
      invalidCredentials();
    }
    return {
      type: 'github',
      repo: repository.repo,
      authentication:
        existing?.repository?.type === 'github' &&
        isKnownScmCredential(repository.token, existing.scm)
          ? existing.repository.authentication
          : explicit
            ? 'explicit'
            : 'managed',
      ...(repository.githubIntegrationId
        ? { expectedIntegrationId: repository.githubIntegrationId }
        : {}),
      ...(repository.githubRepositoryId === undefined
        ? {}
        : { githubRepositoryId: repository.githubRepositoryId }),
      ...(repository.hostedRepositoryId === undefined
        ? {}
        : { hostedRepositoryId: repository.hostedRepositoryId }),
      ...(repository.githubAccessPurpose ? { accessPurpose: repository.githubAccessPurpose } : {}),
      allowUserAuthorization: githubUserAuthorizationAllowed({
        allowUserAuthorization: repository.allowUserAuthorization,
        createdOnPlatform: context.createdOnPlatform,
      }),
    };
  }
  const url = canonicalRepositoryUrl(repository.url, repository.type !== 'git', diagnostic);
  if (repository.type === 'git') {
    if (repository.token) {
      diagnostic?.record({
        grantPhase: 'validation',
        grantFailureReason: 'explicit_repository_token',
      });
      invalidCredentials();
    }
    return { type: 'git', url, ...(repository.platform ? { platform: repository.platform } : {}) };
  }
  if (repository.type === 'gitlab') {
    if (
      repository.token &&
      repository.gitlabTokenManaged !== true &&
      !isKnownScmCredential(repository.token, existing?.scm)
    ) {
      diagnostic?.record({
        grantPhase: 'validation',
        grantFailureReason: 'unmanaged_gitlab_token',
      });
      invalidCredentials();
    }
    return {
      type: 'gitlab',
      url,
      ...(context.createdOnPlatform ? { createdOnPlatform: context.createdOnPlatform } : {}),
    };
  }
  if (!context.orgId || !parseCanonicalBitbucketCloneUrl(url)) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'bitbucket_repository' });
    invalidCredentials();
  }
  return {
    type: 'bitbucket',
    url,
    workspaceUuid: repository.workspaceUuid.toLowerCase(),
    repositoryUuid: repository.repositoryUuid.toLowerCase(),
    ...(repository.bitbucketIntegrationId
      ? { expectedIntegrationId: repository.bitbucketIntegrationId }
      : {}),
  };
}

function cachedCapability(
  credential: string,
  prefix: string,
  outboundContainerId: string,
  now: number,
  diagnostic?: GrantDiagnostic
): CachedCapability {
  if (!tokenSchema.safeParse(credential).success || !credential.startsWith(prefix)) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'capability_shape' });
    invalidCredentials();
  }
  return { credential, outboundContainerId, issuedAt: now, expiresAt: now + CAPABILITY_CACHE_MS };
}

function isCapabilityCurrent(
  capability: CachedCapability | undefined,
  outboundContainerId: string,
  now: number
): capability is CachedCapability {
  return (
    capability !== undefined &&
    capability.outboundContainerId === outboundContainerId &&
    capability.issuedAt <= now &&
    now < capability.expiresAt
  );
}

async function assertHostedGitHubRepositoryAccess(input: {
  env: CredentialEnv;
  userId: string;
  organizationId: string;
  repositories: HostedGitHubRepositories;
  diagnostic?: GrantDiagnostic | undefined;
}): Promise<void> {
  const { env, userId, organizationId, repositories, diagnostic } = input;
  const { integrationId, primary, additional } = repositories;
  const binding = env.GIT_TOKEN_SERVICE;
  const timeoutMs = additional.length
    ? HOSTED_REPOSITORY_AUTHORIZATION_TIMEOUT_MS.manifest
    : HOSTED_REPOSITORY_AUTHORIZATION_TIMEOUT_MS.repository;
  const fail = (fullName: string, reason: string): never => {
    diagnostic?.record(brokerGrantFailure('broker_authorization', reason));
    throw new EnvironmentMemberCredentialError(fullName, { cause: new Error(reason) });
  };
  const resolve = async () => {
    try {
      const request = binding?.resolveHostedWorkspaceGitHubRepositories?.({
        userId,
        organizationId,
        integrationId,
        primaryRepo: primary.fullName,
        additionalRepositoryIds: additional.map(repository => repository.id),
      });
      if (request === undefined) return undefined;
      return await withTimeout(request, timeoutMs, 'Hosted repository authorization timed out');
    } catch {
      return undefined;
    }
  };
  const startedAt = performance.now();
  let result = await resolve();
  if (
    result?.success === false &&
    result.reason === 'temporarily_unavailable' &&
    performance.now() - startedAt < HOSTED_REPOSITORY_AUTHORIZATION_FAST_FAILURE_MS
  ) {
    result = await resolve();
  }
  if (!result?.success) return fail(primary.fullName, result?.reason ?? 'temporarily_unavailable');
  if (primary.id !== result.primary?.id || primary.fullName !== result.primary.fullName) {
    fail(primary.fullName, 'repository_unavailable');
  }
  const resolved = new Map(
    result.additional.map(repository => [repository.id, repository.fullName])
  );
  for (const repository of additional) {
    if (resolved.get(repository.id) !== repository.fullName) {
      fail(repository.fullName, 'repository_unavailable');
    }
  }
  if (result.additional.length !== additional.length)
    fail(primary.fullName, 'repository_unavailable');
}

/** Discard cached authority while preserving the alias and pinned SCM identity. */
function withoutCachedScmCapability(scm: ScmGrant | undefined): ScmGrant | undefined {
  return scm ? { ...scm, capability: undefined } : undefined;
}

function allowGitHubUserAuthorization(
  repository: Extract<CredentialRepository, { type: 'github' }>,
  existing: ScmGrant | undefined
): boolean {
  return repository.allowUserAuthorization && existing?.githubAuthSource !== 'installation';
}

/** Task credential renewal must preserve the actor selected for this worktree. */
function requireSameGitHubIdentity(
  existing: ScmGrant | undefined,
  next: Pick<ScmGrant, 'author' | 'githubAppType' | 'githubAuthSource'>
): void {
  if (!existing) return;
  if (
    (existing.githubAuthSource !== undefined &&
      existing.githubAuthSource !== next.githubAuthSource) ||
    (existing.githubAppType !== undefined && existing.githubAppType !== next.githubAppType) ||
    (existing.author !== undefined &&
      (existing.author.name !== next.author?.name || existing.author.email !== next.author?.email))
  ) {
    throw new Error(
      'GitHub identity changed. Reconnect your GitHub account or start a new worktree.'
    );
  }
}

/**
 * Returns `existingScm` unchanged while its cached capability is current for this container
 * (a GitHub grant must also record its app type).
 * Otherwise issues a new capability and keeps the existing alias and pinned SCM identity.
 * To force a renewal, pass the grant without its capability (`withoutCachedScmCapability`).
 */
export async function refreshScmCapability(
  env: Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>,
  grant: {
    userId: string;
    orgId?: string;
    sandboxId: string;
    scopeId?: string;
    githubTaskRef?: string;
    scm?: ScmGrant;
    additionalRepositories?: readonly { scm: ScmGrant }[];
  },
  repository: CredentialRepository,
  outboundContainerId: string,
  now: number,
  existingScm: ScmGrant | undefined = undefined,
  diagnostic?: GrantDiagnostic,
  /** The ref a new GitHub task grant covers. A renewal keeps the ref of its existing grant. */
  githubTaskRef?: string
): Promise<ScmGrant> {
  if (repository.type === 'git') {
    throw new Error('A git repository carries no contained capability');
  }
  const taskAuthorization =
    repository.type === 'github' &&
    (githubTaskRef !== undefined ||
      hasTaskGitHubAuthorization(grant) ||
      existingScm?.githubTaskGrant !== undefined ||
      existingScm?.capability?.credential.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX) === true);
  const repositoryAccessProtocol = taskAuthorization
    ? await env.GIT_TOKEN_SERVICE?.repositoryAccessProtocolVersion?.()
    : undefined;
  if (
    existingScm?.capability?.credential.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX) &&
    repositoryAccessProtocol !== REPOSITORY_ACCESS_PROTOCOL_VERSION
  )
    throw new Error('GitHub authorization is unavailable. Retry in this workspace.');
  if (
    repository.type === 'github' &&
    taskAuthorization &&
    grant.scopeId &&
    env.GIT_TOKEN_SERVICE?.issueWorkspaceGitHubSessionCapability &&
    repositoryAccessProtocol === REPOSITORY_ACCESS_PROTOCOL_VERSION
  ) {
    if (
      existingScm?.capability?.credential.startsWith(GITHUB_WORKSPACE_CAPABILITY_PREFIX) &&
      isCapabilityCurrent(existingScm.capability, outboundContainerId, now)
    )
      return existingScm;
    const issued = await env.GIT_TOKEN_SERVICE.issueWorkspaceGitHubSessionCapability({
      sandboxId: grant.sandboxId,
      scopeId: grant.scopeId,
      userId: grant.userId,
      repository: repository.repo,
      ...(grant.orgId ? { orgId: grant.orgId } : {}),
      outboundContainerId,
    });
    if (!issued.success)
      throw new Error('GitHub authorization is unavailable. Retry in this workspace.');
    return {
      ...existingScm,
      ...(issued.attribution
        ? {
            author: issued.attribution.author,
            githubAppType: issued.attribution.appType,
            githubAuthSource: issued.attribution.source,
          }
        : {}),
      purpose: 'github',
      alias: existingScm?.alias ?? createControlPlaneCredential(grant.sandboxId, 'github'),
      gitUrl: `https://github.com/${repository.repo}.git`,
      capability: cachedCapability(
        issued.capability,
        GITHUB_WORKSPACE_CAPABILITY_PREFIX,
        outboundContainerId,
        now,
        diagnostic
      ),
    };
  }
  // Hosted credentials are checked by stable ID before grant preparation or redemption.
  if (
    repository.type === 'github' &&
    repository.expectedIntegrationId &&
    repository.hostedRepositoryId === undefined &&
    // A repository-ID session is authorized by that ID when the capability is issued and redeemed.
    repository.githubRepositoryId === undefined
  ) {
    // Cached capabilities still require current association authorization; older brokers fail closed.
    const authorized = await authorizeCloudAgentGitHubRepo(env, {
      githubRepo: repository.repo,
      userId: grant.userId,
      orgId: grant.orgId,
      expectedIntegrationId: repository.expectedIntegrationId,
      accessPurpose: repository.accessPurpose ?? 'workflow',
    });
    if (!authorized.success) {
      diagnostic?.record(brokerGrantFailure('broker_authorization', authorized.error.reason));
      throw new ScmCapabilityIssueError('github', authorized.error.reason);
    }
  }
  if (
    isCapabilityCurrent(existingScm?.capability, outboundContainerId, now) &&
    (repository.type !== 'github' || existingScm?.githubAppType !== undefined)
  )
    return existingScm;
  const common = {
    userId: grant.userId,
    ...(grant.orgId ? { orgId: grant.orgId } : {}),
    outboundContainerId,
  };
  const alias =
    existingScm?.alias ?? createControlPlaneCredential(grant.sandboxId, repository.type);
  let scm: ScmGrant;
  if (repository.type === 'github') {
    const taskRef = existingScm?.githubTaskGrant?.taskRef ?? githubTaskRef;
    const scopeId = grant.scopeId;
    if (taskRef && scopeId === undefined) throw new Error('GitHub task policy is unavailable');
    const issued = await issueCloudAgentGitHubSessionCapability(env, {
      ...common,
      githubRepo: repository.repo,
      accessPurpose: repository.accessPurpose ?? 'workflow',
      allowUserAuthorization: allowGitHubUserAuthorization(repository, existingScm),
      ...(taskRef && scopeId !== undefined
        ? {
            taskScope: {
              scopeId,
              taskRef,
              ...(existingScm?.githubTaskGrant
                ? { repositoryId: existingScm.githubTaskGrant.repository.id }
                : {}),
            },
          }
        : {}),
      ...(repository.expectedIntegrationId
        ? { expectedIntegrationId: repository.expectedIntegrationId }
        : {}),
      // A Security Agent session is bound to its repository ID on every re-issue, so a rename or
      // a reused name during the session can never redirect the credential to another repository.
      ...(repository.githubRepositoryId !== undefined
        ? { repositoryId: repository.githubRepositoryId }
        : {}),
    });
    if (
      !issued.success ||
      !('capability' in issued.value) ||
      (repository.hostedRepositoryId !== undefined && issued.value.source !== 'installation')
    ) {
      const rejectionProvenance =
        !issued.success && 'rejectionProvenance' in issued.error
          ? issued.error.rejectionProvenance
          : undefined;
      diagnostic?.record(
        brokerGrantFailure(
          'broker_issuance',
          issued.success ? 'unknown' : issued.error.reason,
          rejectionProvenance
        )
      );
      throw new ScmCapabilityIssueError('github', issued.success ? 'unknown' : issued.error.reason);
    }
    const taskGrant = githubTaskGrantSchema.safeParse(issued.value.taskGrant);
    if (
      taskRef &&
      (!taskGrant.success ||
        taskGrant.data.scopeId !== grant.scopeId ||
        taskGrant.data.taskRef !== taskRef)
    )
      throw new Error('GitHub task policy is unavailable');
    scm = {
      purpose: 'github',
      alias,
      gitUrl: `https://github.com/${repository.repo}.git`,
      author: issued.value.gitAuthor,
      githubAppType: issued.value.appType,
      ...(taskRef ? { githubAuthSource: issued.value.source } : {}),
      capability: cachedCapability(
        issued.value.capability,
        taskRef ? GITHUB_TASK_CAPABILITY_PREFIX : CURRENT_CAPABILITY_PREFIX.github,
        outboundContainerId,
        now,
        diagnostic
      ),
      ...(taskRef && taskGrant.success ? { githubTaskGrant: taskGrant.data } : {}),
    };
    if (taskRef) requireSameGitHubIdentity(existingScm, scm);
  } else if (repository.type === 'gitlab') {
    const issued = await issueCloudAgentGitLabSessionCapability(env, {
      ...common,
      gitUrl: repository.url,
      ...(repository.createdOnPlatform ? { createdOnPlatform: repository.createdOnPlatform } : {}),
    });
    if (!issued.success) {
      diagnostic?.record(brokerGrantFailure('broker_issuance', issued.reason));
      throw new ScmCapabilityIssueError('gitlab', issued.reason);
    }
    const { capability, gitUrl, ...gitlab } = issued.value;
    if (
      canonicalRepositoryUrl(gitUrl, true, diagnostic) !== repository.url ||
      (existingScm?.gitlab && JSON.stringify(existingScm.gitlab) !== JSON.stringify(gitlab))
    ) {
      diagnostic?.record({
        grantPhase: 'validation',
        grantFailureReason: 'gitlab_capability_mismatch',
      });
      invalidCredentials();
    }
    scm = {
      purpose: 'gitlab',
      alias,
      gitUrl,
      gitlab,
      capability: cachedCapability(
        capability,
        CURRENT_CAPABILITY_PREFIX.gitlab,
        outboundContainerId,
        now,
        diagnostic
      ),
    };
  } else {
    if (!grant.orgId) {
      diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'bitbucket_repository' });
      invalidCredentials();
    }
    const issued = await issueCloudAgentBitbucketSessionCapability(env, {
      ...common,
      orgId: grant.orgId,
      workspaceUuid: repository.workspaceUuid,
      repositoryUuid: repository.repositoryUuid,
      repositoryUrl: repository.url,
      ...(repository.expectedIntegrationId
        ? { expectedIntegrationId: repository.expectedIntegrationId }
        : {}),
    });
    if (!issued.success) {
      diagnostic?.record(brokerGrantFailure('broker_issuance', issued.reason));
      throw new ScmCapabilityIssueError('bitbucket', issued.reason);
    }
    const gitUrl = canonicalRepositoryUrl(issued.value.gitUrl, true, diagnostic);
    if (!parseCanonicalBitbucketCloneUrl(gitUrl)) {
      diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'bitbucket_repository' });
      invalidCredentials();
    }
    scm = {
      purpose: 'bitbucket',
      alias,
      gitUrl,
      capability: cachedCapability(
        issued.value.capability,
        CURRENT_CAPABILITY_PREFIX.bitbucket,
        outboundContainerId,
        now,
        diagnostic
      ),
    };
  }
  return scm;
}

/**
 * The environment key names the grant projection in `preparedPayload` owns. The
 * frame builder restores any of these that the pre-overlay spec already carried
 * (presence, not truthiness), so a profile secret of the same name cannot
 * displace the issued credential.
 */
export const ISSUED_CREDENTIAL_ENV_KEYS = [
  'KILOCODE_TOKEN',
  'KILOCODE_ORGANIZATION_ID',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_IS_OAUTH2',
  'GITLAB_HOST',
  'GITLAB_SUBFOLDER',
  'BITBUCKET_TOKEN',
  'KILO_BITBUCKET_WORKSPACE_SLUG',
  'KILO_BITBUCKET_REPOSITORY_SLUG',
  'KILO_BITBUCKET_WORKSPACE_UUID',
  'KILO_BITBUCKET_REPOSITORY_UUID',
  BITBUCKET_REVIEW_TARGET_ENV,
  ...CONTROL_RUNTIME_RESERVED_ENV_VARS,
] as const;

function preparedPayload(input: {
  payload: SessionAttachPayload;
  grant: SessionCredentialGrant;
  existing: SessionCredentialGrant | undefined;
  nativeKiloToken: string | undefined;
  nativeRepositoryToken: string | undefined;
  profileEnv: Record<string, string> | undefined;
  source: ControlPlaneCredentialSource;
  env: CredentialEnv;
}): PreparedSessionAttachPayload {
  const { payload, grant, existing } = input;
  // Never let a `git` from the input payload pass through: it may carry a raw
  // token. The emitted `git` comes only from the issued grant below (B3 review 2, N3).
  const { git: _inputGit, ...payloadWithoutGit } = payload;
  if (!hasRuntimeCredentialProxy(grant)) throw new SessionCredentialUpgradeRequiredError();
  const kiloToken = grant.kilo.alias ?? invalidCredentials();
  const scmToken = grant.scm?.alias;
  let githubReviewTarget: GitHubReviewTarget | undefined;
  let reviewPublicationTarget: ControlPlaneReviewPublicationTarget | undefined;
  const reviewRepository = input.source.repository;
  if (
    input.source.createdOnPlatform === 'code-review' &&
    reviewRepository?.type === 'github' &&
    reviewRepository.pullRequestNumber !== undefined &&
    grant.scm?.githubAppType
  ) {
    const bot = installationBotIdentityFromEnv(input.env, grant.scm.githubAppType);
    if (bot)
      githubReviewTarget = {
        repo: reviewRepository.repo,
        pullRequestNumber: reviewRepository.pullRequestNumber,
        appType: grant.scm.githubAppType,
        botUserId: bot.userId,
      };
  }
  // The GitLab summary is posted directly by the review agent, so the trusted
  // target comes from the scoped launch identity and the issued grant, never from
  // the prompt. A missing grant project path leaves no target: the wrapper then
  // skips recovery rather than guessing.
  const gitlabProjectPath = grant.scm?.gitlab?.projectPath;
  if (
    input.source.createdOnPlatform === 'code-review' &&
    reviewRepository?.type === 'gitlab' &&
    reviewRepository.mergeRequestIid !== undefined &&
    gitlabProjectPath
  ) {
    reviewPublicationTarget = {
      platform: 'gitlab',
      projectPath: gitlabProjectPath,
      mergeRequestIid: reviewRepository.mergeRequestIid,
    };
  }
  const replacements: Array<[string, string]> = [];
  for (const token of [grant.kilo.token, input.nativeKiloToken, existing?.kilo.token]) {
    if (token) replacements.push([token, kiloToken]);
  }
  if (grant.scm) {
    if (!scmToken) invalidCredentials();
    const repositoryToken = input.nativeRepositoryToken;
    for (const token of [
      repositoryToken,
      grant.scm.nativeToken,
      grant.scm.capability?.credential,
      existing?.scm?.nativeToken,
      existing?.scm?.capability?.credential,
    ]) {
      if (token) replacements.push([token, scmToken]);
    }
  }
  replacements.push(...additionalCredentialReplacements([grant, existing]));
  const sanitize = (value: string) =>
    replacements.reduce((result, [token, alias]) => result.replaceAll(token, alias), value);
  const profile = { envVars: input.profileEnv };
  const env = Object.fromEntries(
    Object.entries({ ...profile.envVars, ...payload.env }).map(([key, value]) => [
      key,
      key === 'GH_TOKEN' || key === 'GITHUB_TOKEN'
        ? (replacements.find(([token]) => token === value)?.[1] ?? value)
        : sanitize(value),
    ])
  );
  env.KILOCODE_TOKEN = kiloToken;
  const networkEnv = networkSecretEnvironment(grant.networkSecrets);
  Object.assign(env, networkEnv);
  delete env[BITBUCKET_REVIEW_TARGET_ENV];
  if (grant.scm?.purpose === 'github' && scmToken) {
    if (input.source.createdOnPlatform === 'code-review') {
      env.GH_TOKEN = scmToken;
    } else {
      if (
        env.GITHUB_TOKEN &&
        !Object.hasOwn(networkEnv, 'GITHUB_TOKEN') &&
        env.GH_TOKEN === undefined
      )
        env.GH_TOKEN = env.GITHUB_TOKEN;
      env.GH_TOKEN ??= scmToken;
    }
  } else if (grant.scm?.purpose === 'gitlab' && scmToken) {
    const gitlab = grant.scm.gitlab;
    if (!gitlab) invalidCredentials();
    env.GITLAB_TOKEN ??= scmToken;
    // glab posts one usage event per command to the instance-level
    // `/api/v4/usage_data` endpoint. The capability is bound to one project, so
    // the redemption policy refuses that request; stop glab from sending it.
    env.GLAB_SEND_TELEMETRY = 'false';
    if (env.GITLAB_TOKEN === scmToken) {
      env.GLAB_IS_OAUTH2 = gitlab.glabIsOAuth2 ? 'true' : 'false';
      env.GITLAB_HOST = gitlab.instanceHost;
      env.GITLAB_SUBFOLDER = new URL(gitlab.instanceOrigin).pathname.replace(/^\/+|\/+$/g, '');
    }
  } else if (grant.scm?.purpose === 'bitbucket' && scmToken) {
    const repository = grant.repository;
    const canonical = parseCanonicalBitbucketCloneUrl(grant.scm.gitUrl);
    if (repository?.type !== 'bitbucket' || !canonical) invalidCredentials();
    env.BITBUCKET_TOKEN = scmToken;
    env.KILO_BITBUCKET_WORKSPACE_SLUG = canonical.workspaceSlug;
    env.KILO_BITBUCKET_REPOSITORY_SLUG = canonical.repositorySlug;
    env.KILO_BITBUCKET_WORKSPACE_UUID = `{${repository.workspaceUuid}}`;
    env.KILO_BITBUCKET_REPOSITORY_UUID = `{${repository.repositoryUuid}}`;
    if (
      input.source.createdOnPlatform === 'code-review' &&
      reviewRepository?.type === 'bitbucket' &&
      reviewRepository.reviewTarget
    ) {
      env[BITBUCKET_REVIEW_TARGET_ENV] = JSON.stringify(reviewRepository.reviewTarget);
    }
  }
  return {
    ...payloadWithoutGit,
    ...(githubReviewTarget ? { githubReviewTarget } : {}),
    ...(reviewPublicationTarget ? { reviewPublicationTarget } : {}),
    directory: grant.directory,
    env,
    ...(grant.scm
      ? {
          git: {
            url: grant.scm.gitUrl,
            platform: grant.scm.purpose,
            token: scmToken,
            ...(grant.scm.author ? { author: grant.scm.author } : {}),
          },
        }
      : grant.repository?.type === 'git'
        ? {
            git: {
              url: grant.repository.url,
              ...(grant.repository.platform ? { platform: grant.repository.platform } : {}),
            },
          }
        : {}),
    ...(payload.setupCommands ? { setupCommands: payload.setupCommands.map(sanitize) } : {}),
    ...(payload.startCommands ? { startCommands: payload.startCommands.map(sanitize) } : {}),
    ...(payload.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: payload.environmentSetupCommandCount }),
    kilo: {
      scopeId: grant.scopeId,
      token: kiloToken,
      targets: grant.kilo.targets,
      ...(grant.orgId ? { organizationId: grant.orgId } : {}),
    },
  };
}

function repositoryTokenOf(
  repository: ControlPlaneCredentialRepository | undefined
): string | undefined {
  return repository !== undefined && 'token' in repository ? repository.token : undefined;
}

/**
 * B3 credentials: `hasModernRuntimeAuthorization` reads only the native Kilo
 * token, so the V2 Sandbox DO derives the same flag from the credential source
 * without needing session metadata.
 */
export function kiloTokenHasRuntimeAuthorization(token: string | undefined): boolean {
  if (token === undefined) return false;
  const decoded = jwt.decode(token);
  return (
    typeof decoded === 'object' &&
    decoded !== null &&
    'runtimeAuthorization' in decoded &&
    typeof decoded.runtimeAuthorization === 'object' &&
    decoded.runtimeAuthorization !== null
  );
}

/**
 * Validates one additional environment member the way the launch repository is
 * validated. A member carries no explicit token, so it always uses the managed
 * credential of its platform.
 */
function additionalRepositoryOf(
  member: ControlPlaneCredentialRepository,
  existing: SessionCredentialGrant | undefined,
  source: ControlPlaneCredentialSource,
  diagnostic?: GrantDiagnostic
): AdditionalScmRepository['repository'] {
  const repository = repositoryFromSource(
    member,
    existing,
    {
      ...(source.orgId === undefined ? {} : { orgId: source.orgId }),
      ...(source.createdOnPlatform === undefined
        ? {}
        : { createdOnPlatform: source.createdOnPlatform }),
    },
    diagnostic
  );
  if (repository === undefined || repository.type === 'git') invalidCredentials();
  return repository;
}

function hostedCredentialRepository(
  integrationId: string,
  repository: HostedGitHubRepositories['primary']
): Extract<ControlPlaneCredentialRepository, { type: 'github' }> {
  return {
    type: 'github',
    repo: repository.fullName,
    hostedRepositoryId: repository.id,
    githubIntegrationId: integrationId,
    githubAccessPurpose: 'workflow',
    allowUserAuthorization: false,
  };
}

/**
 * The metadata-free grant core. Both the legacy `prepareSessionCredentials`
 * (below) and the V2 Sandbox DO feed it the same minimal inputs, so issuance,
 * renewal, containment and every ownership/authorization check stay in one
 * place.
 */
export type CredentialGrantPreparation = {
  networkSecrets?: NetworkSecretGrant[];
  env: CredentialEnv;
  source: ControlPlaneCredentialSource;
  sessionId: string;
  sandboxId: string;
  provider: AgentSandboxProvider;
  containmentEnabled: boolean;
  directory: string;
  scopeId: string;
  payload: SessionAttachPayload;
  profileEnv?: Record<string, string> | undefined;
  outboundContainerId?: string;
  /**
   * The session's environment. A V2 environment adds each member other than the
   * launch repository to the grant, with its own capability.
   */
  environment?: CredentialEnvironment | null;
  /** Grant duration; V2 passes the named `credentialGrantMs` timer. */
  leaseMs?: number;
  refreshBacking?: boolean;
  existing?: SessionCredentialGrant;
  now?: number;
};

export async function prepareCredentialGrant(
  input: CredentialGrantPreparation,
  diagnostic?: GrantDiagnostic
): Promise<{ grant: SessionCredentialGrant; payload: PreparedSessionAttachPayload }> {
  const { env, source, sandboxId } = input;
  const now = input.now ?? Date.now();
  if (!timestampSchema.safeParse(now).success) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'invalid_timestamp' });
    invalidCredentials();
  }
  if (!isValidSandboxId(sandboxId) || sandboxId.startsWith('dind-')) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'invalid_sandbox_id' });
    invalidCredentials();
  }
  const member = memberSchema.safeParse({
    sessionId: input.sessionId,
    kiloSessionId: source.kiloSessionId,
  });
  const utsInference = source.runtimeCredentialKind === 'uts-inference';
  const token = realTokenSchema.optional().safeParse(source.kiloToken);
  if (!member.success || !token.success || (token.data === undefined) !== utsInference) {
    diagnostic?.record({
      grantPhase: 'validation',
      grantFailureReason: member.success ? 'invalid_token' : 'invalid_member',
    });
    invalidCredentials();
  }
  const modernRuntimeAuthorization = utsInference || kiloTokenHasRuntimeAuthorization(token.data);
  diagnostic?.fact({
    tokenClass: modernRuntimeAuthorization ? 'runtime_authorized' : 'legacy',
  });
  if (!modernRuntimeAuthorization) {
    throw new SessionCredentialUpgradeRequiredError();
  }
  const provider = input.provider;
  const secretError = networkSecretProviderError(provider, input.networkSecrets);
  if (secretError) throw new Error(secretError);
  if (!input.containmentEnabled) throw new SessionCredentialUpgradeRequiredError();
  // Upstream requests run in the control plane. The runtime uses the separately
  // validated runtime-proxy facade, including for Vercel.
  const targets = deriveKiloSandboxTargets(env, token.data ?? '');
  if (!targets.success) {
    diagnostic?.record({ grantPhase: 'configuration', grantFailureReason: 'invalid_target' });
    invalidCredentials();
  }
  const existing =
    input.existing === undefined ? undefined : validatePersistedGrant(input.existing, diagnostic);
  if (existing && !hasRuntimeCredentialProxy(existing)) {
    throw new SessionCredentialUpgradeRequiredError();
  }
  const directory = input.directory;
  if (!directory) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'invalid_directory' });
    invalidCredentials();
  }
  const scopeId = scopeIdSchema.safeParse(input.scopeId);
  if (!scopeId.success) {
    diagnostic?.record({ grantPhase: 'validation', grantFailureReason: 'invalid_scope_id' });
    invalidCredentials();
  }
  const repository = repositoryFromSource(
    source.repository,
    existing,
    {
      ...(source.orgId === undefined ? {} : { orgId: source.orgId }),
      ...(source.createdOnPlatform === undefined
        ? {}
        : { createdOnPlatform: source.createdOnPlatform }),
    },
    diagnostic
  );
  if (repository !== undefined) diagnostic?.fact({ repositoryKind: repository.type });
  let hosted: HostedGitHubRepositories | undefined;
  const hostedPrimaryId = repository?.type === 'github' ? repository.hostedRepositoryId : undefined;
  if (source.additionalHostedGitHubRepositories !== undefined || hostedPrimaryId !== undefined) {
    if (
      !source.orgId ||
      input.environment ||
      source.repository?.type !== 'github' ||
      source.repository.token !== undefined ||
      repository?.type !== 'github' ||
      !repository.expectedIntegrationId ||
      repository.accessPurpose !== 'workflow' ||
      repository.allowUserAuthorization
    )
      invalidCredentials();
    const manifest = hostedGitHubRepositoriesSchema.safeParse({
      integrationId: repository.expectedIntegrationId,
      primary: { id: hostedPrimaryId, fullName: repository.repo },
      additional: source.additionalHostedGitHubRepositories,
    });
    if (!manifest.success) invalidCredentials();
    hosted = manifest.data;
  }
  // Hosted workspaces keep legacy authorization (see registration), so their members carry no branch.
  const additionalMembers =
    hosted === undefined
      ? additionalEnvironmentMembers(input.environment, source.repository).map(member => ({
          repoFullName: member.repoFullName,
          source: memberCredentialRepository(member, source.repository),
          branch: member.branch,
        }))
      : hosted.additional.map(member => ({
          repoFullName: member.fullName,
          source: hostedCredentialRepository(hosted.integrationId, member),
          branch: undefined,
        }));
  // An existing scope keeps its policy when another session joins or its grant renews.
  const taskAuthorization = existing
    ? hasTaskGitHubAuthorization(existing)
    : source.githubAuthorization === 'task';
  const additionalEntries = additionalMembers.map(member => ({
    repoFullName: member.repoFullName,
    repository: additionalRepositoryOf(member.source, existing, source, diagnostic),
    // Each member checks out its own branch, so each GitHub member gets its own task ref.
    ...(taskAuthorization && member.branch ? { githubTaskRef: `refs/heads/${member.branch}` } : {}),
  }));
  const additionalRepositories = additionalEntries.map(entry => entry.repository);
  if (provider === 'aws-ec2') assertAwsScmRepositories([repository, ...additionalRepositories]);
  if (
    existing &&
    (!isContainedSessionCredentialGrant(existing) ||
      existing.scopeId !== scopeId.data ||
      existing.directory !== directory ||
      existing.sandboxId !== sandboxId ||
      existing.userId !== source.userId ||
      existing.orgId !== source.orgId ||
      existing.provider !== provider ||
      existing.outboundContainerId !== input.outboundContainerId ||
      existing.preparedAt > now ||
      existing.kilo.runtimeCredentialKind !== source.runtimeCredentialKind ||
      (utsInference && existing.members[0]?.sessionId !== input.sessionId) ||
      JSON.stringify(existing.kilo.targets) !== JSON.stringify(targets.targets) ||
      JSON.stringify(existing.repository) !== JSON.stringify(repository) ||
      JSON.stringify((existing.additionalRepositories ?? []).map(entry => entry.repository)) !==
        JSON.stringify(additionalRepositories))
  ) {
    diagnostic?.record({
      grantPhase: 'compatibility',
      grantFailureReason: 'existing_grant_mismatch',
    });
    invalidCredentials();
  }
  const githubTaskRef =
    taskAuthorization && repository?.type === 'github'
      ? `refs/heads/${input.payload.branch ?? `session/${scopeId.data}`}`
      : undefined;
  if (existing?.githubTaskRef && existing.githubTaskRef !== githubTaskRef) invalidCredentials();
  const members = existing?.members ?? [];
  if (
    members.some(
      current =>
        (current.sessionId === member.data.sessionId &&
          current.kiloSessionId !== member.data.kiloSessionId) ||
        (current.kiloSessionId === member.data.kiloSessionId &&
          current.sessionId !== member.data.sessionId)
    )
  ) {
    diagnostic?.record({
      grantPhase: 'compatibility',
      grantFailureReason: 'member_identity_mismatch',
    });
    invalidCredentials();
  }
  const modernRuntimeProxy = runtimeProxyTargets(env);
  if (!modernRuntimeProxy) {
    diagnostic?.record({
      grantPhase: 'configuration',
      grantFailureReason: 'runtime_proxy_targets_unavailable',
    });
    invalidCredentials();
  }
  const kiloToken = token.data;
  let grant: SessionCredentialGrant = {
    version: 1,
    scopeId: scopeId.data,
    ...(githubTaskRef ? { githubTaskRef } : {}),
    directory,
    sandboxId,
    userId: source.userId,
    ...(source.orgId === undefined ? {} : { orgId: source.orgId }),
    provider,
    ...(input.outboundContainerId ? { outboundContainerId: input.outboundContainerId } : {}),
    members: members.some(current => current.sessionId === member.data.sessionId)
      ? [...members]
      : [...members, member.data],
    ...(repository ? { repository } : {}),
    kilo: {
      alias: existing?.kilo.alias ?? createControlPlaneCredential(sandboxId, 'kilo'),
      ...(utsInference
        ? { runtimeCredentialKind: 'uts-inference' as const }
        : { token: kiloToken }),
      targets: targets.targets,
      runtimeProxy: {
        targets: modernRuntimeProxy,
        members: existing?.kilo.runtimeProxy?.members ?? [],
      },
      capabilities: {},
    },
    ...(existing?.scm ? { scm: existing.scm } : {}),
    ...(input.networkSecrets?.length ? { networkSecrets: input.networkSecrets } : {}),
    preparedAt: now,
    expiresAt: now + (input.leaseMs ?? WORKTREE_LEASE_MS),
  };
  // The native repository token can arrive on the source or on the wrapper-safe
  // git payload (legacy built it from metadata; V2 carries it in the spec).
  const repositoryToken = repositoryTokenOf(source.repository) ?? input.payload.git?.token;
  {
    const outboundContainerId = input.outboundContainerId;
    if (!outboundContainerId) {
      diagnostic?.record({
        grantPhase: 'configuration',
        grantFailureReason: 'outbound_container_unavailable',
      });
      invalidCredentials();
    }
    if (hosted !== undefined && source.orgId) {
      await assertHostedGitHubRepositoryAccess({
        env,
        userId: source.userId,
        organizationId: source.orgId,
        repositories: hosted,
        diagnostic,
      });
    }
    if (repository !== undefined && repository.type !== 'git') {
      const prepareScm = async (
        member: CredentialRepository,
        existingScm: ScmGrant | undefined,
        memberDiagnostic: GrantDiagnostic | undefined,
        githubTaskRef: string | undefined
      ) => {
        const scm = await refreshScmCapability(
          env,
          grant,
          member,
          outboundContainerId,
          now,
          input.refreshBacking ? withoutCachedScmCapability(existingScm) : existingScm,
          memberDiagnostic,
          githubTaskRef
        );
        return hosted === undefined ? scm : { ...scm, hostedRepositoryVerifiedAt: now };
      };
      const launchScm = await prepareScm(
        repository,
        existing?.scm,
        diagnostic,
        grant.githubTaskRef
      );
      grant = { ...grant, scm: launchScm };
      if (additionalRepositories.length > 0) {
        // Each member records into its own diagnostic. The attempt keeps only the
        // decision of the member the failure names in environment order, so a
        // late rejection cannot label an earlier repository.
        const memberDiagnostics = new Map<CredentialRepository, GrantDiagnostic>();
        const memberDiagnosticsByName = new Map<string, GrantDiagnostic>();
        for (const entry of additionalEntries) {
          const memberDiagnostic = createGrantDiagnostic();
          memberDiagnostics.set(entry.repository, memberDiagnostic);
          memberDiagnosticsByName.set(entry.repoFullName, memberDiagnostic);
        }
        try {
          // One failure fails the whole grant, and the error names that repository.
          const resolved = await resolveAdditionalMembers({
            members: additionalEntries,
            launchScm,
            existing: existing?.additionalRepositories,
            refresh: (member, existingScm, githubTaskRef) =>
              prepareScm(member, existingScm, memberDiagnostics.get(member), githubTaskRef),
          });
          grant = { ...grant, additionalRepositories: resolved };
        } catch (error) {
          const named =
            error instanceof EnvironmentMemberCredentialError
              ? memberDiagnosticsByName.get(error.repoFullName)
              : undefined;
          const snapshot = named?.snapshot();
          if (snapshot !== undefined) diagnostic?.record(snapshot);
          throw error;
        }
      }
    }
  }
  grant = validateGrant(grant, diagnostic);
  if (PROVIDER_DESCRIPTORS[provider].credentialTransport === 'network-policy')
    buildControlNetworkPolicy([grant], undefined, env);
  return {
    grant,
    payload: preparedPayload({
      payload: input.payload,
      grant,
      existing,
      nativeKiloToken: source.kiloToken,
      nativeRepositoryToken: repositoryToken,
      profileEnv: input.profileEnv,
      source,
      env,
    }),
  };
}

/**
 * Projects grouped metadata's repository into the DO-only credential source's
 * strict shape. The grant core reads only these fields; extra metadata fields
 * (for example `upstreamBranch`, `githubInstallationId`) are dropped so the
 * source validates against `controlPlaneCredentialRepositorySchema` (the B4
 * Session DO sends it through the Sandbox DO's strict `prepare` input).
 */
function credentialRepositoryFromMetadata(
  repository: SessionMetadata['repository']
): ControlPlaneCredentialRepository | undefined {
  if (repository === undefined) return undefined;
  switch (repository.type) {
    case 'github':
      return {
        type: 'github',
        repo: repository.repo,
        ...(repository.pullRequestNumber === undefined
          ? {}
          : { pullRequestNumber: repository.pullRequestNumber }),
        ...(repository.token ? { token: repository.token } : {}),
        ...(repository.githubIntegrationId
          ? { githubIntegrationId: repository.githubIntegrationId }
          : {}),
        ...(repository.githubRepositoryId !== undefined
          ? { githubRepositoryId: repository.githubRepositoryId }
          : {}),
        ...(repository.githubAccessPurpose
          ? { githubAccessPurpose: repository.githubAccessPurpose }
          : {}),
        ...(repository.allowUserAuthorization === undefined
          ? {}
          : { allowUserAuthorization: repository.allowUserAuthorization }),
      };
    case 'gitlab':
      return {
        type: 'gitlab',
        url: repository.url,
        ...(repository.token ? { token: repository.token } : {}),
        ...(repository.gitlabTokenManaged ? { gitlabTokenManaged: true } : {}),
        ...(repository.mergeRequestIid === undefined
          ? {}
          : { mergeRequestIid: repository.mergeRequestIid }),
      };
    case 'bitbucket':
      return {
        type: 'bitbucket',
        url: repository.url,
        workspaceUuid: repository.workspaceUuid,
        repositoryUuid: repository.repositoryUuid,
        ...(repository.bitbucketIntegrationId
          ? { bitbucketIntegrationId: repository.bitbucketIntegrationId }
          : {}),
        ...(repository.reviewTarget ? { reviewTarget: repository.reviewTarget } : {}),
      };
    case 'git':
      return {
        type: 'git',
        url: repository.url,
        ...(repository.token ? { token: repository.token } : {}),
        ...(repository.platform ? { platform: repository.platform } : {}),
      };
  }
}

/**
 * Legacy-plane boundary: adapts `SessionMetadata` to the credential source and
 * the metadata-only guards, then delegates to the shared grant core. Behavior
 * is unchanged for existing callers; the repository projection is the B4
 * strict-schema cleanup described above.
 */
export function credentialSourceFromMetadata(
  metadata: SessionMetadata
): ControlPlaneCredentialSource {
  const { kilocodeToken: kiloToken, runtimeCredentialKind } = metadata.auth;
  const kiloSessionId = metadata.auth.kiloSessionId;
  const userId = metadata.identity.userId;
  if (
    (kiloToken === undefined) !== (runtimeCredentialKind === 'uts-inference') ||
    typeof kiloSessionId !== 'string' ||
    typeof userId !== 'string'
  ) {
    invalidCredentials();
  }
  const hosted = metadata.hostedGitHubRepositories;
  const repository =
    hosted === undefined
      ? credentialRepositoryFromMetadata(metadata.repository)
      : hostedCredentialRepository(hosted.integrationId, hosted.primary);
  return {
    userId,
    ...(metadata.workspace?.worktreeId === undefined
      ? {}
      : { workspaceId: metadata.workspace.worktreeId }),
    kiloSessionId,
    ...(runtimeCredentialKind === 'uts-inference' ? { runtimeCredentialKind } : { kiloToken }),
    ...(metadata.workspace?.githubAuthorization
      ? { githubAuthorization: metadata.workspace.githubAuthorization }
      : {}),
    ...(metadata.identity.orgId === undefined ? {} : { orgId: metadata.identity.orgId }),
    ...(metadata.identity.createdOnPlatform === undefined
      ? {}
      : { createdOnPlatform: metadata.identity.createdOnPlatform }),
    ...(metadata.identity.billingOrigin === undefined
      ? {}
      : { billingOrigin: metadata.identity.billingOrigin }),
    ...(repository === undefined ? {} : { repository }),
    ...(hosted === undefined ? {} : { additionalHostedGitHubRepositories: hosted.additional }),
  };
}

export async function prepareSessionCredentials(input: {
  env: CredentialEnv;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  metadata: SessionMetadata;
  sandboxId: string;
  outboundContainerId?: string;
  existing?: SessionCredentialGrant;
  now?: number;
}): Promise<{ grant: SessionCredentialGrant; payload: PreparedSessionAttachPayload }> {
  const { env, metadata, sandboxId } = input;
  const now = input.now ?? Date.now();
  if (!timestampSchema.safeParse(now).success) invalidCredentials();
  if (
    metadata.workspace?.sandboxId !== sandboxId ||
    sandboxId.startsWith('dind-') ||
    metadata.workspace?.devcontainerRequested ||
    metadata.devcontainer
  ) {
    invalidCredentials();
  }
  // A missing key stays optional, as before; the attach payload then carries no decrypted values.
  const agentEnvVarsPrivateKey = await readCloudAgentNextSecret(
    env,
    'AGENT_ENV_VARS_PRIVATE_KEY',
    input.ctx
  ).catch(() => undefined);
  const payload = buildSessionAttachPayload(metadata, undefined, agentEnvVarsPrivateKey);
  return prepareCredentialGrant({
    env,
    source: credentialSourceFromMetadata(metadata),
    sessionId: metadata.identity.sessionId,
    sandboxId,
    provider: getSandboxProvider(metadata),
    containmentEnabled: requiresContainmentSandbox(metadata),
    directory: payload.directory ?? '',
    scopeId: metadata.workspace?.worktreeId ?? metadata.identity.sessionId,
    payload,
    profileEnv: readProfileBundle(metadata).envVars,
    ...(input.outboundContainerId === undefined
      ? {}
      : { outboundContainerId: input.outboundContainerId }),
    ...(input.existing === undefined ? {} : { existing: input.existing }),
    now,
  });
}

/**
 * Wrapper-facing projection of a route grant: the resolved material the wrapper
 * installs. Carries no issuer material (native tokens stay DO-side).
 */
export function sessionCredentialsPayloadFromGrant(
  grant: SessionCredentialGrant,
  sessionId: string
): {
  sessionId: string;
  git?: { token: string; platform?: 'github' | 'gitlab' | 'bitbucket' };
  kilo: { token: string };
  gitCredentials?: ReturnType<typeof additionalGitCredentials>;
  proxy?: {
    handle: string;
    targets: { backendBaseUrl: string; providerBaseUrl: string; sessionIngestBaseUrl: string };
  };
} {
  if (!hasRuntimeCredentialProxy(grant)) throw new SessionCredentialUpgradeRequiredError();
  const kiloToken = grant.kilo.alias ?? invalidCredentials();
  const scmToken = grant.scm?.alias;
  const gitCredentials = additionalGitCredentials(grant);
  // The runtime credential proxy facade and the route's handle (the scope's
  // shared canonical handle for an adopted worktree scope, or a per-session one
  // otherwise, minted by the Session DO and bound to the route grant) are
  // projected here, never into the route spec.
  const proxyMember = grant.kilo.runtimeProxy?.members.find(
    member => member.sessionId === sessionId
  );
  return {
    sessionId,
    ...(grant.scm && scmToken
      ? {
          git: {
            token: scmToken,
            ...(grant.scm.purpose ? { platform: grant.scm.purpose } : {}),
          },
        }
      : {}),
    ...(gitCredentials.length > 0 ? { gitCredentials } : {}),
    kilo: { token: kiloToken },
    ...(grant.kilo.runtimeProxy && proxyMember
      ? { proxy: { handle: proxyMember.handle, targets: grant.kilo.runtimeProxy.targets } }
      : {}),
  };
}

export function removeSessionCredentialMembership(
  grants: readonly SessionCredentialGrant[],
  sessionId: string
): SessionCredentialGrant[] {
  return grants.flatMap(grant => {
    const members = grant.members.filter(member => member.sessionId !== sessionId);
    if (members.length === grant.members.length) return [grant];
    if (members.length === 0) return [];
    return [
      {
        ...grant,
        members,
        kilo: {
          ...grant.kilo,
          capabilities: Object.fromEntries(
            Object.entries(grant.kilo.capabilities).filter(([id]) => id !== sessionId)
          ),
          ...(grant.kilo.runtimeProxy
            ? {
                runtimeProxy: {
                  ...grant.kilo.runtimeProxy,
                  members: grant.kilo.runtimeProxy.members.filter(
                    member => member.sessionId !== sessionId
                  ),
                },
              }
            : {}),
        },
      },
    ];
  });
}

export function buildControlNetworkPolicy(
  grants: readonly SessionCredentialGrant[],
  acceptedHandlesByScopeId?: ReadonlyMap<string, readonly string[]>,
  env: { WORKER_URL?: string } = {},
  originProof?: string
): VercelSandboxNetworkPolicy {
  return addVercelScmForwarding(
    openVercelEgress(buildControlCredentialPolicy(grants, acceptedHandlesByScopeId, originProof)),
    grants,
    env
  );
}

/** The credential rules of the contained grants, with no egress default and no forwarding. */
export function buildControlCredentialPolicy(
  grants: readonly SessionCredentialGrant[],
  acceptedHandlesByScopeId?: ReadonlyMap<string, readonly string[]>,
  originProof?: string
): VercelSandboxNetworkPolicy {
  const policies = grants.map(value => {
    const grant = validateGrant(value);
    if (
      !isContainedSessionCredentialGrant(grant) ||
      grant.provider !== 'vercel' ||
      grant.sandboxId !== grants[0]?.sandboxId
    ) {
      invalidCredentials();
    }
    if (!grant.kilo.runtimeProxy) invalidCredentials();
    return buildVercelCredentialNetworkPolicy({
      rootSessionIds: grant.members.map(member => member.kiloSessionId),
      organizationId: grant.orgId,
      originProof,
      runtimeProxy: {
        ...grant.kilo.runtimeProxy,
        handles: acceptedHandlesByScopeId?.get(grant.scopeId) ?? [],
      },
    });
  });
  const aliases = grants.flatMap(grant => [
    grant.kilo.alias,
    ...(grant.scm ? [grant.scm.alias] : []),
  ]);
  if (new Set(aliases).size !== aliases.length) invalidCredentials();
  return buildVercelTransformNetworkPolicy(
    [...new Set(policies.flatMap(policy => policy.allowedDomains))],
    policies.flatMap(policy => policy.injectionRules)
  );
}

export async function resolveSessionCredential(input: {
  env: CredentialEnv;
  grant: SessionCredentialGrant;
  credential: string;
  url: string;
  method: string;
  outboundContainerId: string;
  now?: number;
}): Promise<{ grant: SessionCredentialGrant; credential: string } | null> {
  const now = input.now ?? Date.now();
  const parsed = refreshableSessionCredentialGrantSchema.safeParse(input.grant);
  if (!parsed.success || !timestampSchema.safeParse(now).success) return null;
  let grant = parsed.data;
  const alias = parseControlPlaneCredential(input.credential);
  if (
    !isContainedSessionCredentialGrant(grant) ||
    now < grant.preparedAt ||
    now >= grant.expiresAt ||
    alias?.sandboxId !== grant.sandboxId ||
    input.outboundContainerId !== grant.outboundContainerId
  ) {
    return null;
  }
  if (alias.purpose === 'kilo') return null;
  const url = safeUrl(input.url);
  if (!url || url.protocol !== 'https:') return null;
  try {
    // The request URL names the repository whose capability serves it.
    const entry = selectScmEntry(grant, input.credential, url);
    if (!entry || entry.scm.purpose !== alias.purpose || entry.repository.type === 'git') {
      return null;
    }
    const repository = entry.repository;
    let hostedRepositoryVerifiedAt = entry.scm.hostedRepositoryVerifiedAt;
    if (repository.type === 'github' && repository.hostedRepositoryId !== undefined) {
      if (!grant.orgId || !repository.expectedIntegrationId) return null;
      if (
        !isCapabilityCurrent(entry.scm.capability, input.outboundContainerId, now) ||
        hostedRepositoryVerifiedAt === undefined ||
        hostedRepositoryVerifiedAt > now ||
        now - hostedRepositoryVerifiedAt >= HOSTED_REPOSITORY_AUTHORIZATION_TTL_MS
      ) {
        await assertHostedGitHubRepositoryAccess({
          env: input.env,
          userId: grant.userId,
          organizationId: grant.orgId,
          repositories: {
            integrationId: repository.expectedIntegrationId,
            primary: { id: repository.hostedRepositoryId, fullName: repository.repo },
            additional: [],
          },
        });
        hostedRepositoryVerifiedAt = now;
      }
    }
    const scm = await refreshScmCapability(
      input.env,
      grant,
      repository,
      input.outboundContainerId,
      now,
      entry.scm,
      undefined,
      entry.additionalIndex === undefined ? grant.githubTaskRef : undefined
    );
    grant = withEntryScm(
      grant,
      entry.additionalIndex,
      hostedRepositoryVerifiedAt === undefined ? scm : { ...scm, hostedRepositoryVerifiedAt }
    );
    const refreshed = sessionCredentialGrantSchema.safeParse(grant);
    return refreshed.success && scm.capability
      ? { grant: refreshed.data, credential: scm.capability.credential }
      : null;
  } catch {
    return null;
  }
}
