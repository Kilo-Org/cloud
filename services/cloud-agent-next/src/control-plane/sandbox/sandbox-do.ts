import jwt from 'jsonwebtoken';
import type { AwsEgressProof } from '../../egress/aws-egress-identity.js';
import {
  awsStackProxyGitSignUrl,
  awsStackProxySupportsGitSigning,
} from '@kilocode/worker-utils/aws-stack-proxy';
import type {
  AwsNetworkSecretDecision,
  AwsNetworkSecretRequest,
} from '../../egress/aws-network-secret-admission.js';
import { networkSecretProviderError } from '@kilocode/worker-utils/network-secrets';
import type { AwsScmAdmission } from '../../egress/aws-scm-admission.js';
import { createAwsSandboxEgress } from '../../egress/aws-sandbox-context.js';

import { canShareLegacyRepositoryCredentials, readRuntimeContract } from './runtime-contract.js';
import {
  runtimeProxyOriginAdmitted,
  runtimeProxyOriginStatus,
} from './runtime-proxy-origin-gate.js';
import { admitGitSigningAttempt } from './git-sign-quota.js';
import { gitCommitSigningFacadeUrl } from '../../runtime-credential-proxy.js';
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
  snapshotRestorePending,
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
import {
  CLOUD_AGENT_MCP_URL_OVERRIDE_KEY,
  INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE,
  resolveCloudAgentMcpUrl,
  workspaceSessionIdForScope,
  type WorkspaceMcpBinding,
} from '../../cloud-agent-authority.js';
import { errorLogFields } from './error-log-fields.js';
import { getWorkspaceStub } from '../workspace/workspace-stub.js';

import { type CloudWakeup } from '../../shared/cloud-wakeup.js';
import { createSandboxWakeupPolicy, wakeupEligibility } from './wakeup-policy.js';
import { isCloudWakeupEnabledForOrg } from '../../cloud-wakeup-rollout.js';
import {
  parseSandboxLaunchBearer,
  verifySandboxLaunchCredential,
} from '../../sandbox-control/credential.js';
import { type ProviderAdapter } from '../../sandbox-control/provider.js';
import {
  type StartupFailureCode,
  type StartupFailureDiagnostic,
} from '../../sandbox-control/startup-failure.js';
import type { GrantDiagnostic } from '../../sandbox-control/grant-diagnostic.js';
import {
  networkSecretAwsParameters,
  readWorkspaceNetworkSecretGrants,
  routeNetworkSecretSnapshot,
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
  prepareCredentialGrant,
  refreshScmCapability,
  resolveSessionCredential,
  sessionCredentialGrantSchema,
  sessionCredentialsPayloadFromGrant,
  unanimousWorkspaceGitSigning,
  type SessionCredentialGrant,
} from '../../sandbox-control/session-credentials.js';
import {
  PROVIDER_DESCRIPTORS,
  providerUsesOutboundCredentialProxy,
} from '../../shared/sandbox-provider.js';
import { classifySandboxId, getManagedOutboundContainerId } from '../../sandbox-id.js';
import type { SessionSyncLeaseBindResult } from '../../session-sync-hosted-lease.js';
import { logger } from '../../logger.js';
import type { PreviewTunnelDemandResult } from '../../preview-tunnel/tunnel-demand.js';
import { logControlDiagnostic } from '../../sandbox-control/diagnostics.js';
import { type CredentialContainmentRequirements } from '../../sandbox-control/credential-containment.js';
import {
  isUtsRuntimeHandle,
  RuntimeHandleVerificationUnavailable,
  runtimeProxyHandleGrantId,
  sameRuntimeProxyControlBinding,
  runtimeProxyClaimsMatchFence,
  verifyRuntimeCredentialProxyHandle,
  verifyRuntimeCredentialProxyHandleExpiresAt,
  verifyRuntimeCredentialProxyHandleWithSecret,
} from '../../runtime-credential-proxy.js';
import {
  ACCEPTED_HANDLES_MAX,
  acceptedHandleIssuerLocator,
  addAcceptedHandleSync,
  constantTimeEqual,
  digestRuntimeProxyHandle,
  hasAcceptedScopeHandle,
  listAcceptedHandleStringsByScopeId,
  listAcceptedHandlesForScope,
  listAcceptedHandlesForScopeIncludingExpired,
  lookupAcceptedHandle,
  type ScopeBackingAnswer,
  type ScopeHandleResolution,
} from './accepted-handles.js';
import { markLastSentHandle, readLastSentHandleDigest } from './scope-handle-delivery.js';
import type { RuntimeTokenDestination } from '@kilocode/worker-utils/runtime-authorization-contract';
import {
  memberHandleForSession,
  selectHandoffCandidate,
  setAllMemberHandles,
  type HandoffMemberState,
} from './scope-handle-rotation.js';
import { isActiveScopeMember } from './scope-view.js';
import {
  canonicalMintKey,
  CanonicalHandleMinter,
  decideCanonicalHandle,
  isAdoptableWorktreeScope,
  isWorkspaceProxyScope,
  MAX_SCOPE_MEMBERS,
  MixedCredentialClassError,
  ScopeHandleConflictError,
  ScopeMemberLimitError,
  scopeMemberCount,
  withMemberHandle,
  type CanonicalHandleMint,
} from './scope-handle-adoption.js';
import {
  decideRenewedScopeCandidate,
  expectedScopeForCandidate,
  scopeBackingMatchesGrant,
  selectScopeHandleCandidates,
} from './scope-handle-resolution.js';
import { buildScopeGrantView } from './scope-view.js';
import type { RuntimeProxyGrantIssuance } from '../../runtime-credential-proxy-rpc.js';
import { readScopeGrantView } from './scope-view-store.js';
import type { SessionAttachPayload } from '../../shared/sandbox-control-protocol.js';

import { projectRuntimeProfileFields } from '../../shared/workspace-config.js';
import type { ListPreviewServicesOutput } from '../../shared/preview-services.js';
import {
  CONTROL_PLANE_REQUEST_TIMEOUT_MS,
  controlPlaneAnswerPayloadSchema,
  controlPlaneCancelWorkspacePayloadSchema,
  controlPlaneDeliverPayloadSchema,
  controlPlanePrepareInputSchema,
  controlPlaneSessionCredentialsPayloadSchema,
  type ControlPlaneGitSigning,
  controlPlaneSessionRefPayloadSchema,
  controlPlaneReleasePayloadSchema,
  type ControlPlaneAnswerPayload,
  type ControlPlaneCancelWorkspacePayload,
  type ControlPlaneCancelWorkspaceResult,
  type ControlPlaneControlResult,
  type ControlPlaneCredentialSource,
  type ControlPlaneDeliverPayload,
  type ControlPlaneDeliverResult,
  type ControlPlaneDispatchResult,
  type ControlPlaneKiloRequestInput,
  type ControlPlaneRequestError,
  type ControlPlaneRouteSpec,
  type SandboxPrepareCredentials,
  type SandboxPrepareSpec,
  type ControlPlaneRouteView,
  type ControlPlaneSessionCredentialsPayload,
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
  OrganizationAccessRevokedError,
  OrganizationMembershipUnavailableError,
  workerOrganizationMembershipReader,
  type OrganizationMembershipReader,
} from './organization-membership.js';
import { type AllocationState, type AllocationView, type SandboxTimers } from './allocation.js';
import {
  deleteRoute,
  failReadyRoutesForScope,
  isCurrentPreparingAttempt,
  listRoutes,
  onRouteFailed,
  readRoute,
  routesKeepInteractiveIdle,
  routeView,
  writeRoute,
  type RouteDatabase,
  type RouteGrantIssue,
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
  type Allocation,
  type AllocationEventOwners,
} from './allocation-events.js';
import {
  createWorkspaceLeaseState,
  workspaceComputeAdmission,
  type LeaseOwners,
} from './workspace-lease.js';
import {
  createWorkspaceStopState,
  stopWorkspace,
  type WorkspaceStopState,
} from './workspace-stop.js';
import { createProviderRuntime, type ProviderRuntime } from './provider-runtime.js';
import {
  credentialRenewalDueAt,
  nextCredentialRenewalAt,
  pruneCredentialRenewalRetries,
  type CredentialRenewalRetries,
} from './credential-renewal.js';
import { listScopeGrants, readScopeGrant, scopeGrantId, writeScopeGrant } from './scope-grants.js';

import { failPendingWorkspaceRestore } from './snapshot-start.js';
import {
  environmentReferenceSchema,
  type SessionEnvironmentReference,
} from '../../environment-build/reference.js';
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
  type SessionPeers,
} from './session-peers.js';
import { createStatusSockets, openStatusSocket, readStatusSnapshot } from './status-sockets.js';
import {
  acceptWrapperSocket,
  createWrapperLink,
  validateAllocationCredential,
  type WrapperLink,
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
  scheduleRetainedWorkspaceDeletion,
} from './workspace-teardown.js';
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
  errorClassName,
  materializationStage,
  type MaterializedPrepareFrame,
  PrepareFrameMaterializationError,
  retireRoute,
  type RouteOwners,
  type RouteRenewal,
  runDeliver,
  runPrepare,
  sandboxPreparationProgress,
  withContainer,
} from './route-prepare.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';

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

const READY_RUNTIME_RETRY_KEY = 'ready_runtime_handle_retry';
const READY_RUNTIME_RETRY_MS = 1_000;
type ReadyRuntimeRetryRoute = { sessionId: string; deadline: number };
type ReadyRuntimeRetry = {
  connectionId: string;
  at: number;
  routes?: ReadyRuntimeRetryRoute[];
};

/**
 * The ready runtime's pending handle refresh: the one owner of its key and of the refresh in
 * flight. The key outlives an eviction; the flight does not, so an evicted refresh runs again.
 */
function createReadyRuntimeRetry(kv: DurableObjectStorage['kv']) {
  let flight: string | null = null;
  return {
    /** Remembers that the ready runtime of `connectionId` needs its handles refreshed now. */
    schedule(connectionId: string): void {
      kv.put<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY, {
        connectionId,
        at: Date.now(),
      });
    },
    read: (): ReadyRuntimeRetry | undefined => kv.get<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY),
    /** Whether this object is refreshing the handles of `connectionId` now. */
    running: (connectionId: string): boolean => flight === connectionId,
    start(connectionId: string): void {
      flight = connectionId;
    },
    finish(connectionId: string): void {
      if (flight === connectionId) flight = null;
    },
    /** Keeps the routes a refresh of `connectionId` could not serve, or ends the retry. */
    retain(connectionId: string, routes: ReadyRuntimeRetryRoute[]): void {
      if (routes.length === 0) {
        kv.delete(READY_RUNTIME_RETRY_KEY);
      } else {
        const at = routes.reduce(
          (next, route) => Math.min(next, route.deadline),
          Date.now() + READY_RUNTIME_RETRY_MS
        );
        kv.put<ReadyRuntimeRetry>(READY_RUNTIME_RETRY_KEY, {
          connectionId,
          at,
          routes,
        });
      }
    },
  };
}

// A persisted, already-bound handle only supplies an upper bound; it confers no authority here.
function persistedHandleDeadline(handle: string): number | null {
  const claims = jwt.decode(handle);
  return claims !== null &&
    typeof claims === 'object' &&
    Number.isSafeInteger(claims.exp) &&
    typeof claims.exp === 'number'
    ? claims.exp * 1000
    : null;
}

/** The adopted-handle state a scope is already serving, if any. */
type CanonicalHandleState = CanonicalHandleMint & {
  /** The requesting member can be served this handle, by holding or by binding it. */
  usable: boolean;
};

