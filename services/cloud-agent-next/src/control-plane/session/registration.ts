import { readProfileBundle } from '../../session-profile.js';
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import { commandsPayloadSchema } from '../../session/ingest-handlers/commands-available.js';
import { z } from 'zod';
import type { SessionAttachPayload } from '../../shared/sandbox-control-protocol.js';
import {
  controlPlanePromptPayloadSchema,
  controlPlaneRouteSpecSchema,
  type ControlPlaneCredentialSource,
  type ControlPlaneRouteSpec,
  type ControlPlaneWorkspaceRoot,
} from '../../shared/control-plane-protocol.js';
import {
  controlPlaneSandboxSelectionSchema,
  type ControlPlaneSandboxSelection,
} from './sandbox-selection.js';
import {
  credentialSourceFromMetadata,
  SessionCredentialUpgradeRequiredError,
} from '../../sandbox-control/session-credentials.js';
import {
  buildSessionAttachPayload,
  isReadOnlyBitbucketReview,
  openSessionMcpServers,
} from '../../sandbox-session/attach-payload.js';
import type { EnvelopeKeys } from '../../kms-envelope.js';
import type { MCPServerConfig } from '../../persistence/types.js';
import {
  McpAttachValidationError,
  McpConfigurationError,
  mcpConfigurationFailureReason,
  mcpValidationMessage,
  parseSessionAttachMcpServers,
} from '../../mcp-config.js';
import {
  CurrentSessionMetadataSchema,
  type SessionMetadata,
} from '../../persistence/session-metadata.js';
import { hasModernRuntimeAuthorization } from '../../session/runtime-authorization-persistence.js';
import { getWorktreeCredentialContainment } from '../../sandbox-control/credential-containment.js';
import { runtimeCredentialProxyFacadeBaseUrl } from '../../runtime-credential-proxy.js';
import { sessionWorkspace } from './workspace-roots.js';
import { getCommandGuardPolicy, getCommandGuardPermissions } from '../../session/command-guard.js';
import { codeReviewIdFromCallbackTarget } from '../../router/schemas.js';
import {
  CONTROL_PLANE_SANDBOX_PERMISSION,
  isInteractiveSessionOrigin,
} from '../../shared/control-plane-permission.js';
import {
  narrowProfileAgents,
  permissionRulesOf,
  type PermissionMap,
} from '../../shared/profile-permission-policy.js';
import { buildGitHubReviewBashRules } from '../../shared/github-review-bash-rules.js';
import type { ControlPlaneSessionRegistration } from './session-do.js';
import type { RegistrationRejectionReason } from './registration-rejection.js';

class RegistrationBuilderValidationError extends Error {}

class RegistrationBuilderConfigurationError extends Error {}

export function registrationBuilderRejectionReason(error: unknown): RegistrationRejectionReason {
  if (error instanceof SessionCredentialUpgradeRequiredError) return 'credential_upgrade_required';
  if (error instanceof RegistrationBuilderConfigurationError) return 'builder_configuration_failed';
  if (
    error instanceof RegistrationBuilderValidationError ||
    error instanceof McpAttachValidationError ||
    error instanceof z.ZodError
  ) {
    return 'builder_validation_failed';
  }
  return 'unknown';
}

/**
 * Worker-facing creation input (spec §5, plan B4). The Worker owns sandbox
 * selection (H2): metadata carries the already-chosen `workspace.sandboxId` and
 * `sandboxSelection` carries the provider pin. The Worker also materializes the
 * canonical initial prompt payload, so it is not rebuilt from metadata.
 */
export const controlPlaneSessionCreateInputSchema = z
  .object({
    metadata: CurrentSessionMetadataSchema,
    message: controlPlanePromptPayloadSchema,
    sandboxSelection: controlPlaneSandboxSelectionSchema,
    runtimeAuthorizationSeal: z
      .string()
      .min(1)
      .max(64 * 1024)
      .optional(),
  })
  .strict();
export type ControlPlaneSessionCreateInput = z.infer<typeof controlPlaneSessionCreateInputSchema>;

