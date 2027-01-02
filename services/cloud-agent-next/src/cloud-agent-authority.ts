import { z } from 'zod';
import * as contracts from '@kilocode/session-ingest-contracts';
import {
  CloudAgentAuthoritySchema,
  cloudAgentAuthorityProcedure,
  validateCloudAgentAuthorityRequest,
  workspaceAnchorSessionId,
  type CloudAgentAuthority,
} from '@kilocode/worker-utils/cloud-agent-authority';
import { environmentSetupClaimSchema } from '@kilocode/worker-utils/environment-setup-authority';
import { egressModeSchema } from '@kilocode/worker-utils/egress-allowlist';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import {
  RuntimeAuthorizationSchema,
  type RuntimeAuthorization,
} from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  WorkspaceParentBindingSchema,
  type WorkspaceParentBinding,
} from '@kilocode/worker-utils/workspace-sidebar-grant';
import { backendUrlForSandbox } from './kilo/kilo-targets.js';
import {
  CLOUD_AGENT_MCP_URL,
  controlPlaneCloudAgentMcpUrlSchema,
} from './shared/control-plane-protocol.js';
import { environmentReferenceSchema } from './environment-build/reference.js';
import { PrepareSessionSharedFields, clientProvenanceSchema } from './router/schemas.js';
import { SessionProfileBundleSchema } from './persistence/schemas.js';
import {
  isLegacySharedSandboxWorkspace,
  type SessionMetadata,
} from './persistence/session-metadata.js';

export const CLOUD_AGENT_PARENT_AUTHORITY_DENIED = 'Cloud Agent parent authority denied';

export { CLOUD_AGENT_MCP_URL };

export const workspaceSessionIdSchema = contracts.cloudAgentSessionIdSchema;

/** The workspace a route or chat belongs to, as the Sandbox DO sees it. */
export type WorkspaceMcpBinding = {
  workspaceSessionId: string;
  worktreeId: string | null;
  ownerId: string;
  organizationId: string | null;
};

/**
 * The canonical workspace ID. A worktree is named after the UUID of the chat
 * that created it, so `worktree_<uuid>` maps to `workspace_<uuid>` for the
 * whole workspace's life, including after that chat is deleted. A session
 * without a worktree is its own workspace. The ID names the workspace; it never
 * selects a chat whose authorization grants anything.
 */
export function workspaceSessionIdForScope(
  scopeId: string | null | undefined,
  sessionId: string
): string | undefined {
  return scopeId?.startsWith(contracts.WORKTREE_ID_PREFIX)
    ? workspaceAnchorSessionId(scopeId)
    : sessionId;
}

export function workspaceSessionIdForMetadata(metadata: SessionMetadata): string | undefined {
  return workspaceSessionIdForScope(metadata.workspace?.worktreeId, metadata.identity.sessionId);
}

/** Whether this chat created its workspace: the only chat a workspace record is seeded from. */
export function isWorkspaceAnchorMetadata(metadata: SessionMetadata | null): boolean {
  if (metadata === null) return false;
  return workspaceSessionIdForMetadata(metadata) === metadata.identity.sessionId;
}

export const workspaceEgressSchema = z
  .object({
    egressMode: egressModeSchema,
    egressAllowlist: z.array(z.string()).optional(),
    egressAudit: z.literal(true).optional(),
  })
  .strict();

const workspaceSpawnConfigurationSchema = z.object({
  profile: SessionProfileBundleSchema.optional(),
  environment: environmentReferenceSchema.optional(),
});
export type WorkspaceSpawnConfiguration = z.infer<typeof workspaceSpawnConfigurationSchema>;

export const workspaceSpawnContextSchema = z.object({
  token: z.string(),
  createdOnPlatform: z.string().optional(),
  egress: workspaceEgressSchema.optional(),
  configuration: workspaceSpawnConfigurationSchema.optional(),
  environmentSetup: environmentSetupClaimSchema.optional(),
});
export type WorkspaceSpawnContext = z.infer<typeof workspaceSpawnContextSchema>;

