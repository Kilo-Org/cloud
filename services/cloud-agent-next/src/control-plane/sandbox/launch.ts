import { withTimeout } from '@kilocode/worker-utils';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import type { drizzle } from 'drizzle-orm/durable-sqlite';
import { awsRequestCode } from '../../byoc/aws-errors.js';
import {
  assertContainerAccountAvailable,
  containerAccountUserIds,
  createAccountAdmissionContext,
  requiresContainerAccountAdmission,
  type AccountAdmissionContext,
} from '../../container-account-admission.js';
import { getContainerCapacityFailureReason } from '../../container-concurrency.js';
import type { NetworkSecretGrant } from '../../network-secrets/grants.js';
import { isContainersLaunchInterrupted } from '../../sandbox-containers/launch-interrupted.js';
import { NativeStartupProbeTimeoutError } from '../../sandbox-control/cloudflare-containers-provider.js';
import {
  generateSandboxCredential,
  hashSandboxCredential,
  mintSandboxLaunchCredential,
} from '../../sandbox-control/credential.js';
import {
  logControlDiagnostic,
  sanitizeDiagnosticToken,
} from '../../sandbox-control/diagnostics.js';
import {
  factoryProviderCallUnsettled,
  recordFactoryAllocationDispatch,
  recordFactoryAllocationStop,
  trackFactoryProviderCall,
} from './factory-allocation-evidence.js';
import { downloadedStartup } from '../../sandbox-control/downloaded-startup.js';
import {
  ProviderCreationError,
  ProviderSnapshotCreationError,
  snapshotStartsDuringCreate,
  type ProviderCreateIntent,
  type ProviderLaunchOptions,
  type ProviderLaunchResult,
  type ProviderStartSource,
} from '../../sandbox-control/provider.js';
import { providerFailureReason } from '../../sandbox-control/provider-failure.js';
import { RetiredSandboxProviderError } from '../../sandbox-control/retired-provider.js';
import { RuntimeReleaseStorageError } from '../../sandbox-control/runtime-release-loader.js';
import {
  newSandboxHarness,
  selectStartup,
  type StartupCohortContext,
} from '../../sandbox-control/startup-selection.js';
import {
  buildControlWrapperLaunchEnv,
  controlWorkloadOverrides,
  type ControlWorkloadLaunchEnv,
} from '../../sandbox-control/wrapper-launch-env.js';
import { readCloudAgentNextSecret } from '../../secrets.js';
import {
  CONTROL_PLANE_ALLOCATION_ID_ENV,
  type ControlPlaneRequestError,
} from '../../shared/control-plane-protocol.js';
import type { RuntimeHarness } from '../../shared/control-plane-runtime-contract.js';
import { COMPUTE_ADMISSION_TIMEOUT_MS } from '../../shared/control-plane-timers.js';
import {
  CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV,
  commitReadTimeoutSubtypeEnabled,
} from '../../shared/runtime-environment.js';
import type { AgentSandboxProvider } from '../../types.js';
import {
  CREATE_ATTEMPT_LIMIT,
  FACTORY_CREATE_RETRY,
  type AllocationEvent,
  type AllocationState,
} from './allocation.js';
import {
  clearNativeBillingAdmissionDeadline,
  nativeBillingAdmissionDeadlineAt,
} from './native-billing-admission.js';
import type { Platform } from './platform.js';
import { dispatchProviderPin, pinFromInput, type EnsureAllocationInput } from './provider-pin.js';
import { reconcileProviderLaunch } from './provider-lifecycle.js';
import type { ProviderRuntime } from './provider-runtime.js';
import { safeGitRepositoryUrl } from './prepare-spec.js';
import {
  beginRepositoryLaunch,
  readRepositoryLaunch,
  recordRepositoryLaunch,
} from './repository-launch.js';
import {
  listPreparingRouteAttemptDeadlines,
  listPreparingRouteCohortHints,
  listPreparingRoutes,
  listRoutes,
  pendingRouteDeadlineAt,
  routeRetryAllowed,
  type RouteRecord,
} from './routes.js';
import {
  EnvironmentSnapshotRequiredError,
  EnvironmentSnapshotUnusableError,
  environmentSnapshotLaunch,
  failConnectedSnapshotMiss,
  failEnvironmentSnapshotRequired,
  failEnvironmentSnapshotUnusable,
  failPendingWorkspaceRestore,
  failSnapshotStart,
  failWorkspaceSnapshotStart,
  launchWithSnapshotRetry,
  remainingMs,
  SandboxLaunchDeadlineError,
  snapshotLaunchDeps,
  snapshotStartFailure,
  SnapshotStartFailureError,
  workspaceSnapshotLaunch,
  WorkspaceSnapshotLaunchError,
  type SnapshotStartOwners,
  type SnapshotStartSelection,
} from './snapshot-start.js';
import {
  computeAdmissionTimeoutMs,
  workspaceComputeAdmission,
  type WorkspaceAdmissionResult,
  type WorkspaceLeaseState,
} from './workspace-lease.js';
import { beginFactoryWorkspaceStop, type StopOwners } from './workspace-stop.js';
import type { FreshBillingAdmission } from '../../v1/admission.js';
import { V1Failure } from '../../v1/errors.js';
import { assertIsolatedRepositoryControls } from '../../v1/isolated-repository.js';
import type { ProviderBillingAdmission } from '../../sandbox-control/provider.js';
import { workspacePlacementInput } from './workspace-placement.js';
import type { WorkspacePrepareState } from './workspace-prepare.js';
import {
  clearWorkspaceSnapshotAllocation,
  readWorkspaceSnapshotAllocation,
  retainedWorkspaceRestore,
  sameWorkspaceSnapshotIdentity,
  workspaceSnapshotOwner,
  workspaceSpecSnapshotOwner,
  writeWorkspaceSnapshotAllocation,
} from './workspace-snapshot.js';
import {
  isSandboxV1Workspace,
  markWorkspacePrepareFailed,
  readWorkspaceSpec,
  readWorkspaceSpecForLaunch,
  requiresExactWorkspaceStop,
  requireLiveWorkspace,
  requiresSandboxV1,
  workspacePrepareDeadlineAt,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import type { StoredProviderPin } from './provider-adapters.js';
import {
  cancelRetainedWorkspaceRelease,
  type RetainedWorkspaceReleaseState,
} from './workspace-teardown.js';
import type { WrapperLink } from './wrapper-link.js';

/**
 * A start the caller can act on, such as a workspace that is still stopping or a preparation that
 * needs a fresh credential. Wake and the v1 prepare answer it as their `error`, so it reaches the
 * route as a coded refusal instead of an RPC exception.
 */
export class WorkspaceStartRefusal extends Error {
  constructor(readonly refusal: ControlPlaneRequestError) {
    super(refusal.message);
    this.name = 'WorkspaceStartRefusal';
  }
}

export function startRefusal(
  code: string,
  message: string,
  retryable: boolean
): WorkspaceStartRefusal {
  return new WorkspaceStartRefusal({ code, message, retryable });
}

function absorbLateRejection<T>(promise: Promise<T>): Promise<T> {
  void promise.catch(() => {});
  return promise;
}

/**
 * The create attempt in flight: from the start of a create or of a launch reconciliation until it
 * settles, and within it whether its provider launch has returned. In memory: an eviction ends it,
 * and reconciliation then resumes an issued launch.
 */
export function createLaunchState() {
  let flight: { allocationId: string; launching: boolean } | null = null;
  return {
    /** Whether a create attempt is in flight; it owns the create deadline and dispatches its result. */
    busy: (): boolean => flight !== null,
    /**
     * Whether the provider launch of `allocationId` has not returned yet. A wrapper may connect
     * before the launch reports how the container started; it receives no preparation until then,
     * so a requested snapshot that did not start is never prepared as a fresh workspace.
     */
    launching: (allocationId: string | null): boolean =>
      flight?.launching === true && flight.allocationId === allocationId,
    begin(allocationId: string): void {
      flight = { allocationId, launching: false };
    },
    launchStarted(allocationId: string): void {
      flight = { allocationId, launching: true };
    },
    /** The provider launch of `allocationId` returned, however it went. */
    launchReturned(allocationId: string): void {
      if (flight?.allocationId === allocationId) flight = { allocationId, launching: false };
    },
    end(): void {
      flight = null;
    },
  };
}

const ADMISSION_HANDOFF_TTL_MS = 1_000;

type AdmissionWorkspaceIdentity = {
  workspaceId: string;
  specRevision: number;
  allocationGeneration: string | null;
  prepareAttempt: number;
  specKey: string;
};

function admissionWorkspaceIdentity(
  workspace: WorkspaceSpecRecord | null
): AdmissionWorkspaceIdentity | null {
  if (workspace === null) return null;
  return {
    workspaceId: workspace.workspaceId,
    specRevision: workspace.specRevision,
    allocationGeneration: workspace.allocationGeneration,
    prepareAttempt: workspace.prepareAttempt,
    specKey: JSON.stringify(workspace.spec),
  };
}

function sameAdmissionWorkspace(
  left: AdmissionWorkspaceIdentity | null,
  right: AdmissionWorkspaceIdentity | null
): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.workspaceId === right.workspaceId &&
    left.specRevision === right.specRevision &&
    left.allocationGeneration === right.allocationGeneration &&
    left.prepareAttempt === right.prepareAttempt &&
    left.specKey === right.specKey
  );
}

function pinFingerprint(pin: StoredProviderPin): string {
  return JSON.stringify(pin);
}