/** The serialized outcome of claiming a canonical handle for a preparing route. */
type ScopeHandleClaim =
  | { kind: 'handle'; handle: string }
  | { kind: 'stale' }
  | { kind: 'remint' }
  | { kind: 'per-session' }
  | { kind: 'fail' };

/** What the credential flows ask of the other owners. */
export type CredentialOwners = Pick<LeaseOwners, 'lease'> & {
  allocation: Pick<Allocation, 'read'>;
  wrapper: Pick<WrapperLink, 'attachment' | 'bound' | 'connectionOrdinal' | 'send'>;
  sessions: Pick<SessionPeers, 'owner' | 'peer'>;
  provider: Pick<ProviderRuntime, 'adapter' | 'containment' | 'kind' | 'pin'>;
  stop: Pick<WorkspaceStopState, 'inFlight'>;
  routes: Pick<
    ReturnType<typeof createRoutes>,
    'context' | 'failAttempt' | 'prepareFrame' | 'retire'
  >;
  attempts: Pick<ReturnType<typeof createAttemptAnnouncements>, 'settled'>;
  egress: { awsGitSignUrl(): Promise<string | null> };
};

/** A runtime credential proxy handle a session presents for its route's grant. */
export type RuntimeProxyHandleBinding = {
  ownerId: string;
  sessionId: string;
  kiloSessionId: string;
  directory: string;
  handle: string;
};

/** The seams tests replace. Each is read when it is called. */
export type CredentialSeams = {
  /** A shorter grant issuance bound for tests; undefined in production. */
  grantIssueMs(): number | undefined;
  membership: OrganizationMembershipReader;
  mcpGrant(ownerId: string, binding: WorkspaceMcpBinding): Promise<CloudAgentMcpGrant | undefined>;
  /** The object's bind RPC, so an internal bind waits for initialization as a caller's does. */
  bind(input: RuntimeProxyHandleBinding): Promise<{ bound: true }>;
};

/** What the credential flows keep in memory between calls, and the seams. */
function createCredentialState(
  kv: DurableObjectStorage['kv'],
  seams: CredentialSeams,
  minter: {
    mint(
      peer: ControlPlaneSessionPeer,
      fence: ControlRuntimeCredentialProxyFence,
      attemptId: string
    ): Promise<RuntimeProxyGrantIssuance>;
    claims(handle: string): Promise<{ exp: number; sessionId: string } | null>;
  }
) {
  return {
    /** Earliest retry per grant scope after a failed renewal; in memory, so eviction retries once. */
    renewalRetries: new Map() as CredentialRenewalRetries,
    /**
     * Expiry (seconds) of the newest workspace MCP credential sent to this
     * allocation, per workspace. In memory: after eviction the next delivery
     * offers one fresh credential, which the wrapper keeps only if it is newer.
     */
    sentMcpExpiresAt: new Map<string, number>(),
    /**
     * Single-flight canonical handle mints, keyed by scope and current fence. Two
     * concurrent preparers of the same scope wait on one Session DO mint so only
     * the winner issues a handle; the loser adopts the winner's string.
     */
    mints: new CanonicalHandleMinter<ControlPlaneSessionPeer, ControlRuntimeCredentialProxyFence>(
      (peer, fence, attemptId) => minter.mint(peer, fence, attemptId),
      handle => minter.claims(handle)
    ),
    readyRetry: createReadyRuntimeRetry(kv),
    grantIssueMs: () => seams.grantIssueMs(),
    membership: (userId: string, organizationId: string) =>
      seams.membership(userId, organizationId),
    mcpGrant: (ownerId: string, binding: WorkspaceMcpBinding) => seams.mcpGrant(ownerId, binding),
    bind: (input: RuntimeProxyHandleBinding) => seams.bind(input),
  };
}

type CredentialState = ReturnType<typeof createCredentialState>;

/** The secrets client keeps its unanswered reads alive through this object's `waitUntil`. */
function secretsContext(platform: Platform): SecretsExecutionContext {
  return { waitUntil: work => platform.waitUntil(work) };
}

/**
 * One bound for a credential grant issuance (init and re-issue). A hung token
 * service must not hold this DO's serial queue for the preparation window; a
 * timeout is an issuance failure (`workspace_setup_failed`), not a hang. Reuses
 * the 30 s provider-stop bound, which already bounds provider policy work.
 */
function grantIssueTimeoutMs(platform: Platform, cred: CredentialState): number {
  return cred.grantIssueMs() ?? platform.timers().providerStopAttemptMs;
}

/** Bounds one member's scope backing renewal; the Session DO bounds the total. */
function scopeBackingTokenMs(platform: Platform): number {
  return platform.timers().scopeBackingTokenMs;
}

/**
 * Refuses an organization-attributed grant once the session owner is no longer
 * a current member of that organization. Personal sources are not gated. A
 * read that answers "not a member" is proof and denies at once. A read that
 * does not answer is one observation, so it is retried inside the grant
 * issuance bound; only an exhausted read denies, with its own error, because
 * an unreadable membership is not evidence of membership. `issueRouteGrant`
 * throws and each caller decides whether to fail the attempt or keep the route
 * and retry.
 */
async function requireOrganizationMembership(
  platform: Platform,
  cred: CredentialState,
  source: ControlPlaneCredentialSource
): Promise<void> {
  const organizationId = source.orgId;
  if (organizationId === undefined) return;
  const timers = platform.timers();
  for (let attempt = 1; ; attempt += 1) {
    let member: boolean;
    try {
      member = await withTimeout(
        cred.membership(source.userId, organizationId),
        timers.organizationMembershipReadMs,
        'Organization membership read timed out'
      );
    } catch {
      if (attempt >= timers.organizationMembershipReadAttempts) {
        throw new OrganizationMembershipUnavailableError();
      }
      const wait = Promise.withResolvers<void>();
      setTimeout(wait.resolve, timers.organizationMembershipReadRetryMs);
      await wait.promise;
      continue;
    }
    if (!member) throw new OrganizationAccessRevokedError();
    return;
  }
}

async function issueRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  spec: ControlPlaneRouteSpec,
  source: ControlPlaneCredentialSource,
  environment: SessionEnvironmentReference | null,
  diagnostic?: GrantDiagnostic
): Promise<RouteGrantIssue> {
  // Every issuance of an organization-attributed grant re-checks that the
  // session owner still belongs to that organization: preparation, a wrapper
  // rebind after a restart and a warm renewal all pass through here.
  await requireOrganizationMembership(platform, cred, source);
  const provider = owners.provider.kind();
  const allocation = await owners.allocation.read();
  diagnostic?.fact({
    provider,
    containment: credentialContainmentEnabled(owners) ? 'enabled' : 'disabled',
  });
  const runtimeContract = readRuntimeContract(storage.kv, allocation.allocationId);
  const base: SessionAttachPayload = {
    directory: spec.directory,
    ...(spec.branch ? { branch: spec.branch } : {}),
    ...(spec.branchMode ? { branchMode: spec.branchMode } : {}),
    ...(spec.env ? { env: spec.env } : {}),
    ...(spec.setupCommands ? { setupCommands: spec.setupCommands } : {}),
    ...(spec.startCommands ? { startCommands: spec.startCommands } : {}),
    ...(spec.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: spec.environmentSetupCommandCount }),
    ...(spec.runtimeIsolation ? { runtimeIsolation: spec.runtimeIsolation } : {}),
    ...(spec.git ? { git: spec.git } : {}),
  };
  const scopeId = source.scopeId ?? spec.sessionId;
  const secretError = networkSecretProviderError(provider, source.networkSecrets);
  if (secretError) throw new Error(secretError);
  const networkSecrets = routeNetworkSecretSnapshot(db, {
    env: platform.env(),
    source,
    sandboxId: platform.sandboxId,
    sessionId: spec.sessionId,
    environment,
  });
  const scopes = listScopeGrants(db);
  const existing = scopes.find(
    grant => grant.scopeId === scopeId && hasRuntimeCredentialProxy(grant)
  );
  const outboundContainerId = outboundContainerIdFor(platform, owners) ?? undefined;
  if (
    runtimeContract !== 'legacy' &&
    !scopes.some(
      grant =>
        grant.scopeId === scopeId &&
        grant.members.some(member => member.sessionId === spec.sessionId)
    ) &&
    scopeMemberCount(scopes, scopeId) >= MAX_SCOPE_MEMBERS
  ) {
    diagnostic?.record({ grantPhase: 'compatibility', grantFailureReason: 'scope_member_limit' });
    throw new ScopeMemberLimitError();
  }
  const { grant, payload } = await prepareCredentialGrant(
    {
      env: platform.env(),
      source,
      sessionId: spec.sessionId,
      networkSecrets,
      sandboxId: platform.sandboxId,
      provider,
      containmentEnabled: credentialContainmentEnabled(owners),
      directory: spec.directory,
      scopeId,
      payload: base,
      leaseMs: platform.timers().credentialGrantMs,
      ...(environment ? { environment } : {}),
      ...(existing === undefined ? {} : { existing }),
      refreshBacking: existing !== undefined && grantNeedsReissue(platform, existing),
      ...(outboundContainerId === undefined ? {} : { outboundContainerId }),
    },
    diagnostic
  );
  // A worktree scope may adopt one canonical handle only when it already has
  // an accepted entry under the current fence. Rows on this fence are written
  // in the same transaction as an accepted entry, so once ANY entry exists
  // (including an expired adoption marker) the incumbents are trusted even if
  // pruning has since dropped the exact string one row still holds. A scope
  // with stored rows but no accepted entry at all is the pre-deploy shape
  // (per-session handles this Sandbox never accepted): admitting a joiner
  // would let two different handles share one directory process after the
  // flip, so it is refused. The requesting member is excluded, so an
  // incumbent's own re-issue is never refused.
  if (runtimeContract !== 'legacy' && isWorkspaceProxyScope(grant)) {
    const incumbents = (grant.kilo.runtimeProxy?.members ?? []).filter(
      member => member.sessionId !== spec.sessionId && member.kiloSessionId !== source.kiloSessionId
    );
    if (incumbents.length > 0) {
      const fence = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
      if (fence !== null) {
        const accepted = await listAcceptedHandlesForScopeIncludingExpired(
          storage,
          scopeGrantId(grant),
          fence
        );
        if (accepted.length === 0) {
          diagnostic?.record({
            grantPhase: 'compatibility',
            grantFailureReason: 'scope_handle_conflict',
          });
          throw new ScopeHandleConflictError();
        }
      }
    }
  }
  for (const otherGrant of scopes) {
    if (scopeGrantId(otherGrant) === scopeGrantId(grant)) continue;
    if (
      runtimeContract === 'legacy' &&
      canShareLegacyRepositoryCredentials(otherGrant, grant, {
        sessionId: spec.sessionId,
        kiloSessionId: source.kiloSessionId,
      })
    )
      continue;
    // Shared runtimes hold one credential class per directory.
    if (
      runtimeContract !== 'legacy' &&
      otherGrant.directory === grant.directory &&
      (otherGrant.kilo.runtimeProxy !== undefined) !== (grant.kilo.runtimeProxy !== undefined)
    ) {
      diagnostic?.record({
        grantPhase: 'compatibility',
        grantFailureReason: 'mixed_credential_class',
      });
      throw new MixedCredentialClassError();
    }
    if (
      otherGrant.scopeId === scopeId ||
      otherGrant.directory === grant.directory ||
      otherGrant.members.some(
        member =>
          member.sessionId === spec.sessionId || member.kiloSessionId === source.kiloSessionId
      )
    ) {
      diagnostic?.record({ grantPhase: 'compatibility', grantFailureReason: 'scope_mismatch' });
      throw new Error('Worktree credential scope mismatch');
    }
  }
  return { grant, spec: projectRouteSpec(spec, payload) };
}