/**
 * The workspace's own Cloud Agent authority. It is bound to the canonical
 * workspace ID, owner and organization, and carries its own runtime
 * delegation and revocation state, independent of any chat's authorization.
 */
export const WorkspaceAuthorityRecordSchema = z
  .object({
    version: z.literal(1),
    workspaceSessionId: workspaceSessionIdSchema,
    worktreeId: contracts.cloudAgentWorktreeIdSchema.nullable(),
    ownerId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    createdOnPlatform: z.string().optional(),
    egress: workspaceEgressSchema.optional(),
    spawnConfiguration: workspaceSpawnConfigurationSchema.optional(),
    environmentSetup: environmentSetupClaimSchema.optional(),
    authorization: RuntimeAuthorizationSchema,
    sidebarParent: WorkspaceParentBindingSchema.optional(),
    establishedAt: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (
      record.authorization.resourceKind !== 'cloud-agent-next' ||
      record.authorization.resourceId !== record.workspaceSessionId ||
      record.authorization.userId !== record.ownerId ||
      (record.authorization.organizationId ?? null) !== record.organizationId ||
      (record.sidebarParent !== undefined &&
        (record.sidebarParent.authorizationId !== record.authorization.id ||
          record.sidebarParent.workspaceSessionId !== record.workspaceSessionId ||
          record.sidebarParent.ownerId !== record.ownerId ||
          record.sidebarParent.organizationId !== record.organizationId ||
          record.sidebarParent.worktreeId !== record.worktreeId)) ||
      (record.worktreeId !== null &&
        workspaceSessionIdForScope(record.worktreeId, record.workspaceSessionId) !==
          record.workspaceSessionId)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Workspace authority binding mismatch' });
    }
  });

export type WorkspaceAuthorityRecord = z.infer<typeof WorkspaceAuthorityRecordSchema>;

/**
 * The workspace's identity before any chat established its authority. A
 * workspace-first sandbox records this so the first attached chat can prove it
 * is the same workspace. It carries no runtime authorization and grants no
 * child launch or MCP authority.
 */
export const WorkspaceIdentityRecordSchema = z
  .object({
    version: z.literal(1),
    workspaceSessionId: workspaceSessionIdSchema,
    worktreeId: contracts.cloudAgentWorktreeIdSchema.nullable(),
    ownerId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    establishedAt: z.number().int().nonnegative(),
  })
  .strict()
  .superRefine((record, ctx) => {
    if (
      record.worktreeId !== null &&
      workspaceSessionIdForScope(record.worktreeId, record.workspaceSessionId) !==
        record.workspaceSessionId
    ) {
      ctx.addIssue({ code: 'custom', message: 'Workspace identity binding mismatch' });
    }
  });

export type WorkspaceIdentityRecord = z.infer<typeof WorkspaceIdentityRecordSchema>;

export const workspacePrincipalSchema = z
  .object({
    ownerId: z.string().min(1),
    organizationId: z.string().min(1).nullable(),
    worktreeId: contracts.cloudAgentWorktreeIdSchema,
  })
  .strict();

export type WorkspacePrincipal = z.infer<typeof workspacePrincipalSchema>;

export type WorkspaceChildEntry = {
  cloudAgentSessionId: string;
  initialMessageId?: string;
  worktreeId?: string;
};

/**
 * A child registry entry returned by the workspace. `lineageVerified` is only
 * present when the persisted lineage was verified against the workspace's
 * stored authority, never for an unverified discovery hint.
 */
export type WorkspaceListedChildEntry = WorkspaceChildEntry & { lineageVerified?: true };

/** What the creating chat hands its workspace once: authorization and legacy child hints. */
export type WorkspaceAuthoritySeed = {
  metadata: SessionMetadata;
  authorization: unknown;
  sidebarParent?: WorkspaceParentBinding;
  children: WorkspaceChildEntry[];
};
export type WorkspaceEgress = z.infer<typeof workspaceEgressSchema>;