type AdmissionHandoff = {
  allocationId: string;
  workspace: AdmissionWorkspaceIdentity;
  desiredState: WorkspaceSpecRecord['desiredState'];
  pin: string;
  billingGeneration: string | null;
  freshAdmission: FreshBillingAdmission | undefined;
  accountAdmission: AccountAdmissionContext;
  expiresAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

/**
 * One in-memory, single-use entry per sandbox: the fresh workspace admission an ensure just made
 * for its allocation, before dispatch can start the create. It expires on its own and is removed
 * on consumption, supersession, stop, failure or a changed workspace, placement, pin, billing
 * generation or preparation.
 */
const admissionHandoffs = new WeakMap<object, AdmissionHandoff>();

function handoffKey(owners: LaunchOwners): object {
  const launch = (owners as Partial<LaunchOwners>).launch;
  return launch !== undefined && launch !== null ? launch : owners;
}

function removeAdmissionHandoff(key: object, entry: AdmissionHandoff): void {
  if (admissionHandoffs.get(key) !== entry) return;
  if (entry.timer !== undefined) clearTimeout(entry.timer);
  admissionHandoffs.delete(key);
}

function clearAdmissionHandoff(owners: LaunchOwners, allocationId?: string): void {
  const key = handoffKey(owners);
  const entry = admissionHandoffs.get(key);
  if (entry !== undefined && (allocationId === undefined || entry.allocationId === allocationId))
    removeAdmissionHandoff(key, entry);
}

function consumeAdmissionHandoff(
  owners: LaunchOwners,
  input: {
    allocationId: string;
    workspace: WorkspaceSpecRecord | null;
    pin: StoredProviderPin | null;
    createDeadlineAt: number | null;
  }
): AdmissionHandoff | undefined {
  const key = handoffKey(owners);
  const entry = admissionHandoffs.get(key);
  if (entry === undefined) return undefined;
  const remove = () => {
    removeAdmissionHandoff(key, entry);
    return undefined;
  };
  if (entry.allocationId !== input.allocationId) return remove();
  const now = Date.now();
  if (now >= entry.expiresAt) return remove();
  if (input.createDeadlineAt !== null && now >= input.createDeadlineAt) return remove();
  if (input.pin === null || input.workspace === null) return remove();
  const workspaceIdentity = admissionWorkspaceIdentity(input.workspace);
  if (!sameAdmissionWorkspace(entry.workspace, workspaceIdentity)) return remove();
  if (entry.desiredState !== input.workspace.desiredState) return remove();
  if (entry.pin !== pinFingerprint(input.pin)) return remove();
  if (owners.stop.inFlight() || owners.stop.factoryGrantDenied()) return remove();
  if (!owners.prepare.authorizes(input.workspace.allocationGeneration)) return remove();
  const recorded = owners.lease.readBillingAdmission(input.allocationId)?.billingGeneration;
  if (recorded !== undefined && recorded !== entry.billingGeneration) return remove();
  removeAdmissionHandoff(key, entry);
  return entry;
}

function sameEnsureState(left: AllocationState, right: AllocationState): boolean {
  return (
    left.kind === right.kind &&
    left.allocationId === right.allocationId &&
    left.providerRef === right.providerRef
  );
}

type EnsureAdmissionFlight = {
  key: string;
  deadlineAt: number;
  accountAdmission: AccountAdmissionContext;
  promise: Promise<WorkspaceAdmissionResult>;
};

type EnsureMeterFlight = {
  key: string;
  promise: Promise<ProviderBillingAdmission | void>;
  release?: (billingGeneration: string, admissionClaim?: string) => Promise<void>;
  claims: number;
  consumed: boolean;
  generation?: string;
  claim?: string;
  settlement?: Promise<void>;
};

function settleMeterFlight(platform: Platform, flight: EnsureMeterFlight): Promise<void> {
  if (flight.settlement !== undefined) return flight.settlement;
  if (flight.generation === undefined || flight.release === undefined) return Promise.resolve();
  const generation = flight.generation;
  const claim = flight.claim;
  flight.settlement = Promise.resolve()
    .then(() =>
      claim === undefined ? flight.release?.(generation) : flight.release?.(generation, claim)
    )
    .then(() => undefined)
    .catch(error => {
      logControlDiagnostic(
        'meter_admission_settlement_failed',
        {
          sandboxId: platform.sandboxId,
          billingGeneration: sanitizeDiagnosticToken(generation),
          errorName: sanitizeDiagnosticToken(error instanceof Error ? error.name : 'unknown'),
        },
        'warn'
      );
    });
  return flight.settlement;
}

function clearMeterFlight(runtime: EnsureRuntime, flight: EnsureMeterFlight): void {
  if (runtime.meterFlight === flight) runtime.meterFlight = undefined;
}

function releaseMeterClaim(
  platform: Platform,
  runtime: EnsureRuntime,
  flight: EnsureMeterFlight,
  consumed: boolean
): Promise<void> {
  if (consumed) flight.consumed = true;
  flight.claims = Math.max(0, flight.claims - 1);
  if (flight.claims > 0) return Promise.resolve();
  // Keep the flight joinable until every attempt that joined it has released
  // its claim, so a late attempt cannot open a second admission on the same
  // generation while an earlier attempt has not committed yet.
  clearMeterFlight(runtime, flight);
  if (flight.consumed) return Promise.resolve();
  return settleMeterFlight(platform, flight);
}

type EnsureRuntime = {
  sequence: number;
  admissionFlight?: EnsureAdmissionFlight;
  meterFlight?: EnsureMeterFlight;
};

const ensureRuntimes = new WeakMap<object, EnsureRuntime>();

function ensureRuntimeFor(owners: LaunchOwners): EnsureRuntime {
  const existing = ensureRuntimes.get(owners);
  if (existing !== undefined) return existing;
  const created: EnsureRuntime = { sequence: 0 };
  ensureRuntimes.set(owners, created);
  return created;
}

type EnsureSnapshot = {
  state: AllocationState;
  requiresV1: boolean;
  workspace: WorkspaceSpecRecord | null;
  workspaceIdentity: AdmissionWorkspaceIdentity | null;
  desiredState: WorkspaceSpecRecord['desiredState'] | null;
  stopRequestCount: number | undefined;
};

function stopRequestedSince(snapshot: EnsureSnapshot, owners: LaunchOwners): boolean {
  if (owners.stop.inFlight()) return true;
  const requestCount = (owners.stop as { requestCount?: () => number }).requestCount?.();
  return (
    requestCount !== undefined &&
    snapshot.stopRequestCount !== undefined &&
    requestCount !== snapshot.stopRequestCount
  );
}

async function assertV1ComputeAdmission(
  platform: Platform,
  db: LaunchDatabase,
  owners: LaunchOwners,
  allocationId: string | null,
  onQueue = false,
  deadlineAt?: number,
  options?: {
    admission?: Promise<WorkspaceAdmissionResult>;
    accountAdmission?: AccountAdmissionContext;
    onWorkflowNotAuthorized?: () => Promise<void>;
  }
): Promise<FreshBillingAdmission | undefined> {
  if (owners.stop.factoryGrantDenied())
    throw startRefusal('compute_not_entitled', 'Factory workflow authorization denied', false);
  const admission = options?.admission
    ? await options.admission
    : await workspaceComputeAdmission(
        platform,
        db,
        owners,
        allocationId,
        deadlineAt,
        options?.accountAdmission
      );
  if (admission.ok) return admission.freshAdmission;
  if (admission.reason === 'workflow_not_authorized') {
    const fence =
      options?.onWorkflowNotAuthorized ??
      (async () => {
        const current = await owners.allocation.read();
        await beginFactoryWorkspaceStop(platform, db, owners, current.allocationId, true);
      });
    if (onQueue) await fence();
    else await platform.enqueue(fence);
  }
  if (admission.retryable)
    throw startRefusal('compute_admission_unavailable', 'Compute admission is unavailable', true);
  throw startRefusal(
    'compute_not_entitled',
    'The workspace is not entitled to sandbox compute',
    false
  );
}

type LaunchDatabase = ReturnType<typeof drizzle>;

/**
 * A started retained-disk release owns the disk, so the create cannot run yet.
 * It is not a provider failure: the route reports the retryable pending state.
 */
class RetainedWorkspaceReleasePendingError extends Error {
  constructor() {
    super('The workspace disk is being released');
    this.name = 'RetainedWorkspaceReleasePendingError';
  }
}

/** The owners a create attempt and a launch reconciliation ask. Each answer is read when it is used. */
export type LaunchOwners = SnapshotStartOwners &
  StopOwners & {
    launch: ReturnType<typeof createLaunchState>;
    lease: WorkspaceLeaseState;
    provider: Pick<
      ProviderRuntime,
      | 'adapter'
      | 'allocationName'
      | 'bind'
      | 'build'
      | 'containment'
      | 'harness'
      | 'kind'
      | 'leaseMs'
      | 'setHarness'
    >;
    wrapper: Pick<WrapperLink, 'expect' | 'expected'>;
    prepare: Pick<WorkspacePrepareState, 'authorizes' | 'dispatching'>;
    teardown: RetainedWorkspaceReleaseState;
    routes: {
      /** Sends a preparing route its preparation, unless a launch or a snapshot restore holds it back. */
      sendPrepare(state: AllocationState, route: RouteRecord): void;
    };
    workspace: { networkSecretGrants(): readonly NetworkSecretGrant[] | undefined };
  };

type CommitWorkspaceValidation =
  | { kind: 'discard' }
  | { kind: 'valid'; workspace: WorkspaceSpecRecord | null };

/**
 * Revalidates the allocation, workspace and stop state inside a queued commit before binding
 * or dispatching. `requirePreparedWorkspace` enforces that a v1 workspace still has an active
 * preparation; otherwise the workspace only has to still match the snapshot's desired state.
 */
async function validateCommitWorkspace(
  snapshot: EnsureSnapshot,
  db: LaunchDatabase,
  owners: LaunchOwners,
  options: { requirePreparedWorkspace: boolean }
): Promise<CommitWorkspaceValidation> {
  const state = await owners.allocation.read();
  if (!sameEnsureState(snapshot.state, state)) return { kind: 'discard' };
  const workspace = readWorkspaceSpec(db);
  if (stopRequestedSince(snapshot, owners)) {
    clearAdmissionHandoff(owners);
    throw new Error('The workspace is stopping');
  }
  if (owners.stop.factoryGrantDenied()) {
    clearAdmissionHandoff(owners);
    throw startRefusal('compute_not_entitled', 'Factory workflow authorization denied', false);
  }
  if (snapshot.requiresV1) {
    const live = requireLiveWorkspace(workspace);
    if (!sameAdmissionWorkspace(snapshot.workspaceIdentity, admissionWorkspaceIdentity(live)))
      return { kind: 'discard' };
    if (options.requirePreparedWorkspace) {
      if (
        live.desiredState !== 'preparing' ||
        !owners.prepare.authorizes(live.allocationGeneration)
      )
        throw new Error('The workspace has no active preparation');
    } else if (live.desiredState !== snapshot.desiredState) {
      return { kind: 'discard' };
    }
  } else if (
    (snapshot.workspace === null) !== (workspace === null) ||
    (workspace !== null && workspace.desiredState !== snapshot.desiredState)
  ) {
    return { kind: 'discard' };
  }
  return { kind: 'valid', workspace };
}

/**
 * Admits compute and starts the allocation, from the pin `input` sets when the sandbox is
 * stopped. Takes a short queued snapshot, runs the bounded admission and meter work off the
 * serial queue, and revalidates everything in a short queued commit before binding or dispatch.
 */
export async function ensureCompute(
  platform: Platform,
  db: LaunchDatabase,
  owners: LaunchOwners,
  input: EnsureAllocationInput
): Promise<void> {
  const runtime = ensureRuntimeFor(owners);
  const attempt = ++runtime.sequence;
  clearAdmissionHandoff(owners);
  const allocationId = crypto.randomUUID();
  // Bound the baseline to enqueue order: a stop joined while the snapshot waits on the serial
  // queue must be detected, not folded into the snapshot.
  const stopRequestCount = (owners.stop as { requestCount?: () => number }).requestCount?.();
  const snapshot: EnsureSnapshot = await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    const workspace = readWorkspaceSpec(db);
    const requiresV1 = isSandboxV1Workspace(workspace);
    return {
      state,
      requiresV1,
      workspace,
      workspaceIdentity: admissionWorkspaceIdentity(workspace),
      desiredState: workspace?.desiredState ?? null,
      stopRequestCount,
    };
  });
  if (runtime.sequence !== attempt) return;

  let freshAdmission: FreshBillingAdmission | undefined;
  let admissionDeadlineAt: number | undefined;
  let accountAdmission: AccountAdmissionContext | undefined;
  if (snapshot.requiresV1) {
    try {
      if (owners.stop.factoryGrantDenied()) {
        clearAdmissionHandoff(owners);
        throw startRefusal('compute_not_entitled', 'Factory workflow authorization denied', false);
      }
      const admissionKey = JSON.stringify({
        allocationId: snapshot.state.allocationId,
        workspace: snapshot.workspaceIdentity,
        desiredState: snapshot.desiredState,
      });
      let flight = runtime.admissionFlight;
      if (flight?.key !== admissionKey) {
        const account = createAccountAdmissionContext(platform.env());
        const deadlineAt = Date.now() + computeAdmissionTimeoutMs(db);
        const promise = workspaceComputeAdmission(
          platform,
          db,
          owners,
          snapshot.state.allocationId,
          deadlineAt,
          account
        );
        flight = { key: admissionKey, deadlineAt, accountAdmission: account, promise };
        runtime.admissionFlight = flight;
        const clear = () => {
          if (runtime.admissionFlight === flight) runtime.admissionFlight = undefined;
        };
        promise.then(clear, clear);
      }
      const shared = flight;
      if (shared === undefined) return;
      accountAdmission = shared.accountAdmission;
      admissionDeadlineAt = shared.deadlineAt;
      freshAdmission = await assertV1ComputeAdmission(
        platform,
        db,
        owners,
        snapshot.state.allocationId,
        false,
        shared.deadlineAt,
        {
          admission: shared.promise,
          onWorkflowNotAuthorized: async () => {
            if (runtime.sequence !== attempt) return;
            const current = await owners.allocation.read();
            if (!sameEnsureState(snapshot.state, current)) return;
            const currentWorkspace = readWorkspaceSpec(db);
            if (
              !sameAdmissionWorkspace(
                snapshot.workspaceIdentity,
                admissionWorkspaceIdentity(currentWorkspace)
              )
            )
              return;
            if (
              snapshot.desiredState !== null &&
              currentWorkspace?.desiredState !== snapshot.desiredState
            )
              return;
            await beginFactoryWorkspaceStop(platform, db, owners, current.allocationId, true);
          },
        }
      );
    } catch (error) {
      if (runtime.sequence !== attempt) return;
      throw error;
    }
  }
  if (runtime.sequence !== attempt) return;

  if (snapshot.state.kind === 'stopped') {
    const prepared = await platform.enqueue(async () => {
      if (runtime.sequence !== attempt) return { kind: 'discard' } as const;
      const state = await owners.allocation.read();
      if (!sameEnsureState(snapshot.state, state)) return { kind: 'discard' } as const;
      if (owners.stop.factoryGrantDenied()) {
        clearAdmissionHandoff(owners);
        throw startRefusal('compute_not_entitled', 'Factory workflow authorization denied', false);
      }
      let workspace: WorkspaceSpecRecord | null = null;
      if (snapshot.requiresV1) {
        workspace = requireLiveWorkspace(readWorkspaceSpec(db));
        if (
          !sameAdmissionWorkspace(snapshot.workspaceIdentity, admissionWorkspaceIdentity(workspace))
        )
          return { kind: 'discard' } as const;
        if (
          workspace.desiredState !== 'preparing' ||
          !owners.prepare.authorizes(workspace.allocationGeneration)
        )
          throw new Error('The workspace has no active preparation');
      }
      if (stopRequestedSince(snapshot, owners)) {
        clearAdmissionHandoff(owners);
        throw new Error('The workspace is stopping');
      }
      if (!snapshot.requiresV1) workspace = readWorkspaceSpec(db);
      if ((snapshot.workspace === null) !== (workspace === null))
        return { kind: 'discard' } as const;
      const workspaceOwned = isSandboxV1Workspace(workspace);
      const freshOnly = workspace?.spec.repositoryPolicy === 'isolated-read-only';
      const pin = pinFromInput(
        { sandboxId: platform.sandboxId, env: platform.env() },
        workspaceOwned ? workspacePlacementInput(workspace, platform.sandboxId) : input,
        workspaceOwned && !freshOnly ? safeGitRepositoryUrl(workspace?.prepareSpecJson) : undefined,
        workspaceOwned ? (owners.workspace.networkSecretGrants() ?? []) : []
      );
      return { kind: 'prepared', pin, workspace } as const;
    });
    if (prepared.kind === 'discard') return;
    if (runtime.sequence !== attempt) return;

    let meterClaim: EnsureMeterFlight | undefined;
    let meterConsumed = false;
    try {
      const provider = owners.provider.build(prepared.pin);
      const workspaceOwned = isSandboxV1Workspace(prepared.workspace);
      let billingAdmission: ProviderBillingAdmission | undefined;
      // The native meter can reuse this admitted start when the provider creates the container.
      const admitStart = provider.admitStart?.bind(provider);
      if (workspaceOwned && admitStart !== undefined) {
        const meterKey = pinFingerprint(prepared.pin);
        let meterFlight = runtime.meterFlight;
        if (meterFlight?.key !== meterKey) {
          const started = Promise.resolve().then(() =>
            admitStart(prepared.pin.billing ?? undefined)
          );
          void started.catch(() => {});
          const promise = withTimeout(started, 5_000, 'Container billing admission timed out');
          const created: EnsureMeterFlight = {
            key: meterKey,
            promise,
            claims: 0,
            consumed: false,
            ...(provider.settleAdmission === undefined
              ? {}
              : { release: provider.settleAdmission.bind(provider) }),
          };
          runtime.meterFlight = created;
          platform.waitUntil(
            started.then(
              result => {
                if (result?.billingGeneration !== undefined)
                  created.generation = result.billingGeneration;
                if (result?.billingAdmissionClaim !== undefined)
                  created.claim = result.billingAdmissionClaim;
                if (created.claims === 0 && !created.consumed)
                  return settleMeterFlight(platform, created);
                return undefined;
              },
              () => undefined
            )
          );
          meterFlight = created;
        }
        const sharedMeter = meterFlight;
        if (sharedMeter === undefined) return;
        sharedMeter.claims += 1;
        meterClaim = sharedMeter;
        try {
          billingAdmission = (await sharedMeter.promise) ?? undefined;
          if (billingAdmission?.billingGeneration !== undefined)
            sharedMeter.generation = billingAdmission.billingGeneration;
          if (billingAdmission?.billingAdmissionClaim !== undefined)
            sharedMeter.claim = billingAdmission.billingAdmissionClaim;
        } catch (error) {
          if (runtime.sequence !== attempt) return;
          if (getContainerCapacityFailureReason(error) === 'container_limit_reached') {
            throw startRefusal(
              'quota_exceeded',
              'The account holds the maximum active containers',
              false
            );
          }
          if (
            prepared.workspace?.spec.factoryGrantId !== undefined &&
            error instanceof ProviderCreationError &&
            error.code === 'insufficient_credits'
          ) {
            throw startRefusal(
              'insufficient_credits',
              'Insufficient credits for sandbox compute',
              false
            );
          }
          throw startRefusal(
            'compute_admission_unavailable',
            'Compute admission is unavailable',
            true
          );
        }
      }
      if (runtime.sequence !== attempt) return;

      await platform.enqueue(async () => {
        if (runtime.sequence !== attempt) return;
        const validated = await validateCommitWorkspace(snapshot, db, owners, {
          requirePreparedWorkspace: true,
        });
        if (validated.kind === 'discard') return;
        const { workspace } = validated;
        const currentWorkspaceOwned = isSandboxV1Workspace(workspace);
        const currentFreshOnly = workspace?.spec.repositoryPolicy === 'isolated-read-only';
        const currentPin = pinFromInput(
          { sandboxId: platform.sandboxId, env: platform.env() },
          currentWorkspaceOwned ? workspacePlacementInput(workspace, platform.sandboxId) : input,
          currentWorkspaceOwned && !currentFreshOnly
            ? safeGitRepositoryUrl(workspace?.prepareSpecJson)
            : undefined,
          currentWorkspaceOwned ? (owners.workspace.networkSecretGrants() ?? []) : []
        );
        if (pinFingerprint(currentPin) !== pinFingerprint(prepared.pin)) return;
        await owners.provider.bind(currentPin, provider);
        if (currentWorkspaceOwned && billingAdmission?.billingGeneration !== undefined) {
          owners.lease.recordBillingAdmission({
            allocationId,
            admitted: true,
            ...(freshAdmission === undefined ? {} : { policy: freshAdmission.policy }),
            billingGeneration: billingAdmission.billingGeneration,
          });
        }
        const handoffWorkspace = admissionWorkspaceIdentity(workspace);
        if (
          snapshot.requiresV1 &&
          freshAdmission !== undefined &&
          currentWorkspaceOwned &&
          workspace !== null &&
          handoffWorkspace !== null
        ) {
          const now = Date.now();
          const providerCreateMs =
            typeof platform.timers === 'function' ? platform.timers().providerCreateMs : 120_000;
          const expiresAt = Math.min(
            now + ADMISSION_HANDOFF_TTL_MS,
            admissionDeadlineAt ?? Infinity,
            now + providerCreateMs
          );
          if (expiresAt > now) {
            const key = handoffKey(owners);
            const existing = admissionHandoffs.get(key);
            if (existing !== undefined) removeAdmissionHandoff(key, existing);
            const entry: AdmissionHandoff = {
              allocationId,
              workspace: handoffWorkspace,
              desiredState: workspace.desiredState,
              pin: pinFingerprint(dispatchProviderPin(currentPin, allocationId)),
              billingGeneration: billingAdmission?.billingGeneration ?? null,
              freshAdmission,
              accountAdmission: accountAdmission ?? createAccountAdmissionContext(platform.env()),
              expiresAt,
            };
            admissionHandoffs.set(key, entry);
            const timer = setTimeout(() => removeAdmissionHandoff(key, entry), expiresAt - now);
            (timer as unknown as { unref?: () => void }).unref?.();
            entry.timer = timer;
          }
        }
        const at = Date.now();
        let dispatched: AllocationState;
        try {
          dispatched = await platform.dispatch({ type: 'ensure', at, allocationId });
        } catch (error) {
          clearAdmissionHandoff(owners, allocationId);
          throw error;
        }
        if (dispatched.kind === 'creating' && dispatched.allocationId === allocationId) {
          meterConsumed = true;
        } else {
          clearAdmissionHandoff(owners, allocationId);
        }
      });
    } finally {
      if (meterClaim !== undefined)
        await releaseMeterClaim(platform, runtime, meterClaim, meterConsumed);
    }
    return;
  }

  await platform.enqueue(async () => {
    if (runtime.sequence !== attempt) return;
    const validated = await validateCommitWorkspace(snapshot, db, owners, {
      requirePreparedWorkspace: false,
    });
    if (validated.kind === 'discard') return;
    await platform.dispatch({ type: 'ensure', at: Date.now(), allocationId });
  });
}