/** Sibling registration input (H3): same grouped data, no initial turn. */
export const controlPlaneSessionRegisterInputSchema = z
  .object({
    metadata: CurrentSessionMetadataSchema,
    sandboxSelection: controlPlaneSandboxSelectionSchema,
    initialCommands: commandsPayloadSchema.optional(),
    runtimeAuthorizationSeal: z
      .string()
      .min(1)
      .max(64 * 1024)
      .optional(),
  })
  .strict();
export type ControlPlaneSessionRegisterInput = z.infer<
  typeof controlPlaneSessionRegisterInputSchema
>;

/**
 * The metadata-derived attach payload sets `KILOCODE_TOKEN` to the native user
 * token. The Sandbox DO's grant issuance replaces it with the credential alias,
 * so the raw token must never appear in the route spec (B4 review, Low).
 */
function withoutRawKiloToken(
  env: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const { KILOCODE_TOKEN: _rawKiloToken, ...rest } = env;
  return Object.keys(rest).length === 0 ? undefined : rest;
}

/**
 * Adapts the metadata-derived attach payload to the new route-spec protocol
 * (plan Contracts). No capability rewrites: `adaptSessionAttachPayloadForWrapper`
 * is deliberately not applied. Token-bearing `git.token` is dropped — the
 * Sandbox DO's grant issuance supplies the `git`/`kilo` aliases in the projected
 * spec (B3 N3).
 *
 * `payload.mcp` is materialized to prove it decrypts and preserve compatibility
 * isolation. The plaintext is deliberately not copied into the
 * persisted spec. The Sandbox DO materializes the encrypted credential-source
 * `mcpServers` immediately before the authenticated `session.prepare` frame.
 */
export function controlPlaneRouteSpecFromAttachPayload(
  payload: SessionAttachPayload,
  ids: { sessionId: string; kiloSessionId: string },
  options?: { runtimeIsolation?: 'per-session' }
): ControlPlaneRouteSpec {
  if (payload.directory === undefined)
    throw new Error('Session attach payload requires a directory');
  const git =
    payload.git === undefined
      ? undefined
      : {
          url: payload.git.url,
          ...(payload.git.platform ? { platform: payload.git.platform } : {}),
        };
  const env = withoutRawKiloToken(payload.env);
  // Preserve the original MCP runtime layout until the Sandbox negotiates sharing.
  const runtimeIsolation = payload.mcp ? 'per-session' : options?.runtimeIsolation;
  return {
    sessionId: ids.sessionId,
    kiloSessionId: ids.kiloSessionId,
    directory: payload.directory,
    ...(payload.branch ? { branch: payload.branch } : {}),
    ...(payload.requestedBranch === undefined ? {} : { requestedBranch: payload.requestedBranch }),
    ...(payload.branchMode ? { branchMode: payload.branchMode } : {}),
    ...(payload.expectedHeadSha ? { expectedHeadSha: payload.expectedHeadSha } : {}),
    ...(payload.baseBranch ? { baseBranch: payload.baseBranch } : {}),
    ...(payload.baseSha ? { baseSha: payload.baseSha } : {}),
    ...(git ? { git } : {}),
    ...(env ? { env } : {}),
    ...(payload.setupCommands ? { setupCommands: payload.setupCommands } : {}),
    ...(payload.startCommands ? { startCommands: payload.startCommands } : {}),
    ...(payload.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: payload.environmentSetupCommandCount }),
    ...(runtimeIsolation ? { runtimeIsolation } : {}),
    // The Sandbox DO replaces this with its own route attempt id; the field is
    // only a protocol placeholder until an attempt starts.
    attemptId: `${ids.sessionId}-requested`,
  };
}

function mcpConfigurationFailure(
  error: McpConfigurationError
): RegistrationBuilderConfigurationError {
  return new RegistrationBuilderConfigurationError(
    mcpValidationMessage(mcpConfigurationFailureReason(error))
  );
}

/**
 * Opens `profile.mcpServers` transiently so registration fails closed before any route is
 * prepared. A failure is the builder's sanitized configuration error; a transient KMS failure
 * keeps its retryable error.
 */
