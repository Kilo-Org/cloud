import { environmentReferenceSchema } from '../environment-build/reference.js';
import { hostedGitHubRepositoriesSchema } from './hosted-github-repositories.js';
import * as z from 'zod';
import { egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import { RuntimeTokensSchema } from '@kilocode/worker-utils/runtime-authorization-contract';
import { egressRequestSupported } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  cloudAgentWorktreeIdSchema,
  sessionIdSchema as kiloSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import {
  getSandboxAllocationProvider,
  sandboxAllocationRequiresControlPlane,
  sandboxAllocationSchema,
  type SandboxAllocation,
} from '@kilocode/worker-utils/sandbox-allocation';

import {
  classifySandboxId,
  isGeneratedSharedSandboxId,
  isValidSandboxId,
  type SandboxIdClass,
} from '../sandbox-id.js';
import {
  sandboxKindMatchesKey,
  sandboxKindSchema,
  type SandboxKind,
} from '../sandbox-placement.js';
import { isControlSession } from '../session-identity.js';
import { bitbucketReviewTargetSchema } from '../shared/bitbucket-review-target.js';
import { MESSAGE_ID_FORMAT_DESCRIPTION, MESSAGE_ID_PATTERN } from '../session/message-id.js';
import { agentSandboxProviderSchema, type AgentSandboxProvider } from '../types.js';
import {
  bindingFromLegacyProvider,
  SandboxProviderBindingSchema,
  type SandboxProviderBinding,
} from '../sandbox-provider-binding.js';
import {
  AttachmentsSchema,
  branchNameSchema,
  CallbackTargetSchema,
  MetadataSchema as LegacySessionMetadataSchema,
  SessionProfileBundleSchema,
} from './schemas.js';

const SandboxIdSchema = z
  .string()
  .refine(isValidSandboxId, 'Invalid sandboxId format')
  .transform(s => s);

/** Legacy decode only: the key of a retired owner-scoped shared sandbox. */
const SharedSandboxIdSchema = z
  .string()
  .refine(isGeneratedSharedSandboxId, 'Invalid shared sandbox ID format')
  .transform(s => s);

/** Legacy decode only: the failover slot a retired shared sandbox route could record. */
const LEGACY_SHARED_SANDBOX_FAILOVER_SUFFIX = 'shared-slot-v1';

const MessageIdSchema = z.string().regex(MESSAGE_ID_PATTERN, MESSAGE_ID_FORMAT_DESCRIPTION);
const SandboxProviderSchema = agentSandboxProviderSchema;

const VercelProviderRuntimeSchema = z
  .object({
    provider: z.literal('vercel'),
    sessionId: z.string().min(1),
    projectId: z.string().min(1).optional(),
    snapshotId: z.string().min(1).optional(),
    runtimeBuildId: z.string().min(1).optional(),
    runtime: z.enum(['node22', 'node24', 'node26', 'python3.13']).optional(),
    wrapper: z
      .object({
        launchId: z.string().min(1),
        commandId: z.string().min(1),
        instanceId: z.string().min(1),
        instanceGeneration: z.number().int().nonnegative(),
      })
      .strip()
      .optional(),
  })
  .strip();

/** One member per provider that persists runtime identity in session metadata. */
const ProviderRuntimeSchema = z.discriminatedUnion('provider', [VercelProviderRuntimeSchema]);

const MetadataIdentitySchema = z
  .object({
    sessionId: z.string(),
    userId: z.string(),
    orgId: z.string().optional(),
    botId: z.string().optional(),
    createdOnPlatform: z.string().max(100).optional(),
    billingOrigin: z.string().max(100).optional(),
  })
  .strip();

const MetadataAuthSchema = z
  .object({
    kiloSessionId: z.string().optional(),
    runtimeCredentialKind: z.literal('uts-inference').optional(),
    /**
     * The session's Kilo credential. For a runtime-authorized session it is the
     * combined runtime token, or the `kilo-api` token beside `runtimeTokens`.
     */
    kilocodeToken: z.string().optional(),
    /** One runtime token per destination; absent while the issuer mints combined tokens. */
    runtimeTokens: RuntimeTokensSchema.optional(),
    botRuntime: z.literal(true).optional(),
  })
  .strip();

const RepositoryCommonSchema = {
  token: z.string().optional(),
  upstreamBranch: branchNameSchema.optional(),
  /** Branch a stacked workspace was created from; null/absent means the default branch. */
  baseBranch: branchNameSchema.optional(),
  /** Parent tip the working branch was last created or restacked onto. */
  baseSha: z
    .string()
    .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
    .optional(),
};

const repositoryTypes = new Set(['github', 'gitlab', 'bitbucket', 'git']);

function normalizeRepositoryShape(value: unknown): unknown {
  if (typeof value !== 'object' || value === null) return value;

  const repository = value as Record<string, unknown>;
  if (typeof repository.type === 'string' && repositoryTypes.has(repository.type)) {
    return value;
  }

  if (typeof repository.repo === 'string') {
    return { ...repository, type: 'github' };
  }

  if (typeof repository.url === 'string') {
    if (repository.platform === 'gitlab') {
      return { ...repository, type: 'gitlab' };
    }
    if (
      repository.platform === 'bitbucket' &&
      typeof repository.workspaceUuid === 'string' &&
      typeof repository.repositoryUuid === 'string'
    ) {
      return { ...repository, type: 'bitbucket' };
    }

    return { ...repository, type: 'git' };
  }

  // A v2 repository we cannot resolve to a known type — e.g. legacy/E2E
  // "empty-local" placeholders or identity-less fragments — carries no usable
  // repository for current code. Drop it so the rest of the metadata still
  // parses, instead of throwing and crashing every alarm/reaper cycle that
  // reads metadata. Known-type repositories still validate strictly below, so
  // genuine corruption of a recognized repository is still surfaced.
  return undefined;
}

const MetadataRepositorySchema = z.preprocess(
  normalizeRepositoryShape,
  z
    .discriminatedUnion('type', [
      z
        .object({
          type: z.literal('github'),
          repo: z.string(),
          platform: z.literal('github').optional(),
          githubIntegrationId: z.string().uuid().optional(),
          // Internal: immutable repository ID from the Security Agent; credentials bind to it.
          githubRepositoryId: z.number().int().positive().safe().optional(),
          githubAccessPurpose: z.enum(['workflow', 'agent']).optional(),
          allowUserAuthorization: z.boolean().optional(),
          githubInstallationId: z.string().optional(),
          githubAppType: z.enum(['standard', 'lite']).optional(),
          pullRequestNumber: z.number().int().positive().optional(),
          ...RepositoryCommonSchema,
        })
        .strip(),
      z
        .object({
          type: z.literal('gitlab'),
          url: z.string(),
          platform: z.literal('gitlab').optional(),
          gitlabTokenManaged: z.boolean().optional(),
          /** GitLab merge request IID a code review publishes its summary to. */
          mergeRequestIid: z.number().int().positive().optional(),
          ...RepositoryCommonSchema,
        })
        .strip(),
      z
        .object({
          type: z.literal('bitbucket'),
          url: z.string(),
          platform: z.literal('bitbucket').optional(),
          workspaceUuid: z.string().uuid(),
          repositoryUuid: z.string().uuid(),
          bitbucketIntegrationId: z.string().uuid().optional(),
          bitbucketTokenManaged: z.boolean().optional(),
          reviewTarget: bitbucketReviewTargetSchema.optional(),
          upstreamBranch: branchNameSchema.optional(),
          baseBranch: branchNameSchema.optional(),
          baseSha: z
            .string()
            .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
            .optional(),
        })
        .strip(),
      z
        .object({
          type: z.literal('git'),
          url: z.string(),
          platform: z.enum(['github', 'gitlab']).optional(),
          ...RepositoryCommonSchema,
        })
        .strip(),
    ])
    .optional()
);

const CurrentMetadataInitialTurnSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('prompt'),
      prompt: z.string(),
      attachments: AttachmentsSchema.optional(),
    })
    .strip(),
  z
    .object({
      type: z.literal('command'),
      command: z.string().min(1),
      arguments: z.string(),
    })
    .strip(),
]);

