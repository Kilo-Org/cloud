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
import {
  FACTORY_EVIDENCE_ENABLED,
  listFactoryAllocationEvidence,
} from './factory-allocation-evidence.js';
import { admitScmRequest, type ScmAdmissionContext } from '../../scm-broker/admission.js';
import type { AwsEc2ByocConfiguration } from '@kilocode/worker-utils/aws-ec2';
import { resolveAwsEc2ByocConfiguration } from '../../byoc/aws-credential-resolver.js';
import type { ByocSource } from '../../byoc/owner.js';
import {
  admitScopedScmRequest,
  type ScopedScmIdentityVerification,
} from '../../scm-broker/scoped-admission.js';
import type { ControlPlaneScmForwardAdmissionResult } from '../../shared/control-plane-protocol.js';
import { z } from 'zod';
import {
  readFactoryChatClaim,
  releaseFactoryChatReservation,
  reserveFactoryChat,
  type FactoryChatReservation,
} from './factory-chat.js';
import {
  factoryStopFenceSchema,
  type FactoryStopFence,
  type FactoryStopResult,
} from '../factory-stop.js';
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
import { assertDoCapability, doCapabilityArgs } from '../../do-capability.js';
import { readCloudAgentNextSecret } from '../../secrets.js';
import { cloudAgentEnvelopeKeys, type EnvelopeKeys } from '../../kms-envelope.js';
import { type WorkspaceMcpBinding } from '../../cloud-agent-authority.js';

import { getWorkspaceStub } from '../workspace/workspace-stub.js';

import { type CloudWakeup } from '../../shared/cloud-wakeup.js';
import {
  createSandboxWakeupPolicy,
  wakeupEligibility,
  wakeupRouteEligible,
} from './wakeup-policy.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import {
  parseSandboxLaunchBearer,
  verifySandboxLaunchCredential,
} from '../../sandbox-control/credential.js';
import type { ProviderAdapter, RetainedWorkspaceTarget } from '../../sandbox-control/provider.js';
import {
  type StartupFailureCode,
  type StartupFailureDiagnostic,
} from '../../sandbox-control/startup-failure.js';

import {
  networkSecretAwsParameters,
  readWorkspaceNetworkSecretGrants,
  deleteNetworkSecretSnapshot,
} from './network-secret-snapshot.js';
import {
  networkSecretInfrastructureUrls,
  type NetworkSecretGrant,
} from '../../network-secrets/grants.js';

import {
  admitNetworkSecretCredential,
  admitNetworkSecretCredentials,
  matchNetworkSecret,
  networkSecretBatchFailure,
  openNetworkSecretEnvelope,
} from '../../network-secrets/admission.js';
import {
  beginNetworkSecretBatch,
  expandNetworkSecretBatchOutcomes,
} from '../../network-secrets/batch.js';
import { mapWithKmsConcurrency } from '@kilocode/encryption';
import {
  resolvedNetworkSecretSchema,
  type NetworkSecretBatchResolution,
  type NetworkSecretResolution,
} from '../../network-secrets/contract.js';
import { parseControlPlaneCredential } from '../../shared/control-plane-credential.js';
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
import {
  bindWithinDeadline,
  type SessionSyncLeaseBindResult,
} from '../../session-sync-hosted-lease.js';
import { logger, withLogTags } from '../../logger.js';
import type { PreviewTunnelDemandResult } from '../../preview-tunnel/tunnel-demand.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import {
  resolveRuntimeHandleIssuer,
  RuntimeHandleVerificationUnavailable,
  runtimeHandleVerificationMethod,
  sameRuntimeProxyControlBinding,
  runtimeProxyClaimsMatchFence,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleWithSecret,
} from '../../runtime-credential-proxy.js';
import {
  acceptedHandleIssuerLocator,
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
  hasAnyRoute,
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
import { createWorkspaceScm } from './workspace-scm.js';
import {
  resolveWorkspaceScmCredential,
  workspaceScmClaims,
  type WorkspaceScmGrant,
} from './workspace-scm-grant.js';
import {
  createLaunchState,
  ensureCompute,
  reconcileLaunch,
  WorkspaceStartRefusal,
} from './launch.js';
import { applyAllocationEvent, createAllocation } from './allocation-events.js';
import { createWorkspaceLeaseState, previewWorkspaceComputeAdmission } from './workspace-lease.js';
import {
  createWorkspaceStopState,
  beginFactoryWorkspaceStop,
  beginWorkspaceLeaseStop,
  factoryStopTargetSettled,
  FACTORY_EXPLICIT_STOP_PREFIX,
  requestFactoryAllocationStop,
  stopWorkspace,
} from './workspace-stop.js';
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
} from './wrapper-frames.js';
import {
  armSandboxAlarm,
  armSandboxAlarmBy,
  runSandboxAlarm,
  type SandboxAlarmBackoff,
} from './sandbox-alarm.js';
import { initializeStorage } from './storage-init.js';
import {
  hasPreviewWorkspaceBinding,
  resolvePreviewTarget,
  type PreviewSandboxScope,
  type PreviewTargetResult,
} from './preview-target.js';
import { type SandboxStatusSnapshot } from '../../shared/sandbox-status.js';
import {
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
  readWorkspaceSpecPolicy,
  requiresExactWorkspaceStop,
  workspaceEnvironmentId,
  requiresSandboxV1,
  workspaceMutable,
  workspaceSpecPayloadSchema,
  patchWorkspaceLabel,
  type WorkspaceSpecPayload,
  type WorkspaceSpecRecord,
} from './workspace-spec.js';
import {
  flushSandboxProcessOutputs,
  listSandboxProcesses,
  waitForSandboxProcessOutputFlush,
  type SandboxProcessListRecord,
  type SandboxProcessSummaryRecord,
  type SandboxProcessRecord,
} from './sandbox-processes.js';
import { V1Terminals } from './v1-terminals.js';
import { networkSecretEnvironment } from '../../network-secrets/grants.js';
import { WorkspaceIo } from './workspace-io.js';
import {
  createWorkspacePrepareState,
  startWorkspacePrepare,
  wakeWorkspace,
} from './workspace-prepare.js';
import { readWorkspacePrepareGrant } from './workspace-grant.js';
import {
  canScheduleRetainedWorkspaceDeletion,
  commitRetainedWorkspaceRelease,
  createWorkspaceTeardownState,
  deleteWorkspace,
  deleteWorktree,
  markRetainedWorkspaceReleaseScheduleRetry,
  readRetainedWorkspaceReleaseTarget,
  readRetainedWorkspaceTarget,
  recordRetainedWorkspaceDeletion,
  retainedWorkspaceReleaseScheduleReady,
  sameRetainedAllocation,
  scheduleRetainedWorkspaceDeletionCleanup,
} from './workspace-teardown.js';
import {
  createSharedWorktreeChanges,
  worktreeSubscriberKey,
  type SharedWorktreeChangesInput,
} from './worktree-changes.js';
import type {
  GetWorktreeChangesOutput,
  GetWorktreeFileOutput,
} from '@kilocode/worker-utils/cloud-agent-worktree-changes';
import type { WorktreeRecovery } from '../../shared/worktree-changes-wire.js';
import type {
  WorktreeChangeStates,
  WorktreeChangesRefreshRequest,
  WorktreeChangesRefreshResult,
} from '../session/worktree-changes.js';
import type { WorktreeChangesContext } from '../../sandbox-session/worktree-changes.js';

import { createProviderAdapter, type StoredProviderPin } from './provider-adapters.js';
import type { admitWorkspaceCompute } from '../../v1/admission.js';
import { validateProviderHello } from './provider-lifecycle.js';
import { providerSupports } from '@kilocode/worker-utils/sandbox-provider-capabilities';
import {
  createPendingRequests,
  decodeWrapperMessage,
  requestKilo,
  requestTerminal,
  requestWorktreeCapture,
  requestWorktreeGit,
  resolveControlReply,
  scanPreviewServices,
  type DecodedWrapperMessage,
} from './control-requests.js';
import { isRecord } from '../../shared/kilo-event.js';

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