export async function openRegistrationMcpServers(
  metadata: SessionMetadata,
  keys: EnvelopeKeys
): Promise<Record<string, MCPServerConfig> | undefined> {
  try {
    return await openSessionMcpServers(metadata, keys);
  } catch (error) {
    if (error instanceof McpConfigurationError) throw mcpConfigurationFailure(error);
    throw error;
  }
}

function materializeAttachPayload(
  metadata: SessionMetadata,
  openedMcpServers: Record<string, MCPServerConfig> | undefined
): { payload: SessionAttachPayload; roots: ControlPlaneWorkspaceRoot[] | undefined } {
  try {
    const attach = buildSessionAttachPayload(metadata, undefined, openedMcpServers);
    const workspace = sessionWorkspace(metadata, attach.git);
    return { payload: { ...attach, directory: workspace.directory }, roots: workspace.roots };
  } catch (error) {
    if (error instanceof McpConfigurationError) throw mcpConfigurationFailure(error);
    throw error;
  }
}

/**
 * Builds the DO registration from grouped metadata and the Worker's selection.
 * One owner: the DO records the given selection rather than re-deriving it (H2).
 * `runtimeIsolation` retains the original layout for existing allocations.
 * The Sandbox omits it on frames for negotiated worktree runtimes. `openedMcpServers` is
 * `openRegistrationMcpServers` of the same metadata, so `profile.mcpServers` fails closed before
 * any route is prepared; the encrypted snapshot rides the DO-private credential source and only
 * the Sandbox DO decrypts it before a frame.
 */