const CurrentMetadataInitialMessageSchema = z
  .object({
    id: MessageIdSchema.optional(),
    prompt: z.string().optional(),
    attachments: AttachmentsSchema.optional(),
    turn: CurrentMetadataInitialTurnSchema.optional(),
  })
  .strip();

const MetadataAgentSchema = z
  .object({
    mode: z.string().optional(),
    model: z.string().optional(),
    // Variant values are provider-specific (for example `budget-32768`), and a
    // continued session may forward an empty string. Keep `""` distinct from an
    // absent variant; do not widen any other public input.
    variant: z.string().max(50).optional(),
    appendSystemPrompt: z.string().max(10000).optional(),
  })
  .strip();

const MetadataFinalizationSchema = z
  .object({
    autoCommit: z.boolean().optional(),
    autoPush: z.boolean().optional(),
    autoBranch: z.boolean().optional(),
    condenseOnComplete: z.boolean().optional(),
    gateThreshold: z.enum(['off', 'all', 'warning', 'critical']).optional(),
  })
  .strip();

const MetadataCallbackSchema = z
  .object({
    target: CallbackTargetSchema.optional(),
  })
  .strip();

/**
 * Legacy decode only. Every sandbox serves one workspace; this route belongs to
 * a retired owner-scoped shared sandbox. Stored metadata can still carry it, so
 * it must keep parsing, but no new session writes it.
 */