function publishRouteGrant(db: RouteDatabase, route: RouteRecord): void {
  db.transaction(tx => {
    if (route.grant !== null) writeScopeGrant(tx, route.grant);
    writeRoute(tx, route);
  });
}

function applyCandidateGrantPolicy(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners,
  candidate: SessionCredentialGrant
): Promise<boolean> {
  const now = Date.now();
  return refreshVercelNetworkPolicy(platform, db, owners, [
    ...listScopeGrants(db).filter(
      grant =>
        hasRuntimeCredentialProxy(grant) &&
        scopeGrantId(grant) !== scopeGrantId(candidate) &&
        grant.expiresAt > now
    ),
    candidate,
  ]);
}

function projectRouteSpec(
  spec: ControlPlaneRouteSpec,
  payload: {
    directory?: string | undefined;
    env?: Record<string, string> | undefined;
    setupCommands?: string[] | undefined;
    startCommands?: string[] | undefined;
    environmentSetupCommandCount?: number | undefined;
    git?: SessionAttachPayload['git'];
    kilo: NonNullable<SessionAttachPayload['kilo']>;
    githubReviewTarget?: ControlPlaneRouteSpec['githubReviewTarget'];
    reviewPublicationTarget?: ControlPlaneRouteSpec['reviewPublicationTarget'];
  }
): ControlPlaneRouteSpec {
  // Explicit projection: token-bearing fields come only from the issued grant,
  // never from the input spec, so a caller cannot supply a token. MCP plaintext
  // is never projected here; the Sandbox DO adds it only to a `session.prepare`
  // frame.
  return {
    sessionId: spec.sessionId,
    kiloSessionId: spec.kiloSessionId,
    attemptId: spec.attemptId,
    directory: payload.directory ?? spec.directory,
    ...(spec.branch === undefined ? {} : { branch: spec.branch }),
    ...(spec.branchMode === undefined ? {} : { branchMode: spec.branchMode }),
    ...(spec.baseBranch === undefined ? {} : { baseBranch: spec.baseBranch }),
    ...(spec.baseSha === undefined ? {} : { baseSha: spec.baseSha }),
    ...(spec.worktreeRecovery === undefined ? {} : { worktreeRecovery: spec.worktreeRecovery }),
    ...projectRuntimeProfileFields(spec),
    ...(spec.permission === undefined ? {} : { permission: spec.permission }),
    ...(spec.runtimeIsolation === undefined ? {} : { runtimeIsolation: spec.runtimeIsolation }),
    ...(payload.githubReviewTarget === undefined
      ? {}
      : { githubReviewTarget: payload.githubReviewTarget }),
    ...(payload.reviewPublicationTarget === undefined
      ? {}
      : { reviewPublicationTarget: payload.reviewPublicationTarget }),
    env: payload.env ?? {},
    ...(payload.setupCommands === undefined ? {} : { setupCommands: payload.setupCommands }),
    ...(payload.startCommands === undefined ? {} : { startCommands: payload.startCommands }),
    ...(payload.environmentSetupCommandCount === undefined
      ? {}
      : { environmentSetupCommandCount: payload.environmentSetupCommandCount }),
    ...(payload.git === undefined ? {} : { git: payload.git }),
    // The roots hold no credential; the wrapper takes each root's alias by host.
    ...(spec.roots === undefined ? {} : { roots: spec.roots }),
    kilo: payload.kilo,
  };
}

function grantNeedsReissue(platform: Platform, grant: SessionCredentialGrant): boolean {
  return grant.expiresAt - Date.now() < platform.timers().credentialGrantReissueBelowMs;
}

/**
 * Re-issues a ready route's grant once it is inside the re-issue window. Both
 * `deliver` and the alarm use this, so a long execution without new messages
 * renews its grant before the lease ends. A failed re-issue keeps the route
 * while its current grant is valid and lets the alarm retry later; once that
 * grant has expired there is no usable grant left, so the route fails now
 * with the real reason. A proven revocation retires the route here, so the
 * caller stops instead of delivering on the grant the route already holds.
 */
async function renewRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<RouteRenewal> {
  if (route.grant === null || !grantNeedsReissue(platform, route.grant)) {
    return { kind: 'ready', route };
  }
  const { scopeId, expiresAt } = route.grant;
  const outcome = await reissueRouteGrant(platform, storage, db, cred, owners, route, state);
  if (outcome === 'released') return { kind: 'released' };
  if (outcome === 'issued') {
    cred.renewalRetries.delete(scopeId);
  } else if (Date.now() >= expiresAt) {
    cred.renewalRetries.delete(scopeId);
    await failUnrenewableRoute(owners, route.sessionId, state);
    return { kind: 'failed' };
  } else {
    cred.renewalRetries.set(scopeId, Date.now() + platform.timers().credentialGrantRenewalRetryMs);
  }
  return { kind: 'ready', route: (await readRoute(db, route.sessionId)) ?? route };
}

/** The route's grant expired and could not be re-issued: fail with the real reason. */
async function failUnrenewableRoute(
  owners: CredentialOwners,
  sessionId: string,
  state: AllocationState
): Promise<void> {
  await onRouteFailed(
    owners.routes.context(state),
    sessionId,
    'workspace_setup_failed',
    undefined,
    true
  );
}

/**
 * The alarm half of credential renewal. Runs on the serial queue like
 * `deliver`, so it never races a sibling join or release. A shared worktree
 * scope is attempted once for all of its members: a success renews the shared
 * grant, a failure sets the scope's retry, and a failure at expiry fails the
 * other members without another attempt.
 */
async function renewDueRouteGrants(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState
): Promise<void> {
  const routes = await listRoutes(db);
  const retries = cred.renewalRetries;
  pruneCredentialRenewalRetries(retries, routes);
  const threshold = platform.timers().credentialGrantReissueBelowMs;
  const expiredScopes = new Set<string>();
  let admission: Awaited<ReturnType<typeof workspaceComputeAdmission>> | undefined;
  for (const listed of routes) {
    const dueAt = credentialRenewalDueAt(listed, threshold, retries);
    if (dueAt === null || dueAt > Date.now()) continue;
    const route = await readRoute(db, listed.sessionId);
    if (route?.state !== 'ready' || route.grant === null) continue;
    const { scopeId, expiresAt } = route.grant;
    if (requiresSandboxV1(db)) {
      admission ??= await workspaceComputeAdmission(platform, db, owners);
      if (!admission.ok) {
        if (admission.retryable && Date.now() < expiresAt) {
          retries.set(scopeId, Date.now() + platform.timers().credentialGrantRenewalRetryMs);
        } else {
          await failUnrenewableRoute(owners, route.sessionId, state);
        }
        continue;
      }
    }
    if (expiredScopes.has(scopeId) && Date.now() >= route.grant.expiresAt) {
      await failUnrenewableRoute(owners, route.sessionId, state);
    } else if (
      (await renewRouteGrant(platform, storage, db, cred, owners, route, state)).kind === 'failed'
    ) {
      // Only a scope whose shared grant could not be renewed fails its other
      // expired members without another attempt. A released member says
      // nothing about its siblings' membership, so it never does.
      expiredScopes.add(scopeId);
    }
  }
}

/**
 * Re-issues a warm route's grant. The new grant is written only after the
 * provider policy that covers its aliases is applied, so a policy failure
 * leaves the previous grant in place. Any non-`issued` outcome means the
 * caller must not send `session.credentials`; `renewRouteGrant` keeps the
 * route while the previous grant is still due and fails it once that grant
 * has expired, so the Session DO starts a fresh attempt instead of waiting
 * for the backstop. A proven revocation retires the route instead, and reports
 * `released`.
 */
async function reissueRouteGrant(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<'issued' | 'policy_failed' | 'skipped' | 'failed' | 'released'> {
  const source = route.credentialSource;
  if (source === null) return 'skipped';
  const socket = owners.wrapper.bound(state);
  if (socket === null) return 'skipped';
  let issued: RouteGrantIssue;
  try {
    // Bound the token-service round trip so a warm-route `deliver` cannot
    // hang forever; the grant-issue bound is the provider-stop bound.
    issued = await withTimeout(
      issueRouteGrant(platform, storage, db, cred, owners, route.spec, source, route.environment),
      grantIssueTimeoutMs(platform, cred),
      'Credential grant re-issue timed out'
    );
  } catch (error) {
    if (error instanceof OrganizationAccessRevokedError) {
      // The sandbox proved the owner left the organization. Retire the route
      // on the path that proved it, so organization authority ends here
      // instead of continuing on the grant the route already holds.
      await owners.routes.retire(route.sessionId);
      return 'released';
    }
    // An unreadable membership read (or any other failure) keeps the retry
    // schedule, because it is not evidence that the grant is still allowed.
    return 'failed';
  }
  const cloudAgentMcp = await tryIssueCloudAgentMcpGrant(platform, cred, owners, route);
  if (!(await applyCandidateGrantPolicy(platform, db, owners, issued.grant)))
    return 'policy_failed';
  const next: RouteRecord = { ...route, grant: issued.grant, spec: issued.spec };
  publishRouteGrant(db, next);
  // Git/alias material is independent of the runtime-proxy handle, so a
  // re-issue still sends the frame even when the handle string did not change.
  // The canonical handoff runs separately in `runDeliver` maintenance.
  const payload = controlPlaneSessionCredentialsPayloadSchema.parse({
    ...sessionCredentialsPayloadFromGrant(
      issued.grant,
      route.sessionId,
      gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners))
    ),
    ...(cloudAgentMcp ? { cloudAgentMcp } : {}),
  });
  if (owners.wrapper.send(socket, { type: 'session.credentials', ...payload })) {
    recordCloudAgentMcpSent(cred, next, cloudAgentMcp);
    await markRouteCredentialsSent(storage, route.sessionId, issued.grant);
  }
  return 'issued';
}

/**
 * Keeps a worktree scope's shared canonical handle healthy and every member
 * row converged on it. Convergence does not mint: when rows disagree it
 * rewrites them all to the current canonical and fans out, so a claim that
 * replaced the canonical on one row cannot strand another member. A canonical
 * within the threshold is handed off to an active member whose live delegation
 * outlives it; a canonical that has already ended is recovered through any
 * member whose delegation is still live. A failed mint, a full accepted set,
 * or no live member leaves the grant unchanged, and the caller fails only on
 * verified expiry. Never evicts an unexpired handle.
 *
 * The delegation reads, the mint and the policy update run on the serial
 * queue. Their count is bounded by the scope member cap, each read is bounded
 * by the grant-issue timeout, and no read or mint starts until the canonical is
 * within the threshold or has ended.
 */
