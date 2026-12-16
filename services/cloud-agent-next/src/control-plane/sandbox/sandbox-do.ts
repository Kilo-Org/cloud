import type { AwsEgressProof } from '../../egress/aws-egress-identity.js';
import {
  awsStackProxyGitSignUrl,
  awsStackProxySupportsGitSigning,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type {
  AwsNetworkSecretDecision,
  AwsNetworkSecretRequest,
} from '../../egress/aws-network-secret-admission.js';

import type { AwsScmAdmission } from '../../egress/aws-scm-admission.js';
import { createAwsSandboxEgress } from '../../egress/aws-sandbox-context.js';

import {
  runtimeProxyOriginAdmitted,
  runtimeProxyOriginStatus,
} from './runtime-proxy-origin-gate.js';
import { admitGitSigningAttempt } from './git-sign-quota.js';

import { DurableObject } from 'cloudflare:workers';
import { markRetryable } from '../../utils/retryable-registry.js';
import { admitVercelScmForward } from '../../scm-broker/vercel-admission.js';
import type {
  SandboxEgressAdmission,
  SandboxEgressAdmissionResult,
} from '../../egress/egress-admission.js';
import {
  admitVercelEgressForward,
  createEgressIdentityCache,
} from '../../egress/vercel-egress-admission.js';
import { admitScmRequest } from '../../scm-broker/admission.js';
import { verifiedVercelSandboxIdentityContract } from '../../scm-broker/vercel-identity.js';
import type {
  ControlPlaneScmForwardAdmission,
  ControlPlaneScmForwardAdmissionResult,
} from '../../shared/control-plane-protocol.js';
import { z } from 'zod';
import {
  readWorkspaceSnapshot,
  readWorkspaceSnapshotAllocation,
  readWorkspaceSnapshotRaw,
  sameWorkspaceSnapshotIdentity,
  workspaceSnapshotIdentity,
  type WorkspaceSnapshotIdentity,
  createWorkspaceSnapshotState,
  workspaceSnapshotRouteEligible,
  WORKSPACE_SNAPSHOT_IDLE_MS,
  writeWorkspaceSnapshotAllocation,
  deleteWorkspaceSnapshot,
  discardedWorkspaceDisk,
} from './workspace-snapshot.js';

import {
  nativeBillingStopRequestSchema,
  type NativeBillingStopRequest,
} from '../../shared/control-plane-protocol.js';
import { withTimeout } from '@kilocode/worker-utils';
import { logRuntimeProxyReceipt } from '../../runtime-credential-proxy-receipt.js';

import { drizzle } from 'drizzle-orm/durable-sqlite';
import { readCloudAgentNextSecret } from '../../secrets.js';
import { decryptWithPrivateKey } from '@kilocode/encryption';
import { type WorkspaceMcpBinding } from '../../cloud-agent-authority.js';

import { getWorkspaceStub } from '../workspace/workspace-stub.js';

import { type CloudWakeup } from '../../shared/cloud-wakeup.js';
import { createSandboxWakeupPolicy, wakeupEligibility } from './wakeup-policy.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import {
  parseSandboxLaunchBearer,
  verifySandboxLaunchCredential,
} from '../../sandbox-control/credential.js';
import {
  type ProviderAdapter,
  type RetainedWorkspaceTarget,
} from '../../sandbox-control/provider.js';
import {
  type StartupFailureCode,
  type StartupFailureDiagnostic,
} from '../../sandbox-control/startup-failure.js';

import {
  networkSecretAwsParameters,
  readWorkspaceNetworkSecretGrants,
  deleteNetworkSecretSnapshot,
} from './network-secret-snapshot.js';
import type { NetworkSecretGrant } from '../../network-secrets/grants.js';

import { admitNetworkSecretCredential } from '../../network-secrets/admission.js';
import {
  resolvedNetworkSecretSchema,
  type NetworkSecretResolution,
} from '../../network-secrets/contract.js';
import {
  matchNetworkSecret,
  type NetworkSecretAuthority,
} from '../../network-secrets/admission.js';
import { parseControlPlaneCredential } from '../../shared/control-plane-credential.js';
import { CLOUD_AGENT_SESSION_SYNC_ORIGIN } from '@kilocode/worker-utils/cloud-agent-session-sync';
import {
  grantGitSigning,
  hasRuntimeCredentialProxy,
  refreshScmCapability,
  resolveSessionCredential,
  sessionCredentialGrantSchema,
  unanimousWorkspaceGitSigning,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import {
  PROVIDER_DESCRIPTORS,
  providerUsesOutboundCredentialProxy,
} from '../../shared/sandbox-provider.js';
import { classifySandboxId } from '../../sandbox-id.js';
import type { SessionSyncLeaseBindResult } from '../../session-sync-hosted-lease.js';
import { logger, withLogTags } from '../../logger.js';
import type { PreviewTunnelDemandResult } from '../../preview-tunnel/tunnel-demand.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { type CredentialContainmentRequirements } from '../../sandbox-control/credential-containment.js';
import {
  isUtsRuntimeHandle,
  RuntimeHandleVerificationUnavailable,
  sameRuntimeProxyControlBinding,
  runtimeProxyClaimsMatchFence,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleWithSecret,
} from '../../runtime-credential-proxy.js';
import {
  acceptedHandleIssuerLocator,
  listAcceptedHandleStringsByScopeId,
  lookupAcceptedHandle,
  type ScopeBackingAnswer,
  type ScopeHandleResolution,
} from './accepted-handles.js';

import type { RuntimeTokenDestination } from '@kilocode/worker-utils/runtime-authorization-contract';

import {
  decideRenewedScopeCandidate,
  expectedScopeForCandidate,
  scopeBackingMatchesGrant,
  selectScopeHandleCandidates,
} from './scope-handle-resolution.js';
import { buildScopeGrantView } from './scope-view.js';

import { readScopeGrantView } from './scope-view-store.js';

import type { ListPreviewServicesOutput } from '../../shared/preview-services.js';
import {
  CONTROL_PLANE_REQUEST_TIMEOUT_MS,
  controlPlaneAnswerPayloadSchema,
  controlPlaneCancelWorkspacePayloadSchema,
  controlPlaneDeliverPayloadSchema,
  controlPlanePrepareInputSchema,
  controlPlaneSessionRefPayloadSchema,
  controlPlaneReleasePayloadSchema,
  type ControlPlaneAnswerPayload,
  type ControlPlaneCancelWorkspacePayload,
  type ControlPlaneCancelWorkspaceResult,
  type ControlPlaneControlResult,
  type ControlPlaneDeliverPayload,
  type ControlPlaneDeliverResult,
  type ControlPlaneDispatchResult,
  type ControlPlaneKiloRequestInput,
  type ControlPlaneRequestError,
  type ControlPlaneRouteSpec,
  type SandboxPrepareCredentials,
  type SandboxPrepareSpec,
  type ControlPlaneRouteView,
  type ControlPlaneSessionRefPayload,
  type ControlPlaneReleasePayload,
  type ControlPlaneStatusResult,
  type ControlPlaneTerminalInput,
  type ControlPlaneWorktreeCaptureInput,
  type ControlPlaneWorkspaceStoppedPayload,
} from '../../shared/control-plane-protocol.js';
import type { ControlPlaneWorktreeGitInput } from '../../shared/worktree-git-operations.js';
import { resolveControlPlaneTimers } from '../../shared/control-plane-timers.js';
import {
  controlPlaneSandboxSelectionSchema,
  type ControlPlanePrepareInputWithSelection,
} from '../session/sandbox-selection.js';
import { type AgentSandboxProvider, type Env } from '../../types.js';
import {
  workerOrganizationMembershipReader,
  type OrganizationMembershipReader,
} from './organization-membership.js';
import { type AllocationState, type AllocationView, type SandboxTimers } from './allocation.js';
import {
  deleteRoute,
  failReadyRoutesForScope,
  listRoutes,
  readRoute,
  rememberInteractiveOrigin,
  routesKeepInteractiveIdle,
  routeView,
  type RouteRecord,
} from './routes.js';
import { type EnsureAllocationInput } from './provider-pin.js';
import { workspaceDirectory } from './workspace-placement.js';

import { WorkspaceProcesses } from './workspace-processes.js';
import type { Platform } from './platform.js';
import {
  createLaunchState,
  ensureCompute,
  reconcileLaunch,
  WorkspaceStartRefusal,
} from './launch.js';
import {
  applyAllocationEvent,
  createAllocation,
  type AllocationEventOwners,
} from './allocation-events.js';
import { createWorkspaceLeaseState, workspaceComputeAdmission } from './workspace-lease.js';
import { createWorkspaceStopState, stopWorkspace } from './workspace-stop.js';
import { createProviderRuntime } from './provider-runtime.js';

import { listScopeGrants, readScopeGrant, scopeGrantId, writeScopeGrant } from './scope-grants.js';

import { failPendingWorkspaceRestore } from './snapshot-start.js';
import { environmentReferenceSchema } from '../../environment-build/reference.js';
import {
  worktreeDeletionStarted,
  type ControlPlaneWorktreeDeletionInput,
} from './worktree-deletion.js';
import {
  createSessionPeers,
  resolveSessionPeer,
  type CloudAgentMcpGrant,
  type ControlPlaneSessionPeer,
  type ControlRuntimeCredentialProxyFence,
  type ControlRuntimeCredentialProxyFenceScope,
} from './session-peers.js';
import { createStatusSockets, openStatusSocket, readStatusSnapshot } from './status-sockets.js';
import {
  acceptWrapperSocket,
  createWrapperLink,
  validateAllocationCredential,
} from './wrapper-link.js';
import {
  finishWrapperHello,
  handleSandboxDataFrame,
  handleWrapperFrame,
  type FrameOwners,
} from './wrapper-frames.js';
import {
  armSandboxAlarm,
  armSandboxAlarmBy,
  runSandboxAlarm,
  type SandboxAlarmBackoff,
} from './sandbox-alarm.js';
import { initializeStorage, type StorageInitOwners } from './storage-init.js';
import {
  hasPreviewWorkspaceBinding,
  resolvePreviewTarget,
  type PreviewSandboxScope,
  type PreviewTargetResult,
} from './preview-target.js';
import { type SandboxStatusSnapshot } from '../../shared/sandbox-status.js';
import {
  clearWorkspaceArtifactsForDeletion,
  commitArtifact,
  createWorkspaceArtifactIndex,
  deleteArtifact,
  deleteArtifactForUser,
  queueReplayArtifactExpiry,
  releaseArtifactReservation,
  reserveArtifactUpload,
} from './workspace-artifacts.js';
import {
  type CommitWorkspaceArtifactResult,
  type DeleteWorkspaceArtifactForUserResult,
  type DeleteWorkspaceArtifactResult,
  type ReserveWorkspaceArtifactUploadResult,
  type WorkspaceArtifactCommitInput,
  type WorkspaceArtifactDeleteInput,
  type WorkspaceArtifactEntryLookup,
  type WorkspaceArtifactList,
  type WorkspaceArtifactReserveInput,
} from '../../shared/workspace-artifacts.js';
import type {
  WorkspaceBillingProjection,
  WorkspaceRuntimeStatus,
} from '../../shared/workspace-runtime-status.js';
import {
  WorkspaceSpecConflictError,
  adoptWorkspaceSpec,
  isSandboxV1Workspace,
  readWorkspaceSpec,
  workspaceIdleTimeoutMs,
  requiresSandboxV1,
  workspaceMutable,
  workspaceSpecPayloadSchema,
  patchWorkspaceLabel,
  type WorkspaceSpecPayload,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import { listSandboxProcesses, type SandboxProcessRecord } from './sandbox-processes.js';
import { WorkspaceIo } from './workspace-io.js';
import {
  createWorkspacePrepareState,
  startWorkspacePrepare,
  wakeWorkspace,
} from './workspace-prepare.js';
import { readWorkspacePrepareGrant } from './workspace-grant.js';
import {
  createWorkspaceTeardownState,
  deleteWorkspace,
  deleteWorktree,
  finishRetainedWorkspaceRelease,
  RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS,
  retainedWorkspaceReleaseBlockerFor,
  scheduleRetainedWorkspaceDeletion,
  scheduleRetainedWorkspaceRelease,
  type RetainedWorkspaceRelease,
} from './workspace-teardown.js';
import {
  privacySafeErrorFields,
  readRetainedDiskBackfillEvidence,
  readRetainedWorkspaceTarget,
  retainedDiskBackfillInputSchema,
  retainedDiskBackfillPolicy,
  retainedDiskBackfillPreProviderBlocker,
  sessionMatchesSandbox,
  type RetainedDiskBackfillCandidate,
  type RetainedDiskBackfillEvidence,
  type RetainedDiskBackfillInput,
  type RetainedDiskBackfillResult,
} from './retained-disk-backfill.js';
import { getPgDb } from '../../db/pg.js';
import {
  createSharedWorktreeChanges,
  worktreeSubscriberKey,
  type SharedWorktreeChangesInput,
} from './worktree-changes.js';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
  RefreshWorktreeChangesOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeRecovery } from '../../shared/worktree-changes-wire.js';
import type { WorktreeChangeStates } from '../session/worktree-changes.js';
import type { WorktreeChangesContext } from '../../sandbox-session/worktree-changes.js';

import { createProviderAdapter, type StoredProviderPin } from './provider-adapters.js';
import type { admitWorkspaceCompute } from '../../v1/admission.js';
import { validateProviderHello } from './provider-lifecycle.js';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  createPendingRequests,
  requestKilo,
  requestTerminal,
  requestWorktreeCapture,
  requestWorktreeGit,
  resolveControlReply,
  scanPreviewServices,
} from './control-requests.js';
import {
  confirmValidatorStopped,
  initializeValidator,
  validatorStatus,
  type SnapshotValidatorInput,
} from './snapshot-validator.js';