const MetadataSharedSandboxRouteSchema = z
  .object({
    kind: z.literal('shared'),
    routeKey: SharedSandboxIdSchema,
    suffix: z.literal(LEGACY_SHARED_SANDBOX_FAILOVER_SUFFIX).optional(),
  })
  .strip();

const CredentialContainmentSchema = z
  .object({
    github: z.boolean(),
    gitlab: z.boolean(),
    bitbucket: z.boolean().optional(),
    kilocode: z.boolean(),
  })
  .strip();

/**
 * Sandbox-ID class each isolated allocation must have in persisted metadata.
 * `cloudflare-shared` is legacy decode only and is matched separately.
 */
const SANDBOX_ALLOCATION_ID_CLASS: Record<
  Exclude<SandboxAllocation, 'cloudflare-shared'>,
  SandboxIdClass
> = {
  'isolated-standard': 'isolated-standard',
  'cloudflare-single': 'isolated-small',
  'cloudflare-containers-standard-3': 'isolated-small',
  'cloudflare-containers-standard-4': 'isolated-small',
  'vercel-small': 'isolated-small',
  'vercel-large': 'isolated-small',
  'aws-ec2-4g': 'isolated-small',
  'aws-ec2-8g': 'isolated-small',
  'aws-ec2-8g-4vcpu': 'isolated-small',
  'aws-ec2-16g': 'isolated-small',
};

function sandboxIdentityMatchesAllocation(
  sandboxId: string,
  workspace: { sandboxRoute?: unknown; sandboxKind?: SandboxKind },
  allocation: SandboxAllocation
): boolean {
  const shared = allocation === 'cloudflare-shared';
  if (workspace.sandboxKind !== undefined) {
    return shared
      ? workspace.sandboxKind === 'shared'
      : workspace.sandboxKind ===
          (allocation === 'isolated-standard' ? 'isolated-standard' : 'isolated');
  }
  return shared
    ? isGeneratedSharedSandboxId(sandboxId) && workspace.sandboxRoute !== undefined
    : classifySandboxId(sandboxId) === SANDBOX_ALLOCATION_ID_CLASS[allocation];
}

/** Vercel and Cloudflare Containers serve only a single-session sandbox. */
function isIsolatedProviderWorkspace(workspace: {
  sandboxId?: string;
  sandboxKind?: SandboxKind;
}): boolean {
  return workspace.sandboxKind !== undefined
    ? workspace.sandboxKind === 'isolated'
    : workspace.sandboxId?.startsWith('ses-') === true;
}