async function maintainAdoptedScopeHandle(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  grant: SessionCredentialGrant,
  state: AllocationState,
  forceRotation = false
): Promise<{ grant: SessionCredentialGrant; adopted: boolean }> {
  const proxy = grant.kilo.runtimeProxy;
  if (proxy === undefined || proxy.members.length === 0) return { grant, adopted: false };
  const fence = runtimeProxyFenceFor(platform, owners, state);
  if (fence === null || !(await isAdoptedScopeAtFence(storage, grant, fence))) {
    return { grant, adopted: false };
  }
  const now = Date.now();
  const scopeKey = scopeGrantId(grant);
  const canonical = await selectCanonicalForScope(platform, storage, grant, fence, null);
  const entries = await listAcceptedHandlesForScope(storage, scopeKey, fence, now);

  if (canonical !== null && proxy.members.some(member => member.handle !== canonical.handle)) {
    // Only converge onto a canonical a current member can still serve; a
    // canonical whose issuer left the scope is left to the members that hold
    // it, as admission already decided for the requestor that could not.
    const converged = canonical.usable ? setAllMemberHandles(grant, canonical.handle) : grant;
    if (converged !== grant && (await applyCandidateGrantPolicy(platform, db, owners, converged))) {
      storage.transactionSync(() => writeScopeGrant(db, converged));
      await fanoutCanonicalCredentials(platform, storage, db, owners, converged, state);
      logScopeHandleMaintenance(grant.scopeId, 'converged');
      return { grant: converged, adopted: true };
    }
  }

  const nearExpiry =
    canonical !== null && canonical.exp - now < platform.timers().credentialGrantReissueBelowMs;
  if (canonical !== null && !nearExpiry && !forceRotation) return { grant, adopted: true };

  const ownerId = await owners.sessions.owner();
  if (ownerId === null) return { grant, adopted: true };
  const canonicalIssuerSessionId = canonical?.issuerSessionId ?? null;
  const routes = await listRoutes(db);
  const members: HandoffMemberState[] = await Promise.all(
    proxy.members.map(async member => {
      const route = routes.find(candidate => candidate.sessionId === member.sessionId);
      const active = isActiveScopeMember(member, route, grant);
      let delegationExpiresAt: number | null = null;
      if (active) {
        const peer = owners.sessions.peer(ownerId, member.sessionId);
        if (peer !== null) {
          try {
            delegationExpiresAt = await withTimeout(
              peer.getRuntimeProxyDelegationExpiresAt({
                sandboxId: platform.sandboxId,
                directory: grant.directory,
                kiloSessionId: member.kiloSessionId,
              }),
              scopeBackingTokenMs(platform),
              'Delegation expiry read timed out'
            );
          } catch {
            delegationExpiresAt = null;
          }
        }
      }
      return { ...member, delegationExpiresAt, active };
    })
  );
  const candidate = selectHandoffCandidate({
    canonicalExp: canonical === null ? now : canonical.exp,
    members,
  });
  if (candidate === null) {
    logScopeHandleMaintenance(
      grant.scopeId,
      canonical === null ? 'no_live_member' : 'no_extending_member'
    );
    return { grant, adopted: true };
  }
  // A same-issuer mint returns the same handle/exp, so never claim an
  // extension that did not happen. Recovery has no issuer to compare against.
  if (
    !forceRotation &&
    canonicalIssuerSessionId !== null &&
    candidate.sessionId === canonicalIssuerSessionId
  ) {
    logScopeHandleMaintenance(grant.scopeId, 'not_needed');
    return { grant, adopted: true };
  }
  const peer = owners.sessions.peer(ownerId, candidate.sessionId);
  if (peer === null) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const candidateAttempt = routes.find(route => route.sessionId === candidate.sessionId)?.attemptId;
  if (candidateAttempt === undefined) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const minted = await cred.mints.direct(peer, fence, candidateAttempt);
  if (minted !== null && 'type' in minted) {
    logScopeHandleMaintenance(grant.scopeId, 'runtime_authorization_denied');
    return { grant, adopted: true };
  }
  if (minted === null || minted.exp <= now || minted.issuerSessionId !== candidate.sessionId) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  if (canonical !== null && minted.exp <= canonical.exp && !forceRotation) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const mintedClaims = await verifyRuntimeCredentialProxyHandle(
    platform.env(),
    minted.handle,
    secretsContext(platform)
  );
  if (mintedClaims !== null && !runtimeProxyClaimsMatchFence(mintedClaims, fence)) {
    return { grant, adopted: true };
  }
  if (mintedClaims === null || mintedClaims.userId !== ownerId) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }

  const updated = setAllMemberHandles(grant, minted.handle);
  const candidateDigest = await digestRuntimeProxyHandle(minted.handle);
  const alreadyAccepted = entries.some(entry =>
    constantTimeEqual(entry.handleDigest, candidateDigest)
  );
  // A same-fence mint through a member that already holds the handle returns
  // the same string, so the rows do not change; the handle must still be
  // accepted or the scope keeps looking adopted without a servable entry.
  if (updated === grant && alreadyAccepted) return { grant, adopted: true };
  const exactConnection = 'fence' in mintedClaims;
  const liveCount = exactConnection
    ? entries.filter(entry => entry.fence.connectionId === fence.connectionId).length
    : entries.length;
  if (!alreadyAccepted && liveCount >= ACCEPTED_HANDLES_MAX) {
    logScopeHandleMaintenance(grant.scopeId, 'set_full');
    return { grant, adopted: true };
  }
  if (updated !== grant && !(await applyCandidateGrantPolicy(platform, db, owners, updated))) {
    logScopeHandleMaintenance(grant.scopeId, 'mint_failed');
    return { grant, adopted: true };
  }
  const entry = {
    handleDigest: candidateDigest,
    handle: minted.handle,
    issuerSessionId: minted.issuerSessionId,
    scopeId: grant.scopeId,
    exp: minted.exp,
    fence,
  };
  let committed = true;
  storage.transactionSync(() => {
    const added = addAcceptedHandleSync(storage.kv, scopeKey, entry, now, exactConnection);
    if (added !== 'added' && added !== 'present') {
      committed = false;
      return;
    }
    if (updated !== grant) writeScopeGrant(db, updated);
  });
  if (!committed) {
    logScopeHandleMaintenance(grant.scopeId, 'set_full');
    return { grant, adopted: true };
  }
  await fanoutCanonicalCredentials(platform, storage, db, owners, updated, state);
  logScopeHandleMaintenance(updated.scopeId, canonical === null ? 'expired_recovered' : 'rotated');
  return { grant: updated, adopted: true };
}

function logScopeHandleMaintenance(
  scopeId: string,
  outcome:
    | 'converged'
    | 'not_needed'
    | 'no_extending_member'
    | 'no_live_member'
    | 'set_full'
    | 'mint_failed'
    | 'runtime_authorization_denied'
    | 'rotated'
    | 'expired_recovered'
): void {
  logger.withFields({ scopeId, outcome }).info('Control-plane scope handle maintenance');
}

/**
 * Sends the current canonical credentials to every ready or preparing member
 * of the scope whose last-sent handle differs. A preparing member is sent but
 * not marked delivered: it may be running an older wrapper that drops the
 * frame, and `session.ready` reconciles that. Frames whose handle is not the
 * current canonical are never sent.
 */
async function fanoutCanonicalCredentials(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: CredentialOwners,
  grant: SessionCredentialGrant,
  state: AllocationState
): Promise<void> {
  if (grant.kilo.runtimeProxy === undefined) return;
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  const gitSigning = gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners));
  const scopeKey = scopeGrantId(grant);
  for (const route of await listRoutes(db)) {
    if (route.state !== 'ready' && route.state !== 'preparing') continue;
    if (route.grant === null || scopeGrantId(route.grant) !== scopeKey) continue;
    const handle = memberHandleForSession(grant, route.sessionId);
    if (handle === null) continue;
    const digest = await digestRuntimeProxyHandle(handle);
    const lastSent = await readLastSentHandleDigest(storage, route.sessionId);
    if (lastSent !== null && constantTimeEqual(lastSent, digest)) continue;
    const sent = owners.wrapper.send(socket, {
      type: 'session.credentials',
      ...sessionCredentialsPayloadFromGrant(grant, route.sessionId, gitSigning),
    });
    if (sent && route.state === 'ready') {
      await markLastSentHandle(storage, route.sessionId, digest);
    }
  }
}

/** Records the handle a `session.prepare`/`session.credentials` frame carried. */
async function markRouteCredentialsSent(
  storage: DurableObjectStorage,
  sessionId: string,
  grant: SessionCredentialGrant
): Promise<void> {
  const handle = memberHandleForSession(grant, sessionId);
  if (handle === null) return;
  await markLastSentHandle(storage, sessionId, await digestRuntimeProxyHandle(handle));
}

/**
 * Reconciliation for an adopted route: send the current canonical when the
 * route's last-sent marker no longer matches its row. It covers a preparing
 * route that missed a fanout (an older wrapper drops credentials frames before
 * it is prepared) and a ready route whose socket was down when a fanout was
 * attempted. A no-op when the strings already agree, so a normal prepare sends
 * nothing extra.
 */
async function ensureRouteCredentialsCurrent(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  sessionId: string,
  state: AllocationState
): Promise<void> {
  const route = await readRoute(db, sessionId);
  let grant = route?.grant ?? null;
  if (route === null || grant === null) return;
  const fence = runtimeProxyFenceFor(platform, owners, state);
  if (!(await isAdoptedScopeAtFence(storage, grant, fence))) return;
  if (platform.env().RUNTIME_HANDLE_ISSUER === 'uts' && fence !== null) {
    const entries = await listAcceptedHandlesForScope(storage, scopeGrantId(grant), fence);
    if (!entries.some(entry => entry.fence.connectionId === fence.connectionId)) {
      const maintained = await maintainAdoptedScopeHandle(
        platform,
        storage,
        db,
        cred,
        owners,
        grant,
        state,
        true
      );
      if (maintained.grant === grant) return;
      grant = maintained.grant;
    }
  }
  const handle = memberHandleForSession(grant, sessionId);
  if (handle === null) return;
  const digest = await digestRuntimeProxyHandle(handle);
  const lastSent = await readLastSentHandleDigest(storage, sessionId);
  if (lastSent !== null && constantTimeEqual(lastSent, digest)) return;
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  if (
    owners.wrapper.send(socket, {
      type: 'session.credentials',
      ...sessionCredentialsPayloadFromGrant(
        grant,
        sessionId,
        gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners))
      ),
    })
  ) {
    await markLastSentHandle(storage, sessionId, digest);
  }
}

/** Whether this route's runtime-proxy handle has verifiably expired. */
async function routeRuntimeProxyExpired(
  platform: Platform,
  grant: SessionCredentialGrant,
  sessionId: string
): Promise<boolean> {
  const handle = memberHandleForSession(grant, sessionId);
  if (handle === null) return false;
  const expiresAt = await verifyRuntimeCredentialProxyHandleExpiresAt(
    platform.env(),
    handle,
    secretsContext(platform)
  );
  return expiresAt !== null && expiresAt <= Date.now();
}

/**
 * The one owner of "is this scope adopted?": a worktree proxy scope with at
 * least one accepted entry under `fence`, including an expired-but-still-stored
 * entry (the adoption marker). Existing allocations retain per-session handles,
 * even when a newer wrapper reconnects or their last scope member leaves.
 */
async function isAdoptedScopeAtFence(
  storage: DurableObjectStorage,
  grant: SessionCredentialGrant,
  fence: ControlRuntimeCredentialProxyFence | null
): Promise<boolean> {
  if (fence === null || readRuntimeContract(storage.kv, fence.allocationId) !== 'worktree')
    return false;
  const marker = await hasAcceptedScopeHandle(storage, scopeGrantId(grant), fence);
  return isAdoptableWorktreeScope({ grant, acceptedMarker: marker });
}

