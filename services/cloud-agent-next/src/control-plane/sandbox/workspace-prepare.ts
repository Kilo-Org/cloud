import type { EnvironmentRepositoryIdentity } from '@kilocode/cloud-agent-profile';
import { awsStackProxyGrantSchema } from '@kilocode/worker-utils/aws-stack-proxy';
import { egressPolicySchema } from '@kilocode/worker-utils/egress-allowlist';
import {
  assertNetworkSecretDestinations,
  networkSecretProviderError,
  networkSecretsSchema,
} from '@kilocode/worker-utils/network-secrets';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  retainedWorkspaceRestore,
  writeWorkspaceSnapshotAllocation,
} from './workspace-snapshot.js';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { type ProviderAdapter, ProviderCreationError } from '../../sandbox-control/provider.js';
import {
  deleteWorkspaceNetworkSecretGrants,
  replaceWorkspaceNetworkSecretGrants,
  retainedRouteNetworkSecretHosts,
} from './network-secret-snapshot.js';
import {
  networkSecretEnvironment,
  networkSecretInfrastructureUrls,
  type NetworkSecretGrant,
} from '../../network-secrets/grants.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  type ControlPlaneRequestError,
  type SandboxPrepareCredentials,
  sandboxPrepareCredentialsSchema,
  sandboxPrepareResultSchema,
  type SandboxPrepareSpec,
  sandboxPrepareSpecSchema,
} from '../../shared/control-plane-protocol.js';
import type { AgentSandboxProvider } from '../../types.js';
import type { AllocationState } from './allocation.js';
import { touchWorkspaceActivity, type WorkspaceTouchOwners } from './allocation-events.js';
import { beginControlRequest, type ControlOwners } from './control-requests.js';
import type { EnsureAllocationInput } from './provider-pin.js';
import { launchEgressAllowlist } from './provider-pin.js';
import { workspacePlacementInput } from './workspace-placement.js';
import {
  parsePersistedPrepareSpec,
  safeGitHost,
  validateWorkspaceGitUrls,
  workspaceGitUrls,
} from './prepare-spec.js';
import type { Platform } from './platform.js';
import type { createWorkspaceStopState } from './workspace-stop.js';
import {
  beginWorkspacePrepare,
  completeWorkspacePrepare,
  failWorkspacePrepare,
  hasWorkspaceLayers,
  isSandboxV1Workspace,
  readWorkspaceSpec,
  recordWorkspacePrepareSpec,
  requireLiveWorkspace,
  workspacePrepareDeadlineAt,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import {
  issueWorkspacePrepareGrant,
  readWorkspacePrepareGrant,
  revokeWorkspacePrepareGrant,
  workspacePrepareGrantExpired,
} from './workspace-grant.js';
import type { StoredProviderPin } from './provider-adapters.js';
import { ensureCompute, startRefusal, WorkspaceStartRefusal, type LaunchOwners } from './launch.js';
import { dropWorkspaceScmGrant, type WorkspaceScm } from './workspace-scm.js';
import {
  prepareFrameTokensContained,
  workspaceScmFrameCredentials,
  workspaceScmPreflight,
  workspaceScmRepositoryKey,
  writeWorkspaceScmGrant,
} from './workspace-scm-grant.js';

/** The coded refusal a start failed with; anything else is a fault and is thrown on. */
function refusalOf(error: unknown): ControlPlaneRequestError {
  if (error instanceof WorkspaceStartRefusal) return error.refusal;
  throw error;
}

/**
 * The v1 workspace preparation: the one attempt between its journal entry and the end of its
 * dispatch to the wrapper, which alone may start compute for its allocation generation, and
 * whether the stored workspace is ready on a generation. In memory: an eviction ends the flight,
 * and the journaled attempt then fails at its deadline.
 */
export function createWorkspacePrepareState(db: ReturnType<typeof drizzle>) {
  let flight: { attempt: number; generation: string } | null = null;
  return {
    /** `attempt` is journaled; until its dispatch ends it may start compute for `generation`. */
    begin(attempt: number, generation: string): void {
      flight = { attempt, generation };
    },
    /** Compute for `generation` did not start, so its attempt will not dispatch. */
    abandon(generation: string): void {
      if (flight?.generation === generation) flight = null;
    },
    /** The dispatch of `attempt` ended, however it went. */
    finish(attempt: number): void {
      if (flight?.attempt === attempt) flight = null;
    },
    /** True while `attempt` is still dispatching, so its deadline is that dispatch's to enforce. */
    dispatching: (attempt: number): boolean => flight?.attempt === attempt,
    /**
     * True while the preparation in flight is for `generation`, so compute may start for it. Its
     * clone credentials are the Sandbox DO's own, issued when the wrapper binds.
     */
    authorizes: (generation: string | null): boolean => flight?.generation === generation,
    /**
     * True while the stored workspace is ready on `generation`. Work that began on a generation
     * asks again before it acts, so a stop, a new preparation or a deletion in between refuses it.
     */
    ready(generation: string | null | undefined): boolean {
      const workspace = readWorkspaceSpec(db);
      return workspace?.desiredState === 'ready' && workspace.allocationGeneration === generation;
    },
  };
}

export type WorkspacePrepareState = ReturnType<typeof createWorkspacePrepareState>;

type PrepareDatabase = ReturnType<typeof drizzle>;

/**
 * The owners the v1 workspace preparation and wake ask, besides those the prepare request asks.
 * Each answer is read when it is used.
 */
export type PrepareOwners = ControlOwners &
  LaunchOwners &
  WorkspaceTouchOwners & {
    prepare: WorkspacePrepareState;
    stop: Pick<ReturnType<typeof createWorkspaceStopState>, 'inFlight' | 'read'>;
    /** Fences the workspace disk snapshot: the disk is about to change. */
    snapshots: { fence(reason?: string): void };
    provider: {
      adapter(): ProviderAdapter;
      kind(): AgentSandboxProvider;
      pin(): StoredProviderPin | null;
      durable(): boolean;
    };
    workspace: { networkSecretGrants(): readonly NetworkSecretGrant[] | undefined };
    workspaceScm: Pick<WorkspaceScm, 'issueForPrepare'>;
  };

const WORKSPACE_STOPPING: ControlPlaneRequestError = {
  code: 'workspace_stopping',
  message: 'The workspace is stopping',
  retryable: true,
};
const PREPARE_SUPERSEDED: ControlPlaneRequestError = {
  code: 'prepare_superseded',
  message: 'The preparation was superseded',
  retryable: true,
};
const PREPARE_CREDENTIAL_EXPIRED: ControlPlaneRequestError = {
  code: 'credential_expired',
  message: 'The preparation credential has expired',
  retryable: true,
};
/**
 * The retryable refusal while the allocation's disk cannot be confirmed as recovered. A durable
 * allocation that is still stopping and a provider whose retained-disk check answers `stopping`
 * get the same answer.
 */
const DISK_RECOVERY_PENDING: ControlPlaneRequestError = {
  code: 'disk_recovery_pending',
  message: 'The current workspace disk needs a confirmed stop or wrapper reconnect',
  retryable: true,
};
const WAKE_NOT_READY: ControlPlaneRequestError = {
  code: 'not_ready',
  message: 'The workspace needs a valid preparation before wake',
  retryable: true,
};

/** The first check a preparation or wake fails, and the diagnostic its refusal logs, if any. */
type Refusal = {
  diagnostic?: {
    event: 'sandbox_v1_prepare_refused' | 'sandbox_v1_layers_required';
    reason: string;
  };
} & (
  | { error: ControlPlaneRequestError }
  /** A plain error the RPC throws: the route answers 500, not a coded refusal. */
  | { fault: string }
);

/** Logs a refusal's diagnostic, then throws a fault or returns the coded refusal as the answer. */
function answerRefusal(
  platform: Platform,
  workspace: WorkspaceSpecRecord,
  refusal: Refusal
): { error: ControlPlaneRequestError } {
  const { diagnostic } = refusal;
  if (diagnostic !== undefined) {
    const fields = {
      sandboxId: platform.sandboxId,
      workspaceId: workspace.workspaceId,
      reason: diagnostic.reason,
    };
    // One literal per event, so each stays findable where it is logged.
    switch (diagnostic.event) {
      case 'sandbox_v1_prepare_refused':
        logControlDiagnostic('sandbox_v1_prepare_refused', fields);
        break;
      case 'sandbox_v1_layers_required':
        logControlDiagnostic('sandbox_v1_layers_required', fields);
        break;
    }
  }
  if ('fault' in refusal) throw new Error(refusal.fault);
  return { error: refusal.error };
}

/**
 * Whether a valid preparation spec may start on the live workspace, before the provider is asked
 * about its disk: the first check it fails, in order, or null. A spec that does not match the
 * record is a fault, not a coded refusal.
 */
export function prepareRefusal(facts: {
  spec: SandboxPrepareSpec;
  workspace: Pick<WorkspaceSpecRecord, 'workspaceId' | 'specRevision' | 'prepareSpecJson'> & {
    spec: Pick<
      WorkspaceSpecRecord['spec'],
      'directory' | 'mode' | 'environmentSetupCommandCount' | 'repositories' | 'environment'
    >;
  };
  allocation: Pick<AllocationState, 'kind' | 'unconfirmedProviderRef'>;
  /** The workspace is on the sandbox-v1 contract, so an unconfirmed provider stop holds it. */
  v1: boolean;
}): Refusal | null {
  const { spec, workspace, allocation } = facts;
  if (spec.sessionId !== `workspace_${workspace.workspaceId.slice('worktree_'.length)}`)
    return { fault: 'The preparation session does not match the workspace' };
  if (workspace.workspaceId !== spec.workspaceId)
    return { fault: 'The workspace spec names another workspace' };
  if (spec.directory !== workspace.spec.directory)
    return {
      fault: 'The workspace directory does not match its record',
      diagnostic: { event: 'sandbox_v1_prepare_refused', reason: 'directory_mismatch' },
    };
  if (
    spec.mode !== workspace.spec.mode ||
    spec.specRevision !== workspace.specRevision ||
    (spec.environmentSetupCommandCount ?? 0) !== workspace.spec.environmentSetupCommandCount
  )
    return { fault: 'The preparation does not match the workspace spec' };
  const previous =
    workspace.prepareSpecJson === null
      ? null
      : parsePersistedPrepareSpec(workspace.prepareSpecJson);
  if (
    previous !== null &&
    JSON.stringify(workspaceGitUrls(spec)) !== JSON.stringify(workspaceGitUrls(previous))
  )
    return { fault: 'The preparation repository does not match the workspace spec' };
  if (workspace.spec.repositories.length) {
    const admitted = workspace.spec.repositories.map(repo => repo.fullName);
    const names =
      spec.roots?.map(root => root.repoFullName) ??
      (spec.git === undefined ? [] : [repositoryPath(spec.git.url)]);
    // The Sandbox DO issues credentials for every URL a preparation clones, so each must name a
    // repository the workspace admitted, and a root must clone the repository it names.
    if (
      JSON.stringify(names) !== JSON.stringify(admitted) ||
      !cloneSourcesAdmitted(spec, workspace.spec)
    )
      return { fault: 'The preparation repository does not match the workspace spec' };
  } else if (workspaceGitUrls(spec).length > 0) {
    return { fault: 'The workspace has no admitted repository' };
  }
  if (allocation.kind === 'stopping' || (facts.v1 && allocation.unconfirmedProviderRef !== null))
    return { error: WORKSPACE_STOPPING };
  return null;
}

/**
 * Whether every URL the preparation clones names its repository on the platform and host the
 * workspace admitted, so a repository on one platform cannot stand in for the same path on
 * another. An environment records each repository's clone identity, whose path may differ from
 * the display name (GitLab under a sub-path). Without one the workspace records only the clone
 * path, and the platform must agree with the host.
 */
function cloneSourcesAdmitted(
  spec: SandboxPrepareSpec,
  workspace: Pick<WorkspaceSpecRecord['spec'], 'repositories' | 'environment'>
): boolean {
  const environment = workspace.environment;
  const admitted: Array<{ name: string; key: string | null }> | null =
    environment === null
      ? null
      : environment.repositories !== undefined
        ? environment.repositories.map(member => ({
            name: member.repoFullName.toLowerCase(),
            key: identityKey(member.identity),
          }))
        : workspace.repositories.map(repository => ({
            name: repository.fullName.toLowerCase(),
            key: identityKey(environment.repository),
          }));
  const sources = [
    ...(spec.git === undefined ? [] : [{ git: spec.git, name: undefined }]),
    ...(spec.roots ?? []).map(root => ({ git: root.git, name: root.repoFullName.toLowerCase() })),
  ];
  const paths = new Set(
    workspace.repositories.map(repository => repository.fullName.toLowerCase())
  );
  return sources.every(source => {
    const key = workspaceScmRepositoryKey(source.git.url, source.git.platform);
    if (key === null) return false;
    if (admitted === null) {
      const path = repositoryPath(source.git.url).toLowerCase();
      return paths.has(path) && (source.name === undefined || source.name === path);
    }
    return admitted.some(
      member => member.key === key && (source.name === undefined || member.name === source.name)
    );
  });
}

/** The comparable key of an environment repository's clone identity, or null. */
function identityKey(identity: EnvironmentRepositoryIdentity): string | null {
  switch (identity.platform) {
    case 'github':
      return workspaceScmRepositoryKey(`https://github.com/${identity.repoFullName}`, 'github');
    case 'gitlab':
      return workspaceScmRepositoryKey(identity.cloneUrl, 'gitlab');
    default:
      return null;
  }
}

/** The `owner/name` path a clone URL names. */
function repositoryPath(url: string): string {
  return new URL(url).pathname.slice(1).replace(/\.git$/, '');
}

/** The part of a caller's preparation credentials the Sandbox DO keeps: its network secrets. */
type NetworkSecretCredentials = Omit<SandboxPrepareCredentials, 'git' | 'gitCredentials'> & {
  networkSecrets: NonNullable<SandboxPrepareCredentials['networkSecrets']>;
};

/**
 * The network secrets a preparation carries, or undefined. Caller Git tokens are dropped: the
 * Sandbox DO issues its own placeholders. Without network secrets nothing remains to grant, so the
 * preparation keeps no credential grant of its own.
 */
function networkSecretCredentials(
  supplied: SandboxPrepareCredentials | undefined
): NetworkSecretCredentials | undefined {
  if (supplied?.networkSecrets === undefined) return undefined;
  const { git: _git, gitCredentials: _gitCredentials, ...rest } = supplied;
  return { ...rest, networkSecrets: supplied.networkSecrets };
}

/**
 * Whether the preparation's credentials may start it, once the placement is read: the first check
 * they fail, in order, or null.
 */
export function prepareCredentialRefusal(facts: {
  /** The provider the workspace starts on, which decides the network secrets it can carry. */
  provider: Parameters<typeof networkSecretProviderError>[0];
  credentials: SandboxPrepareCredentials | undefined;
  sessionId: string;
  now: number;
}): Refusal | null {
  const credentials = facts.credentials;
  const secretError = networkSecretProviderError(facts.provider, credentials?.networkSecrets);
  if (secretError !== null)
    return { error: { code: 'invalid_network_secrets', message: secretError, retryable: false } };
  if (credentials !== undefined && credentials.sessionId !== facts.sessionId)
    return { fault: 'The preparation credential names another workspace identity' };
  // The bound applies to the network-secret grant alone: a Git token the caller sends is dropped.
  if (
    networkSecretCredentials(credentials)?.expiresAt !== undefined &&
    (credentials?.expiresAt ?? Infinity) <= facts.now
  )
    return { error: PREPARE_CREDENTIAL_EXPIRED };
  return null;
}

/**
 * Whether wake may go on to the disk question, and with which preparation: the caller's rebuilt
 * one, else the stored one if it still parses.
 */
export function wakeDecision(facts: {
  /** The provider keeps the workspace disk across a stop. */
  durable: boolean;
  allocation: Pick<AllocationState, 'kind' | 'unconfirmedProviderRef'>;
  preparation: SandboxPrepareSpec | null;
}): { error: ControlPlaneRequestError } | { prepare: SandboxPrepareSpec } {
  const { allocation } = facts;
  if (
    facts.durable &&
    (allocation.kind === 'disconnected' ||
      allocation.kind === 'stopping' ||
      allocation.unconfirmedProviderRef !== null)
  )
    return { error: DISK_RECOVERY_PENDING };
  if (facts.preparation === null) return { error: WAKE_NOT_READY };
  return { prepare: facts.preparation };
}

/**
 * Whether wake may prepare once it knows whether the disk restores. A persisted preparation omits
 * the environment and profile layers (their variables, decrypted secrets and every root's
 * credential). A fresh disk cannot restore them, so a layered workspace refuses a caller that did
 * not rebuild the preparation. This is the disk decision, not a credential check: a blank
 * workspace would otherwise start commands without its profile values. A repository clones
 * with the Sandbox DO's own credential, so a fresh disk needs nothing else from the caller.
 */
export function wakeDiskRefusal(facts: {
  freshDisk: boolean;
  /** A layered workspace whose caller sent no rebuilt preparation. */
  needsRebuiltLayers: boolean;
}): Refusal | null {
  if (facts.freshDisk && facts.needsRebuiltLayers)
    return {
      error: {
        code: 'layers_required',
        message: 'The workspace needs its environment and profile layers to prepare a fresh disk',
        retryable: true,
      },
      diagnostic: {
        event: 'sandbox_v1_layers_required',
        reason: 'fresh_disk_requires_rebuilt_preparation',
      },
    };
  return null;
}

/**
 * The two-phase workspace preparation. It adopts the placement, starts
 * compute, journals the attempt, and dispatches `sandbox.prepare` when the
 * wrapper binds. It returns at once with the generation; the caller polls the
 * workspace record for `ready` or `failed`, matching the public `202`.
 */
export async function startWorkspacePrepare(
  platform: Platform,
  db: PrepareDatabase,
  owners: PrepareOwners,
  input: { spec: SandboxPrepareSpec; credentials?: SandboxPrepareCredentials }
): Promise<
  | { state: 'preparing'; generation: string; specRevision: number }
  | { error: ControlPlaneRequestError }
> {
  const spec = sandboxPrepareSpecSchema.parse(input.spec);
  const supplied = sandboxPrepareCredentialsSchema.optional().parse(input.credentials);
  // The Sandbox DO issues every Git credential itself. A Worker that still sends its own is
  // accepted, and those tokens are dropped here, so none can reach the sandbox.
  const credentials = networkSecretCredentials(supplied);
  validateWorkspaceGitUrls(spec);
  if (spec.workspaceSnapshot !== undefined || spec.retainedAllocationId !== undefined)
    throw new Error('The preparation spec must not carry disk provenance');
  const workspace = requireLiveWorkspace(readWorkspaceSpec(db));
  const allocation = await owners.allocation.read();
  const refused = prepareRefusal({
    spec,
    workspace,
    allocation,
    v1: isSandboxV1Workspace(readWorkspaceSpec(db)),
  });
  if (refused !== null) return answerRefusal(platform, workspace, refused);
  // A started release owns the retained disk. Report the retryable pending state before the disk
  // question, whose provider read must not advance the teardown outside the alarm's retry backoff.
  if (owners.teardown.releaseStarted()) return { error: DISK_RECOVERY_PENDING };
  const ensure = workspacePlacementInput(readWorkspaceSpec(db), platform.sandboxId);
  const credentialRefused = prepareCredentialRefusal({
    provider: ensure.provider ?? owners.provider.kind(),
    credentials: supplied,
    sessionId: spec.sessionId,
    now: Date.now(),
  });
  if (credentialRefused !== null) return answerRefusal(platform, workspace, credentialRefused);
  // A repository the sandbox can never be issued a credential for fails before compute starts.
  const scmRefused = workspaceScmPreflight(spec, ensure.provider ?? owners.provider.kind());
  if (scmRefused !== null)
    return answerRefusal(platform, workspace, {
      error: {
        code: scmRefused.code,
        message: 'The sandbox cannot be given access to this repository',
        retryable: false,
      },
      diagnostic: { event: 'sandbox_v1_prepare_refused', reason: scmRefused.reason },
    });
  const generation = crypto.randomUUID();
  const deadlineAt = Date.now() + platform.timers().routePreparationMs;
  // The persisted input carries no env and no credentials: a wake re-prepare
  // uses the restored disk and the stamp, never a secret.
  const persisted = JSON.stringify({
    ...spec,
    env: undefined,
    ...(spec.git === undefined ? {} : { git: { ...spec.git, token: undefined } }),
    workspaceSnapshot: undefined,
  });
  const queued = await platform.enqueue(
    async (): Promise<{ attempt: number } | { error: ControlPlaneRequestError }> => {
      const current = requireLiveWorkspace(readWorkspaceSpec(db));
      const state = await owners.allocation.read();
      if (
        owners.stop.inFlight() ||
        state.kind === 'stopping' ||
        (isSandboxV1Workspace(readWorkspaceSpec(db)) && state.unconfirmedProviderRef !== null)
      )
        return { error: WORKSPACE_STOPPING };
      if (
        current.specRevision !== spec.specRevision ||
        (current.prepareSpecJson !== workspace.prepareSpecJson &&
          current.prepareSpecJson !== persisted)
      )
        return { error: PREPARE_SUPERSEDED };
      // The release can commit between the early check and this admission. Report the retryable
      // disk state instead of recording an attempt that the create gate is about to refuse.
      if (owners.teardown.releaseStarted()) return { error: DISK_RECOVERY_PENDING };
      owners.snapshots.fence('preparation');
      // Credentials replace the network-secret grants even when they carry none: a profile that
      // dropped its last secret must not leave the previous alias resolvable.
      if (supplied !== undefined) {
        const secrets = credentials?.networkSecrets ?? {};
        const now = Date.now();
        const expiresAt = Math.min(
          credentials?.expiresAt ?? Infinity,
          now + platform.timers().credentialGrantMs
        );
        if (expiresAt <= now) return { error: PREPARE_CREDENTIAL_EXPIRED };
        // An expired grant no longer authorizes the aliases in its snapshot,
        // even while its cleanup alarm is still pending. Drop it before the new
        // grant so a renewal mints fresh aliases instead of reviving the ones
        // the expired grant left behind.
        expireWorkspacePrepareGrant(platform, db);
        // restart_required is thrown inside the transaction, so the new grants roll back.
        try {
          db.transaction(() => {
            const grants = replaceWorkspaceNetworkSecretGrants(db, {
              workspaceId: workspace.workspaceId,
              sandboxId: platform.sandboxId,
              secrets,
              excludedUrls:
                Object.keys(secrets).length === 0
                  ? []
                  : [...networkSecretInfrastructureUrls(platform.env()), ...workspaceGitUrls(spec)],
            });
            if (
              renewalRequiresHostRestart(
                state,
                owners.provider.kind(),
                owners.provider.pin(),
                grants.flatMap(grant => grant.allowedHosts)
              )
            )
              throw startRefusal(
                'restart_required',
                'The new network secret hosts require a workspace restart',
                false
              );
            issueWorkspacePrepareGrant(db, {
              workspaceId: workspace.workspaceId,
              gitHost: safeGitHost(spec.git?.url),
              networkSecretNames: Object.keys(secrets),
              issuedAt: now,
              expiresAt,
            });
          });
        } catch (error) {
          return { error: refusalOf(error) };
        }
      }
      recordWorkspacePrepareSpec(db, persisted);
      const record = beginWorkspacePrepare(db, {
        allocationGeneration: generation,
        deadlineAt,
      });
      logControlDiagnostic('sandbox_v1_prepare_started', {
        sandboxId: platform.sandboxId,
        workspaceId: workspace.workspaceId,
        mode: workspace.spec.mode,
        attempt: record?.prepareAttempt ?? 0,
        specRevision: workspace.specRevision,
      });
      if (record === null) return { error: PREPARE_SUPERSEDED };
      owners.prepare.begin(record.prepareAttempt, generation);
      await platform.reschedule();
      return { attempt: record.prepareAttempt };
    }
  );
  if ('error' in queued) return queued;
  const { attempt } = queued;
  if ((await owners.allocation.read()).kind === 'stopped') {
    try {
      await ensureCompute(platform, db, owners, ensure);
    } catch (error) {
      owners.prepare.abandon(generation);
      await platform.enqueue(async () => {
        failPrepareAttempt(platform, db, {
          attempt,
          allocationGeneration: generation,
          error:
            error instanceof WorkspaceStartRefusal
              ? error.refusal.code
              : 'provider_admission_failed',
        });
        await platform.reschedule();
      });
      return { error: refusalOf(error) };
    }
  }
  startSandboxPrepare(platform, db, owners, {
    spec,
    credentials,
    generation,
    attempt,
    deadlineAt,
    workspaceId: workspace.workspaceId,
  });
  return { state: 'preparing', generation, specRevision: workspace.specRevision };
}

/** Starts the background preparation and records the in-flight fence. */
function startSandboxPrepare(
  platform: Platform,
  db: PrepareDatabase,
  owners: PrepareOwners,
  input: {
    spec: SandboxPrepareSpec;
    credentials?: NetworkSecretCredentials;
    generation: string;
    attempt: number;
    deadlineAt: number;
    workspaceId: string;
  }
): void {
  platform.waitUntil(
    runSandboxPrepare(platform, db, owners, input).finally(() =>
      owners.prepare.finish(input.attempt)
    )
  );
}

/**
 * The preparation frame a workspace-owned launch receives: the granted
 * network-secret aliases (names only) and the provider-confirmed snapshot
 * provenance of the disk this allocation started from.
 */
async function workspacePrepareSpecWithProvenance(
  db: PrepareDatabase,
  owners: PrepareOwners,
  spec: SandboxPrepareSpec,
  workspaceId: string
): Promise<SandboxPrepareSpec> {
  const grants = owners.workspace.networkSecretGrants() ?? [];
  const env =
    grants.length === 0 ? spec.env : { ...(spec.env ?? {}), ...networkSecretEnvironment(grants) };
  const disk = readWorkspaceSnapshotAllocation(db);
  const state = await owners.allocation.read();
  const currentDisk =
    disk?.allocationId === state.allocationId &&
    disk?.owner.workspaceId === workspaceId &&
    disk.owner.directory === spec.directory
      ? disk
      : undefined;
  const provenance =
    currentDisk?.restore?.confirmed === true
      ? {
          sourceAllocationId: currentDisk.restore.sourceAllocationId,
          workspaceId: currentDisk.owner.workspaceId,
          directory: spec.directory,
        }
      : undefined;
  return {
    ...spec,
    ...(env === undefined ? {} : { env }),
    ...(provenance === undefined ? {} : { workspaceSnapshot: provenance }),
    ...(provenance === undefined && currentDisk?.retainedAllocationId !== undefined
      ? { retainedAllocationId: currentDisk.retainedAllocationId }
      : {}),
  };
}

async function runSandboxPrepare(
  platform: Platform,
  db: PrepareDatabase,
  owners: PrepareOwners,
  input: {
    spec: SandboxPrepareSpec;
    credentials?: NetworkSecretCredentials;
    generation: string;
    attempt: number;
    deadlineAt: number;
    workspaceId: string;
  }
): Promise<void> {
  const fail = async (reason: string, error?: ControlPlaneRequestError) => {
    await platform.enqueue(async () =>
      failPrepareAttempt(platform, db, {
        attempt: input.attempt,
        allocationGeneration: input.generation,
        error: reason,
      })
    );
    logControlDiagnostic(
      'sandbox_v1_prepare_failed',
      { sandboxId: platform.sandboxId, workspaceId: input.workspaceId, reason },
      'warn'
    );
    if (error !== undefined) {
      logControlDiagnostic('sandbox_v1_prepare_error', {
        sandboxId: platform.sandboxId,
        workspaceId: input.workspaceId,
        code: error.code,
        retryable: error.retryable,
      });
    }
  };
  const socket = await waitForWrapperSocket(owners, input.deadlineAt);
  if (socket === null) {
    await fail('sandbox_start_timeout');
    return;
  }
  const attachment = owners.wrapper.attachment(socket);
  const allocationId = attachment?.allocationId;
  if (attachment === null || allocationId === undefined) {
    await fail('connection_changed');
    return;
  }
  // The clone credential is issued for the allocation the wrapper runs on, and only now: an
  // alias reaches the sandbox in this frame and nowhere else.
  const issued = await owners.workspaceScm.issueForPrepare({
    spec: input.spec,
    workspaceId: input.workspaceId,
    allocationId,
    deadlineAt: input.deadlineAt,
  });
  if ('failure' in issued) {
    logControlDiagnostic(
      'workspace_scm_grant_refused',
      {
        sandboxId: platform.sandboxId,
        workspaceId: input.workspaceId,
        code: issued.failure.code,
        retryable: issued.failure.retryable,
        reason: issued.failure.reason,
      },
      'warn'
    );
    await fail(issued.failure.code);
    return;
  }
  const { grant } = issued;
  const prepared = await workspacePrepareSpecWithProvenance(
    db,
    owners,
    input.spec,
    input.workspaceId
  );
  const scmCredentials = grant === null ? {} : workspaceScmFrameCredentials(grant, input.spec);
  const credentials =
    input.credentials === undefined && grant === null
      ? undefined
      : { ...input.credentials, sessionId: input.spec.sessionId, ...scmCredentials };
  const frame = {
    type: 'sandbox.prepare' as const,
    requestId: crypto.randomUUID(),
    spec: prepared,
    ...(credentials === undefined ? {} : { credentials }),
  };
  if (!prepareFrameTokensContained(frame, platform.sandboxId)) {
    // Never reached by a DO-issued grant; the guard keeps any other token out of the sandbox.
    logControlDiagnostic(
      'sandbox_v1_prepare_token_refused',
      { sandboxId: platform.sandboxId, workspaceId: input.workspaceId },
      'error'
    );
    await fail('repository_credential_invalid');
    return;
  }
  const handoff = await platform.enqueue(() =>
    beginControlRequest(
      db,
      owners,
      frame,
      Math.max(1, input.deadlineAt - Date.now()),
      undefined,
      (state, currentSocket) => {
        const current = readWorkspaceSpec(db);
        if (
          current?.desiredState !== 'preparing' ||
          current.workspaceId !== input.workspaceId ||
          current.specRevision !== input.spec.specRevision ||
          current.prepareAttempt !== input.attempt ||
          current.allocationGeneration !== input.generation ||
          owners.stop.inFlight()
        )
          return 'prepare_superseded';
        if (Date.now() >= input.deadlineAt) return 'prepare_timeout';
        if (
          attachment.allocationId !== state.allocationId ||
          attachment.connectionId !== state.connectionId ||
          currentSocket !== socket
        )
          return 'connection_changed';
        if (
          input.credentials !== undefined &&
          workspacePrepareGrantExpired(readWorkspacePrepareGrant(db), Date.now())
        )
          return 'credential_expired';
        // The grant is stored before its aliases leave in the frame, so admission knows them.
        if (grant !== null) {
          if (grant.allocationId !== state.allocationId) return 'connection_changed';
          writeWorkspaceScmGrant(db, grant);
        }
        owners.snapshots.fence('preparation');
      }
    )
  );
  const result = 'error' in handoff ? handoff.error : await handoff.promise;
  if (!result.ok) {
    await fail(result.error.code, result.error);
    return;
  }
  const parsed = sandboxPrepareResultSchema.safeParse(result.result);
  if (!parsed.success) {
    await fail('invalid_prepare_result');
    return;
  }
  const record = await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    if (
      owners.wrapper.bound(state) !== socket ||
      state.connectionId !== attachment.connectionId ||
      state.allocationId !== attachment.allocationId ||
      Date.now() >= input.deadlineAt
    )
      return null;
    const completed = completeWorkspacePrepare(db, {
      attempt: input.attempt,
      allocationGeneration: input.generation,
      setupExecuted: parsed.data.setupExecuted,
    });
    const disk = readWorkspaceSnapshotAllocation(db);
    if (
      completed !== null &&
      disk?.allocationId === state.allocationId &&
      disk.owner.workspaceId === completed.workspaceId
    )
      writeWorkspaceSnapshotAllocation(db, { ...disk, prepared: true });
    if (completed !== null) await touchWorkspaceActivity(platform, db, owners, state.allocationId);
    return completed;
  });
  if (record === null) {
    await fail('prepare_superseded');
    return;
  }
  logControlDiagnostic('sandbox_v1_prepare_finished', {
    sandboxId: platform.sandboxId,
    workspaceId: input.workspaceId,
    outcome: parsed.data.outcome,
    setupExecuted: parsed.data.setupExecuted,
    attempt: input.attempt,
    specRevision: record?.specRevision ?? input.spec.specRevision,
  });
}