export async function runCreate(
  platform: Platform,
  storage: DurableObjectStorage,
  db: LaunchDatabase,
  owners: LaunchOwners,
  allocationId: string
): Promise<void> {
  owners.launch.begin(allocationId);
  const activeStartupPreflights = new Set<AbortController>();
  const abortStartupPreflights = () => {
    for (const controller of activeStartupPreflights) {
      controller.abort(new Error('Create attempt abandoned'));
    }
    activeStartupPreflights.clear();
  };
  try {
    const state = await owners.allocation.read();
    if (state.kind !== 'creating' || state.allocationId !== allocationId) {
      clearAdmissionHandoff(owners, allocationId);
      return;
    }
    let createdRef: string | null = null;
    let createFreshAdmission: FreshBillingAdmission | undefined;
    let billingAdmissionDeadlineAt: number | undefined;
    let billingAdmissionTimedOut = false;
    let logSnapshotCreateFailure: ((willRetry: boolean) => void) | undefined;
    let willRetrySnapshotCreate = false;
    let launchPin: StoredProviderPin | null = null;
    let launchAccountAdmission: AccountAdmissionContext | undefined;
    let handoff: AdmissionHandoff | undefined;
    let selectedLaunch:
      | { options: ProviderLaunchOptions; selection: SnapshotStartSelection | null }
      | undefined;
    try {
      const pin = owners.provider.pin();
      if (pin === null) throw new ProviderCreationError('invalid_configuration');
      launchPin = pin;
      const workspaceSpec = readWorkspaceSpec(db);
      const freshOnly = workspaceSpec?.spec.repositoryPolicy === 'isolated-read-only';
      const createDeadline =
        state.createDeadlineAt ?? Date.now() + platform.timers().providerCreateMs;
      const adapter = owners.provider.adapter();
      handoff = consumeAdmissionHandoff(owners, {
        allocationId,
        workspace: workspaceSpec,
        pin,
        createDeadlineAt: createDeadline,
      });
      if (freshOnly) {
        const repository = workspaceSpec.spec.repositories[0]?.fullName;
        const organizationId = workspaceSpec.spec.owner.orgId;
        if (
          workspaceSpec.spec.provider !== 'kilo-managed' ||
          pin.provider !== 'cloudflare-containers' ||
          adapter.retainedWorkspace !== undefined ||
          adapter.fenceAndStop === undefined ||
          !organizationId ||
          !repository ||
          workspaceSpec.spec.repositoryAuthority === undefined ||
          pin.isolatedReadOnlyRepository?.toLowerCase() !== repository.toLowerCase()
        ) {
          throw new ProviderCreationError('invalid_configuration');
        }
        await assertIsolatedRepositoryControls(
          platform.env(),
          { organizationId, userId: workspaceSpec.spec.owner.userId, repository },
          workspaceSpec.spec.repositoryAuthority,
          platform.sandboxId
        );
      }
      const cohort = {
        preparingRoutes: listPreparingRouteCohortHints(db),
        sandboxKind: pin.sandboxKind,
        sandboxId: platform.sandboxId,
      };
      const harness = await runtimeHarness(platform, owners, pin.provider, cohort);
      const credential = generateSandboxCredential();
      const selection = selectStartup(platform.env(), pin.provider, cohort, harness);
      const signingSecret = createAttemptSigningSecret(platform);
      const accountAdmission =
        handoff?.accountAdmission ?? createAccountAdmissionContext(platform.env());
      launchAccountAdmission = accountAdmission;
      const startupCommandFor = (launchDeadline: number) => {
        const controller = new AbortController();
        activeStartupPreflights.add(controller);
        const pending = downloadedStartup({
          env: platform.env(),
          ctx: platform,
          descriptor: selection.descriptor,
          harness,
          ...(freshOnly ? { requireFreshAllocation: true } : {}),
          sandboxId: platform.sandboxId,
          allocationId,
          deadlineAt: launchDeadline + platform.timers().wrapperFirstConnectMs,
          readSigningSecret: signingSecret.read,
          signal: controller.signal,
        }).finally(() => activeStartupPreflights.delete(controller));
        return withTimeout(
          pending,
          remainingMs(launchDeadline),
          'Runtime preflight timed out',
          () => controller.abort(new Error('Runtime preflight timed out'))
        );
      };
      const workspaceIdentityAtStart = admissionWorkspaceIdentity(workspaceSpec);
      const desiredStateAtStart = workspaceSpec?.desiredState ?? null;
      const startupCommandTask = absorbLateRejection(startupCommandFor(createDeadline));
      const launchEnvTask = absorbLateRejection(
        wrapperLaunchEnv(platform, credential, allocationId, pin.provider, signingSecret.read)
      );
      const containerAccountTask = absorbLateRejection(
        pin.billing
          ? assertContainerAccountAvailable(platform.env(), pin.billing, {
              accountAdmission,
              coveredPersonalUserId:
                workspaceSpec?.contract === 'sandbox_v1'
                  ? workspaceSpec.spec.owner.userId
                  : undefined,
            })
          : Promise.resolve()
      );
      const admissionTask = handoff
        ? Promise.resolve(handoff.freshAdmission)
        : absorbLateRejection(
            assertV1ComputeAdmission(platform, db, owners, allocationId, false, createDeadline, {
              accountAdmission,
              onWorkflowNotAuthorized: async () => {
                const current = await owners.allocation.read();
                if (current.kind !== 'creating' || current.allocationId !== allocationId) return;
                const currentWorkspace = readWorkspaceSpec(db);
                if (
                  !sameAdmissionWorkspace(
                    workspaceIdentityAtStart,
                    admissionWorkspaceIdentity(currentWorkspace)
                  )
                )
                  return;
                if (currentWorkspace?.desiredState !== desiredStateAtStart) return;
                if (owners.stop.inFlight()) return;
                await beginFactoryWorkspaceStop(platform, db, owners, allocationId, true);
              },
            })
          );
      const [startupCommand, launchEnv, , freshAdmission] = await Promise.all([
        startupCommandTask,
        launchEnvTask,
        containerAccountTask,
        admissionTask,
      ]).catch(error => {
        abortStartupPreflights();
        throw error;
      });
      createFreshAdmission = handoff ? handoff.freshAdmission : freshAdmission;
      const retainedWorkspace = adapter.retainedWorkspace;
      let restoringRetainedDisk = false;
      if (retainedWorkspace && owners.teardown.retained()) {
        throw new ProviderCreationError('stopping');
      }
      // A release that started owns the disk. Refuse before the provider
      // lookup, which would advance the teardown outside the alarm's backoff.
      if (retainedWorkspace && owners.teardown.releaseStarted()) {
        throw new RetainedWorkspaceReleasePendingError();
      }
      const verifiedDisk =
        retainedWorkspace && requiresSandboxV1(db)
          ? (await owners.stop.read()).retainedDisk
          : undefined;
      let retainedAvailable = false;
      if (retainedWorkspace) {
        try {
          retainedAvailable = await withTimeout(
            retainedWorkspace.available(verifiedDisk?.providerRef),
            remainingMs(createDeadline),
            'Retained workspace lookup timed out'
          );
        } catch (error) {
          // The retry starts only after the failed attempt's teardown confirmed. While the
          // teardown still owns the workspace record, fail with the previous failure instead of
          // starting a create that can only report 'stopping'.
          if (
            state.createAttempt > 1 &&
            error instanceof ProviderCreationError &&
            error.code === 'stopping'
          ) {
            await owners.routes.failCreation(allocationId, false, 'sandbox_create_failed');
            return;
          }
          throw error;
        }
      }
      if (verifiedDisk !== undefined && !retainedAvailable)
        throw new ProviderCreationError('stopping');
      if (freshOnly) {
        selectedLaunch = { options: {}, selection: null };
      } else if (retainedAvailable) {
        await trackRetainedWorkspace(platform, db, owners, allocationId, JSON.stringify(selection));
        const disk = readWorkspaceSnapshotAllocation(db);
        restoringRetainedDisk =
          disk?.allocationId === allocationId && disk.restore?.confirmed === true;
        selectedLaunch = { options: {}, selection: null };
      } else {
        const workspaceSnapshot = await workspaceSnapshotLaunch(
          platform,
          db,
          owners,
          allocationId,
          JSON.stringify(selection),
          selection.image,
          createDeadline
        );
        selectedLaunch =
          workspaceSnapshot !== null
            ? {
                options: { snapshot: workspaceSnapshot.request },
                selection: { source: 'workspace', capturedAt: workspaceSnapshot.capturedAt },
              }
            : owners.provider.adapter().environmentSnapshots?.phase === 'create'
              ? await environmentSnapshotLaunch(
                  platform,
                  db,
                  owners,
                  state,
                  allocationId,
                  createDeadline
                )
              : undefined;
      }
      const snapshot = selectedLaunch?.options.snapshot;
      const intent: ProviderCreateIntent = {
        intentId: allocationId,
        createdAt: Date.now(),
        allocationName: pin.allocationName ?? platform.sandboxId,
        containment: owners.provider.containment(),
        ...(snapshot && snapshotStartsDuringCreate(owners.provider.adapter(), snapshot)
          ? { snapshot }
          : {}),
        ...(pin.billing === null ? {} : { billing: pin.billing }),
      };
      // Serialize admission setup with alarm failure notifications. Start the RPC
      // here, but await its result off the queue so an outage cannot block alarms.
      const pendingCreate = await platform.enqueue(async () => {
        const afterPreflight = await owners.allocation.read();
        const workspaceRead = readWorkspaceSpecForLaunch(db);
        if (
          workspaceRead.kind === 'deleted' ||
          owners.stop.inFlight() ||
          afterPreflight.kind !== 'creating' ||
          afterPreflight.allocationId !== allocationId
        )
          return undefined;
        if (owners.stop.factoryGrantDenied()) {
          throw startRefusal(
            'compute_not_entitled',
            'Factory workflow authorization denied',
            false
          );
        }
        const currentWorkspace = workspaceRead.kind === 'present' ? workspaceRead.record() : null;
        if (isSandboxV1Workspace(currentWorkspace)) {
          if (
            currentWorkspace === null ||
            currentWorkspace.desiredState !== desiredStateAtStart ||
            !sameAdmissionWorkspace(
              workspaceIdentityAtStart,
              admissionWorkspaceIdentity(currentWorkspace)
            )
          )
            return undefined;
        } else if (
          workspaceSpec !== null &&
          currentWorkspace?.desiredState !== desiredStateAtStart
        ) {
          return undefined;
        }
        const currentPin = owners.provider.pin();
        if (currentPin === null || pinFingerprint(currentPin) !== pinFingerprint(pin))
          return undefined;
        if (handoff !== undefined) {
          const currentGeneration =
            owners.lease.readBillingAdmission(allocationId)?.billingGeneration;
          if (currentGeneration !== undefined && currentGeneration !== handoff.billingGeneration)
            return undefined;
        }

        // Preflight failures must not pin a harness or mark this sandbox as legacy v1.
        await storage.put({
          ...owners.provider.setHarness(harness),
          ...owners.wrapper.expect(await hashSandboxCredential(credential)),
        });
        // The workspace is in use again: cancel the grace timer and reuse the
        // retained disk. A release that already started owns the disk, so this
        // create must not reuse it.
        if (retainedWorkspace) {
          const cancelled = await cancelRetainedWorkspaceRelease(
            platform,
            owners,
            'workspace_resumed'
          );
          if (!cancelled && owners.teardown.releaseStarted())
            throw new RetainedWorkspaceReleasePendingError();
        }
        if (providerSupports(pin.provider, 'meteredBilling')) {
          billingAdmissionDeadlineAt = await nativeBillingAdmissionDeadlineAt(
            storage,
            listPreparingRouteAttemptDeadlines(db),
            allocationId,
            platform.timers(),
            Date.now()
          );
        }
        if (billingAdmissionDeadlineAt !== undefined) {
          await platform.reschedule(state);
          if (
            billingAdmissionDeadlineAt - Date.now() <
            platform.timers().billingAdmissionMinimumMs
          ) {
            billingAdmissionTimedOut = true;
            throw new Error('Native billing admission deadline reached');
          }
        }
        const workspace = isSandboxV1Workspace(currentWorkspace)
          ? requireLiveWorkspace(currentWorkspace)
          : null;
        if (freshOnly) clearWorkspaceSnapshotAllocation(db);
        if (workspace?.spec.factoryGrantId !== undefined) {
          const retry =
            storage.kv.get<Extract<AllocationEvent, { type: 'create-failed' }>>(
              FACTORY_CREATE_RETRY
            );
          if (retry?.nextAllocationId === allocationId) {
            const routeDeadline = await pendingRouteDeadlineAt(db);
            const workspaceDeadline = owners.prepare.dispatching(workspace.prepareAttempt)
              ? workspacePrepareDeadlineAt(workspace)
              : null;
            const at = Date.now();
            const demandDeadline = Math.max(routeDeadline ?? 0, workspaceDeadline ?? 0);
            if (at >= Math.min(demandDeadline, retry.retryDeadlineAt ?? Infinity)) {
              storage.kv.delete(FACTORY_CREATE_RETRY);
              await platform.dispatch({
                type: 'create-failed',
                allocationId,
                at,
                nextAllocationId: retry.nextAllocationId,
                retryAllowed: demandDeadline > at,
                retryBudgetExpired: true,
              });
              return;
            }
            storage.kv.delete(FACTORY_CREATE_RETRY);
          }
        }
        if (
          workspace !== null &&
          workspace.spec.repositories.length > 0 &&
          !restoringRetainedDisk &&
          intent.snapshot?.kind !== 'workspace' &&
          selectedLaunch?.selection?.source !== 'workspace' &&
          !owners.prepare.authorizes(workspace.allocationGeneration)
        ) {
          throw new ProviderCreationError('invalid_configuration');
        }
        // Create and launch share one bound (the create deadline).
        const startedAt = Date.now();
        if (requiresExactWorkspaceStop(workspace)) {
          if (
            !recordFactoryAllocationDispatch(
              storage.kv,
              allocationId,
              pin.provider,
              owners.provider.allocationName(),
              workspace.spec.factoryGrantId === undefined ? { compactStopped: true } : undefined
            )
          )
            return;
          if (workspace.spec.factoryGrantId !== undefined) {
            logControlDiagnostic('factory_allocation_dispatched', {
              workspaceId: workspace.workspaceId,
              allocationId,
              provider: pin.provider,
            });
          }
        }
        const result = withTimeout(
          requiresExactWorkspaceStop(workspace)
            ? trackFactoryProviderCall(storage.kv, allocationId, () =>
                owners.provider.adapter().create(intent)
              )
            : owners.provider.adapter().create(intent),
          remainingMs(Math.min(createDeadline, billingAdmissionDeadlineAt ?? createDeadline)),
          'Sandbox create timed out',
          () => {
            billingAdmissionTimedOut =
              billingAdmissionDeadlineAt !== undefined &&
              billingAdmissionDeadlineAt <= createDeadline;
          }
        );
        if (intent.snapshot === undefined) return { result };
        const log = (outcome: 'restored' | 'failed', reason?: string) => {
          const fields = {
            sandboxId: platform.sandboxId,
            allocationId,
            provider: pin.provider,
            stage: 'provider_create',
            snapshotKind: intent.snapshot?.kind,
            attempt: afterPreflight.createAttempt,
            durationMs: Math.max(0, Date.now() - startedAt),
            outcome,
            reason,
          };
          if (outcome === 'failed') {
            logSnapshotCreateFailure = willRetry =>
              logControlDiagnostic('snapshot_restore_attempt_finished', { ...fields, willRetry });
          } else {
            logControlDiagnostic('snapshot_restore_attempt_finished', {
              ...fields,
              willRetry: false,
            });
          }
        };
        return {
          result: result.then(
            created => {
              if ('unresolved' in created) log('failed', 'provider_create_unresolved');
              else log('restored');
              return created;
            },
            (error: unknown) => {
              log(
                'failed',
                error instanceof ProviderCreationError ? error.code : 'provider_create_failed'
              );
              throw error;
            }
          ),
        };
      });
      if (!pendingCreate) return;
      const created = await pendingCreate.result;
      if (billingAdmissionDeadlineAt !== undefined) {
        await clearNativeBillingAdmissionDeadline(storage);
        billingAdmissionDeadlineAt = undefined;
      }
      if ('unresolved' in created) {
        willRetrySnapshotCreate = await dispatchCreateFailed(
          platform,
          storage,
          db,
          owners,
          allocationId
        );
        return;
      }
      if (
        requiresSandboxV1(db) &&
        owners.lease.readBillingAdmission(allocationId) === undefined &&
        createFreshAdmission !== undefined
      ) {
        try {
          const projectionCall = owners.provider.adapter().getBillingProjection?.();
          const projection =
            projectionCall === undefined
              ? undefined
              : await withTimeout(
                  absorbLateRejection(projectionCall),
                  Math.min(COMPUTE_ADMISSION_TIMEOUT_MS, remainingMs(createDeadline)),
                  'Billing projection timed out'
                );
          const generation = projection?.admittedGeneration;
          if (generation !== undefined && generation.length > 0) {
            const current = await owners.allocation.read();
            if (current.kind === 'creating' && current.allocationId === allocationId) {
              owners.lease.recordBillingAdmission({
                allocationId,
                admitted: true,
                policy: createFreshAdmission.policy,
                billingGeneration: generation,
              });
            }
          }
        } catch {
          logControlDiagnostic(
            'sandbox_v1_billing_generation_unavailable',
            { sandboxId: platform.sandboxId, allocationId, phase: 'record' },
            'warn'
          );
        }
      }
      // Persist the ref before launch so an accepted `hello` never sees null.
      createdRef = created.providerRef;
      if (pin.provider === 'cloudflare-containers') {
        try {
          const containerInstanceId = platform
            .env()
            .SANDBOX_CONTAINERS.idFromName(platform.sandboxId)
            .toString();
          logControlDiagnostic('container_launch_identity', {
            sandboxId: platform.sandboxId,
            allocationId,
            allocationName: intent.allocationName,
            provider: pin.provider,
            containerInstanceId,
          });
        } catch {
          // Observability cannot turn a successful provider create into a failed allocation.
        }
      }
      await dispatchResult(platform, {
        type: 'provider-ref',
        at: Date.now(),
        allocationId,
        providerRef: createdRef,
      });
      const current = await owners.allocation.read();
      if (current.kind !== 'creating' || current.allocationId !== allocationId) {
        const { confirmed } = await owners.provider.stopRef(createdRef, allocationId);
        if (confirmed) recordFactoryAllocationStop(storage.kv, allocationId);
        return;
      }
      const launchDeadline = current.createDeadlineAt ?? createDeadline;
      const launch =
        selectedLaunch ??
        (await environmentSnapshotLaunch(
          platform,
          db,
          owners,
          current,
          allocationId,
          launchDeadline
        ));
      // Persist a placeholder before the launch so a `hello` accepted while it
      // runs confirms this allocation, and that confirmation outlives the
      // allocation stopping before the launch resolves.
      await beginRepositoryLaunch(storage, allocationId, selection.mode);
      if (Date.now() >= launchDeadline) {
        const error = new SandboxLaunchDeadlineError();
        if (launch.options.snapshot !== undefined) {
          logControlDiagnostic(
            'snapshot_launch_failed',
            {
              sandboxId: platform.sandboxId,
              allocationId,
              source: launch.selection?.source ?? 'image',
              failureStage: 'launch_deadline',
              reason: 'launch_deadline',
              errorName: sanitizeDiagnosticToken(error.name),
              cause: sanitizeDiagnosticToken(error.message),
              attempt: 1,
              elapsedMs: 0,
            },
            'warn'
          );
        }
        throw error;
      }
      const launchOptions: ProviderLaunchOptions = {
        ...launch.options,
        deadlineAt: launchDeadline,
        nativeImage: selection.image,
        ...(requiresSandboxV1(db) ? { leaseAtLeastMs: owners.provider.leaseMs() } : {}),
      };
      owners.launch.launchStarted(allocationId);
      let launched: { result: ProviderLaunchResult; owned: boolean };
      try {
        const evidenceStorage = requiresExactWorkspaceStop(readWorkspaceSpec(db))
          ? storage
          : undefined;
        launched = await launchWithSnapshotRetry(
          snapshotLaunchDeps(platform, db, owners, evidenceStorage),
          {
            allocationId,
            createdRef,
            launchDeadline,
            selection: launch.selection,
            launchEnv,
            startupCommand,
            startupCommandFor,
            launchOptions,
          }
        );
      } finally {
        owners.launch.launchReturned(allocationId);
      }
      if (freshOnly && launched.result.startSource !== 'image') {
        await platform.enqueue(async () => {
          const latest = await owners.allocation.read();
          if (latest.allocationId === allocationId && latest.providerRef === createdRef)
            await platform.dispatch({
              type: 'provider-failed',
              at: Date.now(),
              reason: 'invalid_configuration',
            });
        });
        return;
      }
      const snapshotMissed =
        launch.selection !== null &&
        (launched.result.snapshotFailed === true || launched.result.startSource !== 'repository');
      await platform.enqueue(async () => {
        const disk = readWorkspaceSnapshotAllocation(db);
        if (
          disk?.allocationId === allocationId &&
          disk.restore?.confirmed === false &&
          disk.restore.confirmation !== 'hello'
        ) {
          writeWorkspaceSnapshotAllocation(db, {
            ...disk,
            restore: snapshotMissed ? disk.restore : { ...disk.restore, confirmed: true },
            recovery: undefined,
          });
          logControlDiagnostic('workspace_snapshot_restore', {
            sandboxId: platform.sandboxId,
            workspaceId: disk.owner.workspaceId,
            allocationId,
            sourceAllocationId: disk.restore.sourceAllocationId,
            reason: snapshotMissed ? 'unexpected_image_start' : 'confirmed',
          });
        }
        const latest = await owners.allocation.read();
        if (latest.allocationId !== allocationId || latest.kind !== 'connected') return;
        if (snapshotMissed && launch.selection !== null) {
          // Only a wrapper that connected during the launch reaches here: the
          // retry loop fails an unowned allocation. It must not prepare the
          // image as if it were the requested snapshot.
          await failConnectedSnapshotMiss(
            platform,
            db,
            owners,
            latest,
            launch.selection,
            launched.result.snapshotFailed === true
              ? (launched.result.snapshotFailureReason ?? 'transient')
              : 'unsupported'
          );
          return;
        }
        for (const route of listPreparingRoutes(db)) {
          owners.routes.sendPrepare(latest, route);
        }
      });
      await recordLaunch(platform, storage, owners, allocationId, launched.result.startSource);
      // A wrapper connected while the launch was in flight owns the
      // allocation; never stop or relaunch it.
      if (launched.owned) return;
      await dispatchResult(platform, {
        type: 'created',
        at: Date.now(),
        allocationId,
        providerRef: createdRef,
      });
    } catch (error) {
      if (
        billingAdmissionDeadlineAt !== undefined &&
        !billingAdmissionTimedOut &&
        !(error instanceof ProviderCreationError && error.code === 'meter_unavailable')
      ) {
        await clearNativeBillingAdmissionDeadline(storage);
      }
      if (isContainersLaunchInterrupted(error)) {
        logControlDiagnostic('launch_interrupted', { sandboxId: platform.sandboxId, allocationId });
        return;
      }
      const failureBilling = launchPin === null ? null : launchPin.billing;
      const accountCheckUnavailable =
        (error instanceof V1Failure && error.code === 'account_check_unavailable') ||
        (error instanceof WorkspaceStartRefusal &&
          error.refusal.code === 'compute_admission_unavailable');
      if (
        accountCheckUnavailable &&
        failureBilling !== null &&
        launchAccountAdmission !== undefined &&
        requiresContainerAccountAdmission(platform.env(), failureBilling) &&
        containerAccountUserIds(failureBilling).some(
          userId => launchAccountAdmission?.failed?.(userId) === true
        )
      ) {
        await owners.routes.failCreation(allocationId, false, 'billing_unavailable');
        return;
      }
      if (error instanceof V1Failure) {
        const unavailable = error.status >= 500;
        await platform.enqueue(async () => {
          const current = await owners.allocation.read();
          if (current.kind === 'creating' && current.allocationId === allocationId)
            markWorkspacePrepareFailed(db, {
              error: unavailable ? 'compute_admission_unavailable' : 'compute_not_entitled',
            });
        });
        await owners.routes.failCreation(
          allocationId,
          false,
          unavailable ? 'sandbox_create_failed' : 'billing_blocked'
        );
        return;
      }
      if (error instanceof WorkspaceStartRefusal && error.refusal.code === 'compute_not_entitled') {
        const blockedAccount =
          failureBilling !== null &&
          launchAccountAdmission !== undefined &&
          requiresContainerAccountAdmission(platform.env(), failureBilling) &&
          containerAccountUserIds(failureBilling).some(
            userId => launchAccountAdmission?.peek?.(userId)?.blocked === true
          );
        await owners.routes.failCreation(
          allocationId,
          false,
          blockedAccount ? 'account_blocked' : 'billing_blocked'
        );
        return;
      }
      if (error instanceof RetainedWorkspaceReleasePendingError) {
        // The disk is being released. Fail the route with the retryable
        // pending-disk reason instead of spending the create-attempt budget
        // on a create that cannot run until the teardown finishes.
        await owners.routes.failCreation(allocationId, false, 'disk_recovery_pending');
        return;
      }
      if (error instanceof ProviderSnapshotCreationError) {
        await failSnapshotStart(
          platform,
          db,
          owners,
          allocationId,
          snapshotStartFailure(selectedLaunch?.selection ?? null, error.reason)
        );
        return;
      }
      if (error instanceof RetiredSandboxProviderError) {
        logControlDiagnostic(
          'create_failed',
          {
            allocationName: owners.provider.allocationName(),
            stage: createdRef === null ? 'create' : 'launch',
            permanentReason: 'invalid_configuration',
            errorName: sanitizeDiagnosticToken(error.name),
            cause: sanitizeDiagnosticToken(error.message),
          },
          'warn'
        );
        await owners.routes.failCreation(allocationId, false, 'invalid_configuration');
        return;
      }
      if (error instanceof WorkspaceSnapshotLaunchError) {
        await failWorkspaceSnapshotStart(
          platform,
          db,
          owners,
          allocationId,
          error.reason,
          error.detail
        );
        return;
      }
      if (error instanceof EnvironmentSnapshotRequiredError) {
        await failEnvironmentSnapshotRequired(platform, owners, allocationId, error.block);
        return;
      }
      if (error instanceof EnvironmentSnapshotUnusableError) {
        await failEnvironmentSnapshotUnusable(platform, owners, allocationId, error);
        return;
      }
      if (error instanceof SnapshotStartFailureError) {
        await failSnapshotStart(platform, db, owners, allocationId, error);
        return;
      }
      const launchFailure =
        error instanceof NativeStartupProbeTimeoutError
          ? error.code
          : error instanceof SandboxLaunchDeadlineError &&
              owners.provider.kind() === 'cloudflare-containers'
            ? 'launch_deadline'
            : undefined;
      // Only a positively identified transient storage read failure reaches
      // the bounded storage ladder, and only before any provider work: a
      // release read during a snapshot relaunch already spent a create and a
      // launch, so it keeps the ordinary create budget.
      const transientStorage =
        error instanceof RuntimeReleaseStorageError && error.transient && createdRef === null;
      // This is the one owner of permanence for the log and the branch below, so a permanent
      // provider failure is never logged as retryable.
      const providerFailure = providerFailureReason(error);
      logControlDiagnostic(
        'create_failed',
        {
          allocationName: owners.provider.allocationName(),
          stage: createdRef === null ? 'create' : 'launch',
          step: error instanceof RuntimeReleaseStorageError ? error.step : undefined,
          attempt: state.createAttempt,
          storageRetries: state.createStorageRetry?.retries,
          launchFailure,
          transientStorage,
          permanentReason:
            providerFailure ??
            (error instanceof ProviderCreationError ? (error.permanentReason ?? 'none') : 'none'),
          errorName: error instanceof Error ? sanitizeDiagnosticToken(error.name) : 'unknown',
          cause: error instanceof Error ? sanitizeDiagnosticToken(error.message) : 'unknown',
          awsCode: awsRequestCode(error),
        },
        'warn'
      );
      const capacityFailure = getContainerCapacityFailureReason(error);
      if (capacityFailure) {
        await owners.routes.failCreation(allocationId, false, capacityFailure);
        return;
      }
      if (
        billingAdmissionTimedOut ||
        (error instanceof ProviderCreationError &&
          error.code === 'meter_unavailable' &&
          (state.createAttempt >= CREATE_ATTEMPT_LIMIT ||
            (billingAdmissionDeadlineAt !== undefined && Date.now() >= billingAdmissionDeadlineAt)))
      ) {
        await owners.routes.failCreation(allocationId, false, 'billing_unavailable');
        return;
      }
      if (providerFailure) {
        await owners.routes.failCreation(
          allocationId,
          false,
          providerFailure,
          undefined,
          error instanceof ProviderCreationError ? error.billingFailure : undefined
        );
        return;
      }
      // Only clean up a container the reducer still owns. If a `hello`
      // was accepted during a slow launch, the sandbox has an owner and must
      // not be destroyed here.
      if (createdRef !== null) {
        const latest = await owners.allocation.read();
        if (latest.kind === 'creating' && latest.allocationId === allocationId) {
          await stopFailedLaunch(storage, owners, createdRef, allocationId);
        }
      }
      willRetrySnapshotCreate = await dispatchCreateFailed(
        platform,
        storage,
        db,
        owners,
        allocationId,
        error instanceof ProviderCreationError && error.code === 'meter_unavailable'
          ? billingAdmissionDeadlineAt
          : undefined,
        launchFailure,
        transientStorage
      );
    } finally {
      logSnapshotCreateFailure?.(willRetrySnapshotCreate);
    }
  } finally {
    abortStartupPreflights();
    clearAdmissionHandoff(owners, allocationId);
    owners.launch.end();
    await resumePreparationAfterStop(platform, owners);
  }
}