/** The managed outbound container id for the current provider/allocation. */
function outboundContainerIdFor(platform: Platform, owners: CredentialOwners): string | null {
  // The container is the containment boundary. When containment is off there
  // is no proxy container to name, and the environment may not even bind the
  // containment namespaces (the e2e Worker strips them).
  if (!credentialContainmentEnabled(owners)) return null;
  const provider = owners.provider.kind();
  const { retired, credentialTransport } = PROVIDER_DESCRIPTORS[provider];
  if (retired) return null;
  if (credentialTransport !== 'outbound-proxy') return platform.sandboxId;
  return (
    getManagedOutboundContainerId(provider, platform.env(), {
      logicalSandboxId: platform.sandboxId,
      physicalSandboxId: platform.sandboxId,
    }) ?? null
  );
}

/** Saved requirements remain authoritative until the old allocation stops. */
function credentialContainmentEnabled(owners: CredentialOwners): boolean {
  const containment = owners.provider.containment();
  return containment.kilocode || containment.github;
}

async function activeGrants(db: RouteDatabase, now: number): Promise<SessionCredentialGrant[]> {
  return listScopeGrants(db).filter(
    grant => hasRuntimeCredentialProxy(grant) && grant.expiresAt > now
  );
}

/**
 * Rebuilds the Vercel network policy from the stored grants (or a caller's
 * candidate set) through the provider's contained-credential hook. Runs inside
 * the operation queue and does not stop the sandbox: it returns `false` on
 * failure so callers can decide (retry vs. fail closed). Transient failures
 * keep the route alive so a later send can retry. A live Vercel sandbox
 * whose adapter lacks the hook cannot apply the policy, so it fails closed
 * exactly like a throwing hook.
 */
async function refreshVercelNetworkPolicy(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners,
  grantsOverride?: readonly SessionCredentialGrant[]
): Promise<boolean> {
  if (PROVIDER_DESCRIPTORS[owners.provider.kind()].credentialTransport !== 'network-policy')
    return true;
  try {
    const state = await owners.allocation.read();
    const providerRef = state.providerRef;
    const provider = owners.provider.adapter();
    if (state.kind === 'stopping' || state.kind === 'stopped') return true;
    if (providerRef === null) return true;
    if (!provider.applyContainedCredentials) return false;
    const grants = grantsOverride ?? (await activeGrants(db, Date.now()));
    await withTimeout(
      provider.applyContainedCredentials(providerRef, grants),
      platform.timers().providerStopAttemptMs,
      'Sandbox network policy update timed out'
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * The stop reason after a refused policy update: a platform failure. The
 * policy of a sandbox with an egress allowlist also holds the list, so that
 * stop names the network policy.
 */
function refusedPolicyStopReason(
  owners: CredentialOwners
): 'sandbox_lost' | 'network_policy_failed' {
  return owners.provider.pin()?.egressAllowlist === undefined
    ? 'sandbox_lost'
    : 'network_policy_failed';
}

/**
 * Fail-closed revocation path: if the released session's alias cannot be
 * removed from the provider policy, stop the sandbox.
 */
async function applyVercelNetworkPolicyOrStop(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners
): Promise<void> {
  if (await refreshVercelNetworkPolicy(platform, db, owners)) return;
  const state = await owners.allocation.read();
  if (state.kind === 'stopped' || state.kind === 'stopping') return;
  const reason = refusedPolicyStopReason(owners);
  await platform.dispatch({ type: 'stop-requested', at: Date.now(), reason });
}

/** Whether the bound wrapper builds the personal commit-signing Git environment. */
function wrapperSupportsGitSigning(owners: CredentialOwners, socket: WebSocket): boolean {
  return owners.wrapper.attachment(socket)?.supportsGitSigning === true;
}

/**
 * The workspace's signing identity, or null. Every live route must hold a
 * grant whose managed roots agree on one personal identity: the runtime, HOME
 * and Git configuration are shared, so a partial or mixed workspace signs
 * nothing. The endpoint is the same value the shim posts to: the Worker facade
 * for a provider that stamps its origin, or the stack proxy for an EC2 sandbox
 * whose proxy is new enough to answer a signing request.
 */
async function workspaceGitSigning(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners
): Promise<ControlPlaneGitSigning | null> {
  const signUrl =
    owners.provider.kind() === 'aws-ec2'
      ? await owners.egress.awsGitSignUrl()
      : gitCommitSigningFacadeUrl(platform.env().WORKER_URL);
  if (signUrl === null) return null;
  const grants = (await listRoutes(db))
    .filter(route => route.state !== 'failed' && route.grant !== null)
    .map(route => route.grant as SessionCredentialGrant);
  const signing = unanimousWorkspaceGitSigning(grants);
  return signing === null ? null : { publicKey: signing.publicKey, email: signing.email, signUrl };
}

/**
 * The signing projection for one frame: only a wrapper that advertised the
 * capability receives it, so an older strict-schema wrapper never sees a
 * field it would reject.
 */
function gitSigningFor(
  owners: CredentialOwners,
  socket: WebSocket,
  signing: ControlPlaneGitSigning | null
): ControlPlaneGitSigning | undefined {
  return signing !== null && wrapperSupportsGitSigning(owners, socket) ? signing : undefined;
}

/** One sanitized failure line: stage, error class and secret count only. */
function logPrepareFrameMaterializationFailure(
  platform: Platform,
  route: RouteRecord,
  error: unknown
): void {
  const encrypted = route.credentialSource?.encryptedSecrets;
  logger
    .withFields({
      sandboxId: platform.sandboxId,
      sessionId: route.sessionId,
      attemptId: route.attemptId,
      stage: materializationStage(error),
      secretCount: encrypted === undefined ? 0 : Object.keys(encrypted).length,
      errorClass:
        error instanceof PrepareFrameMaterializationError
          ? (error.sourceErrorName ?? error.name)
          : errorClassName(error),
    })
    .warn('session.prepare frame materialization failed');
}

function prepareCredentials(
  grant: SessionCredentialGrant,
  sessionId: string,
  signing: ControlPlaneGitSigning | undefined
): ControlPlaneSessionCredentialsPayload {
  return controlPlaneSessionCredentialsPayloadSchema.parse(
    sessionCredentialsPayloadFromGrant(grant, sessionId, signing)
  );
}

/**
 * Runtime credential proxy: mint the handle through the Session DO (bounded by
 * the grant bound, fence passed in), bind it for Vercel, then send
 * `session.prepare`. Runs off the serial queue; a mint or bind failure fails
 * the fenced attempt as `workspace_setup_failed`. An adopted worktree scope
 * routes through the canonical-handle path instead.
 */
async function sendSessionPrepareWithRuntimeProxy(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  sessionId: string,
  attemptId: string
): Promise<void> {
  try {
    const route = await readRoute(db, sessionId);
    if (!isCurrentPreparingAttempt(route, attemptId)) return;
    if (route.grant === null || route.grant.kilo.runtimeProxy === undefined) return;
    // One owner per sandbox, stored on first prepare/registration;
    // the Session DO name is `ownerId:sessionId`.
    const ownerId = await owners.sessions.owner();
    const peer = ownerId === null ? null : owners.sessions.peer(ownerId, sessionId);
    const fence = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());

    if (fence !== null && (await isAdoptedScopeAtFence(storage, route.grant, fence))) {
      const outcome = await sendSessionPrepareWithAdoptedScope(
        platform,
        storage,
        db,
        cred,
        owners,
        {
          route,
          sessionId,
          attemptId,
          ownerId,
          peer,
          fence,
        }
      );
      if (outcome === 'done') return;
    }

    await sendSessionPrepareWithPerSessionHandle(platform, storage, db, cred, owners, {
      route,
      sessionId,
      attemptId,
      ownerId,
      peer,
      fence,
    });
  } catch (error) {
    // A throw here (read/parse/bind) must still fail the fenced attempt; the
    // failure path is itself guarded so it cannot escape this off-queue task.
    logger
      .withFields({ sandboxId: platform.sandboxId, sessionId, attemptId, ...errorLogFields(error) })
      .warn('session.prepare dispatch failed');
    try {
      await owners.routes.failAttempt(sessionId, attemptId);
    } catch {
      // Best effort only.
    }
  }
}

/** When the ready runtime's credential refresh is due to run again; later while one is in flight. */
function readyRuntimeRetryAt(
  platform: Platform,
  cred: CredentialState,
  state: AllocationState
): number | null {
  const readyRetry =
    platform.env().RUNTIME_HANDLE_ISSUER === 'uts' && state.kind === 'connected'
      ? cred.readyRetry.read()
      : undefined;
  return readyRetry !== undefined && readyRetry.connectionId === state.connectionId
    ? cred.readyRetry.running(readyRetry.connectionId)
      ? Math.max(readyRetry.at, Date.now() + READY_RUNTIME_RETRY_MS)
      : readyRetry.at
    : null;
}

function launchReadyRuntimeRefresh(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState
): void {
  if (platform.env().RUNTIME_HANDLE_ISSUER !== 'uts' || state.kind !== 'connected') return;
  const pending = cred.readyRetry.read();
  if (
    pending === undefined ||
    pending.connectionId !== state.connectionId ||
    pending.at > Date.now() ||
    cred.readyRetry.running(pending.connectionId)
  )
    return;
  cred.readyRetry.start(pending.connectionId);
  platform.waitUntil(
    (async () => {
      let routes = pending.routes ?? [];
      try {
        routes = await refreshReadyRuntimeHandles(
          platform,
          storage,
          db,
          cred,
          owners,
          state,
          pending.routes
        );
      } finally {
        await platform.enqueue(async () => {
          cred.readyRetry.finish(pending.connectionId);
          const current = await owners.allocation.read();
          if (current.connectionId !== pending.connectionId) return;
          cred.readyRetry.retain(pending.connectionId, routes);
          await platform.reschedule(current);
        });
      }
    })().catch(() => undefined)
  );
}

async function refreshReadyRuntimeHandles(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  state: AllocationState,
  retry?: ReadyRuntimeRetryRoute[]
): Promise<ReadyRuntimeRetryRoute[]> {
  const fence = runtimeProxyFenceFor(platform, owners, state);
  if (fence === null) return [];
  const ownerId = await owners.sessions.owner();
  if (ownerId === null) return [];
  const nextRetry: ReadyRuntimeRetryRoute[] = [];
  const deadlines = retry && new Map(retry.map(route => [route.sessionId, route.deadline]));
  for (const route of await listRoutes(db)) {
    const grant = route.grant;
    if (route.state !== 'ready' || grant?.kilo.runtimeProxy === undefined) continue;
    if (deadlines && !deadlines.has(route.sessionId)) continue;
    const shared = await platform.enqueue(async () => {
      const current = await owners.allocation.read();
      if (current.kind !== 'connected' || current.connectionId !== fence.connectionId) return true;
      if (!(await isAdoptedScopeAtFence(storage, grant, fence))) return false;
      await ensureRouteCredentialsCurrent(
        platform,
        storage,
        db,
        cred,
        owners,
        route.sessionId,
        current
      ).catch(() => undefined);
      return true;
    });
    if (shared) continue;
    const oldHandle = memberHandleForSession(grant, route.sessionId);
    if (oldHandle === null) continue;
    const originalDeadline = deadlines?.get(route.sessionId) ?? persistedHandleDeadline(oldHandle);
    if (originalDeadline === null || originalDeadline <= Date.now()) continue;
    const retryRoute = { sessionId: route.sessionId, deadline: originalDeadline };
    const peer = owners.sessions.peer(ownerId, route.sessionId);
    const handle =
      peer === null
        ? null
        : await mintRuntimeProxyGrant(platform, cred, owners, peer, fence, route.attemptId);
    if (handle === null) {
      nextRetry.push(retryRoute);
      continue;
    }
    if (typeof handle !== 'string') continue;
    const deadline = persistedHandleDeadline(handle);
    if (deadline === null || deadline > originalDeadline || deadline <= Date.now()) continue;
    try {
      await cred.bind({
        ownerId,
        sessionId: route.sessionId,
        directory: route.spec.directory,
        kiloSessionId: route.spec.kiloSessionId,
        handle,
      });
    } catch {
      nextRetry.push(retryRoute);
      continue;
    }
    const sent = await platform.enqueue(async () => {
      const current = await owners.allocation.read();
      if (current.kind !== 'connected' || current.connectionId !== fence.connectionId) return true;
      const latest = await readRoute(db, route.sessionId);
      if (
        latest?.state !== 'ready' ||
        latest.grant === null ||
        memberHandleForSession(latest.grant, route.sessionId) !== handle ||
        deadline <= Date.now()
      )
        return true;
      const socket = owners.wrapper.bound(current);
      if (socket === null) return false;
      const gitSigning = gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners));
      return owners.wrapper.send(socket, {
        type: 'session.credentials',
        ...sessionCredentialsPayloadFromGrant(latest.grant, route.sessionId, gitSigning),
      });
    });
    if (!sent) nextRetry.push(retryRoute);
  }
  return nextRetry;
}