async function waitForWrapperSocket(
  owners: PrepareOwners,
  deadlineAt: number
): Promise<WebSocket | null> {
  for (;;) {
    const socket = owners.wrapper.bound(await owners.allocation.read());
    if (socket !== null) return socket;
    if (Date.now() >= deadlineAt) return null;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

/**
 * Fails the journaled attempt, if it is still the current one, and revokes the clone credential it
 * was issued: a failed preparation keeps no repository access.
 */
function failPrepareAttempt(
  platform: Platform,
  db: PrepareDatabase,
  input: Parameters<typeof failWorkspacePrepare>[1]
): void {
  if (failWorkspacePrepare(db, input) !== null)
    dropWorkspaceScmGrant(platform, db, 'prepare_failed');
}

/** Marks an expired preparation failed, unless its dispatch is still running. */
export function reconcileWorkspacePrepareDeadline(
  platform: Platform,
  db: PrepareDatabase,
  owners: Pick<PrepareOwners, 'prepare'>
): void {
  const workspace = readWorkspaceSpec(db);
  const deadline = workspacePrepareDeadlineAt(workspace);
  if (deadline === null || workspace === null || Date.now() < deadline) return;
  if (owners.prepare.dispatching(workspace.prepareAttempt)) return;
  failPrepareAttempt(platform, db, {
    attempt: workspace.prepareAttempt,
    allocationGeneration: workspace.allocationGeneration ?? '',
    error: 'prepare_timeout',
  });
  logControlDiagnostic(
    'sandbox_v1_prepare_failed',
    {
      sandboxId: platform.sandboxId,
      workspaceId: workspace.workspaceId,
      reason: 'prepare_timeout',
    },
    'warn'
  );
}

/**
 * Drops the setup/Git grant and the workspace's network-secret grants, which a preparation mints
 * together, so neither outlives the other. Synchronous, so a caller may drop them inside its own
 * transaction.
 */
export function dropWorkspacePrepareGrants(db: PrepareDatabase, workspaceId: string): void {
  revokeWorkspacePrepareGrant(db);
  deleteWorkspaceNetworkSecretGrants(db, workspaceId);
}

/** Drops an expired setup/Git grant and records why a retry needs new input. */
export function expireWorkspacePrepareGrant(platform: Platform, db: PrepareDatabase): void {
  const grant = readWorkspacePrepareGrant(db);
  if (grant === null || !workspacePrepareGrantExpired(grant, Date.now())) return;
  dropWorkspacePrepareGrants(db, grant.workspaceId);
  logControlDiagnostic('workspace_credential_expired', {
    sandboxId: platform.sandboxId,
    workspaceId: grant.workspaceId,
    reason: 'credential_grant_expired',
  });
}

/**
 * A live allocation may renew only the secret hosts its pinned policy already
 * carries: a new host needs a restart, so a renewal must never install one.
 */
function renewalRequiresHostRestart(
  state: AllocationState,
  provider: AgentSandboxProvider,
  pin: StoredProviderPin | null,
  hosts: readonly string[]
): boolean {
  if (state.kind === 'stopped') return false;
  const pinnedHosts =
    provider === 'aws-ec2' ? (pin?.networkSecretHosts ?? []) : pin?.egressAllowlist;
  return pinnedHosts !== undefined && hosts.some(host => !pinnedHosts.includes(host));
}

/**
 * Whether the renewal references alone would install an AWS proxy allowlist the
 * proxy refuses. The pinned policy is already valid, so only the added secret
 * hosts can exceed the grant's host limit.
 */
function renewalExceedsAwsProxyAllowlist(
  platform: Platform,
  ensure: EnsureAllocationInput,
  hosts: readonly string[],
  repositoryUrl: string | undefined
): boolean {
  const policy = egressPolicySchema.safeParse(ensure);
  if (!policy.success) throw new ProviderCreationError('invalid_configuration');
  const allowlist = launchEgressAllowlist(policy.data, hosts, platform.env(), repositoryUrl);
  return (
    allowlist !== undefined &&
    !awsStackProxyGrantSchema.shape.allowlist.safeParse(allowlist).success
  );
}

/**
 * Whether a retained chat route snapshot pins a secret host the renewed grants
 * do not carry. The wake re-pins a stopped AWS stack proxy to the renewed
 * hosts, so that chat's next preparation would fail with
 * invalid_configuration. The renewal is declined instead, and the live grant
 * keeps the hosts the retained route needs.
 */
function retainedRouteNeedsOtherHosts(
  db: PrepareDatabase,
  workspaceId: string,
  hosts: readonly string[]
): boolean {
  return retainedRouteNetworkSecretHosts(db, workspaceId).some(host => !hosts.includes(host));
}

/**
 * The renewal-only references a wake may use: the current network-secret
 * references the caller re-read from the workspace's environment and profile.
 * A reference that moved provider, names an excluded destination, cannot be
 * minted, needs a host the live allocation does not carry, would push an AWS
 * stack proxy past its grant host limit, or would leave a retained chat route
 * snapshot needing a host the renewed grants do not carry is dropped before
 * any write, so an unusable renewal never keeps the files on a verified disk
 * away. Every other wake failure is not a renewal refusal and still fails the
 * start.
 */
async function renewableNetworkSecretCredentials(
  platform: Platform,
  db: PrepareDatabase,
  owners: PrepareOwners,
  spec: SandboxPrepareSpec,
  credentials: SandboxPrepareCredentials | undefined
): Promise<SandboxPrepareCredentials | undefined> {
  const secrets = credentials?.networkSecrets;
  if (credentials === undefined || Object.keys(secrets ?? {}).length === 0) return undefined;
  const ensure = workspacePlacementInput(readWorkspaceSpec(db), platform.sandboxId);
  const provider = ensure.provider ?? owners.provider.kind();
  const state = await owners.allocation.read();
  let reason: string | null = null;
  try {
    const parsed = networkSecretsSchema.parse(secrets);
    const hosts = Object.values(parsed).flatMap(secret => secret.allowedHosts);
    if (networkSecretProviderError(provider, secrets) !== null) reason = 'provider_mismatch';
    else if (
      provider === 'aws-ec2' &&
      renewalExceedsAwsProxyAllowlist(platform, ensure, hosts, spec.git?.url)
    )
      reason = 'proxy_allowlist_too_large';
    else if (provider === 'aws-ec2' && retainedRouteNeedsOtherHosts(db, spec.workspaceId, hosts))
      reason = 'route_hosts_incompatible';
    else if (renewalRequiresHostRestart(state, provider, owners.provider.pin(), hosts))
      reason = 'hosts_require_restart';
    else
      assertNetworkSecretDestinations(parsed, [
        ...networkSecretInfrastructureUrls(platform.env()),
        ...workspaceGitUrls(spec),
      ]);
  } catch {
    reason = 'invalid_configuration';
  }
  if (reason === null) return credentials;
  logControlDiagnostic(
    'sandbox_v1_wake_renewal_refused',
    { sandboxId: platform.sandboxId, reason: `network_secret_renewal_${reason}` },
    'warn'
  );
  return undefined;
}

/**
 * Starts or resumes compute for an adopted workspace and re-establishes the
 * workspace preparation. A fresh wrapper refuses exec and files until it
 * receives `sandbox.prepare`, so a wake without it leaves a running sandbox
 * that cannot serve the workspace.
 *
 * A caller that holds configuration the persisted preparation deliberately
 * omits (environment and profile variables, decrypted secrets, every root's
 * credential) passes the rebuilt `spec`; it is validated against the stored
 * record exactly like a first preparation. A layered workspace that must
 * prepare a fresh disk and names no rebuilt `spec` is refused with
 * `layers_required` before compute starts, so its setup commands never run
 * without those values.
 *
 * `renewNetworkSecrets` marks credentials that carry only the network-secret
 * references a wake renews. They are optional by nature: the Durable Object
 * drops those it cannot apply before any write, and the wake proceeds
 * without them.
 */
export async function wakeWorkspace(
  platform: Platform,
  db: PrepareDatabase,
  owners: PrepareOwners,
  input: {
    credentials?: SandboxPrepareCredentials;
    spec?: SandboxPrepareSpec;
    renewNetworkSecrets?: true;
  }
): Promise<{ generation: string; preparing: boolean; error?: ControlPlaneRequestError }> {
  const refused = (error: ControlPlaneRequestError) => ({
    generation: '',
    preparing: false,
    error,
  });
  const workspace = requireLiveWorkspace(readWorkspaceSpec(db));
  const allocation = await owners.allocation.read();
  // A started release owns the retained disk: report the retryable pending state before any disk
  // read can advance the provider teardown outside the alarm's retry backoff.
  if (owners.teardown.releaseStarted()) return refused(DISK_RECOVERY_PENDING);
  const decision = wakeDecision({
    durable: owners.provider.durable(),
    allocation,
    preparation:
      input.spec ??
      (workspace.prepareSpecJson === null
        ? null
        : parsePersistedPrepareSpec(workspace.prepareSpecJson)),
  });
  if ('error' in decision) return refused(decision.error);
  const parsed = decision.prepare;
  // The disk source changes this wake only when its answer can change the
  // outcome: a layered workspace that did not rebuild its preparation. Any
  // other sandbox takes the base path, and its background launch keeps the
  // provider's own disk check and retry.
  const allocationStopped = (await owners.allocation.read()).kind === 'stopped';
  const needsRebuiltLayers = hasWorkspaceLayers(workspace.spec) && input.spec === undefined;
  let prepareFreshDisk = false;
  if (allocationStopped && needsRebuiltLayers) {
    try {
      prepareFreshDisk = !(await workspaceDiskCanRestore(platform, db, owners, workspace));
    } catch (error) {
      // An inconclusive provider disk check is a retryable disk state, not a
      // wake failure: do not rebuild the layers and do not start compute.
      if (error instanceof ProviderCreationError && error.code === 'stopping')
        return refused(DISK_RECOVERY_PENDING);
      throw error;
    }
  }
  const diskRefused = wakeDiskRefusal({ freshDisk: prepareFreshDisk, needsRebuiltLayers });
  if (diskRefused !== null) return refused(answerRefusal(platform, workspace, diskRefused).error);
  const credentials =
    input.renewNetworkSecrets === true
      ? await renewableNetworkSecretCredentials(platform, db, owners, parsed, input.credentials)
      : input.credentials;
  const started = await startWorkspacePrepare(platform, db, owners, {
    spec: parsed,
    ...(credentials === undefined ? {} : { credentials }),
  });
  if ('error' in started) return refused(started.error);
  return { generation: started.generation, preparing: true };
}

export async function workspaceDiskCanRestore(
  platform: Platform,
  db: PrepareDatabase,
  owners: PrepareOwners,
  workspace: WorkspaceSpecRecord
): Promise<boolean> {
  // A started release owns the disk. Do not ask the provider: its answer can advance the teardown
  // outside the alarm's retry backoff. The retryable pending state is not "no disk": callers
  // translate `stopping`.
  if (owners.teardown.releaseStarted()) throw new ProviderCreationError('stopping');
  const stop = isSandboxV1Workspace(readWorkspaceSpec(db)) ? await owners.stop.read() : undefined;
  const snapshot = readWorkspaceSnapshot(db, workspace.workspaceId);
  if (
    stop?.retainedDisk === undefined &&
    snapshot !== null &&
    snapshot.provider === owners.provider.adapter().workspaceSnapshots?.provider &&
    snapshot.directory === workspace.spec.directory &&
    snapshot.sandboxId === platform.sandboxId
  )
    return true;
  const disk = readWorkspaceSnapshotAllocation(db);
  return (
    disk?.owner.workspaceId === workspace.workspaceId &&
    disk.owner.directory === workspace.spec.directory &&
    retainedWorkspaceRestore(disk, disk.owner, stop?.retainedDisk?.allocationId) !== undefined &&
    (await owners.provider
      .adapter()
      .retainedWorkspace?.available(stop?.retainedDisk?.providerRef)) === true
  );
}
