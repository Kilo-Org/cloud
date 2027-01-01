import { billingFailureFromAdmission } from '../../billing-failure.js';
import { type RuntimeHarness } from '../../shared/control-plane-runtime-contract.js';
import { fetchSessionMetadata, InvalidSessionMetadataError } from '../../session/metadata.js';
import { readFactoryChatClaim } from './factory-chat.js';
import { readRuntimeContract, runtimeSpecForContract } from './runtime-contract.js';
import { z } from 'zod';
import {
  snapshotRestorePending,
  workspaceSnapshotFrame,
  pendingWorkspaceRestore,
} from './workspace-snapshot.js';
import type { createWorkspaceSnapshotState } from './workspace-snapshot.js';
import {
  consumeCommandFailureNote,
  pendingCommandFailureNote,
  promptWithCommandFailureNote,
} from './command-failure-note.js';
import type { CustomerBillingFailure } from '@kilocode/session-ingest-contracts';
import { withCallScope, withTimeout } from '@kilocode/worker-utils';
import { clearNativeBillingAdmissionDeadline } from './native-billing-admission.js';
import { CloudAgentRunContainerSchema } from '@kilocode/worker-utils/cloud-agent-queue-report';
import {
  NATIVE_WAKEUP_DENIALS,
  isInteractiveSessionOrigin,
} from '../../shared/control-plane-permission.js';
import { ProviderCreationError } from '../../sandbox-control/provider.js';
import { workspaceResetNotice } from './retained-workspace-release.js';
import { STARTUP_FAILURES } from '../../sandbox-control/startup-failure.js';
import type { GrantDiagnostic } from '../../sandbox-control/grant-diagnostic.js';
import type { WorkspaceTeardownState } from './workspace-teardown.js';
import { routeNetworkSecretSnapshot } from './network-secret-snapshot.js';
import type { NetworkSecretGrant } from '../../network-secrets/grants.js';
import { NetworkSecretConfigurationError } from '../../network-secrets/errors.js';
import {
  hasRuntimeCredentialProxy,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import type { BranchSelection } from '../../shared/branch-selection.js';
import { PROVIDER_DESCRIPTORS } from '../../shared/sandbox-provider.js';
import { logger } from '../../logger.js';
import { localCredentialIssuer } from '../../uts-local-credentials.js';
import { sandboxGrantSelected } from '../../uts-sandbox-grant.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { getWorktreeCredentialContainment } from '../../sandbox-control/credential-containment.js';
import { retireAcceptedHandlesSync } from './accepted-handles.js';
import { clearRuntimeProxyMembers, isWorkspaceProxyScope } from './scope-handle-adoption.js';
import { StoredMCPServerConfigSchema } from '../../persistence/schemas.js';
import {
  McpAttachValidationError,
  McpConfigurationError,
  mcpConfigurationFailureReason,
  mcpValidationMessage,
  materializeMcpServers,
  openMcpServers,
  parseSessionAttachMcpServers,
  type CliMcpServer,
} from '../../mcp-config.js';
import type { EnvelopeKeys } from '../../kms-envelope.js';
import { GcpKmsTransientError } from '@kilocode/encryption';
import {
  attachmentSpecFromRouteSpec,
  workspaceConfigFromSpec,
} from '../../shared/workspace-config.js';
import {
  controlPlaneRouteSpecSchema,
  type AttachmentSpec,
  type ControlPlaneCredentialSource,
  type ControlPlaneDeliverPayload,
  type ControlPlaneDeliverResult,
  type ControlPlaneDispatchResult,
  type ControlPlaneFailureReason,
  type ControlPlaneRouteSpec,
  type ControlPlaneRouteUpdate,
  type ControlPlaneRouteView,
  type ControlPlaneWrapperFrame,
  type ControlPlaneWorkspaceFailureSubtype,
  type WorkspaceConfig,
} from '../../shared/control-plane-protocol.js';
import { FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS } from '../../shared/control-plane-timers.js';
import { type ControlPlaneSandboxSelection } from '../session/sandbox-selection.js';
import { type AllocationEvent, type AllocationState } from './allocation.js';
import {
  deleteRoute,
  stopAllocationRoutes,
  ensureRoute,
  failRoute,
  failCurrentAttempt,
  failExpiredRoutes,
  grantIssueFailure,
  listRoutes,
  notifyPreparingRoutes,
  notifyReadyRoutes,
  notifyWorkspacePreparationSettled,
  onRouteFailed,
  onWrapperConnected,
  readRoute,
  rememberInteractiveOrigin,
  routeRetryAllowed,
  routeView,
  type RouteContext,
  type RouteDatabase,
  type RouteGrantIssue,
  type RoutePreparationProgress,
  type RouteRecord,
} from './routes.js';
import { pinFromInput, type EnsureAllocationInput } from './provider-pin.js';
import { workspacePlacementInput } from './workspace-placement.js';
import { parsePersistedPrepareSpec } from './prepare-spec.js';
import type { Platform } from './platform.js';
import type { createLaunchState } from './launch.js';
import { touchActivity, type Allocation } from './allocation-events.js';
import { workspaceComputeAdmission, type LeaseOwners } from './workspace-lease.js';
import { type WorkspaceStopState } from './workspace-stop.js';
import { type ProviderRuntime } from './provider-runtime.js';
import { listScopeGrants, retireScopeGrants, writeScopeGrant } from './scope-grants.js';
import { buildFrameEnv } from './frame-env.js';
import { readRepositoryLaunch } from './repository-launch.js';
import { failWorkspaceRestoreRoutes, type SnapshotStartOwners } from './snapshot-start.js';
import { type SessionEnvironmentReference } from '../../environment-build/reference.js';
import { worktreeDeletionStarted } from './worktree-deletion.js';
import { type SessionPeers } from './session-peers.js';
import { runtimeHarnessField, type WrapperLink } from './wrapper-link.js';
import { type FrameOwners } from './wrapper-frames.js';
import {
  isSandboxV1Workspace,
  markWorkspacePrepareFailed,
  readWorkspaceSpec,
  requiresSandboxV1,
  workspaceMutable,
} from './workspace-spec.js';
import { matchesActiveEgressPolicy } from '../../sandbox-control/egress-policy.js';
import { type StoredProviderPin } from './provider-adapters.js';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';

/**
 * Separates an old wrapper, a Cloud KMS outage and a decrypt/parse failure; each fails the
 * attempt. A KMS outage can succeed on the session's next attempt, so it keeps its own stage.
 */
type PrepareFrameMaterializationStage =
  | 'wrapper_redaction_unsupported'
  | 'wrapper_skills_sh_unsupported'
  | 'wrapper_auto_git_unsupported'
  | 'wrapper_fresh_allocation_unsupported'
  | 'secret_decryption_unavailable'
  | 'frame_materialization_failed';

/**
 * Whether a stored route can be on a branch the agent switched to. Without the
 * automatic-git capability a wrapper receives the observed branch as an
 * explicit branch and cannot tell it from one the user requested, so its
 * auto-commit must stay off.
 */
function hasObservedBranch(value: BranchSelection): boolean {
  return (
    value.branchMode === 'observed' ||
    (value.requestedBranch !== undefined &&
      value.branch !== undefined &&
      value.requestedBranch !== value.branch)
  );
}

function routeHasObservedBranch(spec: ControlPlaneRouteSpec): boolean {
  if (hasObservedBranch(spec)) return true;
  return spec.roots?.some(root => hasObservedBranch(root)) ?? false;
}

export class PrepareFrameMaterializationError extends Error {
  constructor(
    readonly stage: PrepareFrameMaterializationStage,
    readonly sourceErrorName?: string
  ) {
    super('session.prepare frame materialization failed');
    this.name = 'PrepareFrameMaterializationError';
  }
}

export type MaterializedPrepareFrame =
  | { type: 'session.prepare'; spec: ControlPlaneRouteSpec }
  | { type: 'session.attach'; spec: AttachmentSpec; workspace: WorkspaceConfig };

export function errorClassName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

export function materializationStage(error: unknown): PrepareFrameMaterializationStage {
  if (error instanceof PrepareFrameMaterializationError) return error.stage;
  return 'frame_materialization_failed';
}

/**
 * The preparation step the allocation owns until the wrapper connects. Once a
 * wrapper is bound it reports its own steps, so there is none here.
 */
export function sandboxPreparationProgress(
  state: AllocationState
): RoutePreparationProgress | undefined {
  switch (state.kind) {
    case 'stopped':
    case 'creating':
      return { step: 'sandbox_create' };
    case 'stopping':
      return { step: 'sandbox_create', detail: 'Waiting for the previous sandbox to stop' };
    case 'starting':
      return { step: 'sandbox_start' };
    case 'connected':
    case 'disconnected':
      return undefined;
  }
}

/** What a due grant renewal left behind: the route to keep using, or its end. */
export type RouteRenewal =
  | { kind: 'ready'; route: RouteRecord }
  | { kind: 'released' }
  | { kind: 'failed' };

/**
 * What the route flows ask the route credentials: grant issue and publication, the provider network
 * policy, the runtime-proxy preparation that sends `session.prepare`, and the checks a delivery runs
 * before its prompts. The credentials call back through the routes owner to fail an attempt, retire a
 * route or materialize a prepare frame, and read the attempt announcements before they mint.
 */
type RouteCredentials = {
  issue(
    spec: ControlPlaneRouteSpec,
    source: ControlPlaneCredentialSource,
    environment: SessionEnvironmentReference | null,
    diagnostic?: GrantDiagnostic
  ): Promise<RouteGrantIssue>;
  /** One bound for a grant issuance and for the Session DO calls around it. */
  issueTimeoutMs(): number;
  publish(route: RouteRecord): void;
  /** Mints the attempt's runtime-proxy handle and sends `session.prepare`; runs off the queue. */
  sendPrepare(sessionId: string, attemptId: string): Promise<void>;
  maintainScope(
    grant: SessionCredentialGrant,
    state: AllocationState
  ): Promise<{ grant: SessionCredentialGrant; adopted: boolean }>;
  renew(route: RouteRecord, state: AllocationState): Promise<RouteRenewal>;
  refreshMcp(route: RouteRecord, state: AllocationState): Promise<void>;
  runtimeProxyExpired(
    grant: SessionCredentialGrant,
    sessionId: string,
    factory: boolean
  ): Promise<boolean>;
  ensureCurrent(sessionId: string, state: AllocationState): Promise<void>;
  /** Remembers that the ready runtime of `connectionId` needs its handles refreshed. */
  scheduleRetry(connectionId: string): void;
  refreshReadyRuntime(state: AllocationState): void;
};

/** What the route flows ask. */
export type RouteOwners = Pick<LeaseOwners, 'lease'> &
  Pick<SnapshotStartOwners, 'routes'> & {
    allocation: Pick<Allocation, 'read' | 'touch'>;
    stop: Pick<WorkspaceStopState, 'factoryGrantDenied' | 'inFlight' | 'read'>;
    sessions: Pick<
      SessionPeers,
      | 'bindLease'
      | 'bindLeases'
      | 'claimOwner'
      | 'notify'
      | 'owner'
      | 'peer'
      | 'recordWorkspaceReset'
      | 'retire'
    >;
    snapshots: Pick<ReturnType<typeof createWorkspaceSnapshotState>, 'fence'>;
    provider: Pick<
      ProviderRuntime,
      'adapter' | 'allocationName' | 'bind' | 'harness' | 'kind' | 'pin'
    >;
    wrapper: Pick<WrapperLink, 'attachment' | 'bound' | 'send'>;
    launch: Pick<ReturnType<typeof createLaunchState>, 'busy' | 'launching'>;
    workspace: { networkSecretGrants(): readonly NetworkSecretGrant[] | undefined };
    wakeup: Pick<FrameOwners['wakeup'], 'eligibility'>;
    credentials: RouteCredentials;
    attempts: Pick<AttemptAnnouncements, 'track'>;
    /** The retained-disk release: an interactive origin marks the longer grace, and a started teardown blocks a prepare. */
    teardown: Pick<
      WorkspaceTeardownState,
      'forgetResetMarker' | 'markInteractive' | 'releaseStarted' | 'resetMarker'
    >;
  };

/**
 * Restarted attempts whose Session DO announcement is still in flight, by attempt id. A restarted
 * attempt mints its runtime-proxy handle only after its Session DO made it current.
 */
export function createAttemptAnnouncements() {
  const inFlight = new Map<string, Promise<void>>();
  return {
    /** Holds `announcement` for `attemptId` until it settles; returns the promise to keep alive. */
    track(attemptId: string, announcement: Promise<void>): Promise<void> {
      const tracked = announcement.finally(() => inFlight.delete(attemptId));
      inFlight.set(attemptId, tracked);
      return tracked;
    },
    /** Settles once the attempt's announcement has; undefined when none is in flight. */
    settled: (attemptId: string): Promise<void> | undefined => inFlight.get(attemptId),
  };
}

type AttemptAnnouncements = ReturnType<typeof createAttemptAnnouncements>;

/**
 * The routes owner: the route flows bound to one sandbox, for the owners this module imports and so
 * cannot import it back. The route credentials call back through `context`, `retire`, `failAttempt`
 * and `prepareFrame`. The platform and owners are read when a flow runs: they are built after this.
 */
export function createRoutes(
  storage: DurableObjectStorage,
  db: RouteDatabase,
  wire: { platform(): Platform; owners(): RouteOwners }
) {
  return {
    dispatch: (frame: ControlPlaneWrapperFrame, expectedAllocationId?: string) =>
      dispatchToWrapper(wire.platform(), db, wire.owners(), frame, expectedAllocationId),
    context: (state: AllocationState) =>
      routeContext(wire.platform(), storage, db, wire.owners(), state),
    /** Fails the routes of a create attempt and ends the attempt, from inside the queue. */
    failCreationNow: (
      allocationId: string,
      retryable: boolean,
      reason: ControlPlaneFailureReason,
      subtype?: ControlPlaneWorkspaceFailureSubtype
    ) =>
      failCreationRoutesNow(
        wire.platform(),
        storage,
        db,
        wire.owners(),
        allocationId,
        retryable,
        reason,
        subtype
      ),
    /** Fails the routes of a create attempt and ends the attempt; enqueues itself. */
    failCreation: (
      allocationId: string,
      retryable: boolean,
      reason: ControlPlaneFailureReason,
      subtype?: ControlPlaneWorkspaceFailureSubtype,
      billingFailure?: CustomerBillingFailure
    ) =>
      failCreationRoutes(
        wire.platform(),
        storage,
        db,
        wire.owners(),
        allocationId,
        retryable,
        reason,
        subtype,
        billingFailure
      ),
    sendPrepare: (state: AllocationState, route: RouteRecord) =>
      sendSessionPrepare(wire.platform(), storage, db, wire.owners(), state, route),
    failPreparing: (reason: ControlPlaneFailureReason, stage: string) =>
      failPreparingRoutesNow(wire.platform(), storage, db, wire.owners(), reason, stage),
    applyEffects: (
      previous: AllocationState,
      next: AllocationState,
      event: AllocationEvent,
      stopReason: ControlPlaneFailureReason | undefined,
      platform?: Platform
    ) =>
      applyRouteEffects(
        platform ?? wire.platform(),
        storage,
        db,
        wire.owners(),
        previous,
        next,
        event,
        stopReason
      ),
    retire: (sessionId: string) =>
      retireRoute(wire.platform(), storage, db, wire.owners(), sessionId),
    failAttempt: (
      sessionId: string,
      attemptId: string,
      stage?: string,
      reason?: ControlPlaneFailureReason
    ) =>
      failPrepareAttempt(
        wire.platform(),
        storage,
        db,
        wire.owners(),
        sessionId,
        attemptId,
        stage,
        reason
      ),
    prepareFrame: (route: RouteRecord, socket: WebSocket, keys: EnvelopeKeys) =>
      materializePrepareFrame(wire.platform(), storage, db, wire.owners(), route, socket, keys),
  };
}

/**
 * Fails every preparing route with one reason, from inside the serialized
 * queue: the create attempt budget is spent, so the session DO must learn
 * that now, not at the routes' attempt deadline. Same mechanism as
 * `failCreationRoutes` for a permanent create failure.
 */
async function failPreparingRoutesNow(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  reason: ControlPlaneFailureReason,
  stage: string
): Promise<void> {
  const state = await owners.allocation.read();
  for (const route of await listRoutes(db)) {
    if (route.state === 'preparing') {
      await failCurrentAttempt(
        routeContext(platform, storage, db, owners, state),
        route.sessionId,
        route.attemptId,
        reason,
        stage
      );
    }
  }
}

/** Route transitions need storage, the bound socket and the bounded notify. */
function routeContext(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  state: AllocationState
): RouteContext {
  return {
    db,
    acceptedHandles: storage.kv,
    now: () => Date.now(),
    routePreparationMs: platform.timers().routePreparationMs,
    sendPrepare: route => sendSessionPrepare(platform, storage, db, owners, state, route),
    releasePreparation: sessionId => {
      const socket = owners.wrapper.bound(state);
      if (socket !== null) owners.wrapper.send(socket, { type: 'session.release', sessionId });
    },
    markInteractive: () => owners.teardown.markInteractive(),
    notify: async (sessionId, update) => {
      owners.sessions.notify(sessionId, {
        kind: 'route',
        payload:
          update.state === 'workspace-preparation-settled'
            ? update
            : await withContainer(platform, storage, owners, update, state),
      });
    },
    issueGrant: (spec, source, environment, diagnostic) =>
      withTimeout(
        owners.credentials.issue(spec, source, environment, diagnostic),
        owners.credentials.issueTimeoutMs(),
        'Credential grant issuance timed out',
        diagnostic?.markTimeout
      ),
    publishGrant: route => owners.credentials.publish(route),
    announceRestart: (route, lostAttemptId) => {
      // The stop epoch as of publishing the attempt: the read starts before any later Stop.
      const stopEpoch = owners.stop.read().then(stop => stop.epoch);
      platform.waitUntil(
        owners.attempts.track(
          route.attemptId,
          announceRestartedAttempt(
            platform,
            storage,
            owners,
            route,
            lostAttemptId,
            state,
            stopEpoch
          )
        )
      );
    },
  };
}

export async function runPrepare(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  spec: ControlPlaneRouteSpec,
  source: ControlPlaneCredentialSource,
  sandboxSelection?: ControlPlaneSandboxSelection,
  environment?: SessionEnvironmentReference,
  intent?: { stopEpoch?: number; intentAt?: number }
): Promise<ControlPlaneRouteView> {
  // Stale preparation (work created before the Stop) must not revive the sandbox.
  const stop = await owners.stop.read();
  if (!workspaceMutable(db) || owners.stop.inFlight() || owners.stop.factoryGrantDenied())
    return { state: 'unknown', stopEpoch: stop.epoch, stopAt: stop.at };
  if (
    stop.epoch > 0 &&
    (intent?.stopEpoch ?? 0) < stop.epoch &&
    (intent?.intentAt ?? 0) <= stop.at
  ) {
    logControlDiagnostic('route_prepare_refused', {
      sessionId: spec.sessionId,
      attemptId: spec.attemptId,
      reason: 'workspace_stopped',
      stopEpoch: stop.epoch,
    });
    return { state: 'unknown', stopEpoch: stop.epoch, stopAt: stop.at };
  }
  const workspace = readWorkspaceSpec(db);
  const freshOnly = workspace?.spec.repositoryPolicy === 'isolated-read-only';
  if (
    freshOnly &&
    (source.billingOrigin !== 'sandbox-v1' ||
      source.createdOnPlatform !== 'sandbox-v1' ||
      source.runtimeCredentialKind !== undefined ||
      localCredentialIssuer(platform.env().RUNTIME_HANDLE_ISSUER) !== 'uts' ||
      !sandboxGrantSelected(platform.env()) ||
      source.allowSubagentSessions === true ||
      source.additionalHostedGitHubRepositories !== undefined ||
      Object.keys(source.mcpServers ?? {}).length > 0 ||
      Object.keys(source.encryptedSecrets ?? {}).length > 0 ||
      Object.keys(source.networkSecrets ?? {}).length > 0 ||
      source.repository?.type !== 'github' ||
      source.repository.allowUserAuthorization === true ||
      source.repository.token !== undefined ||
      source.repository.repo.toLowerCase() !==
        workspace.spec.repositories[0]?.fullName.toLowerCase() ||
      Object.keys(spec.env ?? {}).length > 0 ||
      Object.keys(spec.mcp ?? {}).length > 0 ||
      spec.runtimeSkills !== undefined ||
      spec.githubReviewTarget !== undefined ||
      spec.reviewPublicationTarget !== undefined)
  ) {
    return { state: 'failed', attemptId: spec.attemptId, reason: 'invalid_configuration' };
  }
  const factoryGrantId = workspace?.spec.factoryGrantId;
  if (factoryGrantId !== undefined) {
    const denied = {
      state: 'failed',
      attemptId: spec.attemptId,
      reason: 'invalid_configuration',
    } as const;
    const claim = readFactoryChatClaim(storage.kv);
    if (
      workspace?.contract !== 'sandbox_v1' ||
      claim?.grantId !== factoryGrantId ||
      claim.sessionId !== spec.sessionId ||
      claim.kiloSessionId !== spec.kiloSessionId ||
      claim.kiloSessionId !== source.kiloSessionId
    ) {
      return denied;
    }
    let metadata: Awaited<ReturnType<typeof fetchSessionMetadata>>;
    try {
      const userId = workspace.spec.owner.userId;
      const deadlineAt = Date.now() + 1_000;
      metadata = await withCallScope({ deadlineAt }, () =>
        fetchSessionMetadata(platform.env(), userId, claim.sessionId, { deadlineAt })
      );
    } catch (error) {
      if (error instanceof InvalidSessionMetadataError) return denied;
      return { ...denied, reason: 'factory_authorization_unavailable' };
    }
    if (
      metadata?.auth.factoryGrantId !== factoryGrantId ||
      metadata.auth.kiloSessionId !== claim.kiloSessionId ||
      metadata.identity.sessionId !== claim.sessionId ||
      metadata.identity.userId !== workspace.spec.owner.userId ||
      metadata.identity.orgId !== workspace.spec.owner.orgId ||
      metadata.workspace?.sandboxId !== platform.sandboxId ||
      metadata.workspace.worktreeId !== workspace.workspaceId ||
      metadata.repository?.type !== 'github' ||
      metadata.repository.repo.toLowerCase() !==
        workspace.spec.repositories[0]?.fullName.toLowerCase()
    ) {
      return denied;
    }
  }
  // Sandbox owner admission: the first prepare names the owner;
  // a later prepare for a different owner is rejected, not silently accepted.
  await owners.sessions.claimOwner(source.userId);
  // Remember an interactive origin for the release grace period. The stop path
  // retires this route, so the workspace itself must keep the classification.
  if (isInteractiveSessionOrigin(source.createdOnPlatform)) owners.teardown.markInteractive();
  // A started release owns the retained disk. Fail before a route or a create
  // attempt exists, so the caller gets the retryable pending-disk reason
  // instead of a create failure that spends its attempt budget.
  if (owners.teardown.releaseStarted()) {
    // A fresh refusal id: recovery must not read a repeated refusal as the
    // earlier attempt's failure and leave the new message queued.
    const refusalAttemptId = crypto.randomUUID();
    logControlDiagnostic('route_prepare_refused', {
      sessionId: spec.sessionId,
      attemptId: refusalAttemptId,
      reason: 'disk_recovery_pending',
    });
    return { state: 'failed', attemptId: refusalAttemptId, reason: 'disk_recovery_pending' };
  }
  let state = await owners.allocation.read();
  if (state.kind === 'connected' || state.kind === 'disconnected')
    owners.snapshots.fence('preparation', spec.sessionId);
  // A sandbox_v1 attachment never re-decides the workspace's admitted
  // placement: the record decides it, and the chat's selection is ignored.
  const workspaceOwned = isSandboxV1Workspace(workspace);
  if (workspace !== null && workspaceOwned) {
    const prepared =
      workspace.prepareSpecJson === null
        ? null
        : parsePersistedPrepareSpec(workspace.prepareSpecJson);
    if (state.kind !== 'connected' || workspace.desiredState !== 'ready' || prepared === null)
      return { state: 'unknown', stopEpoch: stop.epoch, stopAt: stop.at };
    // A chat may attach only to its own workspace. The record decides the
    // directory, checkout and environment. The chat's repository credential
    // still follows the chat's source, which the v1 chat route builds from
    // this same record.
    const mismatchedFields = Object.entries({
      workspaceId: source.workspaceId !== workspace.workspaceId,
      scopeId: source.scopeId !== workspace.workspaceId,
      userId: source.userId !== workspace.spec.owner.userId,
      orgId: (source.orgId ?? null) !== workspace.spec.owner.orgId,
    }).flatMap(([field, mismatches]) => (mismatches ? [field] : []));
    if (mismatchedFields.length > 0) {
      logControlDiagnostic(
        'sandbox_v1_chat_pin_conflict',
        {
          sandboxId: platform.sandboxId,
          workspaceId: workspace.workspaceId,
          sessionId: spec.sessionId,
          mismatchedFields: mismatchedFields.join(':'),
        },
        'warn'
      );
      return { state: 'failed', attemptId: spec.attemptId, reason: 'invalid_configuration' };
    }
    // The workspace already owns the checkout and ran setup. Session prepare
    // opens the chat runtime on that checkout.
    spec = {
      ...spec,
      directory: workspace.spec.directory,
      git: prepared.git,
      roots: prepared.roots,
      branch: prepared.branch,
      branchMode: prepared.branchMode,
      baseBranch: prepared.baseBranch,
      baseSha: prepared.baseSha,
      setupCommands: undefined,
      startCommands: undefined,
      environmentSetupCommandCount: undefined,
      worktreeRecovery: undefined,
    };
    environment = workspace.spec.environment ?? undefined;
  }
  const selection: EnsureAllocationInput | undefined = workspaceOwned
    ? workspacePlacementInput(workspace, platform.sandboxId)
    : sandboxSelection;
  if (
    PROVIDER_DESCRIPTORS[selection?.provider ?? owners.provider.kind()]
      .requiresCustomerCredential &&
    (selection?.byoc ?? owners.provider.pin()?.byoc) === undefined
  ) {
    return { state: 'failed', attemptId: crypto.randomUUID(), reason: 'byoc_credential_missing' };
  }
  // A worktree mid-deletion must never be re-prepared: a send in the Worker's
  // begin->finish window would otherwise start a fresh allocation and recreate
  // the checkout that deleteWorktreeResources just removed (spec §6, Shared
  // Worktrees rule 13). Return the failed view without persisting a route row:
  // a stale failed row would make a later exclusive deletion look shared. Any
  // row from an earlier prepare is removed so no route survives the worktree.
  if (worktreeDeletionStarted(storage.kv, source.scopeId ?? spec.sessionId)) {
    owners.sessions.retire(spec.sessionId);
    await deleteRoute(db, storage.kv, spec.sessionId);
    return {
      state: 'failed',
      attemptId: crypto.randomUUID(),
      reason: 'workspace_setup_failed',
    };
  }
  let selectedPin: StoredProviderPin | undefined;
  let networkSecretHosts: string[] = [];
  try {
    if (
      selection !== undefined &&
      (state.kind === 'stopped' ||
        selection.isolatedReadOnlyRepository !== undefined ||
        owners.provider.pin()?.isolatedReadOnlyRepository !== undefined ||
        selection.egressMode === 'allowlist' ||
        selection.egressAudit === true ||
        owners.provider.pin()?.egressAllowlist !== undefined ||
        owners.provider.pin()?.egressAudit === true)
    ) {
      const repository = source.repository;
      const routeSecrets = routeNetworkSecretSnapshot(db, {
        env: platform.env(),
        source,
        sandboxId: platform.sandboxId,
        sessionId: spec.sessionId,
        environment,
      });
      const networkSecrets = workspaceOwned
        ? [...(owners.workspace.networkSecretGrants() ?? []), ...routeSecrets]
        : routeSecrets;
      networkSecretHosts = networkSecrets.flatMap(secret => secret.allowedHosts);
      selectedPin = pinFromInput(
        { sandboxId: platform.sandboxId, env: platform.env() },
        selection,
        repository && repository.type !== 'github' ? repository.url : undefined,
        networkSecrets,
        source.allowSubagentSessions
      );
    }
    if (
      state.kind !== 'stopped' &&
      !matchesActiveEgressPolicy({
        stored: owners.provider.pin(),
        selected: selectedPin,
        request: selection,
        env: platform.env(),
        kiloToken: freshOnly ? undefined : source.kiloToken,
        networkSecretHosts,
        cloudAgentMcp: source.allowSubagentSessions,
        repositoryUrl:
          source.repository && source.repository.type !== 'github'
            ? source.repository.url
            : undefined,
      })
    ) {
      throw new ProviderCreationError('invalid_configuration');
    }
    if (
      workspaceOwned &&
      owners.provider.kind() === 'aws-ec2' &&
      Object.values(source.networkSecrets ?? {}).length > 0
    ) {
      const routeSecrets = routeNetworkSecretSnapshot(db, {
        env: platform.env(),
        source,
        sandboxId: platform.sandboxId,
        sessionId: spec.sessionId,
        environment,
      });
      const hosts = owners.provider.pin()?.networkSecretHosts ?? [];
      if (routeSecrets.some(secret => secret.allowedHosts.some(host => !hosts.includes(host))))
        throw new ProviderCreationError('invalid_configuration');
    }
  } catch (error) {
    if (
      !(error instanceof ProviderCreationError) &&
      !(error instanceof NetworkSecretConfigurationError)
    )
      throw error;
    const attemptId = crypto.randomUUID();
    const route = await failRoute(
      routeContext(platform, storage, db, owners, state),
      { ...spec, attemptId },
      attemptId,
      error instanceof NetworkSecretConfigurationError
        ? 'network_secret_configuration_invalid'
        : 'invalid_configuration'
    );
    return routeView(route, state.kind === 'connected');
  }
  // Apply the Worker-selected provider pin before the first attempt. The
  // pin is only mutable while stopped; once an allocation exists its provider
  // is fixed and a repeated prepare must not re-decide it.
  if (selectedPin !== undefined && state.kind === 'stopped') {
    await owners.provider.bind(selectedPin);
  }
  const { route, started } = await ensureRoute(
    routeContext(platform, storage, db, owners, state),
    spec,
    source,
    environment ?? null
  );
  if (route.state !== 'failed') {
    if (started) await platform.reschedule(state);
    // A confirmed release leaves one notice for the first interactive resume on
    // a cold start. Hand it to this attempt and drop the marker so a later
    // retry or send cannot repeat it.
    if (started && state.kind === 'stopped') await recordWorkspaceResetNotice(owners, route);
    if (state.kind === 'stopped') {
      await platform.dispatch({
        type: 'ensure',
        at: Date.now(),
        allocationId: crypto.randomUUID(),
      });
      state = await owners.allocation.read();
    }
    // A chat attached to an already live sandbox joins the current Session Sync incarnation
    // now; the `hello` hook only covers the routes that existed when the wrapper connected.
    if (state.kind === 'connected' || state.kind === 'disconnected') {
      await owners.sessions.bindLease(route.sessionId, state);
    }
  }
  return withContainer(
    platform,
    storage,
    owners,
    routeView(route, state.kind === 'connected', sandboxPreparationProgress(state)),
    state
  );
}

export async function withContainer<T extends ControlPlaneRouteUpdate>(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: RouteOwners,
  view: T,
  state: AllocationState
): Promise<T> {
  if (view.state === 'unknown' || state.providerRef === null || state.allocationId === null) {
    return view;
  }
  try {
    const runtime = owners.provider.adapter().describeRuntime?.(state.providerRef);
    if (runtime === undefined) return view;
    const launch = await readRepositoryLaunch(storage);
    const startSource =
      runtime.startSource ??
      (launch?.allocationId === state.allocationId && launch.startSource !== undefined
        ? launch.startSource === 'repository'
          ? 'snapshot'
          : 'image'
        : undefined);
    const container = CloudAgentRunContainerSchema.safeParse({
      ...runtime,
      allocationId: state.allocationId,
      ...(startSource === undefined ? {} : { startSource }),
      ...runtimeHarnessField(await allocationRuntimeHarness(owners, state)),
    });
    return container.success ? { ...view, container: container.data } : view;
  } catch {
    logger
      .withFields({ sandboxId: platform.sandboxId })
      .warn('Sandbox runtime metadata could not be projected; the route is unaffected');
    return view;
  }
}

/**
 * Offers the one-time reset notice to the Session DO for the current turn. The
 * marker is dropped only when the Session DO confirms that it stored the step
 * for an open turn. Both the first prepare of a stopped allocation and the
 * first delivery to a branch-woken ready route call this.
 */
async function recordWorkspaceResetNotice(owners: RouteOwners, route: RouteRecord): Promise<void> {
  if (!isInteractiveSessionOrigin(route.credentialSource?.createdOnPlatform)) return;
  const reset = owners.teardown.resetMarker();
  if (reset === undefined) return;
  const recorded = await owners.sessions.recordWorkspaceReset(
    route.sessionId,
    route.attemptId,
    workspaceResetNotice(reset.graceMs)
  );
  if (recorded) owners.teardown.forgetResetMarker();
}

export async function runDeliver(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  payload: ControlPlaneDeliverPayload
): Promise<ControlPlaneDeliverResult> {
  if (!workspaceMutable(db) || owners.stop.inFlight()) return 'not_ready';
  const state = await owners.allocation.read();
  if (state.kind !== 'connected') return 'not_ready';
  const workspace = readWorkspaceSpec(db);
  const factory = workspace?.spec.factoryGrantId !== undefined;
  if (isSandboxV1Workspace(workspace)) {
    const check = workspaceComputeAdmission(platform, db, owners, state.allocationId);
    const admission = factory
      ? await withTimeout(
          check,
          FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS,
          'Factory delivery admission timed out'
        ).catch(() => null)
      : await check;
    if (admission === null) {
      logControlDiagnostic(
        'sandbox_v1_compute_refused',
        { sandboxId: platform.sandboxId, reason: 'entitlement_check_unavailable' },
        'warn'
      );
      return 'compute_admission_unavailable';
    }
    if (!admission.ok) {
      if (factory && admission.reason === 'workflow_not_authorized') {
        return 'factory_authorization_denied';
      }
      if (factory && admission.factoryVerifierUnavailable) {
        return 'factory_authorization_unavailable';
      }
      if (!admission.retryable) return 'compute_not_entitled';
      return factory ? 'compute_admission_unavailable' : 'not_ready';
    }
  }
  let route = await readRoute(db, payload.sessionId);
  if (route === null || route.state !== 'ready') return 'not_ready';
  if (payload.allocationId !== undefined && payload.allocationId !== state.allocationId) {
    return 'not_ready';
  }
  const socket = owners.wrapper.bound(state);
  if (socket === null) return 'not_ready';
  if (route.grant === null || !hasRuntimeCredentialProxy(route.grant)) {
    await onRouteFailed(
      routeContext(platform, storage, db, owners, state),
      payload.sessionId,
      'credential_upgrade_required',
      undefined,
      true
    );
    return 'not_ready';
  }

  // Proactive maintenance runs whenever the shared canonical handle is within
  // the threshold, independent of the grant re-issue clock: it converges every
  // member row onto the canonical and hands off through a survivor before the
  // canonical ends. Only a worktree proxy scope has a canonical to maintain.
  // It runs before the re-issue so a rotated canonical is what the fresh grant
  // preserves.
  let adopted = false;
  if (route.grant !== null && isWorkspaceProxyScope(route.grant)) {
    const maintained = await owners.credentials.maintainScope(route.grant, state);
    route = { ...route, grant: maintained.grant };
    adopted = maintained.adopted;
  }

  // Credentials come first: a due grant is re-issued and `session.credentials`
  // is sent before the prompts. A failed re-issue still delivers on the
  // previous grant while it is valid; a route that was released ends here.
  const grantExpiresAt = route.grant?.expiresAt;
  const renewal = await owners.credentials.renew(route, state);
  if (renewal.kind !== 'ready') return 'not_ready';
  route = renewal.route;
  // A re-issued grant already offered a fresh MCP credential.
  if (route.grant?.expiresAt === grantExpiresAt) await owners.credentials.refreshMcp(route, state);

  // Factory handles are per-session and must never reach Kilo after expiry.
  if (
    (factory || adopted) &&
    route.grant !== null &&
    (await owners.credentials.runtimeProxyExpired(route.grant, payload.sessionId, factory))
  ) {
    await onRouteFailed(
      routeContext(platform, storage, db, owners, state),
      payload.sessionId,
      'workspace_setup_failed',
      undefined,
      true
    );
    return 'not_ready';
  }

  // A ready route may have missed a fanout while its socket was down; resend
  // the current canonical before the prompt so it never runs on a superseded
  // handle.
  if (adopted) await owners.credentials.ensureCurrent(payload.sessionId, state);

  // A branch operation can wake the runtime before the first turn exists. The
  // first send then arrives on a ready route, so the notice is offered here.
  await recordWorkspaceResetNotice(owners, route);

  let pendingNote = await pendingCommandFailureNote(storage, payload.sessionId, route.attemptId);
  for (const message of payload.messages) {
    owners.snapshots.fence('prompt', payload.sessionId);
    const withNote =
      pendingNote === null ? null : promptWithCommandFailureNote(message, pendingNote);
    const prompt = { ...(withNote ?? message) };
    if (prompt.wakeup !== undefined && owners.wrapper.attachment(socket)?.cloudWakeups !== true)
      delete prompt.wakeup;
    // A wrapper without the automatic-git capability receives an observed
    // branch as an explicit branch and could permit an auto-commit after an
    // agent switch, so keep auto-commit off there.
    if (prompt.finalization !== undefined && owners.wrapper.attachment(socket)?.autoGit !== true) {
      prompt.finalization = {
        ...prompt.finalization,
        ...(routeHasObservedBranch(route.spec) ? { autoCommit: false } : {}),
      };
    }
    const sent = owners.wrapper.send(socket, {
      type: 'session.prompt',
      sessionId: payload.sessionId,
      payload: prompt,
    });
    if (!sent) return 'not_ready';
    if (withNote !== null) {
      // Consume only after a prompt carrying the note was handed off.
      await consumeCommandFailureNote(storage, payload.sessionId, route.attemptId);
      pendingNote = null;
    }
  }
  await touchActivity(platform, owners, Date.now());
  return 'sent';
}

export async function dispatchToWrapper(
  platform: Platform,
  db: RouteDatabase,
  owners: RouteOwners,
  frame: ControlPlaneWrapperFrame,
  expectedAllocationId?: string
): Promise<ControlPlaneDispatchResult> {
  if (!workspaceMutable(db) || (owners.stop.inFlight() && frame.type !== 'session.abort'))
    return 'not_connected';
  const state = await owners.allocation.read();
  if (expectedAllocationId !== undefined && state.allocationId !== expectedAllocationId)
    return 'not_connected';
  const socket = owners.wrapper.bound(state);
  if (socket === null) return 'not_connected';
  owners.snapshots.fence(
    frame.type === 'session.answer' ? 'answer' : 'abort',
    'sessionId' in frame ? frame.sessionId : undefined
  );
  if (frame.type === 'session.answer') await touchActivity(platform, owners, Date.now());
  return owners.wrapper.send(socket, frame) ? 'sent' : 'not_connected';
}

async function applyRouteEffects(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  previous: AllocationState,
  next: AllocationState,
  event: AllocationEvent,
  stopReason: ControlPlaneFailureReason | undefined
): Promise<void> {
  if (previous.allocationId !== null && previous.allocationId !== next.allocationId) {
    db.transaction(tx => retireScopeGrants(tx, storage.kv));
  }
  // Until the wrapper connects, the allocation is the preparation progress:
  // show creating, retrying and starting rather than one silent step.
  if (
    (next.kind === 'creating' || next.kind === 'starting' || next.kind === 'stopping') &&
    (previous.kind !== next.kind || previous.allocationId !== next.allocationId)
  ) {
    const progress = sandboxPreparationProgress(next);
    if (progress !== undefined) {
      await notifyPreparingRoutes(
        routeContext(platform, storage, db, owners, next),
        previous.kind === 'creating' && next.kind === 'creating'
          ? { ...progress, detail: 'Retrying sandbox creation' }
          : progress
      );
    }
  }
  if (event.type === 'hello-accepted' && next.kind === 'connected') {
    const restarted = previous.wrapperId !== null && previous.wrapperId !== next.wrapperId;
    if (restarted) {
      // A new wrapper instance supersedes the previous fence's accepted
      // handles and every member's stored handle string. Retire both before
      // the bind/adoption scan so a handle minted for the new fence during the
      // scan is not deleted by this.
      storage.transactionSync(() => {
        retireAcceptedHandlesSync(storage.kv);
        for (const grant of listScopeGrants(db)) {
          const cleared = clearRuntimeProxyMembers(grant);
          if (cleared !== grant) writeScopeGrant(db, cleared);
        }
      });
    }
    for (const route of await listRoutes(db)) {
      if (route.state !== 'preparing' || route.grant !== null) continue;
      if (route.credentialSource === null) continue;
      try {
        const issued = await withTimeout(
          owners.credentials.issue(route.spec, route.credentialSource, route.environment),
          owners.credentials.issueTimeoutMs(),
          'Credential binding timed out'
        );
        owners.credentials.publish({ ...route, ...issued });
      } catch (error) {
        const failure = grantIssueFailure(error, 'runtime_proxy_bind_failed');
        await failCurrentAttempt(
          routeContext(platform, storage, db, owners, next),
          route.sessionId,
          route.attemptId,
          failure.reason,
          failure.stage
        );
      }
    }
    // Commit the Session Sync producer lease for this verified runtime incarnation before any
    // route reports ready, so the new wrapper's first upload already carries the new epoch and
    // writes admitted for the old wrapper are fenced.
    await owners.sessions.bindLeases(next);
    await onWrapperConnected(routeContext(platform, storage, db, owners, next), restarted);
    if (
      localCredentialIssuer(platform.env().RUNTIME_HANDLE_ISSUER) === 'uts' &&
      !restarted &&
      previous.connectionId !== null &&
      next.connectionId !== null &&
      previous.connectionId !== next.connectionId
    ) {
      owners.credentials.scheduleRetry(next.connectionId);
      owners.credentials.refreshReadyRuntime(next);
      await platform.reschedule(next);
    }
    return;
  }
  if (previous.kind === 'connected' && next.kind === 'disconnected') {
    await notifyReadyRoutes(routeContext(platform, storage, db, owners, next));
    return;
  }
  if (event.type === 'startup-failed' && previous.kind !== 'stopping' && next.kind === 'stopping') {
    const reason = STARTUP_FAILURES[event.code].reason;
    if (reason !== null) {
      for (const route of await listRoutes(db)) {
        if (route.state === 'preparing')
          await failCurrentAttempt(
            routeContext(platform, storage, db, owners, next),
            route.sessionId,
            route.attemptId,
            reason,
            'runtime_startup_failed'
          );
      }
    }
  }
  if (previous.kind !== 'stopping' && next.kind === 'stopping') {
    // The reducer owns the cause; ready routes must not re-derive it.
    if (stopReason !== undefined) {
      await stopAllocationRoutes(
        routeContext(platform, storage, db, owners, next),
        stopReason,
        event.type === 'stop-requested' ? event.billingFailure : undefined
      );
    }
    return;
  }
  if (previous.kind !== 'stopped' && next.kind === 'stopped') {
    await onAllocationStopped(platform, storage, db, owners, previous, next);
  }
}

async function onAllocationStopped(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  previous: AllocationState,
  next: AllocationState
): Promise<void> {
  const pin = owners.provider.pin();
  if (pin?.containment && (!pin.containment.kilocode || !pin.containment.github)) {
    await owners.provider.bind({ ...pin, containment: getWorktreeCredentialContainment() });
  }
  const ctx = routeContext(platform, storage, db, owners, next);
  db.transaction(tx => retireScopeGrants(tx, storage.kv));
  // `create-failed` with no retry, a confirmed stop and `provider-gone` can
  // all reach `stopped` without arming an alarm, so sweep expired routes now.
  await failExpiredRoutes(ctx);
  if (next.unconfirmedProviderRef !== null) {
    const disk = pendingWorkspaceRestore(db, previous.allocationId);
    if (disk?.restore.retryAfterStop) {
      await failWorkspaceRestoreRoutes(db, owners, next, disk, 'transient');
    }
  }
  if (previous.kind !== 'stopping') {
    // A direct `provider-gone` keeps ready routes; they lose the sandbox.
    await stopAllocationRoutes(ctx, 'sandbox_lost');
  }
  // A preparing route with attempt time left keeps its deadline across the
  // reallocation (spec §6).
  const retry = await routeRetryAllowed(ctx);
  const routes = await listRoutes(db);
  logControlDiagnostic('allocation_stopped', {
    allocationName: owners.provider.allocationName(),
    from: previous.kind,
    unconfirmedProviderRef: next.unconfirmedProviderRef !== null,
    reallocate: retry,
    preparingRoutes: routes.filter(route => route.state === 'preparing').length,
    readyRoutes: routes.filter(route => route.state === 'ready').length,
    otherRoutes: routes.filter(route => route.state !== 'preparing' && route.state !== 'ready')
      .length,
  });
  if (retry && !owners.launch.busy()) {
    await platform.dispatch({
      type: 'ensure',
      at: ctx.now(),
      allocationId: crypto.randomUUID(),
    });
  } else {
    await platform.reschedule(next);
  }
}

/**
 * Decrypts the DO-private credential-source `mcpServers` snapshot immediately
 * before an authenticated `session.prepare` frame. The plaintext never touches
 * a persisted route row. A missing key, invalid envelope or over-limit payload
 * throws so the fenced attempt fails fast (`workspace_setup_failed`) instead of
 * sending a frame the wrapper would drop while the route waits out its
 * preparation timeout.
 */
async function materializeRouteMcp(
  route: RouteRecord,
  keys: EnvelopeKeys
): Promise<ControlPlaneRouteSpec['mcp']> {
  const encrypted = route.credentialSource?.mcpServers;
  if (encrypted === undefined || Object.keys(encrypted).length === 0) return undefined;
  const servers = z
    .record(z.string().min(1).max(100), StoredMCPServerConfigSchema)
    .parse(encrypted);
  let materialized: Record<string, CliMcpServer>;
  try {
    materialized = materializeMcpServers(await openMcpServers(servers, keys));
  } catch (error) {
    if (error instanceof McpConfigurationError) {
      throw new McpAttachValidationError(
        mcpValidationMessage(mcpConfigurationFailureReason(error))
      );
    }
    throw error;
  }
  const validated = parseSessionAttachMcpServers(materialized);
  if (!validated.success) throw new McpAttachValidationError(validated.reason);
  return validated.data;
}

function sendSessionPrepare(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  state: AllocationState,
  route: RouteRecord
): void {
  if (snapshotRestorePending(db, state.allocationId)) return;
  if (owners.launch.launching(state.allocationId)) return;
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  // A route without a grant never reaches `preparing` (issuance failure marks
  // it `failed`), so never send a spec that could carry raw issuer material.
  if (route.grant === null) return;
  if (!hasRuntimeCredentialProxy(route.grant)) {
    platform.waitUntil(
      failPrepareAttempt(
        platform,
        storage,
        db,
        owners,
        route.sessionId,
        route.attemptId,
        'credential_upgrade_required',
        'credential_upgrade_required'
      ).catch(() => {
        logger
          .withFields({
            sandboxId: platform.sandboxId,
            sessionId: route.sessionId,
            attemptId: route.attemptId,
          })
          .warn('Could not persist credential upgrade failure');
      })
    );
    return;
  }
  // Minting calls the Session DO and must stay outside this serial queue.
  platform.waitUntil(owners.credentials.sendPrepare(route.sessionId, route.attemptId));
}

/** Whether the bound wrapper advertised that it redacts named secret keys. */
function wrapperRedactsNamedSecrets(owners: RouteOwners, socket: WebSocket): boolean {
  return owners.wrapper.attachment(socket)?.redactsNamedSecrets === true;
}

function wrapperInstallsSkillsSh(owners: RouteOwners, socket: WebSocket): boolean {
  return owners.wrapper.attachment(socket)?.installsSkillsSh === true;
}

function wrapperAcceptsWorkspaceConfiguration(owners: RouteOwners, socket: WebSocket): boolean {
  return owners.wrapper.attachment(socket)?.workspaceConfiguration === true;
}

/**
 * Reads the canonical wakeup identity and lifecycle state from the chat's
 * Session DO for a wrapper that advertised the capability. Missing peers, older
 * Session DOs and failed reads omit the field without failing preparation.
 */
async function canonicalWakeupState(
  owners: RouteOwners,
  route: RouteRecord,
  socket: WebSocket
): Promise<ControlPlaneRouteSpec['cloudWakeupState']> {
  if (owners.wrapper.attachment(socket)?.cloudWakeupState !== true) return undefined;
  try {
    const ownerId = await owners.sessions.owner();
    if (ownerId === null) return undefined;
    const peer = owners.sessions.peer(ownerId, route.sessionId);
    if (!peer?.getWakeup) return undefined;
    const wakeup = await withTimeout(
      peer.getWakeup(),
      owners.credentials.issueTimeoutMs(),
      'Canonical wakeup read timed out'
    );
    return wakeup === null ? null : { id: wakeup.id, state: wakeup.state };
  } catch {
    return undefined;
  }
}

/**
 * A failure throws rather than sending a frame the wrapper would drop while the
 * route waits out its preparation deadline.
 */
async function materializePrepareFrame(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  route: RouteRecord,
  socket: WebSocket,
  keys: EnvelopeKeys
): Promise<MaterializedPrepareFrame> {
  if (
    route.spec.runtimeSkills?.some(skill => 'source' in skill) &&
    !wrapperInstallsSkillsSh(owners, socket)
  ) {
    throw new PrepareFrameMaterializationError('wrapper_skills_sh_unsupported');
  }
  const attachment = owners.wrapper.attachment(socket);
  const freshOnly = readWorkspaceSpec(db)?.spec.repositoryPolicy === 'isolated-read-only';
  if (freshOnly && attachment?.freshAllocation !== true)
    throw new PrepareFrameMaterializationError('wrapper_fresh_allocation_unsupported');
  const snapshotFrame = freshOnly ? {} : workspaceSnapshotFrame(db, route, attachment);
  const wireSpec: ControlPlaneRouteSpec = {
    ...runtimeSpecForContract(
      route.spec,
      readRuntimeContract(storage.kv, attachment?.allocationId ?? null)
    ),
    ...snapshotFrame,
  };
  if (freshOnly) {
    wireSpec.freshAllocation = true;
    wireSpec.webSearchDisabled = true;
    delete wireSpec.workspaceSnapshot;
    delete wireSpec.worktreeRecovery;
    delete wireSpec.capture;
    delete wireSpec.webSearchProvider;
  }
  const wakeup = freshOnly ? undefined : owners.wakeup.eligibility(route, socket);
  if (wakeup) {
    wireSpec.cloudWakeup = wakeup;
    const wakeupState = await canonicalWakeupState(owners, route, socket);
    if (wakeupState === undefined) delete wireSpec.cloudWakeupState;
    else wireSpec.cloudWakeupState = wakeupState;
  } else {
    delete wireSpec.cloudWakeup;
    delete wireSpec.cloudWakeupState;
    wireSpec.permission = { ...wireSpec.permission, ...NATIVE_WAKEUP_DENIALS };
  }
  // Pre-deploy wrappers reject unknown fields in both prepare and attach frames.
  if (attachment?.runtimeInstructions !== true) delete wireSpec.runtimeInstructions;
  if (attachment?.runtimeWebSearch !== true) {
    if (wireSpec.webSearchDisabled && attachment?.runtimeHarness === 'kilo2') {
      wireSpec.permission = { ...wireSpec.permission, websearch: 'deny' };
    }
    delete wireSpec.webSearchDisabled;
    delete wireSpec.webSearchProvider;
  }
  // The stored route keeps the trusted target; only a wrapper that advertised
  // support receives it. The same boundary covers session.prepare, session.attach
  // and every repreparation after reconnect or credential renewal.
  if (attachment?.reviewPublication !== true) delete wireSpec.reviewPublicationTarget;
  if (attachment?.reviewExpectedHead !== true) delete wireSpec.expectedHeadSha;
  if (attachment?.reviewBaseBranch !== true) delete wireSpec.reviewBaseBranch;
  // Automatic-git fields are new in strict prepare/attach frames. Without the
  // capability, keep the wrapper's `working` mode (it predates the feature)
  // and drop the default/observed modes plus the admission branch used only by
  // the auto-commit guard. A root keeps its `branch`: every legacy prepare and
  // attach frame requires one, so dropping it would reject the whole frame.
  if (attachment?.autoGit !== true) {
    switch (wireSpec.branchMode) {
      case 'observed':
        delete wireSpec.branch;
        delete wireSpec.branchMode;
        break;
      case 'default':
        delete wireSpec.branchMode;
        break;
      case 'working':
      case undefined:
        break;
      default: {
        const _exhaustive: never = wireSpec.branchMode;
        void _exhaustive;
        break;
      }
    }
    delete wireSpec.requestedBranch;
    if (wireSpec.roots !== undefined) {
      wireSpec.roots = wireSpec.roots.map(root => {
        const { branchMode, requestedBranch: _requestedBranch, ...rest } = root;
        switch (branchMode) {
          case 'working':
            return { ...rest, branchMode };
          case 'default':
          case 'observed':
          case undefined:
            // A legacy root requires a `branch`. A default-mode root without one
            // has no legacy representation, so fail fast instead of sending a
            // frame the wrapper rejects while the route waits for its deadline.
            if (rest.branch === undefined)
              throw new PrepareFrameMaterializationError('wrapper_auto_git_unsupported');
            return rest;
          default: {
            const _exhaustive: never = branchMode;
            void _exhaustive;
            if (rest.branch === undefined)
              throw new PrepareFrameMaterializationError('wrapper_auto_git_unsupported');
            return rest;
          }
        }
      });
    }
  }
  // A restored workspace tail runs no commands, so the frame carries none. A
  // non-tail start sends the environment build boundary and start list.
  if (snapshotFrame.workspaceSnapshot !== undefined) {
    delete wireSpec.setupCommands;
    delete wireSpec.startCommands;
    delete wireSpec.environmentSetupCommandCount;
  }
  const encryptedSecrets = route.credentialSource?.encryptedSecrets;
  try {
    const frameEnv = await buildFrameEnv({
      specEnv: route.spec.env,
      encryptedSecrets,
      keys,
    });
    // Fail closed only when a secret value would actually reach the frame and
    // the wrapper cannot redact it by name; a snapshot whose keys are all
    // restored or dropped sends nothing and needs no redaction.
    if (frameEnv.secretEnvKeys.length > 0 && !wrapperRedactsNamedSecrets(owners, socket)) {
      throw new PrepareFrameMaterializationError('wrapper_redaction_unsupported');
    }
    if (frameEnv.secretEnvKeys.length > 0) {
      logger
        .withFields({
          sandboxId: platform.sandboxId,
          sessionId: route.sessionId,
          secretCount: frameEnv.secretEnvKeys.length,
        })
        .info('Materialized session.prepare secrets');
    }
    const frameSpec = controlPlaneRouteSpecSchema.parse({
      ...wireSpec,
      createdOnPlatform: route.credentialSource?.createdOnPlatform,
      ...(frameEnv.env === undefined ? {} : { env: frameEnv.env }),
      ...(frameEnv.secretEnvKeys.length === 0 ? {} : { secretEnvKeys: frameEnv.secretEnvKeys }),
    });
    if (!wrapperAcceptsWorkspaceConfiguration(owners, socket)) {
      const mcp = await materializeRouteMcp(route, keys);
      return {
        type: 'session.prepare',
        spec: controlPlaneRouteSpecSchema.parse({
          ...frameSpec,
          ...(mcp === undefined ? {} : { mcp }),
        }),
      };
    }

    return {
      type: 'session.attach',
      spec: attachmentSpecFromRouteSpec(frameSpec),
      workspace: workspaceConfigFromSpec(frameSpec, await materializeRouteMcp(route, keys)),
    };
  } catch (error) {
    if (error instanceof PrepareFrameMaterializationError) throw error;
    if (error instanceof GcpKmsTransientError) {
      throw new PrepareFrameMaterializationError(
        'secret_decryption_unavailable',
        errorClassName(error)
      );
    }
    // Preserve the sanitized, bounded MCP reason for diagnosis.
    if (error instanceof McpAttachValidationError) {
      logger
        .withFields({
          sandboxId: platform.sandboxId,
          sessionId: route.sessionId,
          reason: error.reason,
        })
        .warn('MCP materialization failed before session.prepare');
    }
    throw new PrepareFrameMaterializationError(
      'frame_materialization_failed',
      errorClassName(error)
    );
  }
}

/**
 * Makes a restarted attempt current in its Session DO. It never throws: an attempt that was not
 * announced admits no handle there, so its prepare fails and the route recovers.
 */
async function announceRestartedAttempt(
  platform: Platform,
  storage: DurableObjectStorage,
  owners: RouteOwners,
  route: RouteRecord,
  lostAttemptId: string,
  state: AllocationState,
  stopEpoch: Promise<number>
): Promise<void> {
  try {
    const ownerId = await owners.sessions.owner();
    const peer = ownerId === null ? null : owners.sessions.peer(ownerId, route.sessionId);
    if (peer === null) return;
    await withTimeout(
      peer.onRestartedAttempt({
        lostAttemptId,
        stopEpoch: await stopEpoch,
        view: await withContainer(
          platform,
          storage,
          owners,
          routeView(route, true, sandboxPreparationProgress(state)),
          state
        ),
      }),
      owners.credentials.issueTimeoutMs(),
      'Restarted attempt announcement timed out'
    );
  } catch {
    // Fail closed: see above.
  }
}

/** Fail one preparation attempt, fenced by attempt id (late mint failure). */
async function failPrepareAttempt(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  sessionId: string,
  attemptId: string,
  stage = 'prepare_dispatch_failed',
  reason: ControlPlaneFailureReason = 'workspace_setup_failed'
): Promise<void> {
  await platform.enqueue(async () => {
    const state = await owners.allocation.read();
    await failCurrentAttempt(
      routeContext(platform, storage, db, owners, state),
      sessionId,
      attemptId,
      reason,
      stage
    );
  });
}

/**
 * The Kilo runtime that runs this allocation. The connected wrapper reports the
 * runtime it runs. Before it connects, the sandbox's stored harness attributes the
 * run, so a startup failure is not `unknown`. That fallback is exact in production,
 * where preinstalled images carry only v1. The local v2 image overrides it, so a
 * local v2 run is attributed correctly only after its wrapper connects.
 */
async function allocationRuntimeHarness(
  owners: RouteOwners,
  state: AllocationState
): Promise<RuntimeHarness | undefined> {
  const socket = owners.wrapper.bound(state);
  const reported = socket === null ? undefined : owners.wrapper.attachment(socket)?.runtimeHarness;
  return reported ?? (await owners.provider.harness());
}

async function failCreationRoutes(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  allocationId: string,
  retryable: boolean,
  reason: ControlPlaneFailureReason,
  subtype?: ControlPlaneWorkspaceFailureSubtype,
  billingFailure?: CustomerBillingFailure
): Promise<void> {
  await platform.enqueue(() =>
    failCreationRoutesNow(
      platform,
      storage,
      db,
      owners,
      allocationId,
      retryable,
      reason,
      subtype,
      billingFailure
    )
  );
}

async function failCreationRoutesNow(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  allocationId: string,
  retryable: boolean,
  reason: ControlPlaneFailureReason,
  subtype?: ControlPlaneWorkspaceFailureSubtype,
  billingFailure?: CustomerBillingFailure
): Promise<void> {
  const state = await owners.allocation.read();
  if (state.kind !== 'creating' || state.allocationId !== allocationId) return;
  if (!retryable) {
    if (reason === 'container_limit_reached' && requiresSandboxV1(db)) {
      markWorkspacePrepareFailed(db, { error: 'quota_exceeded' });
    }
    await clearNativeBillingAdmissionDeadline(storage);
    const pin = owners.provider.pin();
    const customerFailure: CustomerBillingFailure | undefined =
      billingFailure ??
      (reason === 'billing_unavailable' &&
      pin !== null &&
      providerSupports(pin.provider, 'meteredBilling') &&
      pin.billing
        ? billingFailureFromAdmission(pin.billing.subject, { code: 'meter_unavailable' })
        : undefined);
    for (const route of await listRoutes(db)) {
      if (route.state === 'preparing') {
        await failCurrentAttempt(
          routeContext(platform, storage, db, owners, state),
          route.sessionId,
          route.attemptId,
          reason,
          'create_failed',
          subtype,
          customerFailure
        );
      }
    }
    if (state.providerRef !== null) {
      await platform.dispatch({ type: 'stop-requested', at: Date.now(), reason });
      return;
    }
  }
  await platform.dispatch({
    type: 'create-failed',
    at: Date.now(),
    allocationId,
    nextAllocationId: crypto.randomUUID(),
    retryAllowed:
      retryable &&
      (await routeRetryAllowed(
        routeContext(platform, storage, db, owners, await owners.allocation.read())
      )),
  });
}

/**
 * Retires one session's route inside the serial queue: its grant rows, the
 * alias policy it owned, its notification state and its wrapper path go, the
 * wrapper receives `session.release`, and the alarm is re-armed. `release` and
 * a proven organization revocation both run this.
 */
export async function retireRoute(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: RouteOwners,
  sessionId: string
): Promise<boolean> {
  owners.sessions.retire(sessionId);
  owners.snapshots.fence('release', sessionId);
  const released = await readRoute(db, sessionId);
  if (released === null) {
    // The session holds no route here (never registered, or already
    // released), so it owns no alias and no wrapper path on this sandbox.
    await platform.reschedule();
    return false;
  }
  rememberInteractiveOrigin([released], () => owners.teardown.markInteractive());
  await deleteRoute(db, storage.kv, sessionId);
  if (released.state === 'preparing') {
    await notifyWorkspacePreparationSettled(
      routeContext(platform, storage, db, owners, await owners.allocation.read())
    );
  }
  const state = await owners.allocation.read();
  await platform.reschedule(state);
  const socket = owners.wrapper.bound(state);
  if (socket !== null) {
    owners.wrapper.send(socket, { type: 'session.release', sessionId });
  }
  return true;
}