function isSandboxDataFrameMessage(decoded: DecodedWrapperMessage): boolean {
  if (!decoded.ok || !isRecord(decoded.value)) return false;
  return (
    decoded.value.type === 'sandbox.process.output' || decoded.value.type === 'sandbox.file.data'
  );
}

type WorkspaceNetworkSecretBatchOutcome = NetworkSecretBatchResolution | { fallback: true };

type SessionAdmissionBase = {
  serial: <T>(operation: () => Promise<T>) => Promise<T>;
};

type SessionAdmissionContext = Omit<ScmAdmissionContext, 'available' | 'identityBinding'>;

function sessionNetworkSecretAdmissionDependencies(
  base: SessionAdmissionBase,
  readContext: () => Promise<SessionAdmissionContext>,
  outboundContainerId: string
) {
  return {
    serial: base.serial,
    grantAdmitted: hasRuntimeCredentialProxy,
    readContext: async () => ({
      ...(await readContext()),
      available: true,
      identityBinding: '',
    }),
    authenticate: async (context: ScmAdmissionContext) =>
      context.outboundContainerId === outboundContainerId
        ? { ok: true as const, isCurrent: () => true }
        : { ok: false as const, status: 403 as const, code: 'invalid_identity' },
  };
}

export class SandboxControlV2 extends DurableObject<Env> {
  static {
    /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
    markRetryable(
      this.prototype.getAllocationState,
      this.prototype.getWorkspaceSnapshotRecovery,
      this.prototype.getWrapperId,
      this.prototype.getFactoryChatClaim,
      this.prototype.readFactoryAllocationEvidence,
      this.prototype.listWorkspaceArtifacts,
      this.prototype.getWorkspaceArtifact,
      this.prototype.previewTarget,
      this.prototype.getAcceptedHandleIssuerLocator,
      this.prototype.workspaceNetworkSecretPins,
      this.prototype.getSavedWorktreeChanges,
      this.prototype.getSavedWorktreeFile
    );
    /* oxlint-enable typescript/unbound-method */
  }