import { readSentryIdentity, sentryIdentityFromBilling } from '../../sentry-identity.js';
import {
  createAttemptAnnouncements,
  createRoutes,
  dispatchToWrapper,
  retireRoute,
  type RouteOwners,
  runDeliver,
  runPrepare,
  sandboxPreparationProgress,
  withContainer,
} from './route-prepare.js';

/** Why `/api/git-sign` refused to authorize one attempt. Never contains payload data. */
export type GitCommitSigningDenialReason =
  | 'provider_unsupported'
  | 'runtime_binding_changed'
  | 'origin_unverified'
  | 'wrapper_unsupported'
  | 'session_not_live'
  | 'workspace_mixed'
  | 'signing_grant_unavailable'
  | 'quota_exceeded';

/** The capability one admitted signing attempt uses, plus its logging context. */
export type GitCommitSigningAuthorization =
  | {
      type: 'authorized';
      capability: string;
      outboundContainerId: string;
      sandboxId: string;
      provider: AgentSandboxProvider;
    }
  | {
      type: 'denied';
      reason: GitCommitSigningDenialReason;
      sandboxId: string;
      provider: AgentSandboxProvider;
    };
import {
  createCredentials,
  type CredentialOwners,
  type RuntimeProxyHandleBinding,
} from './route-credentials.js';