/** The network policy a workspace records from the chat that created it. */
export function workspaceEgressFromMetadata(
  metadata: SessionMetadata
): WorkspaceEgress | undefined {
  const workspace = metadata.workspace;
  if (workspace?.egressMode !== 'allowlist' && workspace?.egressAudit !== true) return undefined;
  return {
    egressMode: workspace.egressMode ?? 'unrestricted',
    ...(workspace.egressMode === 'allowlist'
      ? { egressAllowlist: workspace.egressAllowlist ?? [] }
      : {}),
    ...(workspace.egressAudit === true ? { egressAudit: true as const } : {}),
  };
}

/**
 * The record a workspace adopts once from the chat that created it. The
 * authorization is copied as stored, including an expired or revoked state, so
 * adoption never restores anything the creating chat had lost. Adopting it
 * keeps grants issued before the workspace owned its authority valid until
 * their own expiry.
 */
export function workspaceAuthorityFromAnchor(
  seed: {
    metadata: SessionMetadata;
    authorization: unknown;
    sidebarParent?: WorkspaceParentBinding;
  },
  now: number
): WorkspaceAuthorityRecord | undefined {
  const { metadata } = seed;
  if (
    !isWorkspaceAnchorMetadata(metadata) ||
    metadata.auth.factoryGrantId !== undefined ||
    metadata.allowSubagentSessions !== true ||
    isLegacySharedSandboxWorkspace(metadata.workspace)
  ) {
    return undefined;
  }
  const authorization = RuntimeAuthorizationSchema.safeParse(seed.authorization);
  if (!authorization.success) return undefined;
  const setup = metadata.environmentSetup;
  const record = WorkspaceAuthorityRecordSchema.safeParse({
    version: 1,
    workspaceSessionId: metadata.identity.sessionId,
    worktreeId: metadata.workspace?.worktreeId ?? null,
    ownerId: metadata.identity.userId,
    organizationId: metadata.identity.orgId ?? null,
    ...(metadata.identity.createdOnPlatform === undefined
      ? {}
      : { createdOnPlatform: metadata.identity.createdOnPlatform }),
    ...(workspaceEgressFromMetadata(metadata) === undefined
      ? {}
      : { egress: workspaceEgressFromMetadata(metadata) }),
    ...(setup === undefined
      ? { spawnConfiguration: { profile: metadata.profile, environment: metadata.environment } }
      : {}),
    ...(setup?.role === 'setup'
      ? { environmentSetup: { runId: setup.runId, environmentId: setup.environmentId } }
      : {}),
    authorization: authorization.data,
    ...(seed.sidebarParent === undefined ? {} : { sidebarParent: seed.sidebarParent }),
    establishedAt: now,
  });
  return record.success ? record.data : undefined;
}

export type WorkspaceAuthorityUnavailableReason =
  | 'stored_authorization_revoked'
  | 'delegation_expired';

export function workspaceAuthorityUnavailableReason(
  record: WorkspaceAuthorityRecord,
  now: number
): WorkspaceAuthorityUnavailableReason | undefined {
  if (record.authorization.state !== 'active') return 'stored_authorization_revoked';
  // Credentials carry whole seconds, so a delegation in its last second is already spent.
  if (workspaceAuthorityScope(record).expiresAt * 1000 <= now) return 'delegation_expired';
  return undefined;
}

export function workspaceAuthorityScope(record: WorkspaceAuthorityRecord): CloudAgentAuthority {
  return {
    version: 1,
    ownerId: record.ownerId,
    parentSessionId: record.workspaceSessionId,
    organizationId: record.organizationId,
    authorizationId: record.authorization.id,
    expiresAt: Math.floor(Date.parse(record.authorization.delegationExpiresAt) / 1000),
    ...(record.environmentSetup === undefined ? {} : { environmentSetup: record.environmentSetup }),
  };
}

function hasWorkspaceAuthorityMismatch(
  record: WorkspaceAuthorityRecord,
  scope: CloudAgentAuthority
): boolean {
  return (
    scope.parentSessionId !== record.workspaceSessionId ||
    scope.ownerId !== record.ownerId ||
    scope.organizationId !== record.organizationId ||
    scope.authorizationId !== record.authorization.id ||
    scope.environmentSetup?.runId !== record.environmentSetup?.runId ||
    scope.environmentSetup?.environmentId !== record.environmentSetup?.environmentId ||
    scope.expiresAt * 1000 > Date.parse(record.authorization.delegationExpiresAt)
  );
}