  readonly sandboxId = this.ctx.id.name ?? this.ctx.id.toString();
  private readonly db = drizzle(this.ctx.storage, { logger: false });
  private readonly platform: Platform;
  private readonly alarmBackoff: SandboxAlarmBackoff = new Map();
  private readonly io: WorkspaceIo;
  private readonly processes: WorkspaceProcesses;
  private readonly terminals: V1Terminals;
  /** The owners plus the process and file APIs, which are built from the owners. */
  private readonly allOwners: typeof this.owners & {
    io: WorkspaceIo;
    processes: WorkspaceProcesses;
  };
  private readonly initialized: Promise<void>;
  /** Set once the cold-start initialization reconcile has finished; consumed by the next alarm. */
  private coldStartReconcilePending = false;
  private readonly operations: { tail: Promise<unknown> } = { tail: Promise.resolve() };
  /** Bumped on every wrapper or Session-DO-driven policy mutation. */
  private wakeupRevision = 0;
  /** Drops results from a reconcile that a newer reconcile has superseded. */
  private wakeupReconcileRun = 0;
  /**
   * One queue for the AWS EC2 workspace storage this object owns. The provider
   * adapters are created per allocation and their own locks are not shared, so
   * a reserve and a teardown would otherwise interleave on the same record.
   */
  private providerStorageQueue: Promise<unknown> = Promise.resolve();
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
        mcpGrantIssueMs?: number;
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
   * Builds the adapter for a provider pin. Tests install a fake through `installFakeProvider`,
   * which also replaces the adapter the sandbox already serves.
   */
  providerFor: (pin: StoredProviderPin) => ProviderAdapter = pin =>
    createProviderAdapter(pin, {
      env: this.env,
      ctx: this.ctx,
      sandboxId: this.sandboxId,
      operationStorage: this.ctx.storage,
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
        mcpGrantIssueMs: () => this.timerOverrides?.mcpGrantIssueMs,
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
    workspaceScm: createWorkspaceScm(this.db, {
      platform: (): Platform => this.platform,
      env: (): Env => this.env,
      provider: (): AgentSandboxProvider => this.owners.provider.kind(),
      outboundContainerId: (): string | null => this.owners.credentials.outboundContainerId(),
      membership: (userId, organizationId) =>
        this.organizationMembershipFor(userId, organizationId),
      allocation: (): Promise<AllocationState> => this.owners.allocation.read(),
      issueMs: (): number => this.workspaceScmIssueMs(),
    }),
    wakeup: {
      earlyCapture: () => this.wakeupPolicy().read(Date.now()).earlyCapture,
      snapshotIdleMs: () => this.snapshotIdleForWakeup(),
      eligibility: (route: RouteRecord, socket: WebSocket) => this.wakeupEligibility(route, socket),
      apply: (sessionId: string, orgId: string | undefined, wakeup: CloudWakeup) => {
        this.bumpWakeupRevision();
        this.wakeupPolicy().apply(sessionId, orgId, wakeup);
      },
      end: (sessionId: string, id: string) => {
        this.bumpWakeupRevision();
        this.wakeupPolicy().end(sessionId, id);
      },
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
      dispatch: (event, commit) =>
        commit === undefined
          ? applyAllocationEvent(this.platform, this.ctx.storage, this.db, this.allOwners, event)
          : applyAllocationEvent(
              this.platform,
              this.ctx.storage,
              this.db,
              this.allOwners,
              event,
              commit
            ),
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
    // Process settlement must be reachable from every owner path, including I/O activity that can
    // trigger a lease stop. The shared record is filled before any method can observe it.
    const allOwners = { ...this.owners } as typeof this.owners & {
      io: WorkspaceIo;
      processes: WorkspaceProcesses;
    };
    this.io = new WorkspaceIo(this.platform, this.db, allOwners);
    this.processes = new WorkspaceProcesses(this.platform, this.db, {
      ...this.owners,
      io: this.io,
    });
    allOwners.io = this.io;
    allOwners.processes = this.processes;
    this.terminals = new V1Terminals({
      supported: async () => {
        const socket = this.owners.wrapper.bound(await this.owners.allocation.read());
        if (socket === null) return null;
        return this.owners.wrapper.runsTerminals(socket);
      },
      request: frame => this.io.request(frame),
      environment: () => {
        const grants = this.owners.workspace.networkSecretGrants();
        return grants === undefined ? undefined : networkSecretEnvironment(grants);
      },
    });
    this.allOwners = allOwners;
    this.initialized = ctx.blockConcurrencyWhile(() =>
      this.inLogContext(async () => {
        await initializeStorage(this.platform, this.ctx.storage, this.db, this.allOwners);
        await this.reconcileWakeups();
        // `blockConcurrencyWhile` gates external events until initialization resolves, so no
        // policy mutation can race this reconcile. Credit the first alarm with it regardless of
        // any revision bumps the reconcile itself caused; later mutations clear the credit.
        this.coldStartReconcilePending = true;
      })
    );
    ctx.waitUntil(
      this.initialized.then(() =>
        this.inLogContext(() =>
          reconcileLaunch(this.platform, this.ctx.storage, this.db, this.allOwners)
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
    await ensureCompute(this.platform, this.db, this.allOwners, input);
  }

  /** Passive read of the allocation: it never probes the provider or the wrapper. */
  async getAllocationState(): Promise<AllocationView> {
    await this.initialized;
    return this.allocationView(await this.owners.allocation.read());
  }

  async stopFactoryAllocation(input: FactoryStopFence): Promise<FactoryStopResult> {
    await this.initialized;
    const fence = factoryStopFenceSchema.parse(input);
    return this.enqueue(async () => {
      const workspace = readWorkspaceSpec(this.db);
      const claim = readFactoryChatClaim(this.ctx.storage.kv);
      if (
        fence.sandboxId !== this.platform.sandboxId ||
        !isSandboxV1Workspace(workspace) ||
        workspace?.spec.factoryGrantId !== fence.grantId ||
        claim?.grantId !== fence.grantId ||
        claim.sessionId !== fence.sessionId ||
        claim.kiloSessionId !== fence.kiloSessionId
      )
        return 'not_owned';
      return requestFactoryAllocationStop(
        this.platform,
        this.ctx.storage,
        this.db,
        this.allOwners,
        fence
      );
    });
  }

  async stopFactoryWorkspace(input: {
    grantId: string;
    keyHash: string;
  }): Promise<FactoryStopResult> {
    const { grantId, keyHash } = z
      .strictObject({ grantId: z.uuid(), keyHash: z.hash('sha256') })
      .parse(input);
    return this.stopExactWorkspace(grantId, keyHash);
  }

  async stopIsolatedRepositoryWorkspace(keyHash: string): Promise<FactoryStopResult> {
    return this.stopExactWorkspace(undefined, z.hash('sha256').parse(keyHash));
  }

  private async stopExactWorkspace(
    grantId: string | undefined,
    keyHash: string
  ): Promise<FactoryStopResult> {
    await this.initialized;
    return this.enqueue(async () => {
      const workspace = readWorkspaceSpec(this.db);
      if (
        !isSandboxV1Workspace(workspace) ||
        workspace?.desiredState === 'deleted' ||
        (grantId === undefined
          ? workspace?.spec.repositoryPolicy !== 'isolated-read-only'
          : workspace?.spec.factoryGrantId !== grantId)
      )
        return 'not_owned';
      const state = await this.owners.allocation.read();
      const storage = this.ctx.storage.kv;
      const key = FACTORY_EXPLICIT_STOP_PREFIX + keyHash;
      const value = storage.get(key);
      const receipt =
        value === undefined
          ? undefined
          : z.strictObject({ allocationId: z.string().nullable() }).parse(value);
      const allocationId = receipt ? receipt.allocationId : state.allocationId;
      if (
        !receipt &&
        allocationId === null &&
        (this.owners.launch.busy() || state.unconfirmedProviderRef !== null)
      )
        return 'pending';
      if (!receipt) storage.put(key, { allocationId });
      if (allocationId !== null && state.allocationId === allocationId) {
        if (workspace?.spec.factoryGrantId !== undefined) {
          await beginFactoryWorkspaceStop(this.platform, this.db, this.allOwners, allocationId);
        } else if (state.kind !== 'stopping') {
          await beginWorkspaceLeaseStop(this.platform, this.db, this.allOwners, allocationId);
        }
        return 'pending';
      }
      return factoryStopTargetSettled(storage, state, allocationId, receipt?.allocationId)
        ? 'confirmed'
        : 'pending';
    });
  }

  async readFactoryAllocationEvidence(after?: string) {
    await this.initialized;
    const cursor = z.uuid().optional().parse(after);
    return this.enqueue(async () => {
      const workspace = readWorkspaceSpec(this.db);
      if (!requiresExactWorkspaceStop(workspace)) return null;
      return {
        workspaceId: workspace.workspaceId,
        trackedFromAdoption: this.ctx.storage.kv.get(FACTORY_EVIDENCE_ENABLED) === true,
        fenced: workspace.desiredState === 'deleted' || this.owners.stop.factoryGrantDenied(),
        launchPending: this.owners.launch.busy(),
        allocations: listFactoryAllocationEvidence(this.ctx.storage.kv, cursor),
      };
    });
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
        this.allOwners,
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

  /**
   * The first rollout stage covers the calls that drive a running turn: `deliver`, `abort`,
   * `answer` and `release`. The other RPCs still trust any caller that can bind this namespace.
   * They must verify a capability too before a missing one can be refused.
   */
  private authorizeCall(method: string, capability: string | undefined): void {
    assertDoCapability(this.env, 'SandboxControl', method, this.ctx.id.name, capability);
  }

  async deliver(
    payload: ControlPlaneDeliverPayload,
    capability?: string
  ): Promise<ControlPlaneDeliverResult> {
    this.authorizeCall('deliver', capability);
    await this.initialized;
    const parsed = controlPlaneDeliverPayloadSchema.parse(payload);
    return this.enqueue(() =>
      runDeliver(this.platform, this.ctx.storage, this.db, this.allOwners, parsed)
    );
  }

  private wakeupEligibility(
    route: RouteRecord,
    socket: WebSocket
  ): ControlPlaneRouteSpec['cloudWakeup'] {
    if (readWorkspaceSpec(this.db)?.spec.repositoryPolicy === 'isolated-read-only')
      return undefined;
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

  private wakeupPolicyInstance?: ReturnType<typeof createSandboxWakeupPolicy>;

  private wakeupPolicy() {
    return (this.wakeupPolicyInstance ??= createSandboxWakeupPolicy(orgId =>
      isCloudWakeupEnabledForOrg(this.env, orgId)
    ));
  }

  private bumpWakeupRevision(): void {
    this.wakeupRevision += 1;
    this.coldStartReconcilePending = false;
  }

  private wakeupRouteReconcileEligible(route: RouteRecord): boolean {
    return (
      route.state !== 'failed' &&
      wakeupRouteEligible({
        env: this.env,
        sandboxId: this.sandboxId,
        provider: this.owners.provider.kind(),
        route,
      })
    );
  }

  /**
   * Reconciles the in-memory wakeup projections with each chat's canonical Session DO wakeup.
   * Failed or timed-out reads keep the last-known projection; only a successful canonical read
   * confirms removal. Policy mutations are serialized through `enqueue`, and results from reads
   * that raced a newer mutation or reconcile run are dropped.
   */
  private async reconcileWakeups(): Promise<void> {
    try {
      const policy = this.wakeupPolicy();
      const revision = this.wakeupRevision;
      const run = ++this.wakeupReconcileRun;
      const routes = await listRoutes(this.db);
      const routeBySession = new Map(routes.map(route => [route.sessionId, route]));
      const sessionIds = new Set([...policy.sessionIds(), ...routeBySession.keys()]);
      const eligible: Array<{ sessionId: string; orgId: string }> = [];
      const ineligible: string[] = [];
      for (const sessionId of sessionIds) {
        const route = routeBySession.get(sessionId);
        const orgId = route?.credentialSource?.orgId;
        if (orgId === undefined || !route || !this.wakeupRouteReconcileEligible(route)) {
          ineligible.push(sessionId);
          continue;
        }
        eligible.push({ sessionId, orgId });
      }
      if (ineligible.length > 0) {
        await this.enqueue(async () => {
          if (this.wakeupRevision !== revision || this.wakeupReconcileRun !== run) return;
          for (const sessionId of ineligible) {
            const route = await readRoute(this.db, sessionId);
            if (route !== null && this.wakeupRouteReconcileEligible(route)) continue;
            policy.apply(sessionId, null, null);
          }
        });
      }
      if (eligible.length === 0) return;
      const ownerId = await this.owners.sessions.owner().catch(() => null);
      if (ownerId === null) return;
      const items: Array<{
        sessionId: string;
        orgId: string;
        getWakeup: () => Promise<CloudWakeup | null>;
      }> = [];
      for (const entry of eligible) {
        const peer = this.owners.sessions.peer(ownerId, entry.sessionId);
        if (!peer?.getWakeup) continue;
        items.push({
          ...entry,
          getWakeup: () => {
            if (!peer.getWakeup) throw new Error('Session wakeup read unavailable');
            return peer.getWakeup();
          },
        });
      }
      const timeoutMs = this.sandboxTimers().sessionNotifyDeadlineMs;
      await bindWithinDeadline({
        items,
        deadlineAt: Date.now() + timeoutMs,
        bind: async ({ sessionId, orgId, getWakeup }, remainingMs) => {
          try {
            const wakeup = await withTimeout(
              getWakeup(),
              remainingMs,
              'Canonical wakeup refresh timed out'
            );
            await this.enqueue(async () => {
              if (this.wakeupRevision !== revision || this.wakeupReconcileRun !== run) return;
              const route = await readRoute(this.db, sessionId);
              if (
                route === null ||
                route.credentialSource?.orgId !== orgId ||
                !this.wakeupRouteReconcileEligible(route)
              ) {
                policy.apply(sessionId, null, null);
                return;
              }
              policy.apply(sessionId, orgId, wakeup);
            });
          } catch {
            // Retain the last-known projection and retry on a later refresh.
          }
        },
      });
    } catch {
      // A refresh failure must never block the alarm or a caller's idle decision.
    }
  }

  async endWakeup(sessionId: string, id: string): Promise<void> {
    await this.initialized;
    await this.enqueue(async () => {
      this.bumpWakeupRevision();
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

  async abort(
    payload: ControlPlaneSessionRefPayload,
    capability?: string
  ): Promise<ControlPlaneDispatchResult> {
    this.authorizeCall('abort', capability);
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
      await this.platform.dispatch({
        type: 'stop-requested',
        at: Date.now(),
        reason: 'preparation_cancelled',
      });
      return { stopEpoch: stop.epoch, stopAt: stop.at };
    });
  }

  async answer(
    payload: ControlPlaneAnswerPayload,
    capability?: string
  ): Promise<ControlPlaneDispatchResult> {
    this.authorizeCall('answer', capability);
    await this.initialized;
    const parsed = controlPlaneAnswerPayloadSchema.parse(payload);
    return this.enqueue(async () => {
      if (parsed.factory) {
        const workspace = readWorkspaceSpec(this.db);
        const claim = readFactoryChatClaim(this.ctx.storage.kv);
        const route = await readRoute(this.db, parsed.sessionId);
        if (
          parsed.reply.action === 'permission' ||
          workspace?.spec.factoryGrantId !== parsed.factory.grantId ||
          claim?.grantId !== parsed.factory.grantId ||
          claim.sessionId !== parsed.sessionId ||
          claim.kiloSessionId !== route?.spec.kiloSessionId ||
          route.attemptId !== parsed.factory.attemptId ||
          route.state !== 'ready'
        )
          return 'not_connected';
      }
      return dispatchToWrapper(
        this.platform,
        this.db,
        this.owners,
        {
          type: 'session.answer',
          sessionId: parsed.sessionId,
          reply: parsed.reply,
          ...(parsed.factory ? { factory: true as const } : {}),
        },
        parsed.factory?.allocationId
      );
    });
  }

  async release(payload: ControlPlaneReleasePayload, capability?: string): Promise<void> {
    this.authorizeCall('release', capability);
    await this.initialized;
    const parsed = controlPlaneReleasePayloadSchema.parse(payload);
    if (parsed.reason !== 'standalone_session_deleted') {
      const prepared = await this.enqueue(async () => {
        const retired = await retireRoute(
          this.platform,
          this.ctx.storage,
          this.db,
          this.allOwners,
          parsed.sessionId
        );
        // A release that retires no route is not a session detachment: credential
        // recovery and access revocation also call this, and a stopped workspace
        // with no route must not start the cleanup timer.
        if (!retired) return null;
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
          const current = await this.owners.allocation.read();
          if (!(await retainedWorkspaceReleaseScheduleReady(this.db, this.allOwners, current))) {
            await this.platform.reschedule(current);
            return null;
          }
          return {
            allocation: { kind: current.kind, allocationId: current.allocationId },
            diskAllocationId: readWorkspaceSnapshotAllocation(this.db)?.allocationId ?? null,
          };
        } catch (error) {
          logControlDiagnostic(
            'retained_workspace_release_schedule_failed',
            {
              sandboxId: this.sandboxId,
              errorName: error instanceof Error ? error.name : 'unknown',
            },
            'warn'
          );
          return null;
        }
      });
      if (prepared === null) return;
      let disk: RetainedWorkspaceTarget | undefined;
      try {
        // Read the provider target off the serial queue, bounded by the stop timer.
        disk = await readRetainedWorkspaceReleaseTarget(this.platform, this.allOwners);
      } catch (error) {
        logControlDiagnostic(
          'retained_workspace_release_schedule_failed',
          {
            sandboxId: this.sandboxId,
            errorName: error instanceof Error ? error.name : 'unknown',
          },
          'warn'
        );
        // The route is already retired, so persist a durable retry marker and
        // rearm from the current state. A rearm failure must not fail a release
        // whose route is gone.
        try {
          await this.enqueue(async () => {
            const current = await this.owners.allocation.read();
            if (await retainedWorkspaceReleaseScheduleReady(this.db, this.allOwners, current)) {
              await markRetainedWorkspaceReleaseScheduleRetry(
                this.platform,
                this.allOwners,
                (this.owners.teardown.releaseScheduleRetry()?.attempts ?? 0) + 1
              );
            }
            await this.platform.reschedule(current);
          });
        } catch (rearmError) {
          logControlDiagnostic(
            'retained_workspace_release_schedule_failed',
            {
              sandboxId: this.sandboxId,
              errorName: rearmError instanceof Error ? rearmError.name : 'unknown',
              phase: 'rearm',
            },
            'warn'
          );
        }
        return;
      }
      await this.enqueue(async () => {
        try {
          const current = await this.owners.allocation.read();
          const allocationUnchanged = sameRetainedAllocation(prepared.allocation, current);
          // A wake or replacement allocation may have moved the state while the
          // provider read ran. Only commit the release against the state that
          // passed the readiness check, and only for a disk that belongs to the
          // recorded allocation when that allocation is known.
          const diskBelongsToAllocation =
            prepared.allocation.allocationId === null ||
            disk?.allocationId === prepared.allocation.allocationId;
          const committed =
            disk !== undefined && allocationUnchanged && diskBelongsToAllocation
              ? await commitRetainedWorkspaceRelease(
                  this.platform,
                  this.db,
                  this.allOwners,
                  current,
                  disk,
                  prepared.diskAllocationId
                )
              : false;
          if (
            !committed &&
            disk !== undefined &&
            (await retainedWorkspaceReleaseScheduleReady(this.db, this.allOwners, current))
          ) {
            // A state change raced the target read; keep a durable retry so the
            // release is scheduled from a fresh provider read.
            await markRetainedWorkspaceReleaseScheduleRetry(
              this.platform,
              this.allOwners,
              (this.owners.teardown.releaseScheduleRetry()?.attempts ?? 0) + 1
            );
          }
          await this.platform.reschedule(current);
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
      });
      return;
    }

    const prepared = await this.enqueue(async () => {
      await retireRoute(this.platform, this.ctx.storage, this.db, this.allOwners, parsed.sessionId);
      deleteNetworkSecretSnapshot(this.db, parsed.sessionId);
      const sandboxClass = classifySandboxId(this.sandboxId);
      if (sandboxClass === 'shared' || sandboxClass === 'legacy-shared') return null;
      if (hasAnyRoute(this.db)) return null;
      const allocation = await this.owners.allocation.read();
      return {
        allocation: { kind: allocation.kind, allocationId: allocation.allocationId },
        diskAllocationId: readWorkspaceSnapshotAllocation(this.db)?.allocationId ?? null,
        readTarget: canScheduleRetainedWorkspaceDeletion(this.allOwners),
      };
    });
    if (prepared === null) return;
    await scheduleRetainedWorkspaceDeletionCleanup(
      this.platform,
      this.ctx.storage,
      this.db,
      this.allOwners,
      prepared
    );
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
    const prepared = await this.enqueue(async () => {
      const owner = this.routeWorkspaceSnapshotIdentity(await readRoute(this.db, parsed.sessionId));
      if (owner === null) return null;
      const recovery = readWorkspaceSnapshotAllocation(this.db);
      if (recovery?.owner.workspaceId !== owner.workspaceId || recovery.recovery === undefined)
        return null;
      const allocation = await this.owners.allocation.read();
      deleteWorkspaceSnapshot(this.db, owner.workspaceId, 'user_removed', parsed.sessionId);
      // The explicit action is also the recovery acknowledgement: a later start
      // must not keep offering "Start fresh" for the discarded snapshot.
      this.owners.snapshots.fence('user_removed', parsed.sessionId);
      const disk = readWorkspaceSnapshotAllocation(this.db);
      if (disk !== undefined)
        writeWorkspaceSnapshotAllocation(this.db, discardedWorkspaceDisk(disk));
      return {
        owner,
        recoveryAllocationId: recovery.recovery.allocationId,
        expectedAllocation: { kind: allocation.kind, allocationId: allocation.allocationId },
        expectedDiskAllocationId: disk?.allocationId,
        readTarget: canScheduleRetainedWorkspaceDeletion(this.allOwners),
      };
    });
    if (prepared === null) return { success: true };
    let target: RetainedWorkspaceTarget | undefined;
    let targetReadFailed = false;
    if (prepared.readTarget) {
      try {
        // Read the provider target off the serial queue, bounded by the stop timer.
        target = await readRetainedWorkspaceTarget(this.platform, this.allOwners);
      } catch (error) {
        targetReadFailed = true;
        logControlDiagnostic(
          'retained_workspace_deletion_schedule_failed',
          {
            sandboxId: this.sandboxId,
            errorName: error instanceof Error ? error.name : 'unknown',
          },
          'warn'
        );
      }
    }
    await this.enqueue(async () => {
      const state = await this.owners.allocation.read();
      if (targetReadFailed) {
        // Preserve the pre-split behavior: without the disk identity, do not
        // stop the failed allocation as though its disk were queued.
        await this.platform.reschedule(state);
        return;
      }
      const route = await readRoute(this.db, parsed.sessionId);
      const owner = this.routeWorkspaceSnapshotIdentity(route);
      const stateUnchanged =
        sameRetainedAllocation(prepared.expectedAllocation, state) ||
        (state.kind === 'stopped' &&
          state.allocationId === null &&
          prepared.expectedAllocation.allocationId === prepared.recoveryAllocationId);
      const routeUnchanged =
        route !== null &&
        route.state !== 'preparing' &&
        route.state !== 'ready' &&
        owner !== null &&
        sameWorkspaceSnapshotIdentity(prepared.owner, owner);
      const currentDisk = readWorkspaceSnapshotAllocation(this.db);
      const diskRecordUnchanged =
        prepared.expectedDiskAllocationId === undefined
          ? currentDisk === undefined
          : currentDisk !== undefined &&
            currentDisk.allocationId === prepared.expectedDiskAllocationId &&
            currentDisk.recovery === undefined &&
            currentDisk.restore === undefined &&
            currentDisk.prepared !== true &&
            currentDisk.retainedAllocationId === undefined;
      const allocationIsRecoveryOrStopped =
        state.allocationId === null || state.allocationId === prepared.recoveryAllocationId;
      if (
        !stateUnchanged ||
        !routeUnchanged ||
        !diskRecordUnchanged ||
        !allocationIsRecoveryOrStopped
      ) {
        // A new allocation, route or snapshot changed the workspace while the
        // provider read ran; do not stop it or queue another disk for deletion.
        await this.platform.reschedule(state);
        return;
      }
      if (target !== undefined) {
        // The disk target must name the failed allocation: a newer allocation
        // may have taken the generation while the provider read ran.
        if (target.allocationId !== prepared.recoveryAllocationId) {
          await this.platform.reschedule(state);
          return;
        }
        recordRetainedWorkspaceDeletion(this.allOwners, target);
      }
      // The sandbox that failed the restore must not be adopted by the next
      // start; Start fresh promises a new sandbox.
      if (prepared.recoveryAllocationId === state.allocationId) {
        await this.platform.dispatch({
          type: 'stop-requested',
          at: Date.now(),
          reason: 'workspace_setup_failed',
        });
        return;
      }
      await this.platform.reschedule(state);
    });
    return { success: true };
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
    return deleteWorktree(this.platform, this.ctx.storage, this.db, this.allOwners, input);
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

  async getSavedWorktreeChanges(worktreeId: string): Promise<GetWorktreeChangesOutput> {
    await this.initialized;
    return { snapshot: this.worktreeChanges.getSavedSnapshot(worktreeId) };
  }

  async getSavedWorktreeFile(worktreeId: string, query: unknown): Promise<GetWorktreeFileOutput> {
    await this.initialized;
    return this.worktreeChanges.getSavedFile(worktreeId, query);
  }

  async refreshWorktreeChanges(
    input: SharedWorktreeChangesInput,
    request?: WorktreeChangesRefreshRequest
  ): Promise<WorktreeChangesRefreshResult> {
    await this.initialized;
    this.subscribeToWorktreeChanges(input.context);
    return this.worktreeChanges.refresh(input, request);
  }

  async getWorktreeRecovery(
    input: SharedWorktreeChangesInput
  ): Promise<WorktreeRecovery | undefined> {
    await this.initialized;
    if (readWorkspaceSpec(this.db)?.spec.repositoryPolicy === 'isolated-read-only')
      return undefined;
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
    const environmentId = workspaceEnvironmentId(workspace?.spec);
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
    if (workspace?.spec.repositoryPolicy === 'isolated-read-only') return { status: 'not_running' };
    const workspaceOwned = workspace !== null && isSandboxV1Workspace(workspace);
    const allocation = await this.owners.allocation.read();
    if (workspaceOwned) {
      if (
        workspace.workspaceId !== scope.scopeId ||
        workspace.spec.owner.userId !== scope.ownerId ||
        workspace.spec.owner.orgId !== scope.organizationId ||
        workspace.desiredState !== 'ready' ||
        !(
          await previewWorkspaceComputeAdmission(
            this.platform,
            this.db,
            this.owners,
            allocation.allocationId
          )
        ).ok
      )
        return { status: 'not_running' };
    } else if (!hasPreviewWorkspaceBinding(await listRoutes(this.db), scope)) {
      return { status: 'not_running' };
    }
    const current = workspaceOwned ? await this.owners.allocation.read() : allocation;
    if (workspaceOwned && (current.kind !== 'connected' || current.allocationId === null)) {
      return { status: 'not_running' };
    }
    const target = resolvePreviewTarget({
      allocationKind: current.kind,
      allocationId: current.allocationId,
      providerRef: current.providerRef,
      provider: this.owners.provider.kind(),
      logicalSandboxId: this.sandboxId,
    });
    return workspaceOwned && target.status === 'ok' && current.allocationId !== null
      ? { ...target, allocationGeneration: current.allocationId }
      : target;
  }

  /**
   * PreviewTunnel DO -> Sandbox DO. Asks the bound wrapper to open its preview
   * tunnel. A passive read and one frame: no queue, alarm, lease or activity,
   * so preview traffic never keeps a sandbox alive.
   */
  async requestPreviewTunnel(allocationId: string): Promise<PreviewTunnelDemandResult> {
    await this.initialized;
    if (readWorkspaceSpec(this.db)?.spec.repositoryPolicy === 'isolated-read-only')
      return 'not_ready';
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
    if (readWorkspaceSpec(this.db)?.spec.repositoryPolicy === 'isolated-read-only') return false;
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
          sessionNetworkSecretAdmissionDependencies(
            this.scmAdmissionDependencies(),
            () => this.readScmAdmissionContext(),
            input.outboundContainerId
          ),
          this.envelopeKeys(),
          networkSecretInfrastructureUrls(this.env),
          input.url
        );
      } catch (error) {
        throw Object.assign(new Error('Network secret resolution unavailable'), {
          retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
        });
      }
    }
    const request = {
      target: { url: input.url, method: input.method },
      authorization: { authorization: `Bearer ${input.credential}` },
    };
    // Only the platform outbound handler supplies this container identity.
    const authenticate = async (context: {
      outboundContainerId: string | null;
    }): Promise<ScopedScmIdentityVerification> =>
      context.outboundContainerId === input.outboundContainerId
        ? { ok: true, isCurrent: () => true }
        : { ok: false, status: 403, code: 'invalid_identity' };
    try {
      const result = (await this.workspaceScmClaim(request))
        ? await admitScopedScmRequest(request, {
            ...this.workspaceScmAdmissionDependencies(),
            readContext: async () => {
              const context = await this.readWorkspaceScmAdmissionContext();
              return {
                ...context,
                available: providerUsesOutboundCredentialProxy(context.provider),
                identityBinding: '',
              };
            },
            authenticate,
          })
        : await admitScmRequest(request, {
            ...this.scmAdmissionDependencies(),
            readContext: async () => {
              const context = await this.readScmAdmissionContext();
              return {
                ...context,
                available: providerUsesOutboundCredentialProxy(context.provider),
                identityBinding: '',
              };
            },
            authenticate,
          });
      return result.ok && result.authority.type === 'managed'
        ? { credential: result.authority.capability }
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Batched network secret resolution for one outbound request: workspace grants resolve in one
   * match/confirm pair, then remaining aliases share one session admission pair.
   */
  async resolveNetworkSecrets(input: {
    credentials: readonly string[];
    outboundContainerId: string;
    url: string;
    method: string;
  }): Promise<NetworkSecretBatchResolution[]> {
    await this.initialized;
    const batch = beginNetworkSecretBatch(input.credentials);
    if (Array.isArray(batch)) return batch;
    const { plan, credentials, outcomes } = batch;
    const candidates: { index: number; credential: string }[] = [];
    for (const [index, credential] of credentials.entries()) {
      if (parseControlPlaneCredential(credential)?.purpose !== 'secret') {
        outcomes[index] = { ok: true, result: null };
        continue;
      }
      candidates.push({ index, credential });
    }
    if (candidates.length === 0) {
      return expandNetworkSecretBatchOutcomes(
        plan.sources,
        outcomes as NetworkSecretBatchResolution[],
        input.credentials.length
      );
    }
    let workspaceOutcomes: WorkspaceNetworkSecretBatchOutcome[];
    try {
      workspaceOutcomes = await this.resolveWorkspaceNetworkSecrets({
        credentials: candidates,
        outboundContainerId: input.outboundContainerId,
        url: input.url,
      });
    } catch (error) {
      const failure = networkSecretBatchFailure(error);
      for (const candidate of candidates) outcomes[candidate.index] = failure;
      return expandNetworkSecretBatchOutcomes(
        plan.sources,
        outcomes as NetworkSecretBatchResolution[],
        input.credentials.length
      );
    }
    const fallback: { index: number; credential: string }[] = [];
    for (const [offset, candidate] of candidates.entries()) {
      const outcome = workspaceOutcomes[offset];
      if (outcome === undefined || 'fallback' in outcome) fallback.push(candidate);
      else outcomes[candidate.index] = outcome;
    }
    if (fallback.length === 0) {
      return expandNetworkSecretBatchOutcomes(
        plan.sources,
        outcomes as NetworkSecretBatchResolution[],
        input.credentials.length
      );
    }
    try {
      const sessionOutcomes = await admitNetworkSecretCredentials(
        fallback.map(candidate => candidate.credential),
        sessionNetworkSecretAdmissionDependencies(
          this.scmAdmissionDependencies(),
          () => this.readScmAdmissionContext(),
          input.outboundContainerId
        ),
        this.envelopeKeys(),
        networkSecretInfrastructureUrls(this.env),
        input.url
      );
      if (sessionOutcomes.length !== fallback.length) {
        const failure = networkSecretBatchFailure(undefined);
        for (const candidate of fallback) outcomes[candidate.index] = failure;
      } else {
        for (const [offset, candidate] of fallback.entries()) {
          outcomes[candidate.index] =
            sessionOutcomes[offset] ?? networkSecretBatchFailure(undefined);
        }
      }
    } catch (error) {
      const failure = networkSecretBatchFailure(error);
      for (const candidate of fallback) outcomes[candidate.index] = failure;
    }
    return expandNetworkSecretBatchOutcomes(
      plan.sources,
      outcomes as NetworkSecretBatchResolution[],
      input.credentials.length
    );
  }

  private readonly awsEgressAdmission = createAwsSandboxEgress({
    env: this.env,
    admission: this.scmAdmissionDependencies(),
    readContext: () => this.readScmAdmissionContext(),
    workspace: {
      grant: allocation => this.owners.workspaceScm.authority(allocation),
      resolve: request => this.workspaceScmAdmissionDependencies().resolve(request),
      persist: grant => this.owners.workspaceScm.persist(grant),
    },
    operationStorage: this.ctx.storage,
    readPolicy: () => ({
      allowlist: this.owners.provider.pin()?.egressAllowlist,
      audit: this.owners.provider.pin()?.egressAudit === true,
    }),
    networkSecretExcludedUrls: () => networkSecretInfrastructureUrls(this.env),
    resolveEc2Configuration: source => this.resolveAwsEc2Configuration(source),
  });

  /** The BYOC stack that an EC2 sandbox's egress identity must still belong to. */
  private resolveAwsEc2Configuration(source: ByocSource): Promise<AwsEc2ByocConfiguration> {
    return resolveAwsEc2ByocConfiguration(this.env, source);
  }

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
      const status = await this.env.AWS_STACK_PROXY.getByName(installation).status(
        ...doCapabilityArgs(this.env, 'AwsStackProxy', 'status', installation)
      );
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
    // One admission answers each request, so the egress audit records it once.
    return (await this.workspaceScmClaim(request))
      ? this.awsEgressAdmission.admitWorkspaceScm(proof, request)
      : this.awsEgressAdmission.admitScm(proof, request);
  }

  async resolveAwsNetworkSecret(
    proof: AwsEgressProof,
    request: AwsNetworkSecretRequest
  ): Promise<AwsNetworkSecretDecision> {
    await this.initialized;
    return this.awsEgressAdmission.resolveNetworkSecret(proof, request, () =>
      this.workspaceNetworkSecretAuthority()
    );
  }

  /**
   * The workspace's repository grant that SCM admission may use now, or null. Every provider's
   * admission reads it here; it carries no Kilo token, so it never authorizes model use.
   */
  private async workspaceScmAuthority(): Promise<WorkspaceScmGrant | null> {
    return this.owners.workspaceScm.authority(await this.owners.allocation.read());
  }

  /**
   * Whether the workspace grant, not a session grant, answers this SCM request: it holds the
   * presented alias, or it manages the target host of a request without one. The admission it
   * routes to re-reads the grant in the serial queue.
   */
  private async workspaceScmClaim(
    request: Pick<AwsScmAdmission, 'target' | 'authorization'>
  ): Promise<boolean> {
    const grant = await this.workspaceScmAuthority();
    if (grant === null) return false;
    try {
      return workspaceScmClaims(grant, request);
    } catch {
      // A malformed request is refused by the session admission's own validation.
      return false;
    }
  }

  private workspaceScmAdmissionDependencies() {
    return {
      serial: <T>(operation: () => Promise<T>) => this.enqueue(operation),
      resolve: (request: {
        grant: WorkspaceScmGrant;
        credential: string;
        url: string;
        outboundContainerId: string;
      }) =>
        resolveWorkspaceScmCredential({
          env: this.env,
          grant: request.grant,
          credential: request.credential,
          url: request.url,
          outboundContainerId: request.outboundContainerId,
          deadlineAt: Date.now() + this.workspaceScmIssueMs(),
        }),
      persist: (grant: WorkspaceScmGrant) => this.owners.workspaceScm.persist(grant),
      memberIds: (grant: WorkspaceScmGrant) => [grant.workspaceId],
    };
  }

  /** The bound on one workspace broker exchange: the session grant issuance bound. */
  private workspaceScmIssueMs(): number {
    return this.timerOverrides?.grantIssueMs ?? this.sandboxTimers().providerStopAttemptMs;
  }

  private async readWorkspaceScmAdmissionContext() {
    const context = await this.readScmAdmissionContext();
    const grant = this.owners.workspaceScm.authority(context.allocation);
    return {
      ...context,
      allocation: {
        ...context.allocation,
        active: context.allocation.kind !== 'stopped' && context.allocation.kind !== 'stopping',
      },
      grants: grant === null ? [] : [grant],
      liveMemberIds: grant === null ? [] : [grant.workspaceId],
    };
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
   * does. The match runs in the serial queue so expiry and deletion cannot
   * interleave. The value opens outside the queue, because a KMS envelope is a
   * network round trip; the queue then confirms the same grant still holds it.
   */
  private async resolveWorkspaceNetworkSecret(input: {
    credential: string;
    outboundContainerId: string;
    url: string;
  }): Promise<NetworkSecretResolution | null> {
    const matched = await this.matchWorkspaceNetworkSecret(input);
    if (matched === null || 'type' in matched) return matched;
    const { secret, grants, workspaceId, allocationId } = matched;
    if (!('envelope' in secret)) return null;
    const value = await openNetworkSecretEnvelope(secret.envelope, this.envelopeKeys(), Date.now());
    return this.enqueue(async () => {
      // The grant or allocation may have expired or been replaced while the value was opened.
      const latest = this.workspaceNetworkSecretAuthority();
      if (latest === null || latest.workspaceId !== workspaceId) return null;
      if (JSON.stringify(latest.grants) !== grants) return null;
      const allocation = await this.owners.allocation.read();
      if (
        allocation.kind === 'stopped' ||
        allocation.kind === 'stopping' ||
        allocation.allocationId !== allocationId
      ) {
        return null;
      }
      if (this.owners.credentials.outboundContainerId() !== input.outboundContainerId) return null;
      return resolvedNetworkSecretSchema.parse({
        type: 'network',
        key: secret.key,
        allowedHosts: secret.allowedHosts,
        locations: secret.locations,
        value,
      });
    });
  }

  private async matchWorkspaceNetworkSecret(input: {
    credential: string;
    outboundContainerId: string;
    url: string;
  }): Promise<
    | NetworkSecretResolution
    | {
        secret: NetworkSecretGrant;
        grants: string;
        workspaceId: string;
        allocationId: string;
      }
    | null
  > {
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
      if (
        allocation.kind === 'stopped' ||
        allocation.kind === 'stopping' ||
        allocation.allocationId === null
      ) {
        return null;
      }
      if (this.owners.credentials.outboundContainerId() !== input.outboundContainerId) return null;
      const match = matchNetworkSecret(
        [{ networkSecrets: authority.grants }],
        input.credential,
        networkSecretInfrastructureUrls(this.env),
        input.url
      );
      if (match === null) return null;
      if ('type' in match) return match;
      if (!('envelope' in match.secret)) return null;
      return {
        secret: match.secret,
        grants: JSON.stringify(authority.grants),
        workspaceId: authority.workspaceId,
        allocationId: allocation.allocationId,
      };
    });
  }

  private async resolveWorkspaceNetworkSecrets(input: {
    credentials: readonly { index: number; credential: string }[];
    outboundContainerId: string;
    url: string;
  }): Promise<WorkspaceNetworkSecretBatchOutcome[]> {
    type MatchOutcome =
      | { kind: 'fallback' }
      | { kind: 'final'; outcome: NetworkSecretBatchResolution }
      | {
          kind: 'pending';
          pending: {
            credential: string;
            offset: number;
            secret: Extract<NetworkSecretGrant, { envelope: unknown }>;
            grants: string;
            workspaceId: string;
            allocationId: string;
          };
        };
    type PendingMatch = Extract<MatchOutcome, { kind: 'pending' }>;
    type ConfirmResult =
      | { ok: true; result: NetworkSecretResolution | null }
      | { ok: false; error: unknown };
    const matches = await this.enqueue<MatchOutcome[]>(async () => {
      const providerKind = this.owners.provider.kind();
      if (providerKind !== 'cloudflare-containers') {
        return input.credentials.map(() => ({ kind: 'fallback' as const }));
      }
      const authority = this.workspaceNetworkSecretAuthority();
      if (authority === null) {
        return input.credentials.map(() => ({ kind: 'fallback' as const }));
      }
      const allocation = await this.owners.allocation.read();
      const allocationId = allocation.allocationId;
      if (
        allocation.kind === 'stopped' ||
        allocation.kind === 'stopping' ||
        allocationId === null ||
        this.owners.credentials.outboundContainerId() !== input.outboundContainerId
      ) {
        return input.credentials.map(() => ({ kind: 'fallback' as const }));
      }
      const grantAuthority = [{ networkSecrets: authority.grants }];
      let excludedUrls: readonly string[];
      try {
        excludedUrls = networkSecretInfrastructureUrls(this.env);
      } catch (error) {
        const failure = networkSecretBatchFailure(error);
        return input.credentials.map(() => ({ kind: 'final' as const, outcome: failure }));
      }
      return input.credentials.map((candidate, offset): MatchOutcome => {
        const alias = parseControlPlaneCredential(candidate.credential);
        if (alias?.purpose !== 'secret' || alias.sandboxId !== this.sandboxId) {
          return { kind: 'fallback' };
        }
        try {
          const match = matchNetworkSecret(
            grantAuthority,
            candidate.credential,
            excludedUrls,
            input.url
          );
          if (match === null) return { kind: 'fallback' };
          if ('type' in match) {
            return { kind: 'final', outcome: { ok: true, result: match } };
          }
          if (!('envelope' in match.secret)) return { kind: 'fallback' };
          return {
            kind: 'pending',
            pending: {
              credential: candidate.credential,
              offset,
              secret: match.secret,
              grants: JSON.stringify(authority.grants),
              workspaceId: authority.workspaceId,
              allocationId,
            },
          };
        } catch (error) {
          return { kind: 'final', outcome: networkSecretBatchFailure(error) };
        }
      });
    });
    const results = matches.map((match): WorkspaceNetworkSecretBatchOutcome => {
      if (match.kind === 'final') return match.outcome;
      return { fallback: true };
    });
    const pending = matches.filter((match): match is PendingMatch => match.kind === 'pending');
    if (pending.length === 0) return results;
    const opened = await mapWithKmsConcurrency(pending, async match => {
      try {
        return {
          match,
          ok: true as const,
          value: await openNetworkSecretEnvelope(
            match.pending.secret.envelope,
            this.envelopeKeys(),
            Date.now()
          ),
        };
      } catch (error) {
        return { match, ok: false as const, error };
      }
    });
    const confirmedInputs: { match: PendingMatch; value: string }[] = [];
    for (const entry of opened) {
      if (!entry.ok) {
        results[entry.match.pending.offset] = networkSecretBatchFailure(entry.error);
      } else {
        confirmedInputs.push({ match: entry.match, value: entry.value });
      }
    }
    if (confirmedInputs.length === 0) return results;
    let confirmed: ConfirmResult[];
    try {
      confirmed = await this.enqueue(async () => {
        const latest = this.workspaceNetworkSecretAuthority();
        if (latest === null) {
          return confirmedInputs.map((): ConfirmResult => ({ ok: true, result: null }));
        }
        const allocation = await this.owners.allocation.read();
        return confirmedInputs.map(({ match, value }): ConfirmResult => {
          const pendingMatch = match.pending;
          if (latest.workspaceId !== pendingMatch.workspaceId) {
            return { ok: true, result: null };
          }
          if (JSON.stringify(latest.grants) !== pendingMatch.grants) {
            return { ok: true, result: null };
          }
          if (
            allocation.kind === 'stopped' ||
            allocation.kind === 'stopping' ||
            allocation.allocationId !== pendingMatch.allocationId ||
            this.owners.credentials.outboundContainerId() !== input.outboundContainerId
          ) {
            return { ok: true, result: null };
          }
          try {
            return {
              ok: true,
              result: resolvedNetworkSecretSchema.parse({
                type: 'network',
                key: pendingMatch.secret.key,
                allowedHosts: pendingMatch.secret.allowedHosts,
                locations: pendingMatch.secret.locations,
                value,
              }),
            };
          } catch (error) {
            return { ok: false, error };
          }
        });
      });
    } catch (error) {
      const failure = networkSecretBatchFailure(error);
      for (const { match } of confirmedInputs) results[match.pending.offset] = failure;
      return results;
    }
    for (const [offset, { match }] of confirmedInputs.entries()) {
      if (offset >= confirmed.length) {
        results[match.pending.offset] = networkSecretBatchFailure(undefined);
        continue;
      }
      const outcome = confirmed[offset];
      if (outcome === undefined || !outcome.ok) {
        results[match.pending.offset] = networkSecretBatchFailure(
          outcome === undefined ? undefined : outcome.error
        );
      } else if (outcome.result === null) {
        results[match.pending.offset] = { fallback: true };
      } else {
        results[match.pending.offset] = { ok: true, result: outcome.result };
      }
    }
    return results;
  }

  private envelopeKeys(): EnvelopeKeys {
    return cloudAgentEnvelopeKeys(this.env, 'cloud-agent-env');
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
        const factoryGrantId = readWorkspaceSpec(this.db)?.spec.factoryGrantId;
        if (factoryGrantId !== undefined) {
          const claim = readFactoryChatClaim(this.ctx.storage.kv);
          return claim?.grantId === factoryGrantId &&
            claim.sessionId === input.sessionId &&
            claim.kiloSessionId === input.kiloSessionId
            ? fence
            : null;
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
    if (readWorkspaceSpec(this.db)?.spec.factoryGrantId !== undefined) return { type: 'denied' };
    if (
      typeof input?.handle !== 'string' ||
      input.handle.length === 0 ||
      input.handle.length > 4096
    ) {
      return { type: 'denied' };
    }
    const issuer = resolveRuntimeHandleIssuer(this.env.RUNTIME_HANDLE_ISSUER);
    const method = runtimeHandleVerificationMethod(issuer, input.handle);
    if (method === null) return { type: 'denied' };
    // An absent or empty Worker key is a serving fault, not a client denial: the facade must
    // answer a retryable 503 instead of 403 while another member may still serve the handle.
    const workerSecret =
      method === 'uts'
        ? null
        : await readCloudAgentNextSecret(this.env, 'NEXTAUTH_SECRET', this.ctx).catch(() => null);
    if (method === 'legacy' && !workerSecret) {
      throw new RuntimeHandleVerificationUnavailable('Runtime handle verification unavailable');
    }
    const claims =
      method === 'uts'
        ? await verifyRuntimeCredentialProxyHandle(this.env, input.handle, this.ctx)
        : verifyRuntimeCredentialProxyHandleWithSecret(workerSecret, input.handle);
    if (!claims) return { type: 'denied' };
    const admittedIssuer = method;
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
      // Internal terminal paths: the `/v1` handler and the dial-back route build them.
      const terminal = this.terminals.upgrade(request, url);
      if (terminal !== null) return terminal;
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
      const decoded = decodeWrapperMessage(message);
      // Bulk data frames never enter the serial lifecycle queue: a long stdout or
      // file transfer must not delay a heartbeat, a grant renewal or a prepare.
      // The bound socket is resolved from the durable allocation and attachment,
      // not an in-memory field that a hibernation clears.
      if (
        isSandboxDataFrameMessage(decoded) &&
        this.owners.wrapper.bound(await this.owners.allocation.read()) === ws &&
        handleSandboxDataFrame(this.db, this.allOwners, decoded)
      ) {
        // Hold the pending coalesced output mark until it is flushed so
        // eviction or hibernation cannot drop it inside the interval.
        this.platform.waitUntil(waitForSandboxProcessOutputFlush(this.db));
        return;
      }
      // Resolve an outstanding control request before the serial queue so the
      // queued request that awaits it cannot block its own reply.
      resolveControlReply(this.owners.pending, ws, decoded);
      const admission = await this.enqueue(() =>
        handleWrapperFrame(this.platform, this.ctx.storage, this.db, this.allOwners, ws, decoded)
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
      flushSandboxProcessOutputs(this.db);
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
      // An alarm queued behind `blockConcurrencyWhile` observes the cold-start reconcile that just
      // ran in `initialized`; consume that credit so only later warm alarms reconcile again.
      const reconcile = !this.coldStartReconcilePending;
      this.coldStartReconcilePending = false;
      if (reconcile) await this.reconcileWakeups();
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
        const trackFromAdoption =
          input.contract === 'sandbox_v1' &&
          (parsed.factoryGrantId !== undefined ||
            parsed.repositoryPolicy === 'isolated-read-only') &&
          readWorkspaceSpec(this.db) === null;
        const record = adoptWorkspaceSpec(this.db, {
          workspaceId: input.workspaceId,
          contract: input.contract,
          origin: input.origin,
          spec: parsed,
        });
        if (trackFromAdoption) this.ctx.storage.kv.put(FACTORY_EVIDENCE_ENABLED, true);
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

  async claimFactoryChat(
    input: FactoryChatReservation
  ): Promise<ReturnType<typeof reserveFactoryChat>> {
    await this.initialized;
    return reserveFactoryChat(this.ctx.storage, this.db, input);
  }

  async getFactoryChatClaim(): Promise<ReturnType<typeof readFactoryChatClaim>> {
    await this.initialized;
    return readFactoryChatClaim(this.ctx.storage.kv);
  }

  async releaseFactoryChat(
    input: Parameters<typeof releaseFactoryChatReservation>[1]
  ): Promise<void> {
    await this.initialized;
    releaseFactoryChatReservation(this.ctx.storage, input);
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

  /** Starts one interactive terminal on the bound wrapper. */
  async createWorkspaceTerminal(
    input: Parameters<V1Terminals['create']>[0]
  ): ReturnType<V1Terminals['create']> {
    await this.initialized;
    return this.terminals.create(input);
  }

  async closeWorkspaceTerminal(terminalId: string): ReturnType<V1Terminals['close']> {
    await this.initialized;
    return this.terminals.close(terminalId);
  }

  async getWorkspaceProcess(processId: string): Promise<SandboxProcessRecord | null> {
    await this.initialized;
    return this.processes.get(processId);
  }

  async getWorkspaceProcesses(): Promise<SandboxProcessListRecord[]> {
    await this.initialized;
    return listSandboxProcesses(this.db);
  }

  /** Public process-list projection: only fields the `/v1` route presents. */
  async getWorkspaceProcessSummaries(): Promise<SandboxProcessSummaryRecord[]> {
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
    return stopWorkspace(this.platform, this.db, this.allOwners);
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
    const started = await startWorkspacePrepare(this.platform, this.db, this.allOwners, input);
    if ('error' in started) throw new WorkspaceStartRefusal(started.error);
    return started;
  }

  async prepareV1WorkspaceSandbox(input: {
    spec: SandboxPrepareSpec;
    credentials?: SandboxPrepareCredentials;
  }): Promise<{ error?: ControlPlaneRequestError }> {
    await this.initialized;
    const started = await startWorkspacePrepare(this.platform, this.db, this.allOwners, input);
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
    return wakeWorkspace(this.platform, this.db, this.allOwners, input);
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
    return deleteWorkspace(this.platform, this.ctx.storage, this.db, this.allOwners, input);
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

  /** Runtime-only passive status for hosted polling: never computes process rows. */
  async getWorkspaceSandboxRuntime(): Promise<{ runtime: WorkspaceRuntimeStatus }> {
    await this.initialized;
    const snapshot = await this.getStatusSnapshot(null);
    const billing = await this.getWorkspaceBillingProjection();
    return { runtime: { sandbox: snapshot, billing } };
  }

  /** Passive status for a workspace that may have no chat route. */
  async getWorkspaceSandboxStatus(): Promise<{
    runtime: WorkspaceRuntimeStatus;
    workspace: WorkspaceSpecRecord | null;
    persistence: 'durable' | 'ephemeral';
    processes: SandboxProcessListRecord[];
  }> {
    await this.initialized;
    const { runtime } = await this.getWorkspaceSandboxRuntime();
    return {
      runtime,
      workspace: readWorkspaceSpec(this.db),
      persistence: this.owners.provider.durable() ? 'durable' : 'ephemeral',
      processes: listSandboxProcesses(this.db),
    };
  }

  private sandboxIdleTimeoutMs(state: AllocationState | null): number {
    const timers = this.sandboxTimers();
    // The workspace's own timeout wins over every origin-derived default, down
    // to the stopped state: a caller that asked for 30 minutes keeps it.
    const configured = readWorkspaceSpecPolicy(this.db)?.idleTimeoutMs ?? null;
    if (state?.kind !== 'connected') return configured ?? timers.idleMs;
    const normal =
      configured ?? (routesKeepInteractiveIdle(this.db) ? timers.idleMs : timers.unattendedIdleMs);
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