export class SandboxControlV2 extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    markRetryable(
      this.prototype.getSnapshotValidatorStatus,
      this.prototype.getAllocationState,
      this.prototype.getWorkspaceSnapshotRecovery,
      this.prototype.getWrapperId,
      this.prototype.listWorkspaceArtifacts,
      this.prototype.getWorkspaceArtifact,
      this.prototype.previewTarget,
      this.prototype.getAcceptedHandleIssuerLocator,
      this.prototype.workspaceNetworkSecretPins
    );
    /* oxlint-enable typescript/unbound-method */
  }

  readonly sandboxId = this.ctx.id.name ?? this.ctx.id.toString();
  private readonly db = drizzle(this.ctx.storage, { logger: false });
  private readonly platform: Platform;
  private readonly alarmBackoff: SandboxAlarmBackoff = new Map();
  private readonly io: WorkspaceIo;
  private readonly processes: WorkspaceProcesses;
  /** The owners plus the process and file APIs, which are built from the owners. */
  private readonly allOwners: FrameOwners & StorageInitOwners & AllocationEventOwners;
  private readonly initialized: Promise<void>;
  private readonly operations: { tail: Promise<unknown> } = { tail: Promise.resolve() };
  /**
   * One queue for the AWS EC2 workspace storage this object owns. The provider
   * adapters are created per allocation and their own locks are not shared, so
   * a reserve and a teardown would otherwise interleave on the same record.
   */
  private providerStorageQueue: Promise<unknown> = Promise.resolve();
  private readonly egressIdentities = createEgressIdentityCache();
  private readonly worktreeChanges = createSharedWorktreeChanges({
    storage: this.ctx.storage,
    capture: input => this.worktreeCapture(input),
    onSnapshot: (context, revision) =>
      this.ctx.waitUntil(this.notifyWorktreeChangesReady(context, revision)),
  });

  /**
   * Shorter timers for tests, merged over the ones the env resolves. Unset in production, where
   * every timer is the resolved one.
   */
  timerOverrides:
    | (Partial<SandboxTimers> & {
        controlRequestMs?: number;
        workspaceSnapshotIdleMs?: number;
        grantIssueMs?: number;
      })
    | undefined;
  /** Whether the v1 workspace's owner may run compute now. Tests install a fake. */
  computeAdmissionFor: (
    input: Parameters<typeof admitWorkspaceCompute>[0]
  ) => ReturnType<typeof admitWorkspaceCompute> = async input =>
    (await import('../../v1/admission.js')).admitWorkspaceCompute(input);

  /**
   * Notification factory for the V2 Session DO. The default resolves the
   * `ownerId:sessionId` name through the shared binding accessor; tests inject a
   * fake.
   */
  sessionPeerFor: (
    ownerId: string,
    sessionId: string,
    options?: DurableObjectNamespaceGetDurableObjectOptions
  ) => ControlPlaneSessionPeer | null = (ownerId, sessionId, options) =>
    resolveSessionPeer(this.env, ownerId, sessionId, options);
  /**
   * Issues the workspace MCP credential through the workspace authority. The
   * default resolves the workspace Durable Object; tests inject a fake.
   */
  cloudAgentMcpGrantFor: (
    ownerId: string,
    binding: WorkspaceMcpBinding
  ) => Promise<CloudAgentMcpGrant | undefined> = (ownerId, binding) =>
    getWorkspaceStub(this.env, ownerId, binding.workspaceSessionId).issueMcpGrant(binding);
  /**
   * Current organization membership for an organization-attributed grant. The
   * default reads the Worker's database through Hyperdrive; tests inject a fake
   * because the fake-provider suite has no Postgres binding.
   */
  organizationMembershipFor: OrganizationMembershipReader = workerOrganizationMembershipReader(
    this.env
  );

  /**
   * The code-review ownership evidence reader for the operator retained-disk
   * backfill. Tests inject a synthetic reader; the default reads the Worker's
   * Postgres database, inside the same serial queue as the DO state reads.
   */
  retainedDiskBackfillEvidence: (input: {
    candidate: RetainedDiskBackfillCandidate;
  }) => Promise<RetainedDiskBackfillEvidence> = input =>
    readRetainedDiskBackfillEvidence(getPgDb(this.env), input.candidate);

  /**
   * Builds the adapter for a provider pin. Tests install a fake through `installFakeProvider`,
   * which also replaces the adapter the sandbox already serves.
   */
  providerFor: (pin: StoredProviderPin) => ProviderAdapter = pin =>
    createProviderAdapter(pin, {
      env: this.env,
      ctx: this.ctx,
      sandboxId: this.sandboxId,
      operationStorage: this.ctx.storage,
      persistRuntimeLocator: (allocationName, locator) =>
        this.enqueue(() => this.owners.provider.storeLocator(allocationName, pin.byoc, locator)),
      // Authoritative live grants: read at create and on every credential
      // refresh, never frozen into the adapter at construction.
      readContainedGrants: () => this.owners.credentials.activeGrants(Date.now()),
      readAcceptedRuntimeProxyHandles: () =>
        listAcceptedHandleStringsByScopeId(this.ctx.storage, Date.now()),
      getSandboxContainer: id => this.env.SANDBOX_CONTAINERS.getByName(id),
      serializeWorkspaceStorage: run => this.serializeProviderStorage(run),
    });

  /**
   * Serialize every AWS EC2 workspace storage operation for this sandbox, so a
   * teardown cannot interleave with a reserve from another adapter instance.
   */
  private serializeProviderStorage<T>(run: () => Promise<T>): Promise<T> {
    const result = this.providerStorageQueue.then(run);
    this.providerStorageQueue = result.then(
      () => {},
      () => {}
    );
    return result;
  }

  /**
   * The owners, by name. A member built by a `create…` call is that owner's own state, from its
   * module. An object literal answers, through this class's private methods, the questions the
   * other owners ask of logic that still lives here. Every callback reads the class's fields when
   * it is called, since tests replace them (`providerFor`, `sessionPeerFor`, the timers) after
   * construction. A callback that asks another owner names its return type, since this record's
   * type is inferred from its own initializer.
   */
  private readonly owners = {
    allocation: createAllocation(this.db, this.ctx.storage.kv, (state): void =>
      this.owners.status.broadcast(state)
    ),
    wrapper: createWrapperLink(this.ctx),
    routes: createRoutes(this.ctx.storage, this.db, {
      platform: () => this.platform,
      owners: (): RouteOwners => this.owners,
    }),
    attempts: createAttemptAnnouncements(),
    credentials: createCredentials(this.ctx.storage, this.db, {
      platform: () => this.platform,
      owners: (): CredentialOwners => this.owners,
      seams: {
        grantIssueMs: () => this.timerOverrides?.grantIssueMs,
        membership: (userId, organizationId) =>
          this.organizationMembershipFor(userId, organizationId),
        mcpGrant: (ownerId, binding) => this.cloudAgentMcpGrantFor(ownerId, binding),
        bind: input => this.bindRuntimeCredentialProxyHandle(input),
      },
    }),
    pending: createPendingRequests(
      () => this.timerOverrides?.controlRequestMs ?? CONTROL_PLANE_REQUEST_TIMEOUT_MS
    ),
    provider: createProviderRuntime(this.db, this.ctx.storage, this.sandboxId, {
      build: pin => this.providerFor(pin),
      timers: () => this.sandboxTimers(),
      idleTimeoutMs: () => this.sandboxIdleTimeoutMs(null),
    }),
    snapshots: createWorkspaceSnapshotState(this.db),
    status: createStatusSockets(this.ctx, this.db, {
      env: () => this.env,
      allocation: (): Promise<AllocationState> => this.owners.allocation.read(),
      view: state => this.allocationView(state),
      idleTimeoutMs: state => this.sandboxIdleTimeoutMs(state),
    }),
    artifacts: createWorkspaceArtifactIndex({
      db: this.db,
      storage: this.ctx.storage,
      sandboxId: this.sandboxId,
      onChanged: revision => {
        this.ctx.waitUntil(this.notifyWorkspaceArtifactsChanged(revision));
      },
    }),
    egress: {
      awsGitSignUrl: (): Promise<string | null> => this.awsGitSignUrl(),
    },
    worktreeChanges: {
      purge: (worktreeId: string) => this.worktreeChanges.purge(worktreeId),
    },
    sessions: createSessionPeers(this.ctx, this.db, this.sandboxId, {
      timers: () => this.sandboxTimers(),
      allocation: (): Promise<AllocationState> => this.owners.allocation.read(),
      peerFor: (ownerId, sessionId, options) => this.sessionPeerFor(ownerId, sessionId, options),
    }),
    launch: createLaunchState(),
    stop: createWorkspaceStopState(this.ctx.storage),
    prepare: createWorkspacePrepareState(this.db),
    lease: createWorkspaceLeaseState(this.ctx.storage.kv, input => this.computeAdmissionFor(input)),
    teardown: createWorkspaceTeardownState(this.ctx.storage.kv),
    workspace: {
      idleTimeoutMs: (state: AllocationState) => this.sandboxIdleTimeoutMs(state),
      networkSecretGrants: () => this.workspaceNetworkSecretAuthority()?.grants,
    },
    wakeup: {
      earlyCapture: () => this.wakeupPolicy().read(Date.now()).earlyCapture,
      snapshotIdleMs: () => this.snapshotIdleForWakeup(),
      eligibility: (route: RouteRecord, socket: WebSocket) => this.wakeupEligibility(route, socket),
      add: (sessionId: string, orgId: string, wakeup: CloudWakeup) =>
        this.wakeupPolicy().add(sessionId, orgId, wakeup),
    },
  };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.platform = {
      sandboxId: this.sandboxId,
      env: () => this.env,
      timers: () => this.sandboxTimers(),
      waitUntil: work => this.ctx.waitUntil(work),
      enqueue: task => this.enqueue(task),
      dispatch: event =>
        applyAllocationEvent(this.platform, this.ctx.storage, this.db, this.allOwners, event),
      reschedule: async state =>
        armSandboxAlarm(
          this.platform,
          this.ctx.storage,
          this.db,
          this.allOwners,
          this.alarmBackoff,
          state ?? (await this.owners.allocation.read())
        ),
      armBy: at => armSandboxAlarmBy(this.ctx.storage, at),
    };
    this.io = new WorkspaceIo(this.platform, this.db, this.owners);
    this.processes = new WorkspaceProcesses(this.platform, this.db, {
      ...this.owners,
      io: this.io,
    });
    this.allOwners = { ...this.owners, io: this.io, processes: this.processes };
    this.initialized = ctx.blockConcurrencyWhile(() =>
      this.inLogContext(() =>
        initializeStorage(this.platform, this.ctx.storage, this.db, this.allOwners)
      )
    );
    ctx.waitUntil(
      this.initialized.then(() =>
        this.inLogContext(() =>
          reconcileLaunch(this.platform, this.ctx.storage, this.db, this.owners)
        )
      )
    );
  }

  async [readSentryIdentity]() {
    const pin = this.owners.provider.pin();
    const billing = pin?.billing ? sentryIdentityFromBilling(pin.billing) : undefined;
    return {
      userId:
        (await this.owners.sessions.owner().catch(() => null)) ??
        billing?.userId ??
        pin?.byoc?.userId,
      orgId:
        billing?.orgId ??
        pin?.byoc?.organizationId ??
        (pin?.byoc?.userId ? '(personal)' : undefined),
      sessionId: billing?.sessionId,
      sandboxId: this.sandboxId,
    };
  }

  async requestBillingStop(input: NativeBillingStopRequest): Promise<boolean> {
    await this.initialized;
    const request = nativeBillingStopRequestSchema.parse(input);
    return this.enqueue(async () => {
      const state = await this.owners.allocation.read();
      if (
        !providerSupports(this.owners.provider.kind(), 'meteredBilling') ||
        state.providerRef !== request.allocationRef
      ) {
        logger
          .withFields({
            provider: this.owners.provider.kind(),
            allocationRef: request.allocationRef,
            expectedAllocationRef: state.providerRef,
            state: state.kind,
          })
          .debug('Native billing stop request does not match an active allocation');
        return false;
      }
      if (state.kind === 'stopping' || state.kind === 'stopped') return true;
      await this.platform.dispatch({
        type: 'stop-requested',
        at: Date.now(),
        reason:
          request.billingFailure.code === 'BILLING_UNAVAILABLE'
            ? 'billing_unavailable'
            : 'billing_blocked',
        billingFailure: request.billingFailure,
      });
      return true;
    });
  }

  /**
   * Establishes the provider pin and starts the allocation. `prepare` starts an
   * allocation from the stored pin without going through here, so callers that
   * need a non-default provider must call this while stopped.
   */
  async ensureAllocation(input: EnsureAllocationInput = {}): Promise<void> {
    await this.initialized;
    await ensureCompute(this.platform, this.db, this.owners, input);
  }

  async initializeSnapshotValidator(input: SnapshotValidatorInput): Promise<void> {
    await this.initialized;
    await initializeValidator(this.platform, this.ctx.storage, this.owners, input);
  }

  async getSnapshotValidatorStatus(): Promise<{ physical: string; connection: string }> {
    await this.initialized;
    return validatorStatus(this.ctx.storage, this.owners);
  }

  async confirmSnapshotValidatorStopped(providerRef: string): Promise<void> {
    await this.initialized;
    await confirmValidatorStopped(this.platform, this.ctx.storage, this.owners, providerRef);
  }

  /** Passive read of the allocation: it never probes the provider or the wrapper. */
  async getAllocationState(): Promise<AllocationView> {
    await this.initialized;
    return this.allocationView(await this.owners.allocation.read());
  }

  /**
   * Worker-facing status RPC (spec §10, the sandbox status badge). Projects the V2 allocation
   * state into the public snapshot; it never probes the provider or the wrapper.
   * No owner means no evidence, so the snapshot is `unknown`.
   */
  async getStatusSnapshot(
    identity: WorkspaceSnapshotIdentity | null = null
  ): Promise<SandboxStatusSnapshot> {
    await this.initialized;
    return readStatusSnapshot(this.platform, this.owners, identity);
  }

  /**
   * Passive workspace billing projection (workspace status). Reads the stored
   * provider pin and the provider's read-only billing runtime status. It never
   * admits work, starts the container or opens a metered interval.
   */
  async getWorkspaceBillingProjection(): Promise<WorkspaceBillingProjection | null> {
    await this.initialized;
    return this.enqueue(() => this.owners.provider.billingProjection());
  }

  /**
   * Session DO -> Sandbox DO (spec §10). Returns the route view at once and
   * never waits for a provider call. An absent or `failed` route starts a new
   * preparation attempt; any other repeated call keeps its attempt deadline.
   * The DO-only `credentials` snapshot mints the route grant; it never reaches
   * the wrapper.
   */
  async prepare(input: ControlPlanePrepareInputWithSelection): Promise<ControlPlaneRouteView> {
    await this.initialized;
    // The shared prepare schema stays authoritative: it carries the superRefine
    // that rejects `spec.git.token`/`spec.kilo`, since tokens come only from the
    // issued grant. The DO-only selection is split off and validated separately
    // first, because the shared schema is strict and must not learn about the
    // extra field.
    const sandboxSelection =
      input.sandboxSelection === undefined
        ? undefined
        : controlPlaneSandboxSelectionSchema.parse(input.sandboxSelection);
    const parsed = controlPlanePrepareInputSchema.parse({
      spec: input.spec,
      credentials: input.credentials,
    });
    const environment =
      input.environment === undefined
        ? undefined
        : environmentReferenceSchema.parse(input.environment);
    const stopEpoch =
      input.stopEpoch === undefined
        ? undefined
        : z.number().int().nonnegative().parse(input.stopEpoch);
    const intentAt =
      input.intentAt === undefined
        ? undefined
        : z.number().int().nonnegative().parse(input.intentAt);
    return this.enqueue(() =>
      runPrepare(
        this.platform,
        this.ctx.storage,
        this.db,
        this.owners,
        parsed.spec,
        parsed.credentials,
        sandboxSelection,
        environment,
        {
          ...(stopEpoch === undefined ? {} : { stopEpoch }),
          ...(intentAt === undefined ? {} : { intentAt }),
        }
      )
    );
  }

  async deliver(payload: ControlPlaneDeliverPayload): Promise<ControlPlaneDeliverResult> {
    await this.initialized;
    const parsed = controlPlaneDeliverPayloadSchema.parse(payload);
    return this.enqueue(() =>
      runDeliver(this.platform, this.ctx.storage, this.db, this.owners, parsed)
    );
  }

  private wakeupEligibility(
    route: RouteRecord,
    socket: WebSocket
  ): ControlPlaneRouteSpec['cloudWakeup'] {
    return wakeupEligibility({
      env: this.env,
      sandboxId: this.sandboxId,
      wrapper: this.owners.wrapper.attachment(socket),
      provider: this.owners.provider.kind(),
      route,
      snapshotEligible: () =>
        workspaceSnapshotRouteEligible(this.platform, this.db, this.owners, route),
    });
  }

  private wakeupPolicy() {
    return createSandboxWakeupPolicy(this.ctx.storage.kv, orgId =>
      isCloudWakeupEnabledForOrg(this.env, orgId)
    );
  }

  async endWakeup(sessionId: string, id: string): Promise<void> {
    await this.initialized;
    await this.enqueue(async () => {
      this.wakeupPolicy().end(sessionId, id);
      const state = await this.owners.allocation.read();
      const socket = this.owners.wrapper.bound(state);
      if (socket && this.owners.wrapper.attachment(socket)?.cloudWakeups)
        this.owners.wrapper.send(socket, { type: 'wakeup.end', sessionId, id });
      await this.platform.reschedule(state);
    });
  }

  private snapshotIdleForWakeup(): number {
    return this.wakeupPolicy().read(Date.now()).earlyCapture
      ? Math.min(this.sandboxTimers().unattendedIdleMs, this.workspaceSnapshotIdleMs())
      : this.workspaceSnapshotIdleMs();
  }

  async abort(payload: ControlPlaneSessionRefPayload): Promise<ControlPlaneDispatchResult> {
    await this.initialized;
    const parsed = controlPlaneSessionRefPayloadSchema.parse(payload);
    return this.enqueue(() => {
      this.owners.snapshots.fence('abort', parsed.sessionId);
      return dispatchToWrapper(this.platform, this.db, this.owners, {
        type: 'session.abort',
        sessionId: parsed.sessionId,
      });
    });
  }

  /** Retire the workspace's routes and stop the physical sandbox. */
  async cancelWorkspace(
    payload: ControlPlaneCancelWorkspacePayload
  ): Promise<ControlPlaneCancelWorkspaceResult> {
    await this.initialized;
    const parsed = controlPlaneCancelWorkspacePayloadSchema.parse(payload);
    if (requiresSandboxV1(this.db)) {
      const stopped = await this.stopWorkspaceSandbox();
      if (!stopped.stopRequested)
        throw new Error(stopped.error?.message ?? 'The workspace could not stop');
      const stop = await this.owners.stop.read();
      return { stopEpoch: stop.epoch, stopAt: stop.at };
    }
    return this.enqueue(async () => {
      const previous = await this.owners.stop.read();
      // A retried Stop reuses its epoch; it must not cancel newer work.
      const alreadyStopped = previous.epoch > 0 && parsed.requestedAt <= previous.at;
      const stop = alreadyStopped
        ? previous
        : await this.owners.stop.bumpEpoch(Math.max(previous.at, parsed.requestedAt, Date.now()));
      const startedBeforeStop = (route: RouteRecord) =>
        route.state === 'failed' ||
        (route.attemptDeadlineAt > 0 &&
          route.attemptDeadlineAt - this.sandboxTimers().routePreparationMs <= stop.at);
      // A fresh Stop retires everything that exists now; a replay keeps newer routes.
      const allRoutes = await listRoutes(this.db);
      // A route attached before this deploy carries no interactive mark. An
      // explicit Stop still sees its origin before the route is retired, so the
      // workspace keeps the longer grace period.
      rememberInteractiveOrigin(allRoutes, () => this.owners.teardown.markInteractive());
      const routes = alreadyStopped ? allRoutes.filter(startedBeforeStop) : allRoutes;
      for (const route of routes) {
        const payload: ControlPlaneWorkspaceStoppedPayload = {
          requestedAt: stop.at,
          stopEpoch: stop.epoch,
          attemptId: route.attemptId,
        };
        // Persist before the route disappears; the alarm replays until the
        // Session DO acknowledges this exact epoch/attempt.
        this.owners.sessions.rememberStop(route.sessionId, payload);
        this.owners.sessions.retire(route.sessionId);
        await deleteRoute(this.db, this.ctx.storage.kv, route.sessionId);
        this.owners.sessions.notify(route.sessionId, {
          kind: 'workspace_stopped',
          payload,
        });
      }
      this.owners.snapshots.fence('abort');
      const remaining = await listRoutes(this.db);
      if (remaining.some(route => route.state === 'preparing' || route.state === 'ready')) {
        // A newer chat already started new work on this sandbox; do not stop it.
        await this.platform.reschedule();
        return { stopEpoch: stop.epoch, stopAt: stop.at };
      }
      if (alreadyStopped && routes.length === 0) return { stopEpoch: stop.epoch, stopAt: stop.at };
      // Rebuild the Vercel policy before entering stopping; refresh is a no-op once stopping.
      const policyApplied = await this.owners.credentials.refreshPolicy();
      await this.platform.dispatch({
        type: 'stop-requested',
        at: Date.now(),
        reason: policyApplied
          ? 'preparation_cancelled'
          : this.owners.credentials.refusedStopReason(),
      });
      return { stopEpoch: stop.epoch, stopAt: stop.at };
    });
  }

  async answer(payload: ControlPlaneAnswerPayload): Promise<ControlPlaneDispatchResult> {
    await this.initialized;
    const parsed = controlPlaneAnswerPayloadSchema.parse(payload);
    return this.enqueue(() =>
      dispatchToWrapper(this.platform, this.db, this.owners, {
        type: 'session.answer',
        sessionId: parsed.sessionId,
        reply: parsed.reply,
      })
    );
  }

  async release(payload: ControlPlaneReleasePayload): Promise<void> {
    await this.initialized;
    const parsed = controlPlaneReleasePayloadSchema.parse(payload);
    await this.enqueue(async () => {
      const retired = await retireRoute(
        this.platform,
        this.ctx.storage,
        this.db,
        this.owners,
        parsed.sessionId
      );
      if (parsed.reason !== 'standalone_session_deleted') {
        // A release that retires no route is not a session detachment: credential
        // recovery and access revocation also call this, and a stopped workspace
        // with no route must not start the cleanup timer.
        if (!retired) return;
        // The deleted session may have been the last interactive route of a
        // workspace whose disk is already retained. Scheduling is cleanup: a
        // read, provider read or rearm failure must not fail a release whose
        // route is gone.
        try {
          // A remaining legacy route still names an interactive session even
          // when no mark was written before this deploy.
          rememberInteractiveOrigin(await listRoutes(this.db), () =>
            this.owners.teardown.markInteractive()
          );
          const state = await this.owners.allocation.read();
          await scheduleRetainedWorkspaceRelease(this.platform, this.db, this.owners, state);
          await this.platform.reschedule(state);
        } catch (error) {
          logControlDiagnostic(
            'retained_workspace_release_schedule_failed',
            {
              sandboxId: this.sandboxId,
              errorName: error instanceof Error ? error.name : 'unknown',
            },
            'warn'
          );
        }
        return;
      }
      deleteNetworkSecretSnapshot(this.db, parsed.sessionId);
      const sandboxClass = classifySandboxId(this.sandboxId);
      if (sandboxClass === 'shared' || sandboxClass === 'legacy-shared') return;
      if ((await listRoutes(this.db)).length !== 0) return;
      await scheduleRetainedWorkspaceDeletion(this.owners, await this.owners.allocation.read());
      await this.platform.dispatch({
        type: 'stop-requested',
        at: Date.now(),
        reason: 'sandbox_stopped',
      });
      await clearWorkspaceArtifactsForDeletion(
        this.platform,
        this.ctx.storage,
        this.db,
        this.owners
      );
    });
  }

  /**
   * The workspace snapshot owner of one route, or null when the route has no
   * registered workspace identity. Every recovery read/write validates through
   * this so a caller cannot address another workspace.
   */
  private routeWorkspaceSnapshotIdentity(route: RouteRecord | null) {
    if (route === null || route.credentialSource === null) return null;
    return workspaceSnapshotIdentity(this.sandboxId, route.spec.directory, route.credentialSource);
  }

  /**
   * Session DO -> Sandbox DO (explicit user "Start fresh"). Removes the
   * descriptor of the caller's own workspace only, and only while a recovery
   * offer exists: a newer capture clears the offer, so this never discards a
   * descriptor newer than the one the start failed on. Idempotent.
   */
  async removeWorkspaceSnapshot(
    payload: ControlPlaneSessionRefPayload
  ): Promise<{ success: true }> {
    await this.initialized;
    const parsed = controlPlaneSessionRefPayloadSchema.parse(payload);
    return this.enqueue(async () => {
      const owner = this.routeWorkspaceSnapshotIdentity(await readRoute(this.db, parsed.sessionId));
      if (owner === null) return { success: true };
      const recovery = readWorkspaceSnapshotAllocation(this.db);
      if (recovery?.owner.workspaceId !== owner.workspaceId || recovery.recovery === undefined)
        return { success: true };
      deleteWorkspaceSnapshot(this.db, owner.workspaceId, 'user_removed', parsed.sessionId);
      // The explicit action is also the recovery acknowledgement: a later start
      // must not keep offering "Start fresh" for the discarded snapshot.
      this.owners.snapshots.fence('user_removed', parsed.sessionId);
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk !== undefined)
        writeWorkspaceSnapshotAllocation(this.db, discardedWorkspaceDisk(disk));
      const state = await this.owners.allocation.read();
      await scheduleRetainedWorkspaceDeletion(this.owners, state);
      // The sandbox that failed the restore must not be adopted by the next
      // start; Start fresh promises a new sandbox.
      if (recovery.recovery.allocationId === state.allocationId) {
        await this.platform.dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'workspace_setup_failed',
        });
        return { success: true };
      }
      await this.platform.reschedule(state);
      return { success: true };
    });
  }

  /**
   * Session DO -> Sandbox DO. The descriptor this route's most recent
   * preparation actually failed to restore, or null. Descriptor existence alone
   * is not a recovery state. `capturedAt` is null when the stored descriptor is
   * unreadable or foreign: it still blocks every start, so "Start fresh" stays
   * available without a trustworthy capture time. A retained provider disk has
   * no descriptor and no capture time, so its failed restore reports a null
   * `capturedAt` as well.
   */
  async getWorkspaceSnapshotRecovery(
    payload: ControlPlaneSessionRefPayload
  ): Promise<{ capturedAt: number | null } | null> {
    await this.initialized;
    const parsed = controlPlaneSessionRefPayloadSchema.parse(payload);
    return this.enqueue(async () => {
      const route = await readRoute(this.db, parsed.sessionId);
      if (route?.state !== 'failed') return null;
      const owner = this.routeWorkspaceSnapshotIdentity(route);
      if (owner === null) return null;
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk === undefined || disk.owner.workspaceId !== owner.workspaceId) return null;
      if (disk.recovery === undefined) return null;
      if (disk.restore?.retained === true) return { capturedAt: null };
      if (readWorkspaceSnapshotRaw(this.db, owner.workspaceId) === undefined) return null;
      const descriptor = readWorkspaceSnapshot(this.db, owner.workspaceId);
      if (descriptor === null || !sameWorkspaceSnapshotIdentity(descriptor, owner)) {
        return { capturedAt: null };
      }
      return { capturedAt: descriptor.capturedAt };
    });
  }

  async status(payload: ControlPlaneSessionRefPayload): Promise<ControlPlaneStatusResult> {
    await this.initialized;
    const parsed = controlPlaneSessionRefPayloadSchema.parse(payload);
    return this.enqueue(async () => {
      const state = await this.owners.allocation.read();
      const route = await readRoute(this.db, parsed.sessionId);
      const routes = await listRoutes(this.db);
      const stop = await this.owners.stop.read();
      return {
        sessionId: parsed.sessionId,
        view: await withContainer(
          this.platform,
          this.ctx.storage,
          this.owners,
          routeView(route, state.kind === 'connected', sandboxPreparationProgress(state)),
          state
        ),
        workspacePreparing: routes.some(candidate => candidate.state === 'preparing'),
        workspaceStopEpoch: stop.epoch,
        workspaceStopAt: stop.at,
      };
    });
  }

  /**
   * The wrapper identity bound to the connected allocation; the Session DO's terminals stamp it.
   * Null while no wrapper is connected, so the Session DO never stamps a record
   * with a stale identity.
   */
  async getWrapperId(): Promise<string | null> {
    await this.initialized;
    return this.enqueue(async () => {
      const state = await this.owners.allocation.read();
      return state.kind === 'connected' ? state.wrapperId : null;
    });
  }

  /**
   * Worker -> Sandbox DO: removes a deleted worktree's routes, checkout and, when it owns the last
   * route, the sandbox; see `deleteWorktree`.
   */
  async deleteWorktreeResources(
    input: ControlPlaneWorktreeDeletionInput
  ): Promise<{ deleted: true; sessionIds: string[] }> {
    await this.initialized;
    return deleteWorktree(this.platform, this.ctx.storage, this.db, this.owners, input);
  }

  private async notifyWorktreeChangesReady(
    context: WorktreeChangesContext,
    revision: number
  ): Promise<void> {
    const worktreeId = context.worktreeId;
    if (!worktreeId) return;
    const sessionIds = new Set([context.session.sessionId]);
    for (const [, sessionId] of this.ctx.storage.kv.list({
      prefix: worktreeSubscriberKey(worktreeId, ''),
    })) {
      sessionIds.add(z.string().parse(sessionId));
    }
    for (const route of await listRoutes(this.db)) {
      if (
        route.credentialSource?.scopeId === worktreeId ||
        route.spec.directory === context.session.directory
      ) {
        sessionIds.add(route.sessionId);
      }
    }
    for (const sessionId of sessionIds) {
      this.owners.sessions.notify(sessionId, {
        kind: 'worktree_changes',
        payload: { worktreeId, revision },
      });
    }
  }

  private async notifyWorkspaceArtifactsChanged(revision: number): Promise<void> {
    for (const route of await listRoutes(this.db)) {
      this.owners.sessions.notify(route.sessionId, {
        kind: 'workspace_artifacts',
        payload: { revision },
      });
    }
  }

  private subscribeToWorktreeChanges(context: WorktreeChangesContext): void {
    const { worktreeId, session } = context;
    if (!worktreeId || worktreeDeletionStarted(this.ctx.storage.kv, worktreeId)) {
      return;
    }
    const key = worktreeSubscriberKey(worktreeId, session.sessionId);
    if (this.ctx.storage.kv.get(key) === undefined) {
      this.ctx.storage.kv.put(key, session.sessionId);
    }
  }

  async getWorktreeChanges(input: SharedWorktreeChangesInput): Promise<GetWorktreeChangesOutput> {
    await this.initialized;
    this.subscribeToWorktreeChanges(input.context);
    return this.worktreeChanges.get(input);
  }

  async getWorktreeFile(
    input: SharedWorktreeChangesInput,
    query: unknown
  ): Promise<GetWorktreeFileOutput> {
    await this.initialized;
    this.subscribeToWorktreeChanges(input.context);
    return this.worktreeChanges.getFile(input, query);
  }

  async getWorktreeChangeStates(input: SharedWorktreeChangesInput): Promise<WorktreeChangeStates> {
    await this.initialized;
    this.subscribeToWorktreeChanges(input.context);
    return this.worktreeChanges.savedStates(input);
  }

  async refreshWorktreeChanges(
    input: SharedWorktreeChangesInput
  ): Promise<RefreshWorktreeChangesOutput> {
    await this.initialized;
    this.subscribeToWorktreeChanges(input.context);
    return this.worktreeChanges.refresh(input);
  }

  async getWorktreeRecovery(
    input: SharedWorktreeChangesInput
  ): Promise<WorktreeRecovery | undefined> {
    await this.initialized;
    this.subscribeToWorktreeChanges(input.context);
    return this.worktreeChanges.recovery(input);
  }

  async reserveWorkspaceArtifactUpload(
    identity: unknown,
    input: WorkspaceArtifactReserveInput
  ): Promise<ReserveWorkspaceArtifactUploadResult> {
    await this.initialized;
    return reserveArtifactUpload(this.platform, this.ctx.storage, this.owners, identity, input);
  }

  async releaseWorkspaceArtifactReservation(identity: unknown, objectKey: string): Promise<void> {
    await this.initialized;
    return releaseArtifactReservation(this.platform, this.owners, identity, objectKey);
  }

  async commitWorkspaceArtifact(
    identity: unknown,
    input: WorkspaceArtifactCommitInput
  ): Promise<CommitWorkspaceArtifactResult> {
    await this.initialized;
    return commitArtifact(this.platform, this.ctx.storage, this.owners, identity, input);
  }

  async deleteWorkspaceArtifact(
    identity: unknown,
    input: WorkspaceArtifactDeleteInput
  ): Promise<DeleteWorkspaceArtifactResult> {
    await this.initialized;
    return deleteArtifact(this.platform, this.ctx.storage, this.owners, identity, input);
  }

  async deleteWorkspaceArtifactForUser(
    input: WorkspaceArtifactDeleteInput
  ): Promise<DeleteWorkspaceArtifactForUserResult> {
    await this.initialized;
    return deleteArtifactForUser(this.platform, this.ctx.storage, this.owners, input);
  }

  async listWorkspaceArtifacts(): Promise<WorkspaceArtifactList> {
    await this.initialized;
    return this.enqueue(async () => this.owners.artifacts.list());
  }

  async getWorkspaceArtifact(relativePath: string): Promise<WorkspaceArtifactEntryLookup | null> {
    await this.initialized;
    return this.enqueue(async () => this.owners.artifacts.get(relativePath));
  }

  /**
   * The SSM parameters this workspace's stored network-secret grants pin, and the
   * environment its spec names. Environment cleanup reads this before it deletes a
   * parameter, so a live workspace keeps its AWS secrets resolvable.
   */
  async workspaceNetworkSecretPins(): Promise<{
    environmentId: string | null;
    parameters: string[];
  }> {
    await this.initialized;
    const workspace = readWorkspaceSpec(this.db);
    const environmentId = workspace?.spec.environmentId ?? null;
    return { environmentId, parameters: networkSecretAwsParameters(this.db) };
  }

  /** Session DO -> Sandbox DO (spec §10); see `requestWorktreeCapture`. */
  async worktreeCapture(
    input: ControlPlaneWorktreeCaptureInput
  ): Promise<ControlPlaneControlResult> {
    await this.initialized;
    return requestWorktreeCapture(this.platform, this.db, this.owners, input);
  }

  /** Session DO -> Sandbox DO; see `requestWorktreeGit`. */
  async worktreeGit(input: ControlPlaneWorktreeGitInput): Promise<ControlPlaneControlResult> {
    await this.initialized;
    return requestWorktreeGit(this.platform, this.db, this.owners, input);
  }

  /** Session DO -> Sandbox DO (spec §10); see `requestTerminal`. */
  async terminal(input: ControlPlaneTerminalInput): Promise<ControlPlaneControlResult> {
    await this.initialized;
    return requestTerminal(this.platform, this.db, this.owners, input);
  }

  /** Session DO -> Sandbox DO (spec §10); see `requestKilo`. */
  async kiloRequest(input: ControlPlaneKiloRequestInput): Promise<ControlPlaneControlResult> {
    await this.initialized;
    return requestKilo(this.platform, this.db, this.owners, input);
  }

  /**
   * Scope records prove workspace ownership, not execution readiness. Physical
   * fetches fence the allocation ref and running state after this passive read.
   */
  async previewTarget(scope: PreviewSandboxScope): Promise<PreviewTargetResult> {
    await this.initialized;
    if ((await this.owners.sessions.owner()) !== scope.ownerId) return { status: 'not_running' };
    const workspace = readWorkspaceSpec(this.db);
    const workspaceOwned = workspace !== null && isSandboxV1Workspace(workspace);
    if (workspaceOwned) {
      if (
        workspace.workspaceId !== scope.scopeId ||
        workspace.spec.owner.userId !== scope.ownerId ||
        workspace.spec.owner.orgId !== scope.organizationId ||
        workspace.desiredState !== 'ready' ||
        !(await workspaceComputeAdmission(this.platform, this.db, this.owners)).ok
      )
        return { status: 'not_running' };
    } else if (!hasPreviewWorkspaceBinding(await listRoutes(this.db), scope)) {
      return { status: 'not_running' };
    }
    const allocation = await this.owners.allocation.read();
    if (workspaceOwned && (allocation.kind !== 'connected' || allocation.allocationId === null)) {
      return { status: 'not_running' };
    }
    const target = resolvePreviewTarget({
      allocationKind: allocation.kind,
      allocationId: allocation.allocationId,
      providerRef: allocation.providerRef,
      provider: this.owners.provider.kind(),
      logicalSandboxId: this.sandboxId,
    });
    return workspaceOwned && target.status === 'ok' && allocation.allocationId !== null
      ? { ...target, allocationGeneration: allocation.allocationId }
      : target;
  }

  /**
   * PreviewTunnel DO -> Sandbox DO. Asks the bound wrapper to open its preview
   * tunnel. A passive read and one frame: no queue, alarm, lease or activity,
   * so preview traffic never keeps a sandbox alive.
   */
  async requestPreviewTunnel(allocationId: string): Promise<PreviewTunnelDemandResult> {
    await this.initialized;
    const state = await this.owners.allocation.read();
    if (state.allocationId !== allocationId) return 'not_ready';
    const socket = this.owners.wrapper.bound(state);
    if (socket === null) return 'not_ready';
    if (this.owners.wrapper.attachment(socket)?.previewTunnel !== true) return 'outdated';
    return this.owners.wrapper.send(socket, { type: 'preview.tunnel' }) ? 'requested' : 'not_ready';
  }

  /** Worker tunnel route -> Sandbox DO. A read of the allocation, like the demand. */
  async admitPreviewTunnel(allocationId: string, credential: string): Promise<boolean> {
    await this.initialized;
    const event = 'preview_tunnel_admission';
    return validateAllocationCredential(
      this.platform,
      this.owners,
      allocationId,
      credential,
      undefined,
      event
    );
  }

  /**
   * Session DO -> Sandbox DO live preview discovery. Workspace scope binding and
   * allocation state are read passively first, so a stopped sandbox returns
   * `not_running` and a preparing one `not_ready` without any provider call or
   * wake. Only a bound wrapper socket is asked to scan; its reply is awaited
   * outside the queue like every other control request.
   */
  async previewServices(scope: PreviewSandboxScope): Promise<ListPreviewServicesOutput> {
    await this.initialized;
    const target = await this.previewTarget(scope);
    if (target.status === 'unsupported_provider') {
      return { services: [], status: 'unsupported' };
    }
    if (target.status === 'not_ready') return { services: [], status: 'not_ready' };
    if (target.status === 'not_running') return { services: [], status: 'not_running' };

    return scanPreviewServices(this.platform, this.db, this.owners);
  }

  /**
   * Contained outbound credential lookup (spec §6/§10), same request shape as
   * `src/sandbox-outbound.ts` calls today. Matches the grant by alias, re-checks
   * expiry/containment, resolves and persists the refreshed grant.
   */
  async resolveCredential(input: {
    credential: string;
    outboundContainerId: string;
    url: string;
    method: string;
  }): Promise<{ credential: string } | NetworkSecretResolution | null> {
    await this.initialized;
    if (parseControlPlaneCredential(input.credential)?.purpose === 'secret') {
      try {
        const workspace = await this.resolveWorkspaceNetworkSecret({
          credential: input.credential,
          outboundContainerId: input.outboundContainerId,
          url: input.url,
        });
        if (workspace !== null) return workspace;
        return await admitNetworkSecretCredential(
          input.credential,
          {
            ...this.scmAdmissionDependencies(),
            grantAdmitted: hasRuntimeCredentialProxy,
            readContext: async () => ({
              ...(await this.readScmAdmissionContext()),
              available: true,
              identityBinding: '',
            }),
            authenticate: async context =>
              context.outboundContainerId === input.outboundContainerId
                ? { ok: true, isCurrent: () => true }
                : { ok: false, status: 403, code: 'invalid_identity' },
          },
          await readCloudAgentNextSecret(this.env, 'AGENT_ENV_VARS_PRIVATE_KEY', this.ctx).catch(
            () => undefined
          ),
          [...(this.env.WORKER_URL ? [this.env.WORKER_URL] : []), CLOUD_AGENT_SESSION_SYNC_ORIGIN],
          input.url
        );
      } catch (error) {
        throw Object.assign(new Error('Network secret resolution unavailable'), {
          retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
        });
      }
    }
    try {
      const result = await admitScmRequest(
        {
          target: { url: input.url, method: input.method },
          authorization: { authorization: `Bearer ${input.credential}` },
        },
        {
          ...this.scmAdmissionDependencies(),
          readContext: async () => {
            const context = await this.readScmAdmissionContext();
            return {
              ...context,
              available: providerUsesOutboundCredentialProxy(context.provider),
              identityBinding: '',
            };
          },
          // Only the platform outbound handler supplies this container identity.
          authenticate: async context =>
            context.outboundContainerId === input.outboundContainerId
              ? { ok: true, isCurrent: () => true }
              : { ok: false, status: 403, code: 'invalid_identity' },
        }
      );
      return result.ok && result.authority.type === 'managed'
        ? { credential: result.authority.capability }
        : null;
    } catch {
      return null;
    }
  }

  async admitScmForward(
    input: ControlPlaneScmForwardAdmission
  ): Promise<ControlPlaneScmForwardAdmissionResult> {
    await this.initialized;
    return admitVercelScmForward(input, {
      ...this.scmAdmissionDependencies(),
      env: this.env,
      ctx: this.ctx,
      contract: verifiedVercelSandboxIdentityContract,
      readContext: () => this.readScmAdmissionContext(),
    });
  }

  /** Admits one request to the sandbox egress proxy route, without the lifecycle queue. */
  async admitEgressForward(input: SandboxEgressAdmission): Promise<SandboxEgressAdmissionResult> {
    await this.initialized;
    return admitVercelEgressForward(input, {
      env: this.env,
      ctx: this.ctx,
      contract: verifiedVercelSandboxIdentityContract,
      pin: this.owners.provider.pin(),
      identities: this.egressIdentities,
      readContext: () => this.readScmAdmissionContext(),
    });
  }

  private readonly awsEgressAdmission = createAwsSandboxEgress({
    env: this.env,
    admission: this.scmAdmissionDependencies(),
    readContext: () => this.readScmAdmissionContext(),
    operationStorage: this.ctx.storage,
    readPolicy: () => ({
      allowlist: this.owners.provider.pin()?.egressAllowlist,
      audit: this.owners.provider.pin()?.egressAudit === true,
    }),
    networkSecretExcludedUrls: () => [
      ...(this.env.WORKER_URL ? [this.env.WORKER_URL] : []),
      CLOUD_AGENT_SESSION_SYNC_ORIGIN,
    ],
  });

  /**
   * The stack proxy's signing endpoint for this sandbox, or null when its proxy
   * cannot answer `git_sign`. An older proxy keeps working for egress but fails
   * closed for signing, so no runtime is configured to post where nothing listens.
   */
  private async awsGitSignUrl(): Promise<string | null> {
    try {
      const context = await this.awsEgressAdmission.identity.readContext();
      const installation = context.ec2?.config.installation;
      if (installation === undefined) return null;
      const status = await this.env.AWS_STACK_PROXY.getByName(installation).status();
      if (!status.connected) return null;
      if (
        typeof status.protocolVersion !== 'number' ||
        !awsStackProxySupportsGitSigning(status.protocolVersion)
      )
        return null;
      return awsStackProxyGitSignUrl();
    } catch {
      return null;
    }
  }

  async recordAwsEgressAudit(proof: AwsEgressProof, value: unknown): Promise<Response> {
    await this.initialized;
    return this.awsEgressAdmission.audit(proof, value);
  }

  async admitAwsScm(
    proof: AwsEgressProof,
    request: AwsScmAdmission
  ): Promise<ControlPlaneScmForwardAdmissionResult> {
    await this.initialized;
    return this.awsEgressAdmission.admitScm(proof, request);
  }

  async resolveAwsNetworkSecret(
    proof: AwsEgressProof,
    request: AwsNetworkSecretRequest
  ): Promise<AwsNetworkSecretDecision> {
    await this.initialized;
    const session = await this.awsEgressAdmission.resolveNetworkSecret(proof, request);
    if (session.kind !== 'unknown') return session;
    return this.awsEgressAdmission.resolveWorkspaceNetworkSecret(proof, request, () =>
      this.workspaceNetworkSecretAuthority()
    );
  }

  private scmAdmissionDependencies() {
    return {
      serial: <T>(operation: () => Promise<T>) => this.enqueue(operation),
      resolve: (request: Omit<Parameters<typeof resolveSessionCredential>[0], 'env'>) =>
        resolveSessionCredential({ ...request, env: this.env }),
      persist: (grant: SessionCredentialGrant) => writeScopeGrant(this.db, grant),
    };
  }

  /**
   * The workspace's own credential authority: its Git/network-secret grant is
   * bound to the live allocation and expires on its own clock. It carries no
   * Kilo token, so it can resolve an egress placeholder but never authorize
   * model use.
   */
  private workspaceNetworkSecretAuthority(): {
    workspaceId: string;
    ownerId: string;
    memberId: string;
    grants: NetworkSecretGrant[];
  } | null {
    const workspace = readWorkspaceSpec(this.db);
    if (workspace === null || workspace.desiredState === 'deleted') return null;
    const grant = readWorkspacePrepareGrant(this.db);
    if (grant === null || grant.workspaceId !== workspace.workspaceId) return null;
    if (grant.expiresAt <= Date.now()) return null;
    const grants = readWorkspaceNetworkSecretGrants(this.db, workspace.workspaceId);
    if (grants.length === 0) return null;
    return {
      workspaceId: workspace.workspaceId,
      ownerId: workspace.spec.owner.userId,
      memberId: workspace.workspaceId,
      grants,
    };
  }

  /**
   * Resolves a placeholder held by the workspace grant when no session grant
   * does. Runs in the serial queue so expiry and deletion cannot interleave.
   */
  private async resolveWorkspaceNetworkSecret(input: {
    credential: string;
    outboundContainerId: string;
    url: string;
  }): Promise<NetworkSecretResolution | null> {
    return this.enqueue(async () => {
      const alias = parseControlPlaneCredential(input.credential);
      if (
        this.owners.provider.kind() !== 'cloudflare-containers' ||
        alias?.purpose !== 'secret' ||
        alias.sandboxId !== this.sandboxId
      )
        return null;
      const authority = this.workspaceNetworkSecretAuthority();
      if (authority === null) return null;
      const allocation = await this.owners.allocation.read();
      if (allocation.kind === 'stopped' || allocation.kind === 'stopping') return null;
      if (this.owners.credentials.outboundContainerId() !== input.outboundContainerId) return null;
      const grantAuthority: NetworkSecretAuthority = {
        userId: authority.ownerId,
        sandboxId: this.sandboxId,
        provider: this.owners.provider.kind(),
        outboundContainerId: input.outboundContainerId,
        preparedAt: 0,
        expiresAt: Number.MAX_SAFE_INTEGER,
        members: [{ sessionId: authority.memberId }],
        networkSecrets: authority.grants,
      };
      const match = matchNetworkSecret(
        [grantAuthority],
        input.credential,
        [...(this.env.WORKER_URL ? [this.env.WORKER_URL] : []), CLOUD_AGENT_SESSION_SYNC_ORIGIN],
        input.url
      );
      if (match === null) return null;
      if ('type' in match) return match;
      const { secret } = match;
      if (!('envelope' in secret)) return null;
      const privateKey = await readCloudAgentNextSecret(
        this.env,
        'AGENT_ENV_VARS_PRIVATE_KEY',
        this.ctx
      ).catch(() => undefined);
      if (!privateKey) throw new Error('Network secret encryption key unavailable');
      const value = decryptWithPrivateKey(secret.envelope, privateKey);
      // The grant may have expired or been replaced while the key was read.
      const latest = this.workspaceNetworkSecretAuthority();
      if (latest === null || latest.workspaceId !== authority.workspaceId) return null;
      if (JSON.stringify(latest.grants) !== JSON.stringify(authority.grants)) return null;
      return resolvedNetworkSecretSchema.parse({
        type: 'network',
        key: secret.key,
        allowedHosts: secret.allowedHosts,
        locations: secret.locations,
        value,
      });
    });
  }

  private async readScmAdmissionContext() {
    const allocation = await this.owners.allocation.read();
    return {
      sandboxId: this.sandboxId,
      ownerId: await this.owners.sessions.owner(),
      provider: this.owners.provider.kind(),
      containmentEnabled: this.owners.credentials.containmentEnabled(),
      allocation,
      outboundContainerId:
        allocation.kind === 'stopped' || allocation.kind === 'stopping'
          ? null
          : this.owners.credentials.outboundContainerId(),
      physicalName: this.owners.provider.allocationName(),
      byoc: this.owners.provider.pin()?.byoc,
      locator: this.owners.provider.pin()?.locator ?? null,
      grants: listScopeGrants(this.db),
      liveSessionIds: (await listRoutes(this.db))
        .filter(route => route.state !== 'failed')
        .map(route => route.sessionId),
    };
  }

  /**
   * Runtime credential proxy fence (spec §10), keyed on the routed session. The
   * proxy authorizes a handle against this fence before binding it.
   */
  async getRuntimeCredentialProxyFence(input: {
    ownerId: string;
    sessionId: string;
    kiloSessionId: string;
    directory: string;
    handle?: string;
    originProof?: string;
    purpose?: 'presence-runner';
  }): Promise<ControlRuntimeCredentialProxyFenceScope | null> {
    // A receipt records the fence decision, never the handle, the origin proof or the grant.
    // `sessionId` travels only once the request's identity fields are validated: an invalid
    // request's raw input is never published, not even as an opaque id.
    const startedAt = Date.now();
    const receipt = async (
      outcome: 'allowed' | 'denied' | 'error',
      decision: 'fence_returned' | 'fence_denied' | 'invalid_request' | 'fence_error',
      sessionId?: string
    ): Promise<void> => {
      await logRuntimeProxyReceipt({
        operation: 'getRuntimeCredentialProxyFence',
        outcome,
        caller: input.purpose === 'presence-runner' ? 'presence-runner' : 'session-control-plane',
        decision,
        ...(sessionId === undefined ? {} : { sessionId }),
        sandboxId: this.sandboxId,
        startedAt,
      });
    };
    await this.initialized;
    if (
      typeof input.ownerId !== 'string' ||
      typeof input.sessionId !== 'string' ||
      typeof input.kiloSessionId !== 'string' ||
      typeof input.directory !== 'string'
    ) {
      await receipt('denied', 'invalid_request');
      return null;
    }
    try {
      const fence = await this.enqueue<ControlRuntimeCredentialProxyFenceScope | null>(async () => {
        const state = await this.owners.allocation.read();
        const currentFence = this.owners.credentials.fence(state);
        if (currentFence === null) return null;
        const origin = await this.admitRuntimeProxyOrigin(currentFence.allocationId, input);
        if (origin === null) {
          return null;
        }
        const fence = { ...currentFence, ...origin };
        const owner = await this.owners.sessions.owner();
        if (owner === null || owner !== input.ownerId) return null;
        const route = await readRoute(this.db, input.sessionId);
        if (route?.state === 'failed') return null;
        const grant = route?.grant ?? null;
        const provisioned =
          grant !== null &&
          grant.userId === input.ownerId &&
          grant.directory === input.directory &&
          grant.expiresAt > Date.now() &&
          grant.members.some(
            member =>
              member.sessionId === input.sessionId && member.kiloSessionId === input.kiloSessionId
          );
        if (!provisioned || route === null) return null;
        if (
          route.spec.kiloSessionId !== input.kiloSessionId ||
          route.spec.directory !== input.directory
        ) {
          return null;
        }
        if (typeof input.handle !== 'string' || input.handle.length === 0) return fence;
        const match = await lookupAcceptedHandle(this.ctx.storage, input.handle, fence);
        if (match === undefined) return fence;
        // `provisioned` already checked the route grant's directory and the caller's
        // membership; tying it to the accepted entry makes the canonical view grant
        // the caller's own grant, so a handle accepted under another scope cannot
        // attach that scope's view.
        if (scopeGrantId(grant) !== match.scopeGrantId) {
          return {
            ...fence,
            scopeViewUnavailable: 'scope_mismatch',
          };
        }
        const scopeGrant = readScopeGrant(this.db, match.scopeGrantId);
        if (scopeGrant === null) {
          return {
            ...fence,
            scopeViewUnavailable: 'missing_canonical_grant',
          };
        }
        return { ...fence, scopeView: readScopeGrantView(this.db, scopeGrant) };
      });
      // Only an allowed fence has passed ownership and route verification, so only it may name
      // the session; a denial or error must not correlate to an unverified request.
      if (fence === null) await receipt('denied', 'fence_denied');
      else await receipt('allowed', 'fence_returned', input.sessionId);
      return fence;
    } catch (error) {
      await receipt('error', 'fence_error');
      throw error;
    }
  }

  /**
   * Authorizes one personal commit-signing attempt for a routed session. The
   * caller is the Worker facade behind the strict origin gate, or the stack
   * proxy for an AWS sandbox: the request must prove it left this allocation's
   * egress, the wrapper must have negotiated signing, every live route must
   * agree on one personal identity, and the sandbox must still have attempts
   * left for the current UTC day.
   */
  async authorizeGitCommitSigning(input: {
    sessionId: string;
    fence: ControlRuntimeCredentialProxyFence;
    /** The runtime proxy origin header, for a provider that stamps one. */
    originProof?: string;
    /** The stack proxy grant row, for an AWS EC2 sandbox. */
    awsProof?: AwsEgressProof;
  }): Promise<GitCommitSigningAuthorization> {
    await this.initialized;
    // The EC2 connection lookup can take up to 15 seconds, so it runs before the
    // serial queue. The fence check and the identity recheck below stay serialized.
    let awsSigningIdentity: { expiresAt: number; initialBinding: string } | null = null;
    if (input.awsProof !== undefined) {
      try {
        awsSigningIdentity = await this.awsEgressAdmission.identity.authenticate(
          await this.awsEgressAdmission.identity.readContext(),
          input.awsProof
        );
      } catch {
        awsSigningIdentity = null;
      }
    }
    return this.enqueue<GitCommitSigningAuthorization>(async () => {
      const provider = this.owners.provider.kind();
      const deny = (reason: GitCommitSigningDenialReason): GitCommitSigningAuthorization => {
        logger
          .withFields({
            logTag: 'cloud_agent_git_commit_sign_denied',
            reason,
            sessionId: input.sessionId,
            sandboxId: this.sandboxId,
            provider,
          })
          .warn('Personal commit signing denied');
        return { type: 'denied', reason, sandboxId: this.sandboxId, provider };
      };
      const state = await this.owners.allocation.read();
      const fence = this.owners.credentials.fence(state);
      if (fence === null || !sameRuntimeProxyControlBinding(input.fence, fence)) {
        return deny('runtime_binding_changed');
      }
      // The strict gate: no rollout allowlist, no local-facade bypass and no
      // unmarked-allocation fallback. An unsupported provider fails closed.
      switch (PROVIDER_DESCRIPTORS[provider].commitSigningProof) {
        case null:
          return deny('provider_unsupported');
        case 'aws-stack-proxy': {
          // The stack proxy names the instance and allocation; the live EC2
          // workspace, its granted allocation and the connection record must
          // all still match it. There is no header or facade fallback.
          if (input.awsProof === undefined || awsSigningIdentity === null)
            return deny('origin_unverified');
          break;
        }
        case 'runtime-proxy-origin': {
          const origin = await runtimeProxyOriginStatus({
            storage: this.ctx.storage.kv,
            env: this.env,
            ctx: this.ctx,
            owner: { userId: (await this.owners.sessions.owner()) ?? undefined },
            provider,
            allocationId: fence.allocationId,
            outboundId: this.owners.credentials.outboundContainerId(),
            presented: typeof input.originProof === 'string' ? input.originProof : undefined,
          });
          if (origin !== 'verified') return deny('origin_unverified');
        }
      }
      const socket = this.owners.wrapper.bound(state);
      if (socket === null || !this.owners.credentials.supportsGitSigning(socket)) {
        return deny('wrapper_unsupported');
      }
      const route = await readRoute(this.db, input.sessionId);
      if (
        route === null ||
        route.state === 'failed' ||
        route.grant === null ||
        !hasRuntimeCredentialProxy(route.grant)
      ) {
        return deny('session_not_live');
      }
      // A route lease outlives the three-hour SCM capability cache. The git
      // credential proxy refreshes a stale capability on demand, so signing
      // refreshes it here instead of failing until the route is renewed.
      const refreshedGrant = await this.refreshedScmCapabilityForSigning(route.grant);
      if (refreshedGrant === null) return deny('signing_grant_unavailable');
      const grants = (await listRoutes(this.db))
        .filter(candidate => candidate.state !== 'failed' && candidate.grant !== null)
        .map(candidate => candidate.grant as SessionCredentialGrant);
      if (unanimousWorkspaceGitSigning(grants) === null) return deny('workspace_mixed');
      const capability = refreshedGrant.scm?.capability;
      const outboundContainerId = refreshedGrant.outboundContainerId;
      if (
        refreshedGrant.scm?.purpose !== 'github' ||
        capability === undefined ||
        outboundContainerId === undefined ||
        capability.outboundContainerId !== outboundContainerId ||
        capability.expiresAt <= Date.now()
      ) {
        return deny('signing_grant_unavailable');
      }
      // The AWS admission is bounded to 60 seconds and the capability refresh
      // above can await a token-service call. Re-read the identity context and
      // re-check the expiry and binding before the decision is used. This code
      // already runs inside the serial queue, so the recheck stays inline.
      if (awsSigningIdentity !== null) {
        try {
          await this.awsEgressAdmission.identity.current(awsSigningIdentity);
        } catch {
          return deny('origin_unverified');
        }
      }
      // One durable record beside the allocation; the check and increment run
      // in this serial queue, so concurrent attempts cannot overrun the cap.
      if (!admitGitSigningAttempt(this.ctx.storage.kv, Date.now())) return deny('quota_exceeded');
      return {
        type: 'authorized',
        capability: capability.credential,
        outboundContainerId,
        sandboxId: this.sandboxId,
        provider,
      };
    });
  }

  /**
   * The route's grant with a current SCM capability. A capability is reused only
   * while it is current for this container; otherwise it is reissued and written
   * back to the scope grant, exactly as the git credential proxy path does. The
   * personal signing identity must not change: a refreshed capability that seals
   * a new key version is refused, so a rotated key cannot sign under the old
   * grant's authorization.
   */
  private async refreshedScmCapabilityForSigning(
    grant: SessionCredentialGrant
  ): Promise<SessionCredentialGrant | null> {
    const outboundContainerId = grant.outboundContainerId;
    const repository = grant.repository;
    if (outboundContainerId === undefined || repository === undefined || repository.type === 'git')
      return grant;
    const capability = grant.scm?.capability;
    if (
      capability !== undefined &&
      capability.outboundContainerId === outboundContainerId &&
      capability.expiresAt > Date.now()
    ) {
      return grant;
    }
    const originalSigning = grantGitSigning(grant);
    if (originalSigning === null) return null;
    try {
      const scm = await refreshScmCapability(
        this.env,
        grant,
        repository,
        outboundContainerId,
        Date.now(),
        grant.scm
      );
      const refreshed = sessionCredentialGrantSchema.safeParse({ ...grant, scm });
      if (!refreshed.success) return null;
      const refreshedSigning = grantGitSigning(refreshed.data);
      if (
        refreshedSigning === null ||
        refreshedSigning.publicKey !== originalSigning.publicKey ||
        refreshedSigning.email !== originalSigning.email ||
        refreshedSigning.signingKeyVersion !== originalSigning.signingKeyVersion
      ) {
        return null;
      }
      writeScopeGrant(this.db, refreshed.data);
      return refreshed.data;
    } catch {
      return null;
    }
  }

  /** Binds a verified runtime credential proxy handle to the route's grant. */
  async bindRuntimeCredentialProxyHandle(
    input: RuntimeProxyHandleBinding
  ): Promise<{ bound: true }> {
    await this.initialized;
    return this.owners.credentials.bind(input);
  }

  /**
   * Serves a runtime credential proxy handle on behalf of a surviving member of
   * the canonical scope. The exact handle string is supplied and its signature
   * is re-verified here. `unavailable` means a candidate failed on transport and
   * none served (the facade returns a retryable 503); `denied` is a known denial
   * on every candidate (including a handle not in the accepted set).
   */
  async resolveScopeHandle(input: {
    handle: string;
    originProof?: string;
    purpose?: 'presence-runner';
    /** The service that receives the backing token. Only an earlier Worker version omits it. */
    destination?: RuntimeTokenDestination;
  }): Promise<ScopeHandleResolution> {
    await this.initialized;
    if (
      typeof input?.handle !== 'string' ||
      input.handle.length === 0 ||
      input.handle.length > 4096
    ) {
      return { type: 'denied' };
    }
    const utsHandle = isUtsRuntimeHandle(input.handle);
    // An absent or empty Worker key is a serving fault, not a client denial: the facade must
    // answer a retryable 503 instead of 403 while another member may still serve the handle.
    const workerSecret = utsHandle
      ? null
      : await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).catch(() => null);
    if (!utsHandle && !workerSecret) {
      throw new RuntimeHandleVerificationUnavailable('Runtime handle verification unavailable');
    }
    const claims = utsHandle
      ? await verifyRuntimeCredentialProxyHandle(this.env, input.handle, this.ctx)
      : verifyRuntimeCredentialProxyHandleWithSecret(workerSecret, input.handle);
    if (!claims) return { type: 'denied' };
    const admittedIssuer = utsHandle ? 'uts' : 'legacy';
    const owner = await this.owners.sessions.owner();
    if (owner === null || owner !== claims.userId) return { type: 'denied' };
    const fence = this.owners.credentials.fence(await this.owners.allocation.read());
    if (fence === null || !runtimeProxyClaimsMatchFence(claims, fence)) return { type: 'denied' };
    const origin = await this.admitRuntimeProxyOrigin(fence.allocationId, input);
    if (origin === null) {
      return { type: 'denied' };
    }
    const match = await lookupAcceptedHandle(this.ctx.storage, input.handle, fence);
    if (match === undefined) return { type: 'denied' };

    const grant = readScopeGrant(this.db, match.scopeGrantId);
    if (grant === null || grant.userId !== claims.userId) {
      return this.denyScopeHandle(match.scopeGrantId);
    }
    const candidates = selectScopeHandleCandidates({
      grant,
      routes: await listRoutes(this.db),
      issuerSessionId: claims.sessionId,
    });
    if (candidates.length === 0) return this.denyScopeHandle(match.scopeGrantId);

    let sawUnavailable = false;
    for (const candidate of candidates) {
      const peer = this.sessionPeerFor(owner, candidate.member.sessionId);
      if (peer === null) {
        sawUnavailable = true;
        continue;
      }
      let backing: ScopeBackingAnswer;
      try {
        backing = await withTimeout(
          peer.issueRuntimeProxyBackingToken({
            sandboxId: this.sandboxId,
            ...expectedScopeForCandidate(candidate.member, grant),
            ...(input.destination === undefined ? {} : { destination: input.destination }),
            issuer: admittedIssuer,
          }),
          this.owners.credentials.scopeBackingTokenMs(),
          'Scope backing token timed out'
        );
      } catch {
        sawUnavailable = true;
        continue;
      }
      if (backing === null) continue;
      // A refused runtime parent is terminal: never ask another member for its token.
      if ('denied' in backing) return { type: 'denied' };

      // The renewal awaited external I/O. A superseded physical binding or a
      // vanished grant makes the handle stale, not the member's fault: deny
      // without failing routes. A member that left the grant, or whose route
      // directory/root drifts while renewing, is a member-level denial and the
      // next candidate is tried.
      const latestRoutes = await listRoutes(this.db);
      const latestRoute = latestRoutes.find(
        route => route.sessionId === candidate.member.sessionId
      );
      const latestFence = this.owners.credentials.fence(await this.owners.allocation.read());
      const latestGrant = readScopeGrant(this.db, match.scopeGrantId);
      const decision = decideRenewedScopeCandidate({
        bindingMatches:
          latestFence !== null &&
          sameRuntimeProxyControlBinding(fence, latestFence) &&
          runtimeProxyClaimsMatchFence(claims, latestFence),
        grant: latestGrant,
        member: candidate.member,
        route: latestRoute,
      });
      if (decision === 'deny') return { type: 'denied' };
      if (decision === 'skip') continue;
      if (latestFence === null || latestGrant === null) return { type: 'denied' };
      if (!scopeBackingMatchesGrant(backing, candidate.member, latestGrant)) continue;
      return {
        type: 'served',
        scopeView: buildScopeGrantView(latestGrant, latestRoutes),
        ...backing,
        ...origin,
        // The scope resolution verified the handle against this exact fence, so the pair is the
        // authenticated runtime incarnation (the presence-runner origin may already name it).
        verifiedAllocationId: latestFence.allocationId,
        verifiedWrapperInstanceId: latestFence.wrapperInstanceId,
      };
    }
    if (sawUnavailable) return { type: 'unavailable' };
    return this.denyScopeHandle(match.scopeGrantId);
  }

  /** Locator for a deleted issuer that still has accepted handles, or null. */
  async getAcceptedHandleIssuerLocator(issuerSessionId: string): Promise<{
    scopeId: string;
    allocationId: string;
    wrapperInstanceId: string;
    expiresAt: number;
  } | null> {
    await this.initialized;
    if (typeof issuerSessionId !== 'string' || issuerSessionId.length === 0) return null;
    return acceptedHandleIssuerLocator(this.ctx.storage, issuerSessionId);
  }

  /**
   * Fails every ready route in the scope in the background, then denies the
   * handle immediately so the facade response is not held behind the queue.
   */
  private denyScopeHandle(scopeGrantId: string): ScopeHandleResolution {
    this.ctx.waitUntil(
      this.enqueue(async () => {
        const state = await this.owners.allocation.read();
        await failReadyRoutesForScope(
          this.owners.routes.context(state),
          scopeGrantId,
          'scope_handle_denied'
        );
      })
    );
    return { type: 'denied' };
  }

  /**
   * Vercel network policy entry point (spec §10 runtime credential proxy). The
   * caller-supplied `networkPolicy` is accepted for RPC compatibility but its
   * value is ignored: the policy is rebuilt from the stored grants so this
   * cannot become a second source of truth, and the caller must own the sandbox:
   * a sandbox has one owner.
   */
  async updateNetworkPolicy(input: {
    ownerId: string;
    networkPolicy?: unknown;
    requiredContainment: CredentialContainmentRequirements;
  }): Promise<void> {
    await this.initialized;
    await this.enqueue(async () => {
      const owner = await this.owners.sessions.owner();
      if (owner === null || owner !== input.ownerId) {
        throw new Error('Sandbox owner mismatch');
      }
      if (
        PROVIDER_DESCRIPTORS[this.owners.provider.kind()].credentialTransport !== 'network-policy'
      ) {
        throw new Error('Sandbox network policy requires a Vercel provider');
      }
      const state = await this.owners.allocation.read();
      if (
        (state.kind !== 'connected' && state.kind !== 'disconnected') ||
        state.providerRef === null
      ) {
        throw new Error('Sandbox network policy requires a running instance');
      }
      if (
        (!input.requiredContainment.kilocode && !input.requiredContainment.github) ||
        !this.matchesContainment(input.requiredContainment)
      ) {
        throw new Error('Sandbox credential containment mismatch');
      }
      if (!(await this.owners.credentials.refreshPolicy())) {
        throw new Error('Sandbox credential policy is unavailable');
      }
    });
  }

  async reportStartupFailure(
    input: {
      allocationId: string;
      credential: string;
      code: StartupFailureCode;
    } & StartupFailureDiagnostic
  ): Promise<boolean> {
    await this.initialized;
    return this.enqueue(async () => {
      const state = await this.owners.allocation.read();
      if (
        (state.kind !== 'creating' && state.kind !== 'starting') ||
        !(await validateAllocationCredential(
          this.platform,
          this.owners,
          input.allocationId,
          input.credential
        ))
      )
        return false;
      logControlDiagnostic('runtime_startup_failed', {
        sandboxId: this.sandboxId,
        allocationId: input.allocationId,
        code: input.code,
        lock: input.lock,
        lockHolderPid: input.lockHolderPid,
        lockHolderCommand: input.lockHolderCommand,
        stage: input.stage,
        causeCode: input.causeCode,
      });
      if (
        (input.code === 'workspace_restore_failed' ||
          input.code === 'workspace_restore_unavailable') &&
        (await failPendingWorkspaceRestore(
          this.platform,
          this.db,
          this.owners,
          state,
          input.code === 'workspace_restore_failed' ? 'provenance' : 'transient'
        ))
      )
        return true;
      await this.platform.dispatch({
        type: 'startup-failed',
        at: Date.now(),
        allocationId: input.allocationId,
        code: input.code,
      });
      return true;
    });
  }

  async fetch(request: Request): Promise<Response> {
    return this.inLogContext(async () => {
      await this.initialized;
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 });
      }
      const url = new URL(request.url);
      // Only the authorized Session DO forwards this internal path, using stored ownership.
      if (url.pathname === '/status-stream')
        return openStatusSocket(this.platform, this.owners, request, url);
      const token = parseSandboxLaunchBearer(request.headers.get('Authorization'));
      if (token === null)
        return new Response('Invalid or missing Authorization header', { status: 401 });
      const secret = await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).catch(
        () => null
      );
      if (!secret) return new Response('Authentication unavailable', { status: 503 });
      const launch = verifySandboxLaunchCredential(token, secret);
      return this.enqueue(() => acceptWrapperSocket(this.platform, this.owners, request, launch));
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    return this.inLogContext(async () => {
      await this.initialized;
      if (this.owners.status.is(ws)) return;
      // Bulk data frames never enter the serial lifecycle queue: a long stdout or
      // file transfer must not delay a heartbeat, a grant renewal or a prepare.
      // The bound socket is resolved from the durable allocation and attachment,
      // not an in-memory field that a hibernation clears.
      if (
        this.owners.wrapper.bound(await this.owners.allocation.read()) === ws &&
        handleSandboxDataFrame(this.db, this.allOwners, ws, message)
      )
        return;
      // Resolve an outstanding control request before the serial queue so the
      // queued request that awaits it cannot block its own reply.
      resolveControlReply(this.owners.pending, ws, message);
      const admission = await this.enqueue(() =>
        handleWrapperFrame(this.platform, this.ctx.storage, this.db, this.allOwners, ws, message)
      );
      if (!admission) return;
      try {
        const decision = await validateProviderHello(
          admission,
          this.sandboxTimers().providerStopAttemptMs
        );
        await this.enqueue(() =>
          finishWrapperHello(
            this.platform,
            this.ctx.storage,
            this.db,
            this.allOwners,
            ws,
            admission,
            decision
          )
        );
      } finally {
        this.owners.wrapper.releaseHello(ws);
      }
    });
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    return this.inLogContext(async () => {
      await this.initialized;
      this.owners.pending.dropUploadsOn(ws);
      if (this.owners.status.is(ws)) {
        ws.close();
        return;
      }
      // Fail every request bound to this socket at once; do not wait the timeout.
      this.owners.pending.disconnect(ws);
      await this.enqueue(async () => {
        const attachment = this.owners.wrapper.attachment(ws);
        if (attachment?.allocationId === undefined || attachment.connectionId === undefined) {
          this.owners.wrapper.write(ws, { credential: null });
          await this.platform.reschedule();
          return;
        }
        await this.platform.dispatch({
          type: 'socket-closed',
          at: Date.now(),
          allocationId: attachment.allocationId,
          connectionId: attachment.connectionId,
          origin: 'peer',
        });
      });
    });
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    return this.inLogContext(async () => {
      await this.initialized;
      await runSandboxAlarm(
        this.platform,
        this.ctx.storage,
        this.db,
        this.allOwners,
        this.alarmBackoff
      );
    });
  }

  private allocationView(state: AllocationState): AllocationView {
    return {
      ...state,
      provider: this.owners.provider.kind(),
      configuration: this.owners.provider.pin()?.configuration ?? null,
    };
  }

  private matchesContainment(required: CredentialContainmentRequirements): boolean {
    const stored = this.owners.provider.containment();
    return (
      stored.kilocode === required.kilocode &&
      stored.github === required.github &&
      stored.worktreeScoped === (required.worktreeScoped ?? true)
    );
  }

  private async admitRuntimeProxyOrigin(
    allocationId: string,
    { originProof: presented, purpose }: { originProof?: string; purpose?: 'presence-runner' }
  ): Promise<{ verifiedAllocationId?: string } | null> {
    const proof = typeof presented === 'string' ? presented : undefined;
    const pin = this.owners.provider.pin();
    const payer = pin?.billing?.subject;
    const input = {
      storage: this.ctx.storage.kv,
      env: this.env,
      ctx: this.ctx,
      owner: {
        userId: (await this.owners.sessions.owner()) ?? undefined,
        orgId: payer?.type === 'org' ? payer.id : pin?.byoc?.organizationId,
      },
      provider: this.owners.provider.kind(),
      allocationId,
      outboundId: this.owners.credentials.outboundContainerId(),
      presented: proof,
    };
    if (purpose === 'presence-runner') {
      const reason = await runtimeProxyOriginStatus(input);
      if (reason === 'verified') return { verifiedAllocationId: allocationId };
      logger
        .withFields({
          logTag: 'runtime_proxy_origin_unverified',
          sandboxId: this.sandboxId,
          reason,
        })
        .warn('Runner origin proof rejected');
      return null;
    }
    const admitted = await runtimeProxyOriginAdmitted(input);
    if (!admitted) {
      logger
        .withFields({ sandboxId: this.sandboxId, allocationId, proofPresent: proof !== undefined })
        .warn('Runtime proxy origin proof rejected');
    }
    return admitted ? {} : null;
  }

  /**
   * Binds one chat's lease with the Sandbox DO's OWN current incarnation. The upload
   * authorization asks for this when no lease is bound yet, so a paused caller can never name the
   * incarnation that gets committed.
   */
  async ensureSessionSyncLeaseForSession(sessionId: string): Promise<SessionSyncLeaseBindResult> {
    await this.initialized;
    return this.owners.sessions.leaseFor(sessionId);
  }

  async queueV1ReplayArtifactExpiry(input: {
    worktreeId: string;
    rowId: string;
    claimToken: string;
    expiresAt: number;
  }): Promise<string> {
    await this.initialized;
    return queueReplayArtifactExpiry(this.platform, this.ctx.storage, this.db, this.owners, input);
  }

  private sandboxTimers(): SandboxTimers {
    const resolved = resolveControlPlaneTimers(
      this.env as unknown as Record<string, string | undefined>
    ).sandbox;
    return this.timerOverrides === undefined ? resolved : { ...resolved, ...this.timerOverrides };
  }

  private workspaceSnapshotIdleMs(): number {
    return this.timerOverrides?.workspaceSnapshotIdleMs ?? WORKSPACE_SNAPSHOT_IDLE_MS;
  }

  // ---------------------------------------------------------------------------
  // Workspace-first runtime (`sandbox_v1`): a sandbox can exist with no chat.
  // ---------------------------------------------------------------------------

  /** Persists the admitted placement for a workspace that may have no chat. */
  async adoptWorkspace(input: {
    workspaceId: string;
    contract: 'sandbox_v1' | 'legacy_chat_workspace';
    origin: string | null;
    spec: WorkspaceSpecPayload;
  }): Promise<{ specRevision: number; spec: WorkspaceSpecPayload }> {
    await this.initialized;
    const parsed = workspaceSpecPayloadSchema.parse(input.spec);
    await this.owners.sessions.claimOwner(parsed.owner.userId);
    return this.enqueue(async () => {
      if (!workspaceMutable(this.db)) throw new Error('The workspace is deleted');
      if (
        parsed.directory !== workspaceDirectory(input.workspaceId, parsed.owner, parsed.environment)
      ) {
        logControlDiagnostic('sandbox_v1_adopt_refused', {
          sandboxId: this.sandboxId,
          workspaceId: input.workspaceId,
          reason: 'directory_mismatch',
        });
        throw new Error('The workspace directory does not match its identity');
      }
      try {
        const record = adoptWorkspaceSpec(this.db, {
          workspaceId: input.workspaceId,
          contract: input.contract,
          origin: input.origin,
          spec: parsed,
        });
        logControlDiagnostic('sandbox_v1_workspace_adopted', {
          sandboxId: this.sandboxId,
          workspaceId: record.workspaceId,
          contract: record.contract,
          mode: record.spec.mode,
          specRevision: record.specRevision,
        });
        return { specRevision: record.specRevision, spec: record.spec };
      } catch (error) {
        if (error instanceof WorkspaceSpecConflictError) {
          logControlDiagnostic(
            'sandbox_v1_adopt_refused',
            {
              sandboxId: this.sandboxId,
              workspaceId: input.workspaceId,
              reason: 'workspace_conflict',
            },
            'warn'
          );
        }
        throw error;
      }
    });
  }

  /** Starts one durable process; nothing streams until the caller credits it. */
  async startWorkspaceProcess(
    input: Parameters<WorkspaceProcesses['start']>[0]
  ): ReturnType<WorkspaceProcesses['start']> {
    await this.initialized;
    return this.processes.start(input);
  }

  async signalWorkspaceProcess(
    input: Parameters<WorkspaceProcesses['signal']>[0]
  ): ReturnType<WorkspaceProcesses['signal']> {
    await this.initialized;
    return this.processes.signal(input);
  }

  async getWorkspaceProcesses(): Promise<SandboxProcessRecord[]> {
    await this.initialized;
    return this.processes.list();
  }

  async readWorkspaceProcessOutput(
    input: Parameters<WorkspaceProcesses['readOutput']>[0]
  ): ReturnType<WorkspaceProcesses['readOutput']> {
    await this.initialized;
    return this.processes.readOutput(input);
  }

  /** Runs a bounded command and returns its output. */
  async execWorkspaceCommand(
    input: Parameters<WorkspaceProcesses['exec']>[0]
  ): ReturnType<WorkspaceProcesses['exec']> {
    await this.initialized;
    return this.processes.exec(input);
  }

  async readWorkspaceFile(path: string) {
    await this.initialized;
    return this.io.readFile(path);
  }

  async writeWorkspaceFile(
    path: string,
    content: Uint8Array,
    mode?: number,
    fileMode?: 'create' | 'append'
  ) {
    await this.initialized;
    return this.io.writeFile(path, content, mode, fileMode);
  }

  async listWorkspaceFiles(path: string, cursor?: string, limit?: number) {
    await this.initialized;
    return this.io.listFiles(path, cursor, limit);
  }

  async removeWorkspacePath(path: string) {
    await this.initialized;
    return this.io.removePath(path);
  }

  /** Stops compute and keeps the workspace record and its disk identity. */
  async stopWorkspaceSandbox(): Promise<{
    stopRequested: boolean;
    error?: ControlPlaneRequestError;
  }> {
    await this.initialized;
    return stopWorkspace(this.platform, this.db, this.owners);
  }

  /**
   * The two-phase workspace preparation. It adopts the placement, starts
   * compute, journals the attempt, and dispatches `sandbox.prepare` when the
   * wrapper binds. It returns at once with the generation; the caller polls the
   * workspace record for `ready` or `failed`, matching the public `202`.
   */
  async prepareWorkspaceSandbox(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ state: 'preparing'; generation: string; specRevision: number }> {
    await this.initialized;
    const started = await startWorkspacePrepare(this.platform, this.db, this.owners, input);
    if ('error' in started) throw new WorkspaceStartRefusal(started.error);
    return started;
  }

  async prepareV1WorkspaceSandbox(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ error?: ControlPlaneRequestError }> {
    await this.initialized;
    const started = await startWorkspacePrepare(this.platform, this.db, this.owners, input);
    return 'error' in started ? { error: started.error } : {};
  }

  /**
   * Starts or resumes compute for an adopted workspace and re-establishes the
   * workspace preparation; see `wakeWorkspace`.
   */
  async wakeWorkspaceSandbox(input: {
    credentials?: SandboxPrepareCredentials;
    spec?: SandboxPrepareSpec;
  }): Promise<{ generation: string; preparing: boolean; error?: ControlPlaneRequestError }> {
    await this.initialized;
    return wakeWorkspace(this.platform, this.db, this.owners, input);
  }

  /**
   * The operator-invoked retained-disk backfill for one explicit candidate.
   * Dry run reads the same policy, evidence, provider target and installation
   * fence as apply and writes nothing. Apply commits the existing release
   * record with its retry obligation, destroys through the provider lock and
   * finishes through the existing release completion and log path.
   */
  async backfillRetainedWorkspace(
    input: RetainedDiskBackfillInput
  ): Promise<RetainedDiskBackfillResult> {
    await this.initialized;
    const parsed = retainedDiskBackfillInputSchema.parse(input);
    const candidate = parsed.candidate;
    if (parsed.mode === 'dry-run') {
      return this.platform.enqueue(
        async () => (await this.inspectRetainedDiskBackfill(candidate)).result
      );
    }

    const phase1 = await this.platform.enqueue(
      async (): Promise<
        | { blocked: RetainedDiskBackfillResult }
        | { claimed: RetainedWorkspaceRelease; disk?: RetainedDiskBackfillResult['disk'] }
      > => {
        const inspection = await this.inspectRetainedDiskBackfill(candidate);
        if (inspection.result.decision !== 'eligible' || inspection.result.blocker !== undefined) {
          return { blocked: inspection.result };
        }
        const target = inspection.target;
        if (target?.installation === undefined) {
          return {
            blocked: {
              decision: 'skipped' as const,
              blocker: 'aws_installation_mismatch' as const,
              ...(inspection.result.disk === undefined ? {} : { disk: inspection.result.disk }),
            },
          };
        }
        const now = Date.now();
        const retryAt = now + RETAINED_WORKSPACE_RELEASE_RETRY_BASE_MS;
        const claimed: RetainedWorkspaceRelease = {
          generation: target.generation,
          allocationId: target.allocationId,
          installation: target.installation,
          scheduledAt: now,
          dueAt: now,
          retryAt,
          startedAt: now,
          attempts: 1,
          graceKind: 'unattended',
          graceMs: 0,
        };
        // Persist the retry deadline before the record so an eviction after the
        // record is written still has the existing alarm obligation retry it.
        await this.platform.armBy(retryAt);
        this.owners.teardown.putRelease(claimed);
        return {
          claimed,
          ...(inspection.result.disk === undefined ? {} : { disk: inspection.result.disk }),
        };
      }
    );
    if ('blocked' in phase1) return phase1.blocked;
    const { claimed, disk } = phase1;

    const provider = this.owners.provider.adapter().retainedWorkspace;
    let outcome: 'destroyed' | 'accepted' | 'refused' | 'retryable' = 'retryable';
    let loggedFailure = false;
    if (provider === undefined) {
      logControlDiagnostic(
        'retained_workspace_release_failed',
        {
          sandboxId: this.sandboxId,
          idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
          reason: 'provider_unavailable',
        },
        'error'
      );
      loggedFailure = true;
    } else {
      try {
        outcome = await withTimeout(
          provider.destroy({
            generation: claimed.generation,
            allocationId: claimed.allocationId,
            ...(claimed.installation === undefined ? {} : { installation: claimed.installation }),
          }),
          this.platform.timers().providerStopAttemptMs,
          'Retained workspace backfill timed out'
        );
      } catch (error) {
        logControlDiagnostic(
          'retained_workspace_release_failed',
          {
            sandboxId: this.sandboxId,
            idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
            diskSizeGiB: provider.diskSizeGiB,
            ...privacySafeErrorFields(error),
          },
          'error'
        );
        loggedFailure = true;
        outcome = 'retryable';
      }
    }

    if (outcome === 'accepted') {
      logControlDiagnostic(
        'retained_workspace_release_accepted',
        {
          sandboxId: this.sandboxId,
          idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
          diskSizeGiB: provider?.diskSizeGiB,
        },
        'info'
      );
      return { decision: 'accepted', ...(disk === undefined ? {} : { disk }) };
    }
    if (outcome === 'retryable') {
      if (!loggedFailure) {
        logControlDiagnostic(
          'retained_workspace_release_failed',
          {
            sandboxId: this.sandboxId,
            idleMs: Math.max(0, Date.now() - claimed.scheduledAt),
            diskSizeGiB: provider?.diskSizeGiB,
            reason: 'retryable',
          },
          'warn'
        );
      }
      return { decision: 'retryable', ...(disk === undefined ? {} : { disk }) };
    }

    await this.platform.enqueue(async () => {
      finishRetainedWorkspaceRelease(this.platform, this.owners, claimed, outcome);
      await this.platform.reschedule().catch(error => {
        logControlDiagnostic(
          'retained_workspace_release_schedule_failed',
          {
            sandboxId: this.sandboxId,
            ...privacySafeErrorFields(error),
          },
          'warn'
        );
      });
    });
    return { decision: outcome, ...(disk === undefined ? {} : { disk }) };
  }

  /** The read-only inspection shared by the dry run and the apply pre-check. */
  private async inspectRetainedDiskBackfill(candidate: RetainedDiskBackfillCandidate): Promise<{
    result: RetainedDiskBackfillResult;
    target?: RetainedWorkspaceTarget;
  }> {
    const state = await this.owners.allocation.read();
    const workspace = readWorkspaceSpec(this.db);
    const routes = await listRoutes(this.db);
    const existingBlocker = await retainedWorkspaceReleaseBlockerFor(this.db, state);
    const deletionPending = this.owners.teardown.retained() !== undefined;
    const release = this.owners.teardown.release();
    const managedRelease: 'none' | 'scheduled' | 'in_progress' =
      release === undefined
        ? 'none'
        : release.startedAt === undefined
          ? 'scheduled'
          : 'in_progress';
    const pin = this.owners.provider.pin();
    const providerKind = this.owners.provider.kind();
    const adapter = providerKind === 'aws-ec2' ? this.owners.provider.adapter() : undefined;
    const retainedWorkspace = adapter?.retainedWorkspace;
    const byoc =
      pin?.provider === 'aws-ec2' && pin.byoc !== undefined
        ? pin.byoc.organizationId !== undefined
          ? { organizationId: pin.byoc.organizationId }
          : { userId: pin.byoc.userId }
        : null;
    const hasRetainedCapability =
      providerKind === 'aws-ec2' &&
      retainedWorkspace !== undefined &&
      retainedWorkspace.verifyInstallation !== undefined;

    let evidence: RetainedDiskBackfillEvidence | { kind: 'unavailable' };
    try {
      evidence = await this.retainedDiskBackfillEvidence({ candidate });
    } catch (error) {
      logControlDiagnostic(
        'retained_disk_backfill_evidence_read_failed',
        { errorCode: 'evidence_unavailable', ...privacySafeErrorFields(error) },
        'error'
      );
      evidence = { kind: 'unavailable' };
    }

    const sessionBound = await sessionMatchesSandbox(candidate.sessionId, candidate.sandboxId);
    const baseInput = {
      candidate,
      managedRelease,
      deletionPending,
      existingBlocker,
      providerKind,
      hasRetainedCapability,
      interactive: this.owners.teardown.interactive(),
      routes: routes.map(route => ({
        sessionId: route.spec.sessionId,
        createdOnPlatform: route.credentialSource?.createdOnPlatform,
        userId: route.credentialSource?.userId,
        orgId: route.credentialSource === null ? undefined : (route.credentialSource.orgId ?? null),
      })),
      workspaceOwner:
        workspace === null
          ? null
          : { userId: workspace.spec.owner.userId, orgId: workspace.spec.owner.orgId },
      storedOwner: await this.owners.sessions.owner(),
      byoc,
      sessionBound,
      evidence,
    };
    const preBlocker = retainedDiskBackfillPreProviderBlocker(baseInput);
    if (preBlocker !== undefined) {
      return { result: { decision: 'skipped', blocker: preBlocker } };
    }

    const targetRead =
      providerKind === 'aws-ec2' && adapter !== undefined && adapter.retainedWorkspace !== undefined
        ? await readRetainedWorkspaceTarget(adapter)
        : ({ kind: 'missing' } as const);
    if (targetRead.kind === 'error') {
      logControlDiagnostic(
        'retained_disk_backfill_provider_target_read_failed',
        { errorCode: 'provider_unavailable', ...privacySafeErrorFields(targetRead.error) },
        'error'
      );
    }
    const target = targetRead.kind === 'found' ? targetRead.target : undefined;
    let installationCheck: 'verified' | 'mismatch' | 'unavailable' | 'not_checked' = 'not_checked';
    if (
      hasRetainedCapability &&
      target !== undefined &&
      retainedWorkspace?.verifyInstallation !== undefined &&
      target.generation === candidate.generation &&
      target.allocationId === candidate.allocationId &&
      target.createdForAllocation === candidate.allocationId &&
      target.retained &&
      target.installation !== undefined
    ) {
      try {
        installationCheck = await retainedWorkspace.verifyInstallation({
          generation: target.generation,
          allocationId: target.allocationId,
          installation: target.installation,
        });
      } catch (error) {
        logControlDiagnostic(
          'retained_disk_backfill_installation_check_failed',
          { errorCode: 'aws_installation_unavailable', ...privacySafeErrorFields(error) },
          'error'
        );
        installationCheck = 'unavailable';
      }
    }
    const decision = retainedDiskBackfillPolicy({
      ...baseInput,
      target,
      targetError: targetRead.kind === 'error',
      installationCheck,
    });
    const result: RetainedDiskBackfillResult =
      decision.blocker === undefined
        ? { decision: 'eligible', ...(decision.disk === undefined ? {} : { disk: decision.disk }) }
        : {
            decision: 'skipped',
            blocker: decision.blocker,
            ...(decision.disk === undefined ? {} : { disk: decision.disk }),
          };
    return {
      result,
      ...(target === undefined ? {} : { target }),
    };
  }

  /**
   * Deletes the workspace and reports whether its runtime cleanup already completed; see
   * `deleteWorkspace`.
   */
  async deleteWorkspaceSandbox(input: {
    workspaceId: string;
    kiloUserId: string;
  }): Promise<{ deleted: true; cleanup: 'complete' | 'pending' }> {
    await this.initialized;
    return deleteWorkspace(this.platform, this.ctx.storage, this.db, this.owners, input);
  }

  async getV1WorkspaceSummary() {
    const snapshot = await this.getStatusSnapshot(null);
    return { workspace: readWorkspaceSpec(this.db), status: snapshot.status };
  }

  async patchV1WorkspaceSpec(label: string | null): Promise<boolean> {
    await this.initialized;
    return this.enqueue(
      async () => workspaceMutable(this.db) && patchWorkspaceLabel(this.db, label)
    );
  }

  /** Passive status for a workspace that may have no chat route. */
  async getWorkspaceSandboxStatus(): Promise<{
    runtime: WorkspaceRuntimeStatus;
    workspace: WorkspaceSpecRecord | null;
    persistence: 'durable' | 'ephemeral';
    processes: SandboxProcessRecord[];
  }> {
    await this.initialized;
    const snapshot = await this.getStatusSnapshot(null);
    const billing = await this.getWorkspaceBillingProjection();
    return {
      runtime: { sandbox: snapshot, billing },
      workspace: readWorkspaceSpec(this.db),
      persistence: this.owners.provider.durable() ? 'durable' : 'ephemeral',
      processes: listSandboxProcesses(this.db),
    };
  }

  private sandboxIdleTimeoutMs(state: AllocationState | null): number {
    const timers = this.sandboxTimers();
    // The workspace's own timeout wins over every origin-derived default, down
    // to the stopped state: a caller that asked for 30 minutes keeps it.
    const configured = workspaceIdleTimeoutMs(readWorkspaceSpec(this.db));
    if (state?.kind !== 'connected') return configured ?? timers.idleMs;
    const interactive = routesKeepInteractiveIdle(this.db);
    const normal = configured ?? (interactive ? timers.idleMs : timers.unattendedIdleMs);
    return Math.max(
      normal,
      this.wakeupPolicy().read(Date.now()).holdUntil - (state.lastActivityAt ?? Date.now())
    );
  }

  /**
   * Runs `work` in a log context that names this sandbox, so a record written in it, here or in
   * shared code, carries `tags.sandboxId`. A Durable Object event starts with no log context: the
   * serial queue, the alarm, fetch, the socket handlers and start each set this one.
   */
  private inLogContext<T>(work: () => T): T {
    return withLogTags({ source: 'SandboxControlV2', tags: { sandboxId: this.sandboxId } }, work);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const logged = () => this.inLogContext(task);
    const run = this.operations.tail.then(logged, logged);
    this.operations.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