/**
 * The per-session path: mint through the requesting member, bind when the
 * stored handle is stale, then send. Used for legacy grants, non-worktree
 * scopes, migration scopes, and an adopted scope the claim re-check rejects.
 */
async function sendSessionPrepareWithPerSessionHandle(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  input: {
    route: RouteRecord;
    sessionId: string;
    attemptId: string;
    ownerId: string | null;
    peer: ControlPlaneSessionPeer | null;
    fence: ControlRuntimeCredentialProxyFence | null;
  }
): Promise<void> {
  const { sessionId, attemptId, ownerId, peer, fence } = input;
  let route = input.route;
  const member = route.grant?.kilo.runtimeProxy?.members.find(
    candidate => candidate.sessionId === sessionId
  );
  // The fence the handle in the frame belongs to; null when we send an
  // already-bound member without a fresh mint.
  let mintedFence: ControlRuntimeCredentialProxyFence | null = null;

  if (fence === null || ownerId === null || peer === null) {
    // No allocation to mint against (or no Session peer): an existing member
    // is the only handle we have; without one the preparation cannot proceed.
    if (member === undefined) {
      await owners.routes.failAttempt(sessionId, attemptId);
      return;
    }
  } else {
    // Fence-keyed and idempotent: the same allocation/wrapper returns the same
    // persisted grant, a restart or reallocation returns a new one.
    const handle = await mintRuntimeProxyGrant(platform, cred, owners, peer, fence, attemptId);
    if (typeof handle !== 'string') {
      await owners.routes.failAttempt(
        sessionId,
        attemptId,
        handle === null ? undefined : 'runtime_authorization_denied'
      );
      return;
    }
    // A wrapper restart or reallocation during the mint means another task
    // owns the current fence; drop out without failing the attempt it is
    // preparing.
    const afterMint = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
    if (afterMint === null || !sameRuntimeProxyControlBinding(fence, afterMint)) return;
    // A member minted under the current fence is already bound; a member from
    // a superseded fence (wrapper restart or reallocation while the route is
    // still preparing) must be replaced, or the wrapper receives a stale
    // handle the proxy cannot resolve.
    if (
      member === undefined ||
      runtimeProxyHandleGrantId(member.handle) !== runtimeProxyHandleGrantId(handle) ||
      (platform.env().RUNTIME_HANDLE_ISSUER === 'uts' && member.handle !== handle)
    ) {
      try {
        await cred.bind({
          ownerId,
          sessionId,
          kiloSessionId: route.spec.kiloSessionId,
          directory: route.spec.directory,
          handle,
        });
      } catch {
        await owners.routes.failAttempt(sessionId, attemptId);
        return;
      }
      // A restart during the bind supersedes this task too: do not send.
      const afterBind = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
      if (afterBind === null || !sameRuntimeProxyControlBinding(fence, afterBind)) return;
      const refreshed = await readRoute(db, sessionId);
      if (!isCurrentPreparingAttempt(refreshed, attemptId)) return;
      if (refreshed.grant === null || refreshed.grant.kilo.runtimeProxy === undefined) return;
      route = refreshed;
    }
    mintedFence = fence;
  }

  await sendPreparedRouteFrame(
    platform,
    storage,
    db,
    cred,
    owners,
    sessionId,
    attemptId,
    mintedFence
  );
}

/**
 * Canonical adoption: one accepted handle per worktree scope. The first
 * prepare mints through its requesting member (single-flight so concurrent
 * preparers share one mint); a joiner copies the canonical string; a candidate
 * only replaces a canonical when it can be served and expires later. The mint
 * stays off the serial queue; claim/adopt runs on it. Returns `per-session`
 * when the scope must fall back to the legacy path.
 */
async function sendSessionPrepareWithAdoptedScope(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  input: {
    route: RouteRecord;
    sessionId: string;
    attemptId: string;
    ownerId: string | null;
    peer: ControlPlaneSessionPeer | null;
    fence: ControlRuntimeCredentialProxyFence | null;
  }
): Promise<'done' | 'per-session'> {
  const { route, sessionId, attemptId, ownerId, peer, fence } = input;
  const grant = route.grant;
  if (grant === null || grant.kilo.runtimeProxy === undefined) return 'done';
  if (fence === null || ownerId === null || peer === null) return 'per-session';
  const now = Date.now();
  const threshold = platform.timers().credentialGrantReissueBelowMs;
  const canonical = await selectCanonicalForScope(platform, storage, grant, fence, sessionId);
  const needsMint = canonical === null || !canonical.usable || canonical.exp - now < threshold;
  const mintKey = canonicalMintKey(scopeGrantId(grant), fence);
  let candidate = needsMint ? await cred.mints.shared(mintKey, peer, fence, attemptId) : null;
  if (needsMint && candidate === null) {
    const own = await cred.mints.direct(peer, fence, attemptId);
    candidate = own !== null && 'handle' in own ? own : null;
  }
  let claim = await claimAdoptedScopeHandle(platform, storage, db, owners, {
    sessionId,
    attemptId,
    ownerId,
    kiloSessionId: route.spec.kiloSessionId,
    candidate,
    mintFence: fence,
  });
  if (claim.kind === 'per-session') return 'per-session';
  let failureStage: 'runtime_authorization_denied' | undefined;
  if (claim.kind === 'remint') {
    const own = await cred.mints.direct(peer, fence, attemptId);
    claim = await claimAdoptedScopeHandle(platform, storage, db, owners, {
      sessionId,
      attemptId,
      ownerId,
      kiloSessionId: route.spec.kiloSessionId,
      candidate: own !== null && 'handle' in own ? own : null,
      mintFence: fence,
    });
    if (claim.kind === 'per-session') return 'per-session';
    // A remint that still cannot mint leaves no handle to serve.
    if (claim.kind === 'remint') {
      claim = { kind: 'fail' };
      if (own !== null && 'type' in own) failureStage = 'runtime_authorization_denied';
    }
  }
  if (claim.kind === 'stale') return 'done';
  if (claim.kind === 'fail') {
    await owners.routes.failAttempt(sessionId, attemptId, failureStage);
    return 'done';
  }
  await sendPreparedRouteFrame(platform, storage, db, cred, owners, sessionId, attemptId, fence);
  return 'done';
}

/**
 * Sends `session.prepare` for a preparing route, re-reading the route and the
 * allocation from one read so a restart between adoption and send cannot
 * deliver a stale handle.
 */
async function sendPreparedRouteFrame(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  sessionId: string,
  attemptId: string,
  expectedFence: ControlRuntimeCredentialProxyFence | null
): Promise<void> {
  const state = await owners.allocation.read();
  const socket = owners.wrapper.bound(state);
  if (socket === null) return;
  if (snapshotRestorePending(db, state.allocationId)) return;
  const latest = await readRoute(db, sessionId);
  if (!isCurrentPreparingAttempt(latest, attemptId)) return;
  if (latest.grant === null || latest.grant.kilo.runtimeProxy === undefined) return;
  if (expectedFence !== null) {
    const sendFence = runtimeProxyFenceFor(platform, owners, state);
    if (sendFence === null || !sameRuntimeProxyControlBinding(expectedFence, sendFence)) return;
  }
  if (
    workspaceMcpBinding(latest) !== null &&
    resolveCloudAgentMcpUrl(platform.env().CLOUD_AGENT_MCP_URL_OVERRIDE) === null
  ) {
    // The frame schema would reject this URL on every attempt. Fail now with
    // a configuration reason; the log names the key but never its value.
    logger
      .withFields({
        sandboxId: platform.sandboxId,
        sessionId,
        attemptId,
        envKey: CLOUD_AGENT_MCP_URL_OVERRIDE_KEY,
      })
      .error(INVALID_CLOUD_AGENT_MCP_URL_OVERRIDE);
    await owners.routes.failAttempt(
      sessionId,
      attemptId,
      'cloud_agent_mcp_url_invalid',
      'invalid_configuration'
    );
    return;
  }
  const cloudAgentMcp = await tryIssueCloudAgentMcpGrant(platform, cred, owners, latest);
  const privateKey = await readCloudAgentNextSecret(
    platform.env(),
    'AGENT_ENV_VARS_PRIVATE_KEY',
    secretsContext(platform)
  ).catch(() => undefined);
  let frame: MaterializedPrepareFrame;
  try {
    frame = owners.routes.prepareFrame(latest, socket, privateKey);
  } catch (error) {
    logPrepareFrameMaterializationFailure(platform, latest, error);
    await owners.routes.failAttempt(sessionId, attemptId, materializationStage(error));
    return;
  }

  const workspaceOwned = requiresSandboxV1(db);
  const dispatch = async () => {
    const gitSigning = await workspaceGitSigning(platform, db, owners);
    const sendState = await owners.allocation.read();
    if (owners.wrapper.bound(sendState) !== socket) return null;
    const sendRoute = await readRoute(db, sessionId);
    if (!isCurrentPreparingAttempt(sendRoute, attemptId)) return null;
    if (sendRoute.grant === null || sendRoute.grant.kilo.runtimeProxy === undefined) return null;
    if (expectedFence !== null) {
      const sendFence = runtimeProxyFenceFor(platform, owners, sendState);
      if (sendFence === null || !sameRuntimeProxyControlBinding(expectedFence, sendFence))
        return null;
    }
    if (
      workspaceOwned &&
      (readWorkspaceSpec(db)?.desiredState !== 'ready' ||
        owners.stop.inFlight() ||
        sendRoute.attemptDeadlineAt <= Date.now())
    )
      return null;
    const credentials = controlPlaneSessionCredentialsPayloadSchema.parse({
      ...prepareCredentials(sendRoute.grant, sessionId, gitSigningFor(owners, socket, gitSigning)),
      ...(cloudAgentMcp ? { cloudAgentMcp } : {}),
    });
    if (!owners.wrapper.send(socket, { ...frame, credentials })) return null;
    recordCloudAgentMcpSent(cred, sendRoute, cloudAgentMcp);
    return sendRoute.grant;
  };
  const grant = await (workspaceOwned ? platform.enqueue(dispatch) : dispatch());
  if (grant !== null) await markRouteCredentialsSent(storage, sessionId, grant);
}