async function resumePreparationAfterStop(platform: Platform, owners: LaunchOwners): Promise<void> {
  await platform.enqueue(async () => {
    const pending = await owners.allocation.read();
    // Stop can finish before the launch or its reconciliation returns.
    if (pending.kind === 'stopped' && (await routeRetryAllowed(owners.routes.context(pending)))) {
      await platform.dispatch({
        type: 'ensure',
        at: Date.now(),
        allocationId: crypto.randomUUID(),
      });
    }
  });
}

/**
 * Native history does not move between v1 and v2, so the first allocation
 * fixes the harness for every later one. A sandbox that allocated before this
 * record existed ran v1.
 */
async function runtimeHarness(
  platform: Platform,
  owners: LaunchOwners,
  provider: AgentSandboxProvider,
  cohort: StartupCohortContext
): Promise<RuntimeHarness> {
  const stored = await owners.provider.harness();
  if (stored !== undefined) return stored;
  return (await owners.wrapper.expected()) === undefined
    ? newSandboxHarness(platform.env(), provider, cohort)
    : 'kilo';
}

export async function trackRetainedWorkspace(
  platform: Platform,
  db: LaunchDatabase,
  owners: LaunchOwners,
  allocationId: string,
  runtimeIdentity: string
) {
  await platform.enqueue(async () => {
    const current = await owners.allocation.read();
    if (current.kind !== 'creating' || current.allocationId !== allocationId) return;
    const workspace = readWorkspaceSpec(db);
    const owner =
      workspaceSpecSnapshotOwner(platform.sandboxId, workspace) ??
      workspaceSnapshotOwner(platform.sandboxId, await listRoutes(db));
    if (owner === null) {
      clearWorkspaceSnapshotAllocation(db);
      return;
    }
    const stop = requiresSandboxV1(db) ? await owners.stop.read() : undefined;
    const previous = readWorkspaceSnapshotAllocation(db);
    const retainedAllocationId = stop?.retainedDisk?.allocationId;
    const restore = retainedWorkspaceRestore(previous, owner, retainedAllocationId);
    writeWorkspaceSnapshotAllocation(db, {
      allocationId,
      runtimeIdentity,
      owner,
      ...(restore ? { restore: { ...restore, retained: true } } : {}),
      ...(!restore &&
      previous !== undefined &&
      previous.allocationId === retainedAllocationId &&
      sameWorkspaceSnapshotIdentity(previous.owner, owner)
        ? { retainedAllocationId }
        : {}),
    });
  });
}