const MetadataWorkspaceSchema = egressPolicySchema
  .safeExtend({
    sandboxId: SandboxIdSchema.optional(),
    sandboxRoute: MetadataSharedSandboxRouteSchema.optional(),
    sandboxKind: sandboxKindSchema.optional(),
    sandboxProvider: SandboxProviderSchema.optional(),
    sandboxAllocation: sandboxAllocationSchema.optional(),
    sandboxProviderBinding: SandboxProviderBindingSchema.optional(),
    providerRuntime: ProviderRuntimeSchema.optional(),
    worktreeId: cloudAgentWorktreeIdSchema.optional(),
    /** Parent worktree for a stacked workspace. */
    parentWorktreeId: cloudAgentWorktreeIdSchema.optional(),
    workspacePath: z.string().optional(),
    sessionHome: z.string().optional(),
    branchName: z.string().optional(),
    /**
     * The branch the wrapper last observed checked out. It is display and
     * restore input; it never replaces `repository.upstreamBranch`, which
     * remains the requested branch that gates auto-commit on main/master.
     */
    observedBranchName: branchNameSchema.optional(),
    /**
     * The repository default branch, recorded the first time the wrapper
     * observes it on a session that configures no branch (automatic branch
     * creation off, no upstream). A switch back to it clears the observation
     * and restores `branchMode: 'default'`.
     */
    defaultBranchName: branchNameSchema.optional(),
    /**
     * The generated `kilo/<slug>` branch for repositories without an explicit
     * branch in a multi-repository workspace. The primary may run on `branchName` instead.
     */
    generatedBranchName: branchNameSchema.optional(),
    shallow: z.boolean().optional(),
    credentialContainment: CredentialContainmentSchema.optional(),
    managedScmContainment: z.boolean().optional(),
    devcontainerRequested: z.boolean().optional(),
  })
  .strip()
  .superRefine((workspace, context) => {
    if (
      workspace.sandboxId === undefined
        ? workspace.sandboxKind !== undefined
        : !sandboxKindMatchesKey(workspace.sandboxId, workspace.sandboxKind)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['sandboxKind'],
        message: 'Sandbox kind does not match the sandbox key',
      });
    }
    const allocation = workspace.sandboxAllocation;
    if (allocation !== undefined) {
      if (
        // Metadata written before an explicit provider defaults to Cloudflare.
        (workspace.sandboxProvider ?? 'cloudflare') !== getSandboxAllocationProvider(allocation) ||
        !workspace.sandboxId ||
        !sandboxIdentityMatchesAllocation(workspace.sandboxId, workspace, allocation) ||
        workspace.devcontainerRequested === true
      ) {
        context.addIssue({
          code: 'custom',
          path: ['sandboxAllocation'],
          message: 'Sandbox allocation conflicts with workspace identity',
        });
      }
    }
    const route = workspace.sandboxRoute;
    if (!route) return;
    const sandboxId = workspace.sandboxId;
    if (!sandboxId || !isGeneratedSharedSandboxId(sandboxId)) {
      context.addIssue({
        code: 'custom',
        message: 'Shared sandbox route requires a shared sandbox ID',
        path: ['sandboxId'],
      });
      return;
    }
    if (sandboxId.slice(0, 3) !== route.routeKey.slice(0, 3)) {
      context.addIssue({
        code: 'custom',
        message: 'Shared sandbox route and assignment prefixes must match',
        path: ['sandboxId'],
      });
    }
    if (
      (route.suffix === undefined && sandboxId !== route.routeKey) ||
      (route.suffix !== undefined && sandboxId === route.routeKey)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Shared sandbox assignment does not match its route suffix',
        path: ['sandboxId'],
      });
    }
  })
  .refine(
    workspace =>
      (workspace.egressMode !== 'allowlist' && workspace.egressAudit !== true) ||
      (workspace.sandboxProvider !== undefined &&
        egressRequestSupported(workspace.sandboxProvider, workspace) &&
        isIsolatedProviderWorkspace(workspace) &&
        workspace.sandboxRoute === undefined),
    'Egress policy requires an isolated sandbox whose provider enforces it'
  )
  .refine(
    workspace => workspace.sandboxProvider !== 'vercel' || isIsolatedProviderWorkspace(workspace),
    'Vercel sandbox metadata requires an isolated sandbox'
  )
  .refine(
    workspace =>
      workspace.sandboxProvider !== 'cloudflare-containers' ||
      isIsolatedProviderWorkspace(workspace) ||
      workspace.sandboxKind === 'code-review',
    'Cloudflare containers sandbox metadata requires an isolated sandbox'
  )
  .refine(
    workspace =>
      (workspace.sandboxProvider ?? 'cloudflare') === 'cloudflare' ||
      workspace.devcontainerRequested !== true,
    'Sandbox provider does not support devcontainers'
  )
  .refine(
    workspace =>
      workspace.providerRuntime === undefined ||
      workspace.providerRuntime.provider === workspace.sandboxProvider,
    'Provider runtime must match the workspace sandbox provider'
  )
  .refine(
    workspace =>
      workspace.sandboxProviderBinding === undefined ||
      workspace.sandboxProvider === undefined ||
      workspace.sandboxProviderBinding.kind === workspace.sandboxProvider,
    'Provider binding must match the workspace sandbox provider'
  );