export function buildControlPlaneSessionRegistration(
  metadata: SessionMetadata,
  sandboxSelection: ControlPlaneSandboxSelection,
  openedMcpServers?: Record<string, MCPServerConfig>,
  runtimeConfiguration?: {
    containmentEnabled: boolean;
    workerUrl: string | undefined;
    utsRuntime?: boolean;
  }
): ControlPlaneSessionRegistration {
  const kiloSessionId = metadata.auth.kiloSessionId;
  if (kiloSessionId === undefined || kiloSessionId.length === 0) {
    throw new RegistrationBuilderValidationError('Session metadata requires a kiloSessionId');
  }
  const sandboxId = metadata.workspace?.sandboxId;
  if (sandboxId === undefined || sandboxId.length === 0) {
    throw new RegistrationBuilderValidationError('Session metadata requires a sandboxId');
  }
  // N2: one owner for the provider. Metadata is authoritative; the selection
  // must agree with it, and its configuration/billing must agree with the
  // selection, so no field can silently contradict another.
  const sandboxProvider = metadata.workspace?.sandboxProvider;
  if (sandboxProvider === undefined) {
    throw new RegistrationBuilderValidationError('Session metadata requires a sandboxProvider');
  }
  if (sandboxSelection.provider !== sandboxProvider) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection provider does not match session metadata'
    );
  }
  if (
    (sandboxSelection.egressMode ?? 'unrestricted') !==
    (metadata.workspace?.egressMode ?? 'unrestricted')
  ) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection egress mode does not match session metadata'
    );
  }
  if (
    JSON.stringify(sandboxSelection.egressAllowlist ?? []) !==
    JSON.stringify(metadata.workspace?.egressAllowlist ?? [])
  ) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection egress allowlist does not match session metadata'
    );
  }
  if ((sandboxSelection.egressAudit ?? false) !== (metadata.workspace?.egressAudit ?? false)) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection egress audit does not match session metadata'
    );
  }
  if (
    sandboxSelection.configuration !== undefined &&
    sandboxSelection.configuration.provider !== sandboxSelection.provider
  ) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection configuration does not match its provider'
    );
  }
  if (sandboxSelection.billing !== undefined && sandboxSelection.billing.sandboxId !== sandboxId) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection billing does not match the session sandbox'
    );
  }
  const sandboxKind = metadata.workspace?.sandboxKind;
  if (
    sandboxSelection.sandboxKind !== sandboxKind ||
    (sandboxSelection.billing !== undefined && sandboxSelection.billing.sandboxKind !== sandboxKind)
  ) {
    throw new RegistrationBuilderValidationError(
      'Sandbox selection kind does not match session metadata'
    );
  }
  const containment = getWorktreeCredentialContainment();
  if (!hasModernRuntimeAuthorization(metadata)) {
    if (!runtimeConfiguration?.utsRuntime) {
      throw new SessionCredentialUpgradeRequiredError();
    }
  }
  if (
    runtimeConfiguration &&
    (!runtimeConfiguration.workerUrl ||
      !runtimeCredentialProxyFacadeBaseUrl(runtimeConfiguration.workerUrl))
  ) {
    throw new RegistrationBuilderConfigurationError(
      'Runtime credential proxy configuration is unavailable'
    );
  }
  const { payload, roots } = materializeAttachPayload(metadata, openedMcpServers);
  if (payload.mcp !== undefined) {
    const validated = parseSessionAttachMcpServers(payload.mcp);
    if (!validated.success) throw new McpAttachValidationError(validated.reason);
  }
  // A read-only Bitbucket review runs with worker-owned env only, so its
  // encrypted profile secrets, instructions, agents, commands and MCP are withheld.
  // Its runtime skills stay: they
  // carry the trusted review skill that the Code Reviewer attaches.
  const readOnlyBitbucketReview = isReadOnlyBitbucketReview(metadata);
  const encryptedSecrets = readOnlyBitbucketReview ? undefined : metadata.profile?.encryptedSecrets;
  const networkSecrets = readOnlyBitbucketReview ? undefined : metadata.profile?.networkSecrets;
  const secretError = networkSecretProviderError(sandboxProvider, networkSecrets);
  if (secretError) throw new RegistrationBuilderValidationError(secretError);
  const hasEncryptedSecrets =
    encryptedSecrets !== undefined && Object.keys(encryptedSecrets).length > 0;
  const profile = readProfileBundle(metadata);
  const runtimeProfile = {
    ...(!readOnlyBitbucketReview && profile.runtimeInstructions?.length
      ? { runtimeInstructions: profile.runtimeInstructions }
      : {}),
    ...(profile.runtimeSkills?.length ? { runtimeSkills: profile.runtimeSkills } : {}),
    ...(!readOnlyBitbucketReview && profile.runtimeAgents?.length
      ? { runtimeAgents: profile.runtimeAgents }
      : {}),
    ...(!readOnlyBitbucketReview &&
    profile.builtinAgents &&
    Object.keys(profile.builtinAgents).length > 0
      ? { builtinAgents: profile.builtinAgents }
      : {}),
    ...(!readOnlyBitbucketReview &&
    profile.modelContextLimits &&
    Object.keys(profile.modelContextLimits).length > 0
      ? { modelContextLimits: profile.modelContextLimits }
      : {}),
    ...(!metadata.identity.orgId && profile.webSearchDisabled
      ? { webSearchDisabled: profile.webSearchDisabled }
      : {}),
    ...(!metadata.identity.orgId && profile.webSearchProvider
      ? { webSearchProvider: profile.webSearchProvider }
      : {}),
    ...(!readOnlyBitbucketReview && profile.kiloCommands?.length
      ? { kiloCommands: profile.kiloCommands }
      : {}),
  };
  const createdOnPlatform = metadata.identity.createdOnPlatform;
  const reviewBaseBranch =
    createdOnPlatform === 'code-review' &&
    (metadata.repository?.type === 'github' || metadata.repository?.type === 'gitlab')
      ? metadata.repository.reviewBaseBranch
      : undefined;
  const bitbucketReviewId = readOnlyBitbucketReview
    ? (codeReviewIdFromCallbackTarget(metadata.callback?.target) ?? undefined)
    : undefined;
  const githubPullRequest =
    metadata.repository?.type === 'github' && metadata.repository.pullRequestNumber !== undefined
      ? { repo: metadata.repository.repo, number: metadata.repository.pullRequestNumber }
      : undefined;
  const commandGuard = getCommandGuardPolicy(
    createdOnPlatform,
    payload.git?.platform,
    bitbucketReviewId,
    githubPullRequest
  );
  if (payload.directory === undefined)
    throw new RegistrationBuilderValidationError('Session attach payload requires a directory');
  const guardPermissions = commandGuard
    ? getCommandGuardPermissions(commandGuard, payload.directory, bitbucketReviewId)
    : undefined;
  const permission: PermissionMap = {
    ...(!isInteractiveSessionOrigin(createdOnPlatform) ? { question: 'deny' } : {}),
    ...(guardPermissions ?? {}),
  };
  // The route runs with the platform baseline (`CONTROL_PLANE_SANDBOX_PERMISSION`
  // and the session policy on top, see `worktree-runtime.ts`), and the runtime
  // rewrites the same map before it writes the profile entries. Compose the
  // stored entry against that enforced map, plus the review publisher refusals
  // when this session publishes through the trusted publisher. A plain
  // code-review session without a GitHub target composes to the same refusals or
  // stricter, never wider, so the stored route spec never carries a wider agent
  // entry than the written `profile.json`. The spec's own `permission` field
  // stays the session policy alone.
  const enforcedPermission: PermissionMap = {
    ...CONTROL_PLANE_SANDBOX_PERMISSION,
    ...permission,
  };
  const reviewPublisherRules =
    commandGuard?.policyName === 'code-review-read-only' && payload.git?.platform === 'github';
  const compositionPermission: PermissionMap = reviewPublisherRules
    ? {
        ...enforcedPermission,
        bash: { ...permissionRulesOf(enforcedPermission['bash']), ...buildGitHubReviewBashRules() },
      }
    : enforcedPermission;
  const effectiveProfile =
    guardPermissions === undefined || runtimeProfile.runtimeAgents === undefined
      ? runtimeProfile
      : {
          ...runtimeProfile,
          runtimeAgents: narrowProfileAgents(compositionPermission, runtimeProfile.runtimeAgents),
        };
  const spec = controlPlaneRouteSpecSchema.parse({
    ...effectiveProfile,
    ...(reviewBaseBranch ? { reviewBaseBranch } : {}),
    ...(metadata.continuation ? { continuation: true } : {}),
    ...(Object.keys(permission).length > 0 ? { permission } : {}),
    ...(roots === undefined ? {} : { roots }),
    ...controlPlaneRouteSpecFromAttachPayload(
      payload,
      { sessionId: metadata.identity.sessionId, kiloSessionId },
      Object.keys(permission).length > 0 ||
        hasModernRuntimeAuthorization(metadata) ||
        runtimeConfiguration?.utsRuntime === true ||
        hasEncryptedSecrets ||
        Object.keys(payload.env ?? {}).some(key => key !== 'KILOCODE_TOKEN') ||
        Object.keys(runtimeProfile).length > 0
        ? { runtimeIsolation: 'per-session' }
        : undefined
    ),
    ...(commandGuard
      ? {
          env: {
            ...withoutRawKiloToken(payload.env),
            CI: 'true',
            GIT_TERMINAL_PROMPT: '0',
            GH_PROMPT_DISABLED: '1',
            PAGER: 'cat',
            GIT_PAGER: 'cat',
            TERM: 'dumb',
          },
        }
      : {}),
  });
  // `payload.mcp` is present only when materialization was not omitted for a
  // read-only Bitbucket review, so the encrypted snapshot is gated on it too.
  const encryptedMcpServers = payload.mcp === undefined ? undefined : metadata.profile?.mcpServers;
  const credentials: ControlPlaneCredentialSource = {
    ...credentialSourceFromMetadata(
      runtimeConfiguration?.utsRuntime
        ? { ...metadata, auth: { ...metadata.auth, runtimeCredentialKind: 'uts-inference' } }
        : metadata
    ),
    scopeId: metadata.workspace?.worktreeId ?? metadata.identity.sessionId,
    ...(metadata.allowSubagentSessions === true ? { allowSubagentSessions: true } : {}),
    ...(encryptedMcpServers === undefined ? {} : { mcpServers: encryptedMcpServers }),
    ...(encryptedSecrets === undefined ? {} : { encryptedSecrets }),
    ...(networkSecrets === undefined ? {} : { networkSecrets }),
  };
  return {
    sandboxId,
    spec,
    credentials,
    sandboxSelection: { ...sandboxSelection, containment },
    ...(metadata.environment ? { environment: metadata.environment } : {}),
    ...(metadata.profile?.resolvedProfileId
      ? { profileId: metadata.profile.resolvedProfileId }
      : {}),
  };
}