/**
 * Remember how this allocation's container started. A wrapper that connected
 * while a slow launch was still returning has already confirmed the start
 * through the placeholder `beginRepositoryLaunch` wrote, so keep that
 * confirmation even if the allocation has since stopped.
 *
 * Emits one `snapshot_start` diagnostic per allocation so `image` vs
 * `repository` is durable evidence of whether a snapshot was actually used.
 */
async function recordLaunch(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: LaunchOwners,
  allocationId: string,
  startSource: ProviderStartSource
): Promise<void> {
  await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    const connected =
      state.allocationId === allocationId &&
      (state.kind === 'connected' || state.kind === 'disconnected');
    const existing = await readRepositoryLaunch(storage);
    if (existing?.allocationId !== allocationId) return;
    const confirmed = connected || existing.confirmed;
    await recordRepositoryLaunch(storage, {
      allocationId,
      startSource,
      startupMode: existing.startupMode ?? 'preinstalled',
      confirmed,
    });
    logControlDiagnostic('snapshot_start', {
      sandboxId: platform.sandboxId,
      allocationId,
      source: startSource,
      confirmed,
    });
  });
}

async function dispatchCreateFailed(
  platform: Platform,
  storage: DurableObjectStorage,
  db: LaunchDatabase,
  owners: LaunchOwners,
  allocationId: string,
  retryDeadlineAt?: number,
  launchFailure?: Extract<AllocationEvent, { type: 'create-failed' }>['launchFailure'],
  transientStorage = false
): Promise<boolean> {
  const nextAllocationId = crypto.randomUUID();
  // A storage retry must not outlive the attempt the routes still have time
  // in, so its pause is capped at that deadline.
  const workspace = readWorkspaceSpec(db);
  const factory = workspace?.spec.factoryGrantId !== undefined;
  const routeDeadlineAt = transientStorage || factory ? await pendingRouteDeadlineAt(db) : null;
  const workspaceDeadlineAt =
    factory && owners.prepare.dispatching(workspace.prepareAttempt)
      ? workspacePrepareDeadlineAt(workspace)
      : null;
  const demandDeadlineAt = Math.max(routeDeadlineAt ?? 0, workspaceDeadlineAt ?? 0) || undefined;
  const at = Date.now();
  const event = {
    type: 'create-failed' as const,
    at,
    allocationId,
    nextAllocationId,
    retryAllowed:
      (workspaceDeadlineAt ?? 0) > at ||
      (await routeRetryAllowed(owners.routes.context(await owners.allocation.read()))),
    retryDeadlineAt:
      retryDeadlineAt === undefined || !factory || demandDeadlineAt === undefined
        ? (retryDeadlineAt ?? demandDeadlineAt)
        : Math.min(retryDeadlineAt, demandDeadlineAt),
    launchFailure,
    transientStorage,
  };
  return platform.enqueue(async () => {
    const next = await platform.dispatch(event);
    if (next.kind === 'creating' && next.allocationId === nextAllocationId) return true;
    if (!factory || next.kind !== 'stopping' || next.allocationId !== allocationId) return false;
    const retained = storage.kv.get<typeof event>(FACTORY_CREATE_RETRY);
    return (
      retained?.allocationId === allocationId && retained.nextAllocationId === nextAllocationId
    );
  });
}