const MetadataDevContainerSchema = z
  .object({
    workspacePath: z.string(),
    innerWorkspaceFolder: z.string(),
    wrapperPort: z.number().int().min(1).max(65535),
    configPath: z.string(),
  })
  .strip();

const MetadataLifecycleSchema = z
  .object({
    version: z.number(),
    timestamp: z.number(),
    preparedAt: z.number().optional(),
    initiatedAt: z.number().optional(),
    kiloServerLastActivity: z.number().optional(),
  })
  .strip();

const MetadataCloneSchema = z
  .object({
    cloneFromKiloSessionId: kiloSessionIdSchema,
    // Inclusive cut ("Fork from here"); absent for a full-session clone.
    cloneUpToMessageId: MessageIdSchema.optional(),
    reportingCreatedAt: z.string().datetime({ offset: true }).optional(),
  })
  .strip();

const MetadataEnvironmentSetupSchema = z
  .object({
    runId: z.string().uuid(),
    environmentId: z.string().uuid(),
    role: z.enum(['setup', 'verification']),
  })
  .strict();

export const CurrentSessionMetadataSchema = z
  .object({
    metadataSchemaVersion: z.literal(2),
    allowSubagentSessions: z.boolean().optional(),
    parentCloudAgentSessionId: z.string().min(1).optional(),
    identity: MetadataIdentitySchema,
    auth: MetadataAuthSchema,
    repository: MetadataRepositorySchema.optional(),
    clone: MetadataCloneSchema.optional(),
    /**
     * Server-only marker set by the `continueHostedWorkspace` handler. It makes
     * the wrapper skip transcript file restoration: the pushed branch is the
     * source of truth. Never set from client input; a metadata clone is not this
     * signal.
     */
    continuation: z.literal(true).optional(),
    initialMessage: CurrentMetadataInitialMessageSchema.optional(),
    agent: MetadataAgentSchema.optional(),
    finalization: MetadataFinalizationSchema.optional(),
    profile: SessionProfileBundleSchema.optional(),
    /** The repository environment this session admitted, for snapshot selection. */
    environment: environmentReferenceSchema.optional(),
    environmentSetup: MetadataEnvironmentSetupSchema.optional(),
    hostedGitHubRepositories: hostedGitHubRepositoriesSchema.optional(),
    callback: MetadataCallbackSchema.optional(),
    workspace: MetadataWorkspaceSchema.optional(),
    devcontainer: MetadataDevContainerSchema.optional(),
    lifecycle: MetadataLifecycleSchema,
  })
  .strip()
  .refine(
    ({ hostedGitHubRepositories: hosted, environment, identity, repository, workspace }) =>
      hosted === undefined ||
      (environment === undefined &&
        Boolean(identity.orgId) &&
        identity.botId === undefined &&
        workspace?.worktreeId !== undefined &&
        workspace.generatedBranchName !== undefined &&
        !isLegacySharedSandboxWorkspace(workspace) &&
        repository?.type === 'github' &&
        repository.repo.toLowerCase() === hosted.primary.fullName.toLowerCase() &&
        repository.githubIntegrationId === hosted.integrationId &&
        (repository.githubAccessPurpose ?? 'workflow') === 'workflow' &&
        repository.token === undefined),
    'Hosted repositories require an organization workspace with a matching pinned GitHub primary'
  )
  .refine(
    metadata =>
      (metadata.workspace?.sandboxProvider ?? 'cloudflare') === 'cloudflare' ||
      !metadata.devcontainer,
    'Sandbox provider metadata cannot contain a devcontainer runtime'
  )
  .refine(
    metadata => metadata.workspace?.sandboxAllocation === undefined || !metadata.devcontainer,
    'Sandbox allocations cannot be combined with a devcontainer runtime'
  )
  .refine(
    metadata =>
      !sandboxAllocationRequiresControlPlane(metadata.workspace?.sandboxAllocation) ||
      isControlSession(metadata.identity.sessionId),
    'Sandbox allocations for this provider require a control-plane session'
  )
  .refine(
    metadata =>
      metadata.workspace?.sandboxKind === undefined ||
      isControlSession(metadata.identity.sessionId),
    'Sandbox kind requires a control-plane session'
  )
  .refine(
    metadata =>
      metadata.workspace?.sandboxProvider !== 'cloudflare-containers' ||
      isControlSession(metadata.identity.sessionId),
    'Cloudflare containers sandbox metadata requires a control-plane session'
  );