/**
 * The stored part of every authority check: the presented authority names this
 * workspace's current authorization, which is active and unexpired. Live
 * owner, organization and device-session checks follow in the caller.
 */
export function assertWorkspaceAuthority(
  record: WorkspaceAuthorityRecord | undefined,
  authority: unknown,
  now = Date.now()
): asserts record is WorkspaceAuthorityRecord {
  const scope = CloudAgentAuthoritySchema.safeParse(authority);
  if (
    record === undefined ||
    !scope.success ||
    hasWorkspaceAuthorityMismatch(record, scope.data) ||
    workspaceAuthorityUnavailableReason(record, now) !== undefined ||
    scope.data.expiresAt * 1000 <= now
  ) {
    throw new Error(CLOUD_AGENT_PARENT_AUTHORITY_DENIED);
  }
}

export function matchesWorkspaceMcpBinding(
  record: WorkspaceAuthorityRecord,
  binding: WorkspaceMcpBinding
): boolean {
  return (
    binding.workspaceSessionId === record.workspaceSessionId &&
    binding.worktreeId === record.worktreeId &&
    binding.ownerId === record.ownerId &&
    binding.organizationId === record.organizationId
  );
}

/** Names the setting in logs and errors. Its value can hold a private URL, so it is never logged. */
export const CLOUD_AGENT_MCP_URL_OVERRIDE_KEY = 'CLOUD_AGENT_MCP_URL_OVERRIDE';
export const INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE = `${CLOUD_AGENT_MCP_URL_OVERRIDE_KEY} is not a Cloud Agent MCP URL the sandbox accepts`;

/**
 * The MCP URL the sandbox receives. Unset uses production. A set value must
 * match the prepare frame schema after the sandbox host rewrite; otherwise
 * this returns null and the caller fails with `invalid_configuration`, because
 * a frame with that URL can never parse.
 */
export function resolveCloudAgentMcpUrl(override?: string): string | null {
  if (!override) return CLOUD_AGENT_MCP_URL;
  const url = controlPlaneCloudAgentMcpUrlSchema.safeParse(backendUrlForSandbox(override));
  return url.success ? url.data : null;
}

/** Signs the workspace MCP credential. Its lifetime ends with the workspace delegation. */
export async function signWorkspaceMcpGrant(input: {
  record: WorkspaceAuthorityRecord;
  pepper: string | null;
  secret: string;
  mcpUrl?: string;
  now: number;
}): Promise<{ url: string; token: string; expiresAt: number }> {
  const url = resolveCloudAgentMcpUrl(input.mcpUrl);
  if (url === null) throw new Error(INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE);
  const scope = workspaceAuthorityScope(input.record);
  const issuedAt = Math.floor(input.now / 1000);
  const { token } = await signModernKiloToken({
    userId: scope.ownerId,
    pepper: input.pepper,
    secret: input.secret,
    expiresInSeconds: scope.expiresAt - issuedAt,
    audience: 'kilo-api',
    tokenPurpose: 'delegated-workload',
    credentialExchange: false,
    env: input.record.authorization.env,
    extra: {
      ...(scope.organizationId === null ? {} : { organizationId: scope.organizationId }),
      cloudAgentAuthority: scope,
    },
    now: new Date(issuedAt * 1000),
  });
  return { url, token, expiresAt: scope.expiresAt };
}

/**
 * A runtime authorization for a direct child or a new chat in this workspace.
 * It inherits the workspace's bindings and never outlives its delegation.
 *
 * `resourceId` must be a session id this service allocated (`workspace_` plus a
 * UUID); the caller parses it with `workspaceSessionIdSchema` at the Durable
 * Object RPC boundary before calling this function. The child registry entry
 * that records parent lineage is written only after this authorization is
 * issued, so this function cannot consult it.
 */