/**
 * Claims and commits the handle for one preparing route on the serial queue.
 * Every authorization and policy check runs before the accepted entry and the
 * requesting member's row commit together in one `transactionSync`, so a
 * failed check leaves no orphan. Returns `per-session` when the scope must
 * fall back, `remint` when a shared mint cannot bind for this requestor.
 */
function claimAdoptedScopeHandle(
  platform: Platform,
  storage: DurableObjectStorage,
  db: RouteDatabase,
  owners: CredentialOwners,
  input: {
    sessionId: string;
    attemptId: string;
    ownerId: string;
    kiloSessionId: string;
    candidate: CanonicalHandleMint | null;
    mintFence: ControlRuntimeCredentialProxyFence;
  }
): Promise<ScopeHandleClaim> {
  return platform.enqueue(async () => {
    const route = await readRoute(db, input.sessionId);
    if (!isCurrentPreparingAttempt(route, input.attemptId)) return { kind: 'stale' };
    const grant = route.grant;
    if (grant === null || grant.kilo.runtimeProxy === undefined) return { kind: 'stale' };
    const allocation = await owners.allocation.read();
    const fence = runtimeProxyFenceFor(platform, owners, allocation);
    if (fence === null) return { kind: 'stale' };
    const scopeKey = scopeGrantId(grant);
    const now = Date.now();
    if (grant.expiresAt <= now) return { kind: 'fail' };

    const entries = await listAcceptedHandlesForScope(storage, scopeKey, fence, now);
    const acceptedDigests = new Set(entries.map(entry => entry.handleDigest));
    const marker = await hasAcceptedScopeHandle(storage, scopeKey, fence);
    if (
      readRuntimeContract(storage.kv, fence.allocationId) !== 'worktree' ||
      !isAdoptableWorktreeScope({ grant, acceptedMarker: marker })
    ) {
      return { kind: 'per-session' };
    }

    let candidate = input.candidate;
    const staleFence =
      candidate !== null &&
      (!sameRuntimeProxyControlBinding(input.mintFence, fence) ||
        (platform.env().RUNTIME_HANDLE_ISSUER === 'uts' &&
          input.mintFence.connectionId !== fence.connectionId));
    if (staleFence) candidate = null;
    const canonical = await selectCanonicalForScope(
      platform,
      storage,
      grant,
      fence,
      input.sessionId
    );
    const choice = decideCanonicalHandle({
      canonical: canonical === null ? null : { handle: canonical.handle, exp: canonical.exp },
      canonicalUsable: canonical?.usable ?? false,
      candidate,
      now,
      thresholdMs: platform.timers().credentialGrantReissueBelowMs,
    });

    let finalHandle: string | null = null;
    let adoptCandidate = false;
    let candidateDigest: string | null = null;
    if (choice.action === 'keep-canonical') {
      finalHandle = choice.handle;
    } else if (choice.action === 'adopt-candidate' && candidate !== null) {
      candidateDigest = await digestRuntimeProxyHandle(candidate.handle);
      const present = acceptedDigests.has(candidateDigest);
      const liveCount =
        platform.env().RUNTIME_HANDLE_ISSUER === 'uts'
          ? entries.filter(entry => entry.fence.connectionId === fence.connectionId).length
          : entries.length;
      if (!present && liveCount >= ACCEPTED_HANDLES_MAX) {
        // The set is full: keep serving a valid canonical if there is one.
        if (canonical !== null && canonical.usable && canonical.exp > now) {
          finalHandle = canonical.handle;
        }
      } else {
        finalHandle = candidate.handle;
        adoptCandidate = true;
      }
    }
    if (finalHandle === null) {
      if (staleFence) return { kind: 'stale' };
      // The canonical became unusable between the off-queue mint decision and
      // this queued claim (a release of its issuer won the queue). Remint
      // through the requestor rather than failing on a transient condition.
      if (candidate === null) return { kind: 'remint' };
      return { kind: 'fail' };
    }

    // Adopting a candidate that outlives the canonical replaces the scope's
    // canonical string; an already-adopted scope whose canonical has ended
    // (marker present, no live canonical) has no canonical to keep either. In
    // both cases every member row converges on the new handle. A first mint in
    // a scope that was never adopted, or a candidate minted only because this
    // requestor cannot be served by a still-valid canonical, writes only the
    // requestor's row.
    const replacingCanonical =
      adoptCandidate &&
      (canonical !== null ? candidate !== null && candidate.exp > canonical.exp : marker);
    const seeded = withMemberHandle(grant, finalHandle, {
      sessionId: input.sessionId,
      kiloSessionId: input.kiloSessionId,
    });
    const updated =
      adoptCandidate && replacingCanonical ? setAllMemberHandles(seeded, finalHandle) : seeded;
    // A served handle must resolve at the facade for this fence, so a member row
    // that already holds the string is returned only while the accepted set
    // still carries it. A live handle keeps its own unexpired entry, so this
    // normally returns at once; the membership test is the local guarantee that
    // the rows, the accepted set and the adoption marker agree. Otherwise the
    // claim continues to verification and the accepted-entry transaction below.
    if (updated === grant) {
      const accepted = acceptedDigests.has(await digestRuntimeProxyHandle(finalHandle));
      if (accepted) return { kind: 'handle', handle: finalHandle };
    }

    const claims = await verifyRuntimeCredentialProxyHandle(
      platform.env(),
      finalHandle,
      secretsContext(platform)
    );
    if (
      !claims ||
      claims.userId !== input.ownerId ||
      !runtimeProxyClaimsMatchFence(claims, fence)
    ) {
      return { kind: 'fail' };
    }
    const issuerIsMember = grant.members.some(member => member.sessionId === claims.sessionId);
    if (claims.sessionId !== input.sessionId && !issuerIsMember) {
      return adoptCandidate ? { kind: 'remint' } : { kind: 'fail' };
    }
    if (!adoptCandidate) {
      const match = await lookupAcceptedHandle(storage, finalHandle, fence, now);
      if (match === undefined || match.scopeGrantId !== scopeKey) return { kind: 'fail' };
    }
    // A grant the rows do not change needs no policy refresh: the member rows
    // already carry the handle, and the maintenance path skips the same call
    // for an unchanged grant so a transient provider failure cannot fail a
    // preparation that writes no new shaping.
    if (updated !== grant && !(await applyCandidateGrantPolicy(platform, db, owners, updated))) {
      return { kind: 'fail' };
    }

    const entry =
      adoptCandidate && candidate !== null && candidateDigest !== null
        ? {
            handleDigest: candidateDigest,
            handle: finalHandle,
            issuerSessionId: candidate.issuerSessionId,
            scopeId: grant.scopeId,
            exp: candidate.exp,
            fence,
          }
        : null;
    let committed = true;
    storage.transactionSync(() => {
      if (entry !== null) {
        const added = addAcceptedHandleSync(storage.kv, scopeKey, entry, now, 'fence' in claims);
        if (added !== 'added' && added !== 'present') {
          committed = false;
          return;
        }
      }
      writeScopeGrant(db, updated);
    });
    if (!committed) return { kind: 'fail' };
    // The candidate replaced an existing canonical for every member: push it
    // to the members already serving the previous string.
    if (adoptCandidate && replacingCanonical) {
      await fanoutCanonicalCredentials(platform, storage, db, owners, updated, allocation);
    }
    return { kind: 'handle', handle: finalHandle };
  });
}

/**
 * The adopted handle a scope is already serving for the current fence, matched
 * by the digest of a current member's stored string. This is the single
 * canonical selector for both prepare and maintenance. Prefer the max-exp entry
 * a current member can actually serve (its issuer is still a member, or the
 * requestor already holds it); only when none is usable fall back to the
 * max-exp entry. A departed issuer's long-lived handle therefore does not force
 * every joiner to mint another requestor-only handle.
 */
async function selectCanonicalForScope(
  platform: Platform,
  storage: DurableObjectStorage,
  grant: SessionCredentialGrant,
  fence: ControlRuntimeCredentialProxyFence,
  requestorSessionId: string | null
): Promise<CanonicalHandleState | null> {
  const members = grant.kilo.runtimeProxy?.members ?? [];
  if (members.length === 0) return null;
  const entries = await listAcceptedHandlesForScope(storage, scopeGrantId(grant), fence);
  if (entries.length === 0) return null;
  const handlesByDigest = new Map<string, string>();
  for (const member of members) {
    handlesByDigest.set(await digestRuntimeProxyHandle(member.handle), member.handle);
  }
  let bestUsable: CanonicalHandleState | null = null;
  let bestAny: CanonicalHandleState | null = null;
  for (const entry of entries) {
    const handle = handlesByDigest.get(entry.handleDigest);
    if (handle === undefined) continue;
    const claims = await verifyRuntimeCredentialProxyHandle(
      platform.env(),
      handle,
      secretsContext(platform)
    );
    if (claims === null || !runtimeProxyClaimsMatchFence(claims, fence)) continue;
    const requestorHolds =
      requestorSessionId !== null &&
      members.some(member => member.sessionId === requestorSessionId && member.handle === handle);
    const issuerIsMember = grant.members.some(member => member.sessionId === claims.sessionId);
    const state: CanonicalHandleState = {
      handle,
      exp: entry.exp,
      issuerSessionId: claims.sessionId,
      usable: requestorHolds || issuerIsMember,
    };
    if (bestAny === null || state.exp > bestAny.exp) bestAny = state;
    if (state.usable && (bestUsable === null || state.exp > bestUsable.exp)) bestUsable = state;
  }
  return bestUsable ?? bestAny;
}

async function runtimeProxyHandleClaims(
  platform: Platform,
  handle: string
): Promise<{ exp: number; sessionId: string } | null> {
  const claims = await verifyRuntimeCredentialProxyHandle(
    platform.env(),
    handle,
    secretsContext(platform)
  );
  return claims === null ? null : { exp: claims.exp, sessionId: claims.sessionId };
}

/** The workspace whose MCP credential this route carries, or null when it has none. */
function workspaceMcpBinding(route: RouteRecord): WorkspaceMcpBinding | null {
  const source = route.credentialSource;
  if (source === null) return null;
  const workspaceSessionId = workspaceSessionIdForScope(source.scopeId, route.sessionId);
  if (workspaceSessionId === undefined) return null;
  return {
    workspaceSessionId,
    worktreeId: source.scopeId?.startsWith('worktree_') ? source.scopeId : null,
    ownerId: source.userId,
    organizationId: source.orgId ?? null,
  };
}

async function tryIssueCloudAgentMcpGrant(
  platform: Platform,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord
): Promise<CloudAgentMcpGrant | undefined> {
  const binding = workspaceMcpBinding(route);
  if (binding === null) return undefined;
  try {
    const ownerId = await owners.sessions.owner();
    if (ownerId === null || ownerId !== binding.ownerId) return undefined;
    return await withTimeout(
      cred.mcpGrant(ownerId, binding),
      grantIssueTimeoutMs(platform, cred),
      'Cloud Agent MCP grant issuance timed out'
    );
  } catch {
    logger
      .withFields({
        sandboxId: platform.sandboxId,
        sessionId: route.sessionId,
        workspaceSessionId: binding.workspaceSessionId,
      })
      .warn('Optional Cloud Agent MCP grant unavailable; continuing without it');
    return undefined;
  }
}