async function stopFailedLaunch(
  storage: DurableObjectStorage,
  owners: LaunchOwners,
  providerRef: string,
  allocationId: string
): Promise<void> {
  const callUnsettled = factoryProviderCallUnsettled(storage.kv, allocationId);
  const { confirmed } = await owners.provider.stopRef(providerRef, allocationId);
  if (confirmed && !callUnsettled && !factoryProviderCallUnsettled(storage.kv, allocationId)) {
    recordFactoryAllocationStop(storage.kv, allocationId);
  }
}

async function dispatchResult(platform: Platform, event: AllocationEvent): Promise<void> {
  await platform.enqueue(() => platform.dispatch(event));
}

function createAttemptSigningSecret(platform: Platform): {
  read: () => Promise<string | null>;
} {
  let pending: Promise<string | null> | undefined;
  let resolved: string | null | undefined;
  const read = (): Promise<string | null> => {
    if (resolved !== undefined) return Promise.resolve(resolved);
    if (pending !== undefined) return pending;
    const next: Promise<string | null> = Promise.resolve()
      .then(() => readCloudAgentNextSecret(platform.env(), 'NEXTAUTH_SECRET', platform))
      .then(
        value => value ?? null,
        () => null
      )
      .then(value => {
        const usable = value !== null && value.length > 0 ? value : null;
        if (usable !== null) resolved = usable;
        else pending = undefined;
        return usable;
      });
    pending = next;
    return next;
  };
  return { read };
}