export type SessionMetadata = z.infer<typeof CurrentSessionMetadataSchema>;
export type CredentialContainment = z.infer<typeof CredentialContainmentSchema>;
export type { SandboxProviderBinding };

export function getControlPlaneCredentialContainment(
  sessionId: string,
  repository: SessionMetadata['repository'],
  enabled = true
): CredentialContainment | undefined {
  if (!isControlSession(sessionId)) return undefined;
  return {
    github: enabled && repository?.type === 'github',
    gitlab: enabled && repository?.type === 'gitlab',
    bitbucket: enabled && repository?.type === 'bitbucket',
    kilocode: enabled,
  };
}

export function getEffectiveCredentialContainment(
  metadata: SessionMetadata
): CredentialContainment {
  if (metadata.workspace?.credentialContainment) {
    return metadata.workspace.credentialContainment;
  }
  const controlPlaneContainment = getControlPlaneCredentialContainment(
    metadata.identity.sessionId,
    metadata.repository
  );
  if (controlPlaneContainment) return controlPlaneContainment;
  const legacyContainment = metadata.workspace?.managedScmContainment === true;
  return { github: legacyContainment, gitlab: false, kilocode: legacyContainment };
}

export function hasCredentialContainment(containment: CredentialContainment): boolean {
  return (
    containment.github ||
    containment.gitlab ||
    containment.bitbucket === true ||
    containment.kilocode
  );
}

export const DEVCONTAINER_RETIRED_MESSAGE =
  'Devcontainer support has been retired. This session cannot be started or resumed. Create a new session using the default sandbox.';

export function hasRetiredDevcontainerRuntime(metadata: SessionMetadata): boolean {
  return (
    metadata.workspace?.sandboxId?.startsWith('dind-') === true ||
    metadata.workspace?.devcontainerRequested === true ||
    metadata.devcontainer !== undefined
  );
}

export const CLOUDFLARE_RUNTIME_RETIRED_MESSAGE =
  'The Cloudflare Sandbox runtime has been retired. This session cannot be started or resumed. Create a new session using the default sandbox.';

