import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { SessionAttachPayload } from '../shared/sandbox-control-protocol.js';
import { materializeMcpServers, openMcpServers } from '../mcp-config.js';
import type { EnvelopeKeys } from '../kms-envelope.js';
import type { MCPServerConfig } from '../persistence/types.js';
import { codeReviewIdFromCallbackTarget } from '../router/schemas.js';
import { CONTROL_RUNTIME_RESERVED_ENV_VARS } from '../shared/runtime-environment.js';
import { readProfileBundle } from '../session-profile.js';
import { getSessionWorkspacePath } from '../workspace.js';

function rejectReservedControlRuntimeEnvironment(
  environment: Record<string, unknown> | undefined
): void {
  if (!environment) return;
  for (const key of CONTROL_RUNTIME_RESERVED_ENV_VARS) {
    if (Object.hasOwn(environment, key)) {
      throw new Error(`Reserved control runtime environment variable: ${key}`);
    }
  }
}

export function validateControlSessionOptions(metadata: Pick<SessionMetadata, 'profile'>): void {
  const profile = readProfileBundle(metadata);
  rejectReservedControlRuntimeEnvironment(profile.envVars);
  rejectReservedControlRuntimeEnvironment(profile.encryptedSecrets);
}

function gitFromMetadata(
  metadata: SessionMetadata
): NonNullable<SessionAttachPayload['git']> | undefined {
  const repository = metadata.repository;
  if (!repository) return undefined;
  if (repository.type === 'github') {
    return {
      url: `https://github.com/${repository.repo}.git`,
      platform: 'github',
      ...(repository.token ? { token: repository.token } : {}),
    };
  }
  return {
    url: repository.url,
    ...(repository.type === 'gitlab'
      ? { platform: 'gitlab' as const }
      : repository.type === 'bitbucket'
        ? { platform: 'bitbucket' as const }
        : repository.platform
          ? { platform: repository.platform }
          : {}),
    ...('token' in repository && repository.token ? { token: repository.token } : {}),
  };
}

export function isReadOnlyBitbucketReview(
  metadata: Pick<SessionMetadata, 'identity' | 'repository' | 'callback'>
): boolean {
  if (metadata.identity.createdOnPlatform !== 'code-review') return false;
  if (metadata.repository?.type !== 'bitbucket') return false;
  return codeReviewIdFromCallbackTarget(metadata.callback?.target) !== null;
}

/**
 * Opens the profile MCP secrets a session attaches, legacy RSA or KMS. A read-only Bitbucket
 * review attaches no profile MCP, so it opens nothing.
 */
export async function openSessionMcpServers(
  metadata: SessionMetadata,
  keys: EnvelopeKeys
): Promise<Record<string, MCPServerConfig> | undefined> {
  const servers = readProfileBundle(metadata).mcpServers;
  if (
    isReadOnlyBitbucketReview(metadata) ||
    servers === undefined ||
    Object.keys(servers).length === 0
  )
    return undefined;
  return openMcpServers(servers, keys);
}

/**
 * `openedMcpServers` is `openSessionMcpServers` of the same metadata. Without it, only plaintext
 * MCP values can be attached and an encrypted value fails as `key_unavailable`.
 */
export function buildSessionAttachPayload(
  metadata: SessionMetadata,
  preparation?: SessionAttachPayload['preparation'],
  openedMcpServers?: Record<string, MCPServerConfig>
): SessionAttachPayload {
  const directory =
    metadata.workspace?.workspacePath ??
    getSessionWorkspacePath(
      metadata.identity.orgId,
      metadata.identity.userId,
      metadata.identity.sessionId
    );
  const git = gitFromMetadata(metadata);
  const observedBranch = metadata.workspace?.observedBranchName;
  const requestedBranch = metadata.repository?.upstreamBranch;
  const branch = observedBranch ?? metadata.workspace?.branchName ?? requestedBranch;
  const branchMode =
    observedBranch !== undefined && branch === observedBranch
      ? ('observed' as const)
      : branch === undefined
        ? metadata.finalization?.autoBranch === false
          ? ('default' as const)
          : undefined
        : metadata.workspace?.branchName === branch && requestedBranch === undefined
          ? ('working' as const)
          : undefined;
  const expectedHeadSha =
    metadata.repository?.type === 'github' ? metadata.repository.expectedHeadSha : undefined;
  const profile = readProfileBundle(metadata);
  const readOnlyBitbucketReview = isReadOnlyBitbucketReview(metadata);
  validateControlSessionOptions(metadata);
  const env = {
    ...(!readOnlyBitbucketReview ? (profile.envVars ?? {}) : {}),
    ...(metadata.auth.kilocodeToken ? { KILOCODE_TOKEN: metadata.auth.kilocodeToken } : {}),
  };
  rejectReservedControlRuntimeEnvironment(env);
  return {
    directory,
    ...(branch ? { branch } : {}),
    ...(requestedBranch === undefined ? {} : { requestedBranch }),
    ...(branchMode ? { branchMode } : {}),
    ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
    ...(metadata.repository?.baseBranch === undefined
      ? {}
      : { baseBranch: metadata.repository.baseBranch }),
    ...(metadata.repository?.baseSha === undefined ? {} : { baseSha: metadata.repository.baseSha }),
    ...(metadata.auth.kiloSessionId ? { snapshotIdentity: metadata.auth.kiloSessionId } : {}),
    ...(git ? { git } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(!readOnlyBitbucketReview && profile.mcpServers && Object.keys(profile.mcpServers).length > 0
      ? { mcp: materializeMcpServers(openedMcpServers ?? profile.mcpServers) }
      : {}),
    ...(profile.setupCommands?.length ? { setupCommands: profile.setupCommands } : {}),
    ...(profile.startCommands?.length ? { startCommands: profile.startCommands } : {}),
    ...(profile.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: profile.environmentSetupCommandCount }),
    ...(preparation ? { preparation } : {}),
  };
}

export function adaptSessionAttachPayloadForWrapper(
  payload: SessionAttachPayload,
  supportsWorkingBranches: boolean,
  supportsGitAuthor = false
): SessionAttachPayload {
  let adapted = payload;
  if (!supportsWorkingBranches && adapted.branchMode === 'working') {
    const { branch: _branch, branchMode: _branchMode, ...legacyPayload } = adapted;
    adapted = legacyPayload;
  }
  if (!supportsGitAuthor && adapted.git?.author) {
    const { author: _author, ...git } = adapted.git;
    adapted = { ...adapted, git };
  }
  if (adapted.mcp) adapted = { ...adapted, runtimeIsolation: 'per-session' };
  return adapted;
}