async function wrapperLaunchEnv(
  platform: Platform,
  credential: string,
  allocationId: string,
  provider: AgentSandboxProvider,
  readSigningSecret?: () => Promise<string | null>
): Promise<Record<string, string>> {
  const signingSecret = await withTimeout(
    Promise.resolve().then(() =>
      readSigningSecret !== undefined
        ? readSigningSecret()
        : readCloudAgentNextSecret(platform.env(), 'NEXTAUTH_SECRET', platform)
    ),
    1_000,
    'Wrapper launch signing secret lookup timed out'
  ).catch(() => null);
  if (!signingSecret) throw new Error('Wrapper launch signing unavailable');
  const launchCredential = mintSandboxLaunchCredential(
    { sandboxId: platform.sandboxId, allocationId, credential },
    signingSecret
  );
  const workloadOverrides = controlWorkloadOverrides(platform.env() as ControlWorkloadLaunchEnv);
  return {
    ...buildControlWrapperLaunchEnv({
      workerUrl: platform.env().WORKER_URL,
      sandboxId: platform.sandboxId,
      provider,
      credential: launchCredential,
      sentry: {
        CLOUD_AGENT_SENTRY_DSN: platform.env().CLOUD_AGENT_SENTRY_DSN,
        CLOUD_AGENT_SENTRY_ENVIRONMENT: platform.env().CLOUD_AGENT_SENTRY_ENVIRONMENT,
      },
      diagnostics: { allocationId, signingSecret },
      ...workloadOverrides,
    }),
    [CONTROL_PLANE_ALLOCATION_ID_ENV]: allocationId,
    // Opt-in launch gate: only an opted-in launch gives its wrapper the new
    // subtype, so the fleet can deploy compatible readers first. Worker env
    // bindings are strings; the shared predicate owns the exact `1` check.
    ...(commitReadTimeoutSubtypeEnabled(
      platform.env() as { CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE?: string }
    )
      ? { [CONTROL_PLANE_COMMIT_READ_TIMEOUT_SUBTYPE_ENV]: '1' }
      : {}),
  };
}

