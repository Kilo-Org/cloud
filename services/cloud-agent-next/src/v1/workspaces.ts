import { TRPCError } from '@trpc/server';
import { isTransientDurableObjectFailure, readBoundedBody } from '@kilocode/worker-utils';
import { and, desc, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { cloud_agent_worktrees, cli_sessions_v2 } from '@kilocode/db/schema';
import { hashToSandboxId } from '../sandbox-id.js';
import { getV1WorkspaceControl } from './workspace-peer.js';
import { getWorkspaceStub } from '../control-plane/workspace/workspace-stub.js';
import { getPgDb } from '../db/pg.js';
import { gitTokenRpcAuth } from '../services/git-token-rpc-auth.js';
import { mergeExplicitProfileConfiguration } from '@kilocode/cloud-agent-profile';
import { parseGitLabCloneUrl } from '@kilocode/worker-utils/gitlab-url';
import { logControlDiagnostic } from '../sandbox-control/diagnostics.js';
import {
  cloudAgentWorktreeIdSchema as WorktreeIdSchema,
  cloudAgentWorktreeLocationSchema,
  CONTROL_PLANE_SESSION_PREFIX as SESSION_PREFIX,
  MAX_GIT_BRANCH_LENGTH,
  WORKTREE_ID_PREFIX as WT,
  workspaceAnchorSessionId,
} from '@kilocode/session-ingest-contracts';
import {
  hasWorkspaceLayers,
  workspaceEnvironmentId,
  workspaceIdleTimeoutMs,
  type IsolatedRepositoryAuthority,
  type WorkspaceSpecPayload,
} from '../control-plane/sandbox/workspace-spec.js';
import type {
  ControlPlaneRequestError,
  SandboxPrepareCredentials,
  SandboxPrepareSpec,
} from '../shared/control-plane-protocol.js';
import { sandboxAllocationSchema } from '@kilocode/worker-utils/sandbox-allocation';
import { SandboxProviderBindingSchema } from '../sandbox-provider-binding.js';
import type { Env } from '../types.js';
import { assertFactorySandbox } from './factory-workflow.js';
import type { V1Auth } from './auth.js';
import {
  publicProviderForWorktreeProvider,
  sizeOf,
  worktreeProviderOf,
} from '../sandbox-v1-catalog.js';
import type { V1Provider, V1Size, V1WorkspaceRow } from './admission.js';
import {
  assertWorkspaceEntitled,
  loadWorkspaceDeletionForOwner,
  loadWorkspaceForOwner,
  sandboxWorkspaceFields,
  uncachedRead,
  sandboxOwnerScope,
  resolvePlacement as resolveV1Placement,
} from './admission.js';
import type {
  SandboxGitCredential,
  SandboxLayerDeps,
  SandboxLayers,
  SandboxRepositoryInput,
  SandboxRepositoryRequest,
} from './sandbox-layers.js';
import {
  environmentOwner,
  loadSandboxEnvironment,
  resolveSandboxLayers,
  samePinnedEnvironment,
} from './sandbox-layers.js';
import { V1Failure, conflict, forbidden, invalid, notFound, unavailable } from './errors.js';
import { sessionIngest } from '../session-ingest-auth.js';
import { ScmCapabilityIssueError } from '../scm-broker/failure.js';
import { cloudAgentEnvelopeKeys, openStoredSecrets } from '../kms-envelope.js';
import {
  FINAL_SANDBOX_ERROR_CODES,
  SANDBOX_ERROR_CODES,
  type SandboxErrorCode,
  type SandboxInfo,
} from './schemas.js';
import type { V1WorkspaceControl, V1WorkspaceSummary } from './workspace-peer.js';

/**
 * How long one step of a create or wake (a layer resolution or a Durable Object call) may take
 * before the client is told to retry. Each step gets its own budget, not the whole request.
 */
const CREATE_TIMEOUT_MS = 25_000;

/** The public id of a sandbox is its worktree UUID; the prefixes stay internal. */
export function publicSandboxId(worktreeId: string): string {
  return worktreeId.startsWith(WT) ? worktreeId.slice(WT.length) : worktreeId;
}

function worktreeIdOf(id: string): string | null {
  const candidate = id.startsWith(WT) ? id : `${WT}${id.replace(/^sbx_/, '')}`;
  return WorktreeIdSchema.safeParse(candidate).success ? candidate : null;
}

export function sandboxIdForWorktree(worktreeId: string) {
  return hashToSandboxId(worktreeId, 'ses');
}

function deletionStateOf(row: V1WorkspaceRow): 'active' | 'deleting' | 'deleted' {
  if (row.deletionCompletedAt != null) return 'deleted';
  return row.deletionStartedAt === null ? 'active' : 'deleting';
}

function publicTimestamp(value: string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

/** Projects the persisted specification and passive runtime status. */
export function sandboxInfo(row: V1WorkspaceRow, runtime: V1WorkspaceSummary | null): SandboxInfo {
  const workspace = runtime?.workspace ?? null;
  const spec = workspace?.spec;
  const idleTimeoutMs = workspaceIdleTimeoutMs(workspace);
  const deletionState = deletionStateOf(row);
  return {
    id: publicSandboxId(row.worktreeId),
    status: deletionState === 'deleted' ? 'deleted' : statusFromRuntime(runtime),
    provider: spec?.provider ?? null,
    size: sizeOf(spec?.allocation ?? null),
    persistence:
      spec === undefined
        ? null
        : spec.provider === 'vercel' || spec.repositoryPolicy === 'isolated-read-only'
          ? 'ephemeral'
          : 'durable',
    workspaceMode: spec?.mode ?? null,
    ...(spec?.repositoryPolicy === undefined ? {} : { repositoryPolicy: spec.repositoryPolicy }),
    repositories: repositoriesFromRuntime(runtime, row.gitUrl),
    label: spec?.label ?? null,
    environmentId: workspaceEnvironmentId(spec),
    profileId: spec?.profileId ?? null,
    idleTimeoutSeconds: idleTimeoutMs === null ? null : idleTimeoutMs / 1000,
    createdAt: publicTimestamp(row.createdAt),
    updatedAt: publicTimestamp(row.updatedAt),
    deletionState,
    errorCode: publicErrorCode(runtime?.workspace?.lastError ?? null),
  };
}

function publicErrorCode(lastError: string | null): SandboxErrorCode | null {
  if (lastError === null) return null;
  return SANDBOX_ERROR_CODES.find(code => code === lastError) ?? 'prepare_failed';
}

function statusFromRuntime(runtime: V1WorkspaceSummary | null): SandboxInfo['status'] {
  if (runtime === null) return 'unknown';
  if (runtime.workspace?.desiredState === 'deleted') return 'deleted';
  if (runtime.workspace?.lastError && runtime.workspace.lastError !== 'quota_exceeded') {
    return 'failed';
  }
  if (runtime.workspace?.desiredState === 'preparing') return 'starting';
  switch (runtime.status) {
    case 'active':
      return 'running';
    case 'sleeping':
      return 'stopped';
    case 'starting':
      return 'starting';
    case 'stopping':
      return 'stopping';
    case 'error':
      return 'failed';
    case 'unreachable':
      return 'unreachable';
    default:
      return 'unknown';
  }
}

export type SandboxHandle = {
  row: V1WorkspaceRow;
  control: V1WorkspaceControl;
  status: SandboxInfo['status'];
  sandboxId: Awaited<ReturnType<typeof sandboxIdForWorktree>>;
  runtime: V1WorkspaceSummary | null;
  /** True when the Durable Object summary could not be read; the runtime value is then unknown. */
  summaryUnavailable: boolean;
};

/** Resolves one sandbox for its exact owner and tenant; any other caller sees `404`. */
export async function requireSandbox(
  env: Env,
  auth: Pick<V1Auth, 'principal' | 'factory'>,
  id: string,
  action: 'use' | 'cleanup' = 'use'
): Promise<SandboxHandle> {
  const worktreeId = worktreeIdOf(id);
  if (worktreeId === null) throw notFound('No such sandbox');
  const row = await loadWorkspaceForOwner(env, auth.principal, worktreeId);
  if (row === null || row.deletionCompletedAt !== null) throw notFound('No such sandbox');
  const deleting = row.deletionStartedAt !== null && action !== 'cleanup';
  if (!auth.factory && deleting) {
    throw new V1Failure(409, 'workspace_deleting', 'The sandbox is being deleted');
  }
  const sandboxId = await sandboxIdForWorktree(worktreeId);
  const control = getV1WorkspaceControl(env, sandboxId);
  const summary = await readSummary(control, row);
  if (auth.factory) {
    if (summary.unavailable)
      throw unavailable('workspace_unavailable', 'The workspace is unavailable', 2);
    assertFactorySandbox(auth.factory, summary.runtime?.workspace?.spec);
    if (deleting) {
      throw new V1Failure(409, 'workspace_deleting', 'The sandbox is being deleted');
    }
  }
  return {
    row,
    control,
    sandboxId,
    status: statusFromRuntime(summary.runtime),
    runtime: summary.runtime,
    summaryUnavailable: summary.unavailable,
  };
}

type RefreshedSandbox = { handle: SandboxHandle; deletionChecked: boolean };

async function readDeletionForRefresh(
  env: Env,
  auth: Pick<V1Auth, 'principal' | 'factory'>,
  handle: SandboxHandle,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted();
  const deletion = await loadWorkspaceDeletionForOwner(env, auth.principal, handle.row.worktreeId);
  signal?.throwIfAborted();
  if (deletion === null || deletion.deletionCompletedAt !== null) {
    throw notFound('No such sandbox');
  }
  const deleting = deletion.deletionStartedAt !== null;
  if (!auth.factory && deleting) {
    throw new V1Failure(409, 'workspace_deleting', 'The sandbox is being deleted');
  }
  return deleting;
}

async function refreshSandboxInternal(
  env: Env,
  auth: Pick<V1Auth, 'principal' | 'factory'>,
  handle: SandboxHandle,
  signal: AbortSignal | undefined,
  checkDeletion: boolean
): Promise<RefreshedSandbox> {
  signal?.throwIfAborted();
  let deleting = false;
  if (checkDeletion) {
    deleting = await readDeletionForRefresh(env, auth, handle, signal);
  }
  let summary: Awaited<ReturnType<typeof readSummary>>;
  try {
    summary = await readSummary(handle.control, handle.row);
  } catch (error) {
    if (!checkDeletion) await readDeletionForRefresh(env, auth, handle, signal);
    throw error;
  }
  signal?.throwIfAborted();
  const status = statusFromRuntime(summary.runtime);
  const needsDeletionCheck =
    status === 'running' ||
    status === 'failed' ||
    summary.runtime?.workspace?.lastError === 'quota_exceeded' ||
    summary.runtime?.workspace?.desiredState === 'deleted' ||
    (auth.factory !== undefined && summary.unavailable);
  let deletionChecked = checkDeletion;
  if (!deletionChecked && needsDeletionCheck) {
    deleting = await readDeletionForRefresh(env, auth, handle, signal);
    deletionChecked = true;
  }
  if (auth.factory) {
    if (summary.unavailable) {
      throw unavailable('workspace_unavailable', 'The workspace is unavailable', 2);
    }
    assertFactorySandbox(auth.factory, summary.runtime?.workspace?.spec);
    if (deleting) {
      throw new V1Failure(409, 'workspace_deleting', 'The sandbox is being deleted');
    }
  }
  if (summary.runtime?.workspace?.desiredState === 'deleted') {
    throw new V1Failure(409, 'workspace_deleting', 'The sandbox is being deleted');
  }
  return {
    handle: {
      ...handle,
      status,
      runtime: summary.runtime,
      summaryUnavailable: summary.unavailable,
    },
    deletionChecked,
  };
}

/**
 * Re-reads readiness through the existing authorized handle. The caller already verified ownership,
 * so only the durable deletion intent and the Durable Object summary are read: no full ownership
 * row, worktree id parsing or stub lookup is repeated while a wake is in progress. The lightweight
 * deletion read catches worktree deletions that started in Postgres and never tombstoned the DO.
 */
export async function refreshSandbox(
  env: Env,
  auth: Pick<V1Auth, 'principal' | 'factory'>,
  handle: SandboxHandle,
  signal?: AbortSignal
): Promise<SandboxHandle> {
  const refreshed = await refreshSandboxInternal(env, auth, handle, signal, true);
  return refreshed.handle;
}

/**
 * The `Prefer: wait` variant of a readiness refresh. It may skip the origin deletion-intent read
 * between scheduled checks, but still performs a fresh read before returning ready compute, a start
 * failure, a deletion tombstone or a factory refusal that depends on it.
 */
export async function refreshSandboxForWait(
  env: Env,
  auth: Pick<V1Auth, 'principal' | 'factory'>,
  handle: SandboxHandle,
  signal: AbortSignal | undefined,
  checkDeletion: boolean
): Promise<RefreshedSandbox> {
  return await refreshSandboxInternal(env, auth, handle, signal, checkDeletion);
}

/** A summary read failure is not the same answer as a workspace that adopted no spec. */
async function readSummary(
  control: V1WorkspaceControl,
  row: V1WorkspaceRow
): Promise<{ runtime: V1WorkspaceSummary | null; unavailable: boolean }> {
  let runtime: V1WorkspaceSummary;
  try {
    runtime = await control.getV1WorkspaceSummary();
  } catch {
    return { runtime: null, unavailable: true };
  }
  const workspace = runtime.workspace;
  if (workspace == null) return { runtime, unavailable: false };
  if (
    workspace.workspaceId !== row.worktreeId ||
    workspace.contract !== 'sandbox_v1' ||
    workspace.spec.owner.userId !== row.userId ||
    workspace.spec.owner.orgId !== row.orgId
  ) {
    throw forbidden('workspace_not_programmable', 'The workspace identity does not match');
  }
  return { runtime, unavailable: false };
}

/** The sandbox must be running for a mutation that cannot wake it. */
export function requireRunning(handle: SandboxHandle, code = 'sandbox_not_running'): void {
  if (handle.status === 'running') return;
  if (handle.runtime?.workspace?.lastError === 'quota_exceeded') throw quotaExceeded();
  throw new V1Failure(409, code, 'The sandbox is not running', {
    retryable: failedStart(handle)?.final !== true,
    details: { sandbox: sandboxInfo(handle.row, handle.runtime) },
  });
}

/**
 * The public reason a failed start reports, and whether it is final: a final reason fails every
 * later request the same way, so no request is worth retrying.
 */
function failedStart(handle: SandboxHandle): { reason: string | null; final: boolean } | null {
  if (handle.status !== 'failed') return null;
  const reason = publicErrorCode(handle.runtime?.workspace?.lastError ?? null);
  return { reason, final: reason !== null && FINAL_SANDBOX_ERROR_CODES.has(reason) };
}

/**
 * The one terminal outcome of a start attempt, used immediately after a wake and during a
 * `Prefer: wait` poll. Ready compute dispatches; a failed start answers its bounded public reason
 * instead of a generic retryable "starting"; a stopped or still-preparing workspace is pending.
 */
export function startOutcome(handle: SandboxHandle): SandboxHandle | null {
  if (handle.status === 'running') return handle;
  const failure = failedStart(handle);
  if (failure !== null) {
    const { reason, final } = failure;
    throw new V1Failure(409, 'sandbox_start_failed', 'The sandbox did not start', {
      retryable: !final,
      ...(final ? {} : { retryAfterSeconds: 2 }),
      details: { reason, sandbox: sandboxInfo(handle.row, handle.runtime) },
    });
  }
  if (handle.runtime?.workspace?.lastError === 'quota_exceeded') requireRunning(handle);
  return null;
}

/** The platform a recorded Git URL names, for a workspace without an environment. */
function platformOfGitUrl(gitUrl: string | null): string {
  const hostname = gitUrl !== null && URL.canParse(gitUrl) ? new URL(gitUrl).hostname : null;
  return hostname === 'github.com'
    ? 'github'
    : hostname === 'gitlab.com'
      ? 'gitlab'
      : hostname === 'bitbucket.org'
        ? 'bitbucket'
        : 'git';
}

function repositoriesFromRuntime(
  runtime: SandboxHandle['runtime'],
  gitUrl: string | null
): SandboxInfo['repositories'] {
  const spec = runtime?.workspace?.spec;
  if (spec === undefined) return [];
  // An environment records each member's platform with its identity. The row
  // only carries the launch URL, so inferring one platform from it would label
  // every member of a mixed environment as the launch member's platform.
  const environment = spec.environment ?? null;
  const memberPlatforms = new Map<string, string>();
  if (environment !== null) {
    if (environment.repositories !== undefined) {
      for (const member of environment.repositories) {
        memberPlatforms.set(member.repoFullName.toLowerCase(), member.identity.platform);
      }
    }
  }
  const fallback =
    environment !== null && environment.repositories === undefined
      ? environment.repository.platform
      : platformOfGitUrl(gitUrl);
  return spec.repositories.map(repo => ({
    platform: memberPlatforms.get(repo.fullName.toLowerCase()) ?? fallback,
    fullName: repo.fullName,
    branch: repo.branch ?? null,
  }));
}

/**
 * The first preparation input for a fresh workspace. It carries no Git token: the Sandbox DO
 * issues a placeholder for every repository it clones.
 */
function preparePlanFor(input: {
  worktreeId: string;
  layers: SandboxLayers;
  specRevision: number;
  repositoryPolicy?: WorkspaceSpecPayload['repositoryPolicy'];
}): { spec: SandboxPrepareSpec; credentials: SandboxPrepareCredentials } {
  const sessionId = `${SESSION_PREFIX}${input.worktreeId.slice(WT.length)}` as const;
  const layers = input.layers;
  const [launch] = layers.repositories;
  const spec: SandboxPrepareSpec = {
    workspaceId: input.worktreeId as SandboxPrepareSpec['workspaceId'],
    sessionId,
    directory: layers.directory,
    rootAlias: '/workspace',
    mode: layers.mode,
    specRevision: input.specRevision,
    attemptId: crypto.randomUUID(),
    ...(layers.environmentSetupCommandCount === 0
      ? {}
      : { environmentSetupCommandCount: layers.environmentSetupCommandCount }),
    ...(layers.roots === null ? {} : { roots: layers.roots }),
    ...(layers.git !== null && launch !== undefined
      ? {
          git:
            input.repositoryPolicy === 'isolated-read-only'
              ? { ...layers.git, url: `https://github.com/${launch.fullName}.git` }
              : layers.git,
          branch: launch.branch,
        }
      : {}),
    ...(layers.env === undefined || Object.keys(layers.env).length === 0
      ? {}
      : { env: layers.env }),
    ...(layers.setupCommands.length === 0 ? {} : { setupCommands: layers.setupCommands }),
    ...(layers.startCommands.length === 0 ? {} : { startCommands: layers.startCommands }),
  };
  const credentials: SandboxPrepareCredentials = {
    sessionId,
    ...(layers.networkSecrets === undefined || Object.keys(layers.networkSecrets).length === 0
      ? {}
      : { networkSecrets: layers.networkSecrets }),
  };
  // Always sent, even with no secrets: the Sandbox DO then replaces the network-secret grants with
  // none, so a secret the profile dropped does not stay usable after a rebuild.
  return { spec, credentials };
}

/**
 * A repeat create must describe the workspace that already exists. A changed
 * environment, profile or repository is refused instead of preparing a workspace
 * whose record says something else. The adopted placement itself always wins: a
 * default that moved between the two calls must not re-place the sandbox.
 */
function assertLayersMatchAdopted(spec: WorkspaceSpecPayload, layers: SandboxLayers): void {
  if (
    spec.environment !== null &&
    layers.environment !== null &&
    !samePinnedEnvironment(spec.environment, layers.environment)
  ) {
    throw conflict(
      'environment_changed',
      'The environment changed after this sandbox was created; create a new sandbox'
    );
  }
  const matches =
    spec.mode === layers.mode &&
    spec.directory === layers.directory &&
    workspaceEnvironmentId(spec) === (layers.environment?.environmentId ?? null) &&
    spec.profileId === layers.profileId &&
    spec.environmentSetupCommandCount === layers.environmentSetupCommandCount &&
    JSON.stringify(spec.environment) === JSON.stringify(layers.environment) &&
    JSON.stringify(spec.repositories) === JSON.stringify(layers.repositories);
  if (!matches) {
    throw conflict(
      'workspace_conflict',
      'The sandbox already exists with a different configuration'
    );
  }
}

/**
 * The persisted workspace record of one resolved layer set. The one owner of the
 * spec shape, so a repeat create, a start and the create route all describe the
 * same workspace.
 */
export function workspaceSpecFor(input: {
  owner: { userId: string; orgId: string | null };
  factoryGrantId?: string;
  repositoryAuthority?: IsolatedRepositoryAuthority;
  layers: SandboxLayers;
  label: string | null;
  idleTimeoutSeconds: number | undefined;
}): WorkspaceSpecPayload {
  const { owner, layers } = input;
  return {
    mode: layers.mode,
    directory: layers.directory,
    owner,
    ...(input.factoryGrantId === undefined ? {} : { factoryGrantId: input.factoryGrantId }),
    provider: layers.provider,
    providerBinding: layers.binding,
    allocation: layers.allocation,
    payer:
      owner.orgId === null ? { type: 'user', id: owner.userId } : { type: 'org', id: owner.orgId },
    placement: {
      provider: layers.provider,
      ...(layers.egressMode === undefined
        ? {}
        : {
            egressMode: layers.egressMode,
            egressAllowlist: layers.egressAllowlist ?? [],
          }),
    },
    repositories: layers.repositories,
    ...(input.repositoryAuthority === undefined
      ? {}
      : {
          repositoryPolicy: 'isolated-read-only' as const,
          repositoryAuthority: input.repositoryAuthority,
        }),
    environment: layers.environment,
    environmentSetupCommandCount: layers.environmentSetupCommandCount,
    // The pinned environment reference is canonical; the legacy mirrored
    // environmentId field is kept in the schema only to read older rows.
    environmentId: null,
    profileId: layers.profileId,
    label: input.label,
    idleTimeoutMs: input.idleTimeoutSeconds === undefined ? null : input.idleTimeoutSeconds * 1000,
  };
}

export type CreateSandboxInput = {
  sandboxId?: string;
  repositoryPolicy?: WorkspaceSpecPayload['repositoryPolicy'];
  repositoryAuthority?: IsolatedRepositoryAuthority;
  repositories?: Array<{
    platform: 'github' | 'gitlab' | 'bitbucket';
    fullName: string;
    branch?: string;
  }>;
  environmentId?: string;
  profileId?: string;
  idleTimeoutSeconds?: number;
  label?: string;
  provider?: V1Provider;
  size?: V1Size;
};

/** Registers the PG ownership row, then adopts and prepares the workspace in its DOs. */
export async function createSandbox(
  env: Env,
  auth: V1Auth,
  input: CreateSandboxInput
): Promise<SandboxInfo> {
  if ((input.repositoryPolicy === undefined) !== (input.repositoryAuthority === undefined)) {
    throw unavailable(
      'repository_policy_unavailable',
      'The repository controls could not be established',
      2
    );
  }
  const isolated = input.repositoryPolicy === 'isolated-read-only';
  const worktreeId = WorktreeIdSchema.parse(`${WT}${input.sandboxId ?? crypto.randomUUID()}`);
  const sandboxId = await sandboxIdForWorktree(worktreeId);
  const owner = auth.principal;
  const control = getV1WorkspaceControl(env, sandboxId);
  const prior = await loadWorkspaceForOwner(env, owner, worktreeId);
  if (prior?.deletionStartedAt != null) throw notFound('No such sandbox');

  // PG registration precedes any write to the DO. A repeat reads the already
  // adopted spec before resolving any defaults or trying to register again.
  const priorRuntime = prior === null ? null : await withTimeout(control.getV1WorkspaceSummary());
  const adopted = priorRuntime?.workspace ?? null;
  if (adopted !== null) {
    if (
      adopted.workspaceId !== worktreeId ||
      adopted.contract !== 'sandbox_v1' ||
      adopted.spec.owner.userId !== owner.userId ||
      adopted.spec.owner.orgId !== owner.orgId
    ) {
      throw forbidden('workspace_not_programmable', 'The workspace identity does not match');
    }
    if (adopted.desiredState === 'deleted') throw notFound('No such sandbox');
    assertRepositoryPolicyMatch(adopted.spec, input);
    await assertWorkspaceEntitled(env, owner, adopted);
  }

  const alreadyPreparing =
    adopted?.desiredState === 'preparing' || adopted?.desiredState === 'ready';
  const location = cloudAgentWorktreeLocationSchema.safeParse(
    Array.isArray(prior?.runtimeLocations) ? prior.runtimeLocations[0] : undefined
  );
  const registeredProvider = adopted === null && location.success ? location.data.provider : null;
  if (registeredProvider === 'vercel') throw retiredWorkspace();
  const pinnedProvider =
    registeredProvider === null ? undefined : publicProviderForWorktreeProvider(registeredProvider);
  if (
    (auth.factory || isolated) &&
    (input.provider === 'aws-ec2' ||
      pinnedProvider === 'aws-ec2' ||
      adopted?.spec.provider === 'aws-ec2')
  ) {
    throw forbidden('compute_not_entitled', 'This sandbox requires kilo-managed compute');
  }

  let layers: SandboxLayers | null = null;
  let revision: number;
  let spec: WorkspaceSpecPayload;
  if (adopted !== null) {
    revision = adopted.specRevision;
    spec = adopted.spec;
  } else {
    layers = await withTimeout(
      resolveSandboxLayers(sandboxLayerDeps(env, auth, input.repositoryAuthority), {
        worktreeId,
        ...(pinnedProvider === undefined ? {} : { requiredProvider: pinnedProvider }),
        ...(auth.factory || isolated
          ? { provider: 'kilo-managed' }
          : input.provider === undefined
            ? {}
            : { provider: input.provider }),
        ...(input.size === undefined ? {} : { size: input.size }),
        ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
        ...(input.profileId === undefined ? {} : { profileId: input.profileId }),
        ...(input.repositories === undefined ? {} : { repositories: input.repositories }),
      })
    );
    const registered = await sessionIngest(env).registerCloudAgentWorkspace({
      worktreeId,
      kiloUserId: owner.userId,
      ...(owner.orgId === null ? {} : { organizationId: owner.orgId }),
      sandboxId,
      sandboxProvider: internalWorktreeProvider(layers.provider),
      ...(layers.git === null || layers.repositories[0] === undefined
        ? {}
        : { gitUrl: layers.git.url, gitBranch: layers.repositories[0].branch }),
    });
    if (registered.status !== 'ready') {
      if (registered.code === 'workspace_deleting') throw notFound('No such sandbox');
      throw new V1Failure(409, 'workspace_conflict', 'The workspace could not be registered', {
        details: { reason: registered.code },
      });
    }
    spec = workspaceSpecFor({
      owner,
      factoryGrantId: auth.factory?.grantId,
      repositoryAuthority: input.repositoryAuthority,
      layers,
      label: input.label ?? null,
      idleTimeoutSeconds: input.idleTimeoutSeconds,
    });
    const result = await withTimeout(
      control.adoptWorkspace({
        workspaceId: worktreeId,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        spec,
      })
    );
    revision = result.specRevision;
    spec = result.spec;
    assertRepositoryPolicyMatch(spec, input);
  }

  if (auth.factory) assertFactorySandbox(auth.factory, spec);
  const anchor = workspaceAnchorSessionId(worktreeId);
  if (anchor === undefined) throw new Error('The workspace cannot have a canonical chat');
  const established = await withTimeout(
    getWorkspaceStub(env, owner.userId, anchor).establishFromWorkspace({
      ownerId: owner.userId,
      organizationId: owner.orgId,
      worktreeId,
    })
  );
  if (established === 'denied') {
    throw new V1Failure(
      409,
      'workspace_conflict',
      'The workspace identity could not be established'
    );
  }

  if (!alreadyPreparing) {
    if (layers === null) {
      const adoptedEnvironmentId = workspaceEnvironmentId(spec);
      layers = await withTimeout(
        resolveSandboxLayers(sandboxLayerDeps(env, auth, spec.repositoryAuthority), {
          worktreeId,
          placement: {
            provider: adoptedProvider(spec),
            allocation: sandboxAllocationSchema.parse(spec.allocation),
            binding: SandboxProviderBindingSchema.parse(spec.providerBinding),
          },
          ...(adoptedEnvironmentId === null ? {} : { environmentId: adoptedEnvironmentId }),
          ...(spec.profileId === null ? {} : { profileId: spec.profileId }),
          repositories: spec.repositories.map(repository => ({
            platform: adoptedRepositoryPlatform(spec, repository, prior?.gitUrl ?? null),
            fullName: repository.fullName,
            ...(repository.branch === undefined ? {} : { branch: repository.branch }),
          })),
        })
      );
      assertLayersMatchAdopted(spec, layers);
    }
    const prepared = preparePlanFor({
      worktreeId,
      layers,
      specRevision: revision,
      repositoryPolicy: spec.repositoryPolicy,
    });
    const result = await withTimeout(control.prepareV1WorkspaceSandbox(prepared));
    if (result.error !== undefined) throw startFailure(result.error);
  }

  const row = await loadWorkspaceForOwner(env, owner, worktreeId);
  if (row === null || row.deletionStartedAt !== null) throw notFound('No such sandbox');
  const runtime = await withTimeout(control.getV1WorkspaceSummary());
  if (runtime.workspace?.lastError === 'quota_exceeded') throw quotaExceeded();
  return sandboxInfo(row, runtime);
}

function assertRepositoryPolicyMatch(spec: WorkspaceSpecPayload, input: CreateSandboxInput): void {
  const requested = input.repositories?.[0];
  const adopted = spec.repositories[0];
  if (
    spec.repositoryPolicy !== input.repositoryPolicy ||
    spec.repositoryAuthority?.integrationId !== input.repositoryAuthority?.integrationId ||
    spec.repositoryAuthority?.repositoryId !== input.repositoryAuthority?.repositoryId ||
    (spec.repositoryPolicy !== undefined &&
      (adopted?.fullName.toLowerCase() !== requested?.fullName.toLowerCase() ||
        (requested?.branch !== undefined && adopted?.branch !== requested.branch)))
  ) {
    throw conflict(
      'workspace_conflict',
      'The workspace already has a different repository policy or authority'
    );
  }
}

/**
 * The platform of one pinned repository when a repeat create or a fresh-disk
 * wake must resolve its layers again. The environment records each member's own
 * platform; a repository without an environment falls back to the launch URL.
 */
function adoptedRepositoryPlatform(
  spec: WorkspaceSpecPayload,
  repository: { fullName: string },
  gitUrl: string | null
): SandboxRepositoryInput['platform'] {
  const environment = spec.environment;
  if (environment !== null) {
    if (environment.repositories !== undefined) {
      const member = environment.repositories.find(
        candidate => candidate.repoFullName.toLowerCase() === repository.fullName.toLowerCase()
      );
      if (member !== undefined) return member.identity.platform;
    } else if (environment.repository !== undefined) {
      return environment.repository.platform;
    }
  }
  if (gitUrl === null) return 'github';
  try {
    return new URL(gitUrl).hostname === 'github.com' ? 'github' : 'gitlab';
  } catch {
    return 'github';
  }
}

/**
 * The Worker side of one layer resolution: the caller's own environment, a Git
 * token and default branch per repository, and the Worker's secret decryption.
 */
function sandboxLayerDeps(
  env: Env,
  auth: V1Auth,
  authority?: IsolatedRepositoryAuthority
): SandboxLayerDeps {
  return {
    principal: auth.principal,
    loadEnvironment: environmentId =>
      loadSandboxEnvironment(env, getPgDb(env), environmentOwner(auth.principal), environmentId),
    resolvePlacement: input => resolveV1Placement(env, auth.principal, input),
    mergeProfile: args => mergeExplicitProfileConfiguration(getPgDb(env), args),
    resolveGitCredential: repository => {
      if (authority !== undefined)
        throw invalid(
          'invalid_repository_policy',
          'Isolated repository authorization requires an explicit branch'
        );
      return gitCredential(env, auth, repository);
    },
    ...(authority === undefined ? {} : { repositoryAlreadyAuthorized: true }),
    resolveDefaultBranch: (repository, credential) =>
      repositoryDefaultBranch(repository, credential),
    decryptSecrets: encrypted =>
      openStoredSecrets(encrypted, cloudAgentEnvelopeKeys(env, 'cloud-agent-env')),
  };
}

function repositoryUrl(platform: 'github' | 'gitlab' | 'bitbucket', fullName: string): string {
  switch (platform) {
    case 'github':
      return `https://github.com/${fullName}`;
    case 'gitlab':
      return `https://gitlab.com/${fullName}`;
    case 'bitbucket':
      return `https://bitbucket.org/${fullName}`;
  }
}

/**
 * The least-privilege Git token for one repository. GitHub and GitLab resolve through the shared
 * Git token service for the exact owner and tenant. Bitbucket needs workspace and repository
 * UUIDs that the public `fullName` does not carry, so `/v1` refuses it until a later PR.
 */
const DEFAULT_BRANCH_TIMEOUT_MS = 5_000;

/**
 * The GitLab API URL of one project. The canonical clone URL names the instance
 * for a self-hosted environment; the public path names gitlab.com. A clone URL
 * that does not parse refuses the lookup: a credential must never be sent to a
 * fallback origin it was not minted for.
 */
function gitlabApiUrl(
  repository: { fullName: string; cloneUrl?: string | null },
  instanceUrl: string | undefined
): string {
  const cloneUrl = repository.cloneUrl ?? repositoryUrl('gitlab', repository.fullName);
  const parsed = parseGitLabCloneUrl(cloneUrl, instanceUrl);
  if (!parsed.success) throw invalid('invalid_repository', 'The GitLab repository URL is invalid');
  return `${parsed.instanceOrigin}/api/v4/projects/${encodeURIComponent(parsed.projectPath)}`;
}

/**
 * The repository's default branch, read once with the credential the create already obtained.
 * A transient lookup failure is retryable; there is no `main` fallback.
 */
async function repositoryDefaultBranch(
  repository: SandboxRepositoryRequest,
  credential: SandboxGitCredential
): Promise<string> {
  if (repository.platform === 'bitbucket') {
    throw invalid(
      'unsupported_repository_platform',
      'Bitbucket repositories are not supported by the sandbox API yet'
    );
  }
  const github = repository.platform === 'github';
  const url = github
    ? `https://api.github.com/repos/${repository.fullName}`
    : gitlabApiUrl(repository, credential.instanceUrl);
  let response: Response;
  try {
    response = await fetch(url, {
      headers: {
        authorization: `Bearer ${credential.token}`,
        accept: github ? 'application/vnd.github+json' : 'application/json',
        ...(github ? { 'x-github-api-version': '2022-11-28' } : {}),
      },
      redirect: 'manual',
      cache: 'no-store',
      signal: AbortSignal.timeout(DEFAULT_BRANCH_TIMEOUT_MS),
    });
  } catch {
    throw unavailable(
      'repository_default_branch_unavailable',
      'The repository default branch is unavailable',
      2
    );
  }
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    if (response.status >= 500 || response.status === 429) {
      throw unavailable(
        'repository_default_branch_unavailable',
        'The repository default branch is unavailable',
        2
      );
    }
    throw forbidden(
      'repository_default_branch_unavailable',
      'The repository default branch is unavailable'
    );
  }
  let body: { default_branch?: unknown } | null = null;
  if (response.body !== null) {
    const read = await readBoundedBody(response.body, 256 * 1024, {
      deadlineMs: DEFAULT_BRANCH_TIMEOUT_MS,
    });
    if (read.ok) {
      try {
        body = JSON.parse(
          new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(read.bytes)
        ) as {
          default_branch?: unknown;
        } | null;
      } catch {
        body = null;
      }
    }
  }
  const branch = body?.default_branch;
  if (typeof branch !== 'string' || branch.length === 0 || branch.length > MAX_GIT_BRANCH_LENGTH) {
    throw unavailable(
      'repository_default_branch_unavailable',
      'The repository default branch is unavailable',
      2
    );
  }
  return branch;
}

/**
 * Authorizes a GitHub repository for the exact owner the Sandbox DO issues the clone credential
 * for: the organization's own installation for an organization sandbox, never a member's personal
 * one. A refusal answers before registration and compute. The token is repository-only and reads
 * the default branch; it never leaves the Worker.
 */
async function managedGitHubCredential(
  env: Env,
  auth: V1Auth,
  repository: SandboxRepositoryRequest
): Promise<SandboxGitCredential> {
  // No fallback to the generic lookup: it accepts an installation the Sandbox DO would refuse.
  if (env.GIT_TOKEN_SERVICE.getCloudAgentAuthForRepo === undefined)
    throw unavailable('git_credential_unavailable', 'The Git credential is unavailable', 2);
  const params = {
    githubRepo: repository.fullName,
    userId: auth.principal.userId,
    ...(auth.principal.orgId === null ? {} : { orgId: auth.principal.orgId }),
    accessPurpose: 'workflow' as const,
    allowUserAuthorization: false,
  };
  const rpcAuth = await gitTokenRpcAuth(env, 'getCloudAgentAuthForRepo');
  const result = await (rpcAuth === undefined
    ? env.GIT_TOKEN_SERVICE.getCloudAgentAuthForRepo(params)
    : env.GIT_TOKEN_SERVICE.getCloudAgentAuthForRepo(params, rpcAuth));
  if (result.success) return { token: result.githubToken };
  const refusal = new ScmCapabilityIssueError('github', result.reason, result.rejectionProvenance);
  // More than one eligible installation is the broker's ambiguity, not missing access.
  if (refusal.kind === 'denied' && !refusal.ambiguousInstallation) {
    throw forbidden(
      'repository_not_authorized',
      'Connect the repository integration for this account before creating the sandbox'
    );
  }
  throw unavailable('git_credential_unavailable', 'The Git credential is unavailable', 2);
}

/** Authorizes one repository for the caller and returns a token that stays in the Worker. */
export async function gitCredential(
  env: Env,
  auth: V1Auth,
  repository: SandboxRepositoryRequest
): Promise<SandboxGitCredential> {
  if (repository.platform === 'bitbucket') {
    throw invalid(
      'unsupported_repository_platform',
      'Bitbucket repositories are not supported by the sandbox API yet'
    );
  }
  try {
    if (repository.platform === 'github')
      return await managedGitHubCredential(env, auth, repository);
    const cloneUrl = repository.cloneUrl ?? repositoryUrl('gitlab', repository.fullName);
    const gitLabParams = {
      userId: auth.principal.userId,
      repositoryUrl: cloneUrl,
      ...(auth.principal.orgId === null ? {} : { orgId: auth.principal.orgId }),
    };
    const rpcAuth = await gitTokenRpcAuth(env, 'getGitLabToken');
    const token = await (rpcAuth === undefined
      ? env.GIT_TOKEN_SERVICE.getGitLabToken(gitLabParams)
      : env.GIT_TOKEN_SERVICE.getGitLabToken(gitLabParams, rpcAuth));
    if (token.success) {
      // The token service may return the connection's instance even when it was
      // asked for another repository URL. Refuse a clone URL that is not on the
      // token's instance instead of sending an instance credential elsewhere.
      if (!parseGitLabCloneUrl(cloneUrl, token.instanceUrl).success) {
        logControlDiagnostic(
          'cloud_agent_sandbox_v1_git_credential_refused',
          { reason: 'gitlab_instance_mismatch' },
          'warn'
        );
        throw forbidden(
          'repository_not_authorized',
          'The repository is not on the connected GitLab instance'
        );
      }
      return { token: token.token, instanceUrl: token.instanceUrl };
    }
    throw forbidden(
      'repository_not_authorized',
      'Connect the repository integration for this account before creating the sandbox'
    );
  } catch (error) {
    if (error instanceof V1Failure) throw error;
    throw unavailable('git_credential_unavailable', 'The Git credential is unavailable', 2);
  }
}

export function internalWorktreeProvider(provider: V1Provider): 'aws' | 'cloudflare-containers' {
  return worktreeProviderOf(provider);
}

/** The provider of an adopted workspace. A workspace on retired Vercel compute starts nothing. */
export function adoptedProvider(spec: Pick<WorkspaceSpecPayload, 'provider'>): V1Provider {
  if (spec.provider === 'vercel') throw retiredWorkspace();
  return spec.provider;
}

function retiredWorkspace(): V1Failure {
  return forbidden('workspace_not_programmable', 'This workspace ran on retired Vercel compute');
}

function quotaExceeded(): V1Failure {
  return forbidden('quota_exceeded', 'The account holds the maximum active containers');
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () =>
      timeout.reject(
        new V1Failure(503, 'sandbox_start_unavailable', 'The sandbox could not be started', {
          retryable: true,
          retryAfterSeconds: 2,
        })
      ),
    CREATE_TIMEOUT_MS
  );
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

export type SandboxPage = { items: SandboxInfo[]; nextCursor: string | null };

/** Lists the caller's own workspaces in the selected tenant, newest first. */
export async function listSandboxes(
  env: Env,
  auth: V1Auth,
  options: { limit: number; cursor?: string }
): Promise<SandboxPage> {
  const db = getPgDb(env);
  const cursorWorktreeId = options.cursor === undefined ? undefined : `${WT}${options.cursor}`;
  const owner = sandboxOwnerScope(auth.principal);
  const [cursor] =
    cursorWorktreeId === undefined
      ? []
      : await db
          .select({
            createdAt: cloud_agent_worktrees.created_at,
            worktreeId: cloud_agent_worktrees.worktree_id,
          })
          .from(cloud_agent_worktrees)
          .where(and(owner, eq(cloud_agent_worktrees.worktree_id, cursorWorktreeId)));
  if (cursorWorktreeId !== undefined && cursor === undefined) {
    throw invalid('invalid_cursor', 'The cursor does not identify a sandbox in this list');
  }
  const rows = await db
    .select({ ...sandboxWorkspaceFields, ...uncachedRead })
    .from(cloud_agent_worktrees)
    .where(
      and(
        owner,
        isNull(cloud_agent_worktrees.deletion_completed_at),
        cursor === undefined
          ? undefined
          : or(
              lt(cloud_agent_worktrees.created_at, cursor.createdAt),
              and(
                eq(cloud_agent_worktrees.created_at, cursor.createdAt),
                lt(cloud_agent_worktrees.worktree_id, cursor.worktreeId)
              )
            )
      )
    )
    .orderBy(desc(cloud_agent_worktrees.created_at), desc(cloud_agent_worktrees.worktree_id))
    .limit(options.limit + 1);
  const page = rows.slice(0, options.limit);
  const last = page.at(-1);
  return {
    items: await Promise.all(
      page.map(async row => {
        const sandboxId = await sandboxIdForWorktree(row.worktreeId);
        const control = getV1WorkspaceControl(env, sandboxId);
        return sandboxInfo(row, (await readSummary(control, row)).runtime);
      })
    ),
    nextCursor:
      rows.length > options.limit && last !== undefined ? publicSandboxId(last.worktreeId) : null,
  };
}

/** Updates the adopted specification while preserving placement and preparation. */
export async function patchSandbox(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle,
  label: string | null
): Promise<SandboxInfo> {
  if (!(await handle.control.patchV1WorkspaceSpec(label))) {
    throw new V1Failure(409, 'workspace_not_ready', 'The workspace cannot be updated');
  }
  const [row] = await getPgDb(env)
    .update(cloud_agent_worktrees)
    .set({ updated_at: sql`now()` })
    .where(
      and(
        sandboxOwnerScope(auth.principal),
        eq(cloud_agent_worktrees.worktree_id, handle.row.worktreeId),
        isNull(cloud_agent_worktrees.deletion_started_at)
      )
    )
    .returning(sandboxWorkspaceFields);
  if (row === undefined)
    throw new V1Failure(409, 'workspace_deleting', 'The sandbox is being deleted');
  return sandboxInfo(row, (await readSummary(handle.control, row)).runtime);
}

/**
 * The wake refusals that mean this workspace cannot restore its disk from the
 * persisted preparation, so the caller rebuilds the preparation from the pinned
 * environment and profile. The Durable Object owns that decision and reports it
 * as `layers_required`; `credential_expired` (a network-secret grant that ran
 * out) and `not_ready` keep their existing rebuild on the same start path.
 */
function layeredWakeNeedsRebuild(code: string): boolean {
  return code === 'layers_required' || code === 'credential_expired' || code === 'not_ready';
}

/** Starts compute for a stopped workspace, re-establishing its persisted preparation. */
export async function startSandbox(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle
): Promise<{ generation?: string; status: SandboxInfo['status'] }> {
  await assertWorkspaceEntitled(env, auth.principal, handle.runtime?.workspace ?? null);
  return await wakeSandbox(env, auth, handle);
}

/** Wakes a stopped workspace for a caller that already verified its compute entitlement. */
export async function wakeSandbox(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle
): Promise<{ generation?: string; status: SandboxInfo['status'] }> {
  if (handle.status === 'running' || handle.status === 'starting') return { status: handle.status };
  const workspace = handle.runtime?.workspace ?? null;
  const pinnedSpec = workspace?.spec ?? null;
  // An environment- or profile-backed workspace owns configuration the persisted
  // preparation strips (variables and decrypted secrets). The Sandbox DO issues
  // the repository credentials itself, so no wake sends a Git token. That configuration is rebuilt only when the allocation must
  // prepare a fresh disk. A verified disk restores from the persisted
  // preparation alone, so an environment edit or a deleted profile never blocks
  // access to the files that disk still holds.
  const layered = pinnedSpec !== null && hasWorkspaceLayers(pinnedSpec);
  let result = await handle.control.wakeWorkspaceSandbox({});
  if (
    result.error !== undefined &&
    layered &&
    workspace !== null &&
    pinnedSpec !== null &&
    layeredWakeNeedsRebuild(result.error.code)
  ) {
    result = await rebuiltWake(env, auth, handle, workspace, pinnedSpec);
  }
  if (result.error !== undefined) throw startFailure(result.error);
  return { generation: result.generation, status: 'starting' };
}

/**
 * The wake of a layered workspace whose disk cannot restore: rebuild the first
 * preparation from the pinned environment and profile, with the variables,
 * secrets and credentials a fresh disk needs.
 */
async function rebuiltWake(
  env: Env,
  auth: V1Auth,
  handle: SandboxHandle,
  workspace: NonNullable<SandboxHandle['runtime']>['workspace'],
  pinnedSpec: WorkspaceSpecPayload
): Promise<Awaited<ReturnType<SandboxHandle['control']['wakeWorkspaceSandbox']>>> {
  const worktreeId = WorktreeIdSchema.parse(handle.row.worktreeId);
  const environmentId = workspaceEnvironmentId(pinnedSpec);
  const layers = await withTimeout(
    resolveSandboxLayers(sandboxLayerDeps(env, auth), {
      worktreeId,
      placement: {
        provider: adoptedProvider(pinnedSpec),
        allocation: sandboxAllocationSchema.parse(pinnedSpec.allocation),
        binding: SandboxProviderBindingSchema.parse(pinnedSpec.providerBinding),
      },
      ...(environmentId === null ? {} : { environmentId }),
      ...(pinnedSpec.profileId == null ? {} : { profileId: pinnedSpec.profileId }),
      repositories: pinnedSpec.repositories.map(repository => ({
        platform: adoptedRepositoryPlatform(pinnedSpec, repository, handle.row.gitUrl),
        fullName: repository.fullName,
        ...(repository.branch === undefined ? {} : { branch: repository.branch }),
      })),
    })
  );
  assertLayersMatchAdopted(pinnedSpec, layers);
  if (workspace === null) throw new Error('The workspace record is unavailable');
  return await withTimeout(
    handle.control.wakeWorkspaceSandbox(
      preparePlanFor({ worktreeId, layers, specRevision: workspace.specRevision })
    )
  );
}

function startFailure(error: ControlPlaneRequestError): V1Failure {
  const status =
    error.code === 'insufficient_credits'
      ? 402
      : error.code === 'quota_exceeded' || error.code === 'compute_not_entitled'
        ? 403
        : error.code === 'compute_admission_unavailable'
          ? 503
          : 409;
  return new V1Failure(status, error.code, error.message, {
    retryable: error.retryable,
    ...(status === 503 ? { retryAfterSeconds: 2 } : {}),
  });
}

/** Stops compute even after entitlement loss. */
export async function stopSandbox(
  handle: SandboxHandle
): Promise<{ status: SandboxInfo['status'] }> {
  const result = await handle.control.stopWorkspaceSandbox();
  if (result.error !== undefined) {
    throw new V1Failure(409, result.error.code, result.error.message, {
      retryable: result.error.retryable,
    });
  }
  return { status: 'stopping' };
}

/**
 * Applies the workspace teardown first and then the shared deletion journal. A transient Durable
 * Object failure is retryable on a first and a resumed delete, while a binding, owner or workspace
 * mismatch is terminal and never advances the journal. A pending journal answers the deleting
 * state only when its durable intent is recorded; an unconfirmed acceptance is retryable.
 */
export async function deleteSandbox(env: Env, auth: V1Auth, handle: SandboxHandle): Promise<void> {
  // An unreadable summary cannot prove whether the workspace adopted a spec. Running the
  // journal-only path would silently skip the Durable Object teardown, so the caller retries.
  if (handle.summaryUnavailable) {
    throw new V1Failure(
      503,
      'sandbox_summary_unavailable',
      'The sandbox state is unavailable; retry the delete',
      { retryable: true, retryAfterSeconds: 2 }
    );
  }
  if (handle.runtime?.workspace != null) {
    try {
      await handle.control.deleteWorkspaceSandbox({
        workspaceId: handle.row.worktreeId,
        kiloUserId: auth.principal.userId,
      });
    } catch (error) {
      if (isTransientDurableObjectFailure(error)) throw deletionPending();
      // A binding, owner or workspace mismatch is terminal: the journal must not run after it.
      throw error;
    }
  }
  // The content and tombstone phase is owned by Session Ingest; it also proves the tenant.
  const { deleteWorktreeResources, WORKTREE_DELETION_PENDING } =
    await import('../router/handlers/worktree-deletion.js');
  try {
    await deleteWorktreeResources(
      {
        worktreeId: WorktreeIdSchema.parse(handle.row.worktreeId),
        ...(auth.principal.orgId === null ? {} : { kilocodeOrganizationId: auth.principal.orgId }),
      },
      {
        env,
        userId: auth.principal.userId,
        request: new Request('https://example.invalid/v1'),
        authToken: auth.token,
        ...(auth.principal.orgId === null
          ? {}
          : { hostedTenant: { organizationId: auth.principal.orgId } }),
      }
    );
  } catch (error) {
    if (isJournalPending(error, WORKTREE_DELETION_PENDING)) {
      // A pending outcome is accepted only once the journal row records the deletion intent.
      if (!(await deletionIntentRecorded(env, auth, handle.row.worktreeId)))
        throw deletionPending();
      return;
    }
    if (error instanceof TRPCError && error.code === 'PRECONDITION_FAILED') {
      throw new V1Failure(409, 'workspace_conflict', error.message);
    }
    throw error;
  }
}

function deletionPending(): V1Failure {
  return new V1Failure(
    503,
    'sandbox_deletion_pending',
    'The deletion is not yet durably accepted; retry the delete',
    { retryable: true, retryAfterSeconds: 2 }
  );
}

/** The journal's explicit pending outcome, which is resumable and not a refusal. */
function isJournalPending(error: unknown, pendingCode: string): boolean {
  if (!(error instanceof TRPCError)) return false;
  const cause: unknown = error.cause;
  return (
    typeof cause === 'object' &&
    cause !== null &&
    'error' in cause &&
    (cause as { error?: unknown }).error === pendingCode
  );
}

/**
 * The worktree row is the durable deletion intent. Without it a pending journal outcome is an
 * unconfirmed acceptance, so the caller retries instead of reading `deleting` as committed.
 */
async function deletionIntentRecorded(
  env: Env,
  auth: V1Auth,
  worktreeId: string
): Promise<boolean> {
  try {
    const row = await loadWorkspaceForOwner(env, auth.principal, worktreeId);
    return row !== null && row.deletionStartedAt !== null;
  } catch {
    return false;
  }
}

/** The chats of one workspace, oldest first, read from the ownership table. */
export async function listWorkspaceChats(
  env: Env,
  auth: V1Auth,
  worktreeId: string
): Promise<Array<{ sessionId: string; cloudAgentSessionId: string }>> {
  const db = getPgDb(env);
  const rows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      ...uncachedRead,
    })
    .from(cli_sessions_v2)
    .where(
      and(
        eq(cli_sessions_v2.kilo_user_id, auth.principal.userId),
        eq(cli_sessions_v2.cloud_agent_worktree_id, worktreeId),
        isNull(cli_sessions_v2.parent_session_id),
        auth.principal.orgId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, auth.principal.orgId)
      )
    )
    .orderBy(cli_sessions_v2.created_at);
  return rows.map(row => ({
    sessionId: row.sessionId,
    cloudAgentSessionId: row.cloudAgentSessionId ?? '',
  }));
}