export function deriveWorkspaceRuntimeAuthorization(
  record: WorkspaceAuthorityRecord,
  resourceId: string,
  now: number
): RuntimeAuthorization {
  if (!contracts.isControlPlaneSessionId(resourceId) || resourceId === record.workspaceSessionId) {
    throw new Error('Cloud Agent delegation requires an independent workspace session');
  }
  return RuntimeAuthorizationSchema.parse({
    ...record.authorization,
    id: crypto.randomUUID(),
    resourceId,
    issuedAt: new Date(now).toISOString(),
  });
}

const workerPreparationMetadataSchema = z
  .object({
    platform: PrepareSessionSharedFields.platform,
    gitUrl: PrepareSessionSharedFields.gitUrl,
    bitbucketWorkspaceUuid: PrepareSessionSharedFields.bitbucketWorkspaceUuid,
    bitbucketRepositoryUuid: PrepareSessionSharedFields.bitbucketRepositoryUuid,
    createdOnPlatform: z.enum(['cloud-agent', 'cloud-agent-web']).optional(),
    githubAccessPurpose: PrepareSessionSharedFields.githubAccessPurpose,
    clientProvenance: clientProvenanceSchema.extract(['browser', 'mobile']).optional(),
    kilocodeOrganizationId: PrepareSessionSharedFields.kilocodeOrganizationId,
    githubIntegrationId: PrepareSessionSharedFields.githubIntegrationId,
    // These fields are resolved by the web app, not accepted by the scoped MCP tool.
    stackOnWorktreeId: z.never().optional(),
    baseBranch: PrepareSessionSharedFields.baseBranch,
    baseSha: PrepareSessionSharedFields.baseSha,
    parentWorktreeId: PrepareSessionSharedFields.parentWorktreeId,
  })
  .passthrough();

export function validateScopedWorkerPreparation(authority: CloudAgentAuthority, rawInput: unknown) {
  const parsed = workerPreparationMetadataSchema.parse(rawInput);
  const hasBase = parsed.baseBranch !== undefined || parsed.baseSha !== undefined;
  if (
    parsed.parentWorktreeId === undefined
      ? hasBase
      : parsed.baseBranch === undefined || parsed.baseSha === undefined
  ) {
    throw new Error('Stacked preparation requires a parent worktree, base branch, and base commit');
  }
  const input = { ...parsed };
  for (const key of Object.keys(workerPreparationMetadataSchema.shape)) delete input[key];
  const hasGithubRepo = input.githubRepo !== undefined;
  if (hasGithubRepo && parsed.platform !== undefined && parsed.platform !== 'github') {
    throw new Error('Repository source does not match the declared platform');
  }
  if (parsed.gitUrl !== undefined && parsed.platform === 'github') {
    throw new Error('Repository source does not match the declared platform');
  }
  const gitUrl = parsed.gitUrl === undefined ? undefined : new URL(parsed.gitUrl);
  const repository =
    gitUrl === undefined
      ? {}
      : parsed.platform === 'gitlab'
        ? { gitlabProject: gitUrl.pathname.slice(1).replace(/\.git$/i, '') }
        : parsed.platform === 'bitbucket'
          ? {
              bitbucketRepo: {
                fullName: gitUrl.pathname.slice(1).replace(/\.git$/i, ''),
                workspaceUuid: parsed.bitbucketWorkspaceUuid,
                repositoryUuid: parsed.bitbucketRepositoryUuid,
              },
            }
          : { publicRepoUrl: parsed.gitUrl };
  const organization =
    parsed.kilocodeOrganizationId === undefined
      ? {}
      : { organizationId: parsed.kilocodeOrganizationId };
  const procedure = cloudAgentAuthorityProcedure(authority);
  if (parsed.parentWorktreeId !== undefined && (hasGithubRepo || parsed.gitUrl !== undefined)) {
    validateCloudAgentAuthorityRequest(authority, procedure, {
      ...input,
      ...repository,
      ...organization,
    });
  }
  if (parsed.parentWorktreeId !== undefined) {
    delete input.githubRepo;
    return validateCloudAgentAuthorityRequest(authority, procedure, {
      ...input,
      stackOnWorktreeId: parsed.parentWorktreeId,
      ...organization,
    });
  }
  return validateCloudAgentAuthorityRequest(authority, procedure, {
    ...input,
    ...repository,
    ...organization,
  });
}