/**
 * The reason a stored session can no longer start compute, or null when its
 * runtime is still active. A missing workspace is not evidence of a retired
 * runtime; a workspace without an explicit provider keeps the historical
 * Cloudflare default.
 */
export function retiredRuntimeMessage(metadata: SessionMetadata): string | null {
  if (hasRetiredDevcontainerRuntime(metadata)) return DEVCONTAINER_RETIRED_MESSAGE;
  if (metadata.workspace === undefined) return null;
  return getSandboxProvider(metadata) === 'cloudflare' ? CLOUDFLARE_RUNTIME_RETIRED_MESSAGE : null;
}

/**
 * Legacy decode only: whether a stored workspace names a retired owner-scoped
 * shared sandbox. Every sandbox now serves one workspace. Such a workspace ran
 * on the retired Cloudflare Sandbox runtime, so {@link retiredRuntimeMessage}
 * already stops its compute; this check keeps it from gaining new authority or
 * from being registered again.
 */
export function isLegacySharedSandboxWorkspace(
  workspace:
    | {
        sandboxAllocation?: SandboxAllocation;
        sandboxKind?: SandboxKind;
        sandboxRoute?: unknown;
      }
    | undefined
): boolean {
  return (
    workspace?.sandboxAllocation === 'cloudflare-shared' ||
    workspace?.sandboxKind === 'shared' ||
    workspace?.sandboxRoute !== undefined
  );
}

export function requiresContainmentSandbox(metadata: SessionMetadata): boolean {
  return hasCredentialContainment(getEffectiveCredentialContainment(metadata));
}

export function getSandboxProvider(metadata: SessionMetadata): AgentSandboxProvider {
  return getSandboxProviderBinding(metadata).kind;
}

export function getSandboxProviderBinding(metadata: SessionMetadata): SandboxProviderBinding {
  return (
    metadata.workspace?.sandboxProviderBinding ??
    bindingFromLegacyProvider(metadata.workspace?.sandboxProvider ?? 'cloudflare')
  );
}

type LegacySessionMetadata = z.output<typeof LegacySessionMetadataSchema>;

function omitUndefined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined)
  ) as Partial<T>;
}

function optionalObject<T extends Record<string, unknown>>(
  value: Partial<T>
): Partial<T> | undefined {
  return Object.keys(value).length > 0 ? value : undefined;
}

function looksLikeCurrentMetadata(raw: unknown): boolean {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    'metadataSchemaVersion' in raw &&
    (raw as { metadataSchemaVersion?: unknown }).metadataSchemaVersion === 2
  );
}

function profileFromLegacy(metadata: LegacySessionMetadata): SessionMetadata['profile'] {
  if (metadata.profile) {
    return metadata.profile;
  }

  return optionalObject(
    omitUndefined({
      envVars: metadata.envVars,
      encryptedSecrets: metadata.encryptedSecrets,
      setupCommands: metadata.setupCommands,
      mcpServers: metadata.mcpServers,
      runtimeSkills: metadata.runtimeSkills,
      runtimeAgents: metadata.runtimeAgents,
    })
  );
}

function repositoryFromLegacy(
  metadata: LegacySessionMetadata
): SessionMetadata['repository'] | undefined {
  if (metadata.githubRepo) {
    return {
      type: 'github',
      repo: metadata.githubRepo,
      ...omitUndefined({
        platform: metadata.platform === 'github' ? 'github' : undefined,
        githubInstallationId: metadata.githubInstallationId,
        githubAppType: metadata.githubAppType,
        upstreamBranch: metadata.upstreamBranch,
      }),
    };
  }

  if (metadata.gitUrl && metadata.platform === 'gitlab') {
    return {
      type: 'gitlab',
      url: metadata.gitUrl,
      platform: 'gitlab',
      ...omitUndefined({
        gitlabTokenManaged: metadata.gitlabTokenManaged,
        upstreamBranch: metadata.upstreamBranch,
      }),
    };
  }

  if (metadata.gitUrl) {
    return {
      type: 'git',
      url: metadata.gitUrl,
      ...omitUndefined({
        token: metadata.gitToken,
        platform: metadata.platform,
        upstreamBranch: metadata.upstreamBranch,
      }),
    };
  }

  return undefined;
}