/** One chat row, only for its exact owner and tenant. */
export async function loadChat(
  env: Env,
  auth: V1Auth,
  id: string
): Promise<{
  sessionId: string;
  cloudAgentSessionId: string;
  worktreeId: string;
  orgId: string | null;
} | null> {
  const db = getPgDb(env);
  const rows = await db
    .select({
      sessionId: cli_sessions_v2.session_id,
      cloudAgentSessionId: cli_sessions_v2.cloud_agent_session_id,
      worktreeId: cli_sessions_v2.cloud_agent_worktree_id,
      orgId: cli_sessions_v2.organization_id,
      ...uncachedRead,
    })
    .from(cli_sessions_v2)
    .innerJoin(
      cloud_agent_worktrees,
      and(
        eq(cloud_agent_worktrees.worktree_id, cli_sessions_v2.cloud_agent_worktree_id),
        eq(cloud_agent_worktrees.kilo_user_id, cli_sessions_v2.kilo_user_id),
        sql`${cloud_agent_worktrees.organization_id} IS NOT DISTINCT FROM ${cli_sessions_v2.organization_id}`,
        eq(cloud_agent_worktrees.version, 2),
        isNull(cloud_agent_worktrees.deletion_completed_at)
      )
    )
    .where(
      and(
        isNull(cli_sessions_v2.parent_session_id),
        or(eq(cli_sessions_v2.session_id, id), eq(cli_sessions_v2.cloud_agent_session_id, id)),
        eq(cli_sessions_v2.kilo_user_id, auth.principal.userId),
        auth.principal.orgId === null
          ? isNull(cli_sessions_v2.organization_id)
          : eq(cli_sessions_v2.organization_id, auth.principal.orgId)
      )
    )
    .limit(1);
  const row = rows[0];
  if (row === undefined) return null;
  return {
    sessionId: row.sessionId,
    cloudAgentSessionId: row.cloudAgentSessionId ?? '',
    worktreeId: row.worktreeId ?? '',
    orgId: row.orgId,
  };
}