/** Resume an issued launch without regenerating its credential or startup environment. */
export async function reconcileLaunch(
  platform: Platform,
  storage: DurableObjectStorage,
  db: LaunchDatabase,
  owners: LaunchOwners
): Promise<void> {
  const adapter = owners.provider.adapter();
  const reconcile = adapter.reconcileLaunch?.bind(adapter);
  if (owners.launch.busy() || !reconcile) return;
  const state = await owners.allocation.read();
  // Re-check after the await: the constructor and alarm paths can both reach this point.
  if (
    owners.launch.busy() ||
    state.providerRef === null ||
    state.allocationId === null ||
    state.kind === 'stopped' ||
    state.kind === 'stopping'
  )
    return;
  const { allocationId, providerRef } = state;
  const workspace = readWorkspaceSpec(db);
  const factory = workspace?.spec.factoryGrantId !== undefined;
  if (
    factory &&
    (workspace.spec.provider !== 'kilo-managed' ||
      owners.provider.kind() !== 'cloudflare-containers')
  ) {
    await platform.enqueue(async () => {
      const current = await owners.allocation.read();
      if (
        current.allocationId === allocationId &&
        current.kind !== 'stopped' &&
        current.kind !== 'stopping'
      ) {
        await beginFactoryWorkspaceStop(platform, db, owners, allocationId);
      }
    });
    return;
  }
  owners.launch.begin(allocationId);
  try {
    const decision = await reconcileProviderLaunch(async () => {
      const result = await (requiresExactWorkspaceStop(workspace)
        ? trackFactoryProviderCall(storage.kv, allocationId, () => reconcile(providerRef))
        : reconcile(providerRef));
      if (
        workspace?.spec.repositoryPolicy === 'isolated-read-only' &&
        result !== undefined &&
        result.startSource !== 'image'
      ) {
        throw new ProviderCreationError('invalid_configuration');
      }
      return result;
    }, platform.timers().providerStopAttemptMs);
    if (decision.kind === 'stop') {
      await platform.enqueue(async () => {
        const current = await owners.allocation.read();
        if (
          current.allocationId === state.allocationId &&
          current.providerRef === state.providerRef &&
          current.kind !== 'stopped' &&
          current.kind !== 'stopping'
        ) {
          if (
            decision.reason === 'sandbox_lost' &&
            (await failPendingWorkspaceRestore(platform, db, owners, current, 'transient'))
          )
            return;
          await platform.dispatch({
            type: 'provider-failed',
            at: Date.now(),
            reason: decision.reason,
          });
        }
      });
      return;
    }
    if (decision.kind === 'retry') {
      logControlDiagnostic(
        'provider_launch_reconciliation_failed',
        { sandboxId: platform.sandboxId, allocationId: state.allocationId },
        'warn'
      );
    }
    if (state.kind !== 'creating') return;
    if (decision.kind === 'launched') {
      await recordLaunch(
        platform,
        storage,
        owners,
        state.allocationId,
        decision.result.startSource
      );
      await dispatchResult(platform, {
        type: 'created',
        at: Date.now(),
        allocationId: state.allocationId,
        providerRef: state.providerRef,
      });
    } else if (
      decision.kind === 'absent' ||
      (state.createDeadlineAt !== null && Date.now() >= state.createDeadlineAt)
    ) {
      const cleanup = await platform.enqueue(async () => {
        const current = await owners.allocation.read();
        return (
          current.allocationId === state.allocationId &&
          (await failPendingWorkspaceRestore(platform, db, owners, current, 'transient'))
        );
      });
      if (cleanup) return;
      await stopFailedLaunch(storage, owners, state.providerRef, state.allocationId);
      await dispatchCreateFailed(platform, storage, db, owners, state.allocationId);
    }
  } finally {
    owners.launch.end();
    await resumePreparationAfterStop(platform, owners);
  }
}