function recordCloudAgentMcpSent(
  cred: CredentialState,
  route: RouteRecord,
  grant: CloudAgentMcpGrant | undefined
): void {
  const binding = grant === undefined ? null : workspaceMcpBinding(route);
  if (grant === undefined || binding === null) return;
  const sent = cred.sentMcpExpiresAt.get(binding.workspaceSessionId);
  if (sent === undefined || grant.expiresAt > sent) {
    cred.sentMcpExpiresAt.set(binding.workspaceSessionId, grant.expiresAt);
  }
}

/**
 * Offers a newer workspace MCP credential before a prompt when the one this
 * allocation last received is missing or due. This is how a renewed
 * workspace authority reaches a running runtime without a restart. The
 * current route grant is resent unchanged with it.
 */
async function refreshCloudAgentMcp(
  platform: Platform,
  db: RouteDatabase,
  cred: CredentialState,
  owners: CredentialOwners,
  route: RouteRecord,
  state: AllocationState
): Promise<void> {
  const binding = workspaceMcpBinding(route);
  if (binding === null || route.grant === null) {
    return;
  }
  const sent = cred.sentMcpExpiresAt.get(binding.workspaceSessionId);
  if (
    sent !== undefined &&
    sent * 1000 - Date.now() >= platform.timers().credentialGrantReissueBelowMs
  ) {
    return;
  }
  const grant = await tryIssueCloudAgentMcpGrant(platform, cred, owners, route);
  if (grant === undefined || (sent !== undefined && grant.expiresAt <= sent)) return;
  const socket = owners.wrapper.bound(state);
  const current = await readRoute(db, route.sessionId);
  if (socket === null || current?.state !== 'ready' || current.grant === null) return;
  const payload = controlPlaneSessionCredentialsPayloadSchema.parse({
    ...sessionCredentialsPayloadFromGrant(
      current.grant,
      route.sessionId,
      gitSigningFor(owners, socket, await workspaceGitSigning(platform, db, owners))
    ),
    cloudAgentMcp: grant,
  });
  if (owners.wrapper.send(socket, { type: 'session.credentials', ...payload })) {
    recordCloudAgentMcpSent(cred, current, grant);
  }
}

/** Mint one runtime proxy handle for `fence`, bounded by the grant timeout. */
async function mintRuntimeProxyGrant(
  platform: Platform,
  cred: CredentialState,
  owners: CredentialOwners,
  peer: ControlPlaneSessionPeer,
  fence: ControlRuntimeCredentialProxyFence,
  attemptId: string
): Promise<RuntimeProxyGrantIssuance> {
  // A restarted attempt mints only after its Session DO made it current, on every dispatch path.
  await owners.attempts.settled(attemptId);
  try {
    return await withTimeout(
      peer.issueRuntimeCredentialProxyGrant(fence, { attemptId }),
      grantIssueTimeoutMs(platform, cred),
      'Runtime credential proxy grant issuance timed out'
    );
  } catch {
    return null;
  }
}

/** The current allocation's runtime credential proxy fence, or null. */
function runtimeProxyFenceFor(
  platform: Platform,
  owners: CredentialOwners,
  state: AllocationState
): ControlRuntimeCredentialProxyFence | null {
  const { allocationId, connectionId, providerRef, wrapperId } = state;
  if (
    (state.kind !== 'connected' && state.kind !== 'disconnected') ||
    allocationId === null ||
    connectionId === null ||
    providerRef === null ||
    wrapperId === null
  ) {
    return null;
  }
  const connectionOrdinal =
    platform.env().RUNTIME_HANDLE_ISSUER === 'uts'
      ? owners.wrapper.connectionOrdinal(connectionId)
      : undefined;
  return {
    plane: 'control',
    allocationId,
    providerInstanceId: providerRef,
    connectionId,
    ...(connectionOrdinal === undefined ? {} : { connectionOrdinal }),
    wrapperInstanceId: wrapperId,
  };
}

/** Binds a verified runtime credential proxy handle to the route's grant. */
async function bindRuntimeCredentialProxyHandle(
  platform: Platform,
  db: RouteDatabase,
  owners: CredentialOwners,
  input: RuntimeProxyHandleBinding
): Promise<{ bound: true }> {
  if (typeof input.handle !== 'string' || input.handle.length === 0 || input.handle.length > 4096) {
    throw new Error('Invalid runtime credential proxy handle');
  }
  return platform.enqueue(async () => {
    const owner = await owners.sessions.owner();
    if (owner === null || owner !== input.ownerId) {
      throw new Error('Sandbox owner mismatch');
    }
    const route = await readRoute(db, input.sessionId);
    const grant = route?.grant ?? null;
    if (
      route === null ||
      route.state === 'failed' ||
      grant === null ||
      grant.userId !== input.ownerId ||
      grant.directory !== input.directory ||
      grant.expiresAt <= Date.now() ||
      !grant.members.some(
        member =>
          member.sessionId === input.sessionId && member.kiloSessionId === input.kiloSessionId
      ) ||
      grant.kilo.runtimeProxy === undefined
    ) {
      throw new Error('Session has no matching runtime proxy credential grant');
    }
    const claims = await verifyRuntimeCredentialProxyHandle(
      platform.env(),
      input.handle,
      secretsContext(platform)
    );
    if (
      !claims ||
      !('sessionId' in claims) ||
      claims.userId !== input.ownerId ||
      claims.sessionId !== input.sessionId ||
      claims.kiloSessionId !== input.kiloSessionId
    ) {
      throw new Error('Invalid runtime credential proxy member handle');
    }
    if ('fence' in claims) {
      const current = runtimeProxyFenceFor(platform, owners, await owners.allocation.read());
      if (!current || !runtimeProxyClaimsMatchFence(claims, current)) {
        throw new Error('Runtime credential proxy member connection changed');
      }
    }
    const updated: SessionCredentialGrant = {
      ...grant,
      kilo: {
        ...grant.kilo,
        runtimeProxy: {
          ...grant.kilo.runtimeProxy,
          members: [
            ...grant.kilo.runtimeProxy.members.filter(
              member => member.sessionId !== input.sessionId
            ),
            {
              sessionId: input.sessionId,
              kiloSessionId: input.kiloSessionId,
              handle: input.handle,
            },
          ],
        },
      },
    };
    if (!(await applyCandidateGrantPolicy(platform, db, owners, updated))) {
      throw new Error('Sandbox credential policy is unavailable');
    }
    writeScopeGrant(db, updated);
    return { bound: true };
  });
}

/**
 * The credentials owner: issues, renews and publishes route grants, keeps each route's
 * runtime-proxy handle and workspace MCP credential current on the wrapper, and keeps the
 * provider's network policy in step with the live grants. The platform and the owners are read
 * when a member is called.
 */
export function createCredentials(
  storage: DurableObjectStorage,
  db: RouteDatabase,
  wire: { platform(): Platform; owners(): CredentialOwners; seams: CredentialSeams }
) {
  const cred: CredentialState = createCredentialState(storage.kv, wire.seams, {
    mint: (peer, fence, attemptId) =>
      mintRuntimeProxyGrant(wire.platform(), cred, wire.owners(), peer, fence, attemptId),
    claims: handle => runtimeProxyHandleClaims(wire.platform(), handle),
  });
  return {
    issue: (
      spec: ControlPlaneRouteSpec,
      source: ControlPlaneCredentialSource,
      environment: SessionEnvironmentReference | null,
      diagnostic?: GrantDiagnostic
    ) =>
      issueRouteGrant(
        wire.platform(),
        storage,
        db,
        cred,
        wire.owners(),
        spec,
        source,
        environment,
        diagnostic
      ),
    issueTimeoutMs: () => grantIssueTimeoutMs(wire.platform(), cred),
    applyCandidate: (grant: SessionCredentialGrant) =>
      applyCandidateGrantPolicy(wire.platform(), db, wire.owners(), grant),
    refreshPolicy: () => refreshVercelNetworkPolicy(wire.platform(), db, wire.owners()),
    applyPolicyOrStop: () => applyVercelNetworkPolicyOrStop(wire.platform(), db, wire.owners()),
    /** Why to stop the sandbox when the provider refused its network policy. */
    refusedStopReason: () => refusedPolicyStopReason(wire.owners()),
    publish: (route: RouteRecord) => publishRouteGrant(db, route),
    sendPrepare: (sessionId: string, attemptId: string) =>
      sendSessionPrepareWithRuntimeProxy(
        wire.platform(),
        storage,
        db,
        cred,
        wire.owners(),
        sessionId,
        attemptId
      ),
    maintainScope: (grant: SessionCredentialGrant, state: AllocationState) =>
      maintainAdoptedScopeHandle(wire.platform(), storage, db, cred, wire.owners(), grant, state),
    renew: (route: RouteRecord, state: AllocationState) =>
      renewRouteGrant(wire.platform(), storage, db, cred, wire.owners(), route, state),
    refreshMcp: (route: RouteRecord, state: AllocationState) =>
      refreshCloudAgentMcp(wire.platform(), db, cred, wire.owners(), route, state),
    runtimeProxyExpired: (grant: SessionCredentialGrant, sessionId: string) =>
      routeRuntimeProxyExpired(wire.platform(), grant, sessionId),
    ensureCurrent: (sessionId: string, state: AllocationState) =>
      ensureRouteCredentialsCurrent(
        wire.platform(),
        storage,
        db,
        cred,
        wire.owners(),
        sessionId,
        state
      ),
    scheduleRetry: (connectionId: string) => cred.readyRetry.schedule(connectionId),
    renewDue: (state: AllocationState) =>
      renewDueRouteGrants(wire.platform(), storage, db, cred, wire.owners(), state),
    nextRenewalAt: (routes: readonly RouteRecord[]) =>
      nextCredentialRenewalAt(
        routes,
        wire.platform().timers().credentialGrantReissueBelowMs,
        cred.renewalRetries
      ),
    readyRetryAt: (state: AllocationState) => readyRuntimeRetryAt(wire.platform(), cred, state),
    refreshReadyRuntime: (state: AllocationState) =>
      launchReadyRuntimeRefresh(wire.platform(), storage, db, cred, wire.owners(), state),
    /** The bind RPC's work, after the object is initialized. */
    bind: (input: RuntimeProxyHandleBinding) =>
      bindRuntimeCredentialProxyHandle(wire.platform(), db, wire.owners(), input),
    fence: (state: AllocationState) => runtimeProxyFenceFor(wire.platform(), wire.owners(), state),
    outboundContainerId: () => outboundContainerIdFor(wire.platform(), wire.owners()),
    containmentEnabled: () => credentialContainmentEnabled(wire.owners()),
    supportsGitSigning: (socket: WebSocket) => wrapperSupportsGitSigning(wire.owners(), socket),
    activeGrants: (now: number) => activeGrants(db, now),
    scopeBackingTokenMs: () => scopeBackingTokenMs(wire.platform()),
  };
}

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
    });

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
      initializeStorage(this.platform, this.ctx.storage, this.db, this.allOwners)
    );
    ctx.waitUntil(
      this.initialized.then(() =>
        reconcileLaunch(this.platform, this.ctx.storage, this.db, this.owners)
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
          ...(input.profileId === undefined ? {} : { profileId: z.uuid().parse(input.profileId) }),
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
      await retireRoute(this.platform, this.ctx.storage, this.db, this.owners, parsed.sessionId);
      if (parsed.reason !== 'standalone_session_deleted') return;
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
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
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
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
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
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    await this.initialized;
    await runSandboxAlarm(
      this.platform,
      this.ctx.storage,
      this.db,
      this.allOwners,
      this.alarmBackoff
    );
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
        .withFields({ logTag: 'runtime_proxy_origin_unverified', reason })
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

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.operations.tail.then(task, task);
    this.operations.tail = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }
}