function legacyToCurrentSessionMetadata(metadata: LegacySessionMetadata): SessionMetadata {
  const current = {
    metadataSchemaVersion: 2,
    identity: {
      sessionId: metadata.sessionId,
      userId: metadata.userId,
      ...omitUndefined({
        orgId: metadata.orgId,
        botId: metadata.botId,
        createdOnPlatform: metadata.createdOnPlatform,
      }),
    },
    auth: omitUndefined({
      kiloSessionId: metadata.kiloSessionId,
      kilocodeToken: metadata.kilocodeToken,
    }),
    repository: repositoryFromLegacy(metadata),
    initialMessage: optionalObject(
      omitUndefined({
        id: metadata.initialMessageId,
        prompt: metadata.prompt,
      })
    ),
    agent: optionalObject(
      omitUndefined({
        mode: metadata.mode,
        model: metadata.model,
        variant: metadata.variant,
        appendSystemPrompt: metadata.appendSystemPrompt,
      })
    ),
    finalization: optionalObject(
      omitUndefined({
        autoCommit: metadata.autoCommit,
        condenseOnComplete: metadata.condenseOnComplete,
        gateThreshold: metadata.gateThreshold,
      })
    ),
    profile: profileFromLegacy(metadata),
    callback: metadata.callbackTarget ? { target: metadata.callbackTarget } : undefined,
    workspace: optionalObject(
      omitUndefined({
        sandboxId: metadata.sandboxId,
        workspacePath: metadata.workspacePath,
        sessionHome: metadata.sessionHome,
        branchName: metadata.branchName,
        shallow: metadata.shallow,
      })
    ),
    devcontainer: metadata.devcontainer,
    lifecycle: {
      version: metadata.version,
      timestamp: metadata.timestamp,
      ...omitUndefined({
        preparedAt: metadata.preparedAt,
        initiatedAt: metadata.initiatedAt,
        kiloServerLastActivity: metadata.kiloServerLastActivity,
      }),
    },
  } satisfies SessionMetadata;

  return CurrentSessionMetadataSchema.parse(current);
}

export function parseSessionMetadata(raw: unknown): SessionMetadata {
  const current = CurrentSessionMetadataSchema.safeParse(raw);
  if (current.success) {
    return current.data;
  }

  if (looksLikeCurrentMetadata(raw)) {
    throw new Error(`Invalid current session metadata: ${JSON.stringify(current.error.format())}`);
  }

  return legacyToCurrentSessionMetadata(LegacySessionMetadataSchema.parse(raw));
}

export function serializeSessionMetadata(metadata: SessionMetadata): SessionMetadata {
  return CurrentSessionMetadataSchema.parse(metadata);
}

export function updateProviderRuntime(
  metadata: SessionMetadata,
  providerRuntime: z.input<typeof ProviderRuntimeSchema>
): SessionMetadata {
  const workspace = metadata.workspace;
  if (workspace?.sandboxProvider !== providerRuntime.provider) {
    throw new Error('Vercel provider runtime requires Vercel sandbox metadata');
  }
  const existing = workspace.providerRuntime;
  if (existing !== undefined && existing.sessionId !== providerRuntime.sessionId) {
    throw new Error('Vercel session ID is immutable');
  }
  for (const field of ['projectId', 'snapshotId', 'runtimeBuildId', 'runtime'] as const) {
    if (existing?.[field] !== undefined && existing[field] !== providerRuntime[field]) {
      throw new Error(`Vercel ${field} is immutable`);
    }
  }

  return serializeSessionMetadata({
    ...metadata,
    workspace: {
      ...workspace,
      providerRuntime: ProviderRuntimeSchema.parse(providerRuntime),
    },
  });
}
